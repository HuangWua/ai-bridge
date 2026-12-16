// Frozen outbox used only to exercise the historical project orchestrator.
import { assistantScope } from "../../../src/domain/assistant.js";
import type { MaintenanceAdmissionGate } from "../../../src/runtime/maintenance.js";
import path from "node:path";
import type { Logger } from "pino";
import { DeliveryFailure, deliveryFailureKind, type ChannelRuntimePort } from "../channel.js";
import { durableTarget, parseDurableTarget, serializeDurableTarget } from "../../../src/channels/target.js";
import type { DurableDeliveryTarget } from "../channel.js";
import type { BridgeConfig } from "../config.js";
import { artifactDeliveryPath } from "../../../src/delivery/artifact-path.js";
import { preparedArtifactFile } from "../../../src/delivery/prepared-artifact.js";
import { requireAccepted } from "../../../src/delivery/channel-send.js";
import { refreshMemberDelivery } from "../../../src/delivery/member.js";
import { memberDeliveryAllowed } from "../../../src/delivery/target.js";
import { guardedFile, mayRetryUpload } from "../../../src/delivery/file-transfer.js";
import { trackedSend } from "../../../src/delivery/tracker.js";
import { diagnosticError } from "../../../src/diagnostics/error.js";
import { safeError } from "../../../src/security/redaction.js";
import type { BridgeDatabase, OutboxRecord } from "../../../src/storage/database.js";

interface FilePayload {
  path: string;
  filename: string;
  dependsOnOutboxId?: string;
}

function parseFilePayload(serialized: string): FilePayload {
  const value = JSON.parse(serialized) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid file outbox payload");
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.path !== "string" || typeof candidate.filename !== "string") {
    throw new Error("Invalid file outbox payload");
  }
  if (candidate.dependsOnOutboxId !== undefined && typeof candidate.dependsOnOutboxId !== "string") {
    throw new Error("Invalid file outbox dependency");
  }
  return {
    path: candidate.path,
    filename: candidate.filename,
    ...(candidate.dependsOnOutboxId ? { dependsOnOutboxId: candidate.dependsOnOutboxId } : {}),
  };
}

function nextAttempt(attempts: number): string {
  const base = Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts, 7));
  const delay = Math.round(base * (0.9 + Math.random() * 0.2));
  return new Date(Date.now() + delay).toISOString();
}

export class OutboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private flushPromise: Promise<void> | null = null;

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly wecom: ChannelRuntimePort,
    private readonly logger: Logger,
    private readonly expectedAccountId?: string,
    private readonly admissionGate?: MaintenanceAdmissionGate,
  ) {}

  private resolveTarget(item: OutboxRecord): DurableDeliveryTarget {
    if (!item.taskId) throw new Error("Outbox has no Task owner");
    const task = this.database.getTask(item.taskId);
    const session = task ? this.database.getSession(task.sessionId) : null;
    if (!task || !session || task.senderId !== item.senderId || session.senderId !== item.senderId
      || task.projectAlias !== session.projectAlias || session.installationId !== this.config.installationId
      || session.channelKey !== session.senderId || (this.expectedAccountId && session.botId !== this.expectedAccountId)) {
      throw new Error("Outbox target owner is inconsistent");
    }
    const expected = durableTarget({ installationId: session.installationId,
      channelKind: "wecom", channelAccountId: session.botId,
      conversation: { kind: "direct", id: session.channelKey }, senderIdentityId: session.senderId });
    if (item.channelTargetJson !== null && item.channelTargetJson !== undefined) {
      const stored = parseDurableTarget(item.channelTargetJson);
      if (serializeDurableTarget(stored) !== serializeDurableTarget(expected)) {
        throw new Error("Outbox target snapshot differs from Task owner");
      }
    }
    if (session.sessionAlias.startsWith("member-")) {
      if (!this.expectedAccountId || !item.channelTargetJson
        || !memberDeliveryAllowed(this.config, this.database, this.expectedAccountId, item.taskId, item.senderId)) {
        throw new Error("Member delivery is no longer authorized");
      }
    } else if (!this.config.wecom.allowedUserIds.includes(item.senderId)) throw new Error("Outbox recipient is no longer authorized");
    return expected;
  }

  async pause(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flushPromise;
  }

  resume(): void { this.start(); }

  start(): void {
    if (this.timer || !this.config.wecom.proactiveSend) return;
    this.timer = setInterval(() => void this.flush().catch((error) => {
      this.logger.error({ event: "outbox.flush.failed", outcome: "failed", error: diagnosticError(error) }, "Outbox flush failed");
    }), 30_000);
    this.timer.unref();
    void this.flush().catch((error) => this.logger.error({ event: "outbox.flush.failed", outcome: "failed", error: diagnosticError(error) }, "Initial outbox flush failed"));
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flushPromise;
  }

  async flush(taskId?: string): Promise<void> {
    if (this.flushPromise) return this.flushPromise;
    if (!this.wecom.connected || !this.config.wecom.proactiveSend) return;
    if (this.admissionGate?.paused) return;
    const operation = this.admissionGate ? this.admissionGate.run(() => this.flushOnce(taskId)) : this.flushOnce(taskId);
    this.flushPromise = operation;
    try {
      await operation;
    } finally {
      if (this.flushPromise === operation) this.flushPromise = null;
    }
  }

  private async flushOnce(taskId?: string): Promise<void> {
    // Leave historical outbox entries intact for rollback, without letting
    // them consume the first page of available deliveries.
    const sharedOnly = this.config.wecom.allowedUserIds.length === 0;
    if (sharedOnly && (!this.config.members?.enabled || !this.expectedAccountId)) return;
    const scope = sharedOnly ? { installation: this.config.installationId,
      bot: this.expectedAccountId!, project: assistantScope(this.config) } : undefined;
    for (const item of this.database.pendingOutbox(20, taskId, scope)) {
      await this.deliver(item);
      if (!item.taskId) continue;
      const task = this.database.getTask(item.taskId);
      if (task && task.inputRevision === item.inputRevision && this.database.db.prepare(
        "SELECT 1 FROM member_replies WHERE task_id=? AND revision=?").get(task.id, item.inputRevision ?? 0)) {
        refreshMemberDelivery(this.database, task);
      }
    }
  }

  private async deliver(item: OutboxRecord): Promise<void> {
    const logger = this.logger.child({ outboxId: item.id, taskId: item.taskId ?? undefined,
      artifactId: item.artifactId ?? undefined, channelKind: this.wecom.kind, deliveryKind: `proactive-${item.kind}` });
    // A previous version can keep its own audit record but cannot change the
    // current task or deliver an obsolete artifact.
    const current = () => !!item.taskId && this.database.getTask(item.taskId)?.inputRevision === (item.inputRevision ?? 0);
    if (item.taskId && !current()) {
      this.database.updateOutbox(item.id, "FAILED", 8, new Date().toISOString(), "superseded");
      return;
    }
    let target: DurableDeliveryTarget;
    try {
      target = this.resolveTarget(item);
    } catch {
      this.database.updateOutbox(item.id, "FAILED", 8, new Date().toISOString(), "Outbox target is invalid or no longer authorized");
      if (item.artifactId) this.database.updateArtifactDelivery(item.artifactId, "FAILED");
      if (item.taskId) this.database.updateTask(item.taskId, { deliveryStatus: "FAILED" });
      logger.warn({ event: "outbox.delivery.blocked", outcome: "failed", reason: "invalid-target" }, "Invalid Outbox target was not sent");
      return;
    }
    let filePayload: FilePayload | null = null;
    if (item.kind === "file") {
      try {
        filePayload = parseFilePayload(item.payload);
      } catch (error) {
        const lastError = safeError(error);
        this.database.updateOutbox(item.id, "FAILED", 8, new Date().toISOString(), lastError);
        if (item.artifactId) this.database.updateArtifactDelivery(item.artifactId, "FAILED");
        if (item.taskId) this.database.updateTask(item.taskId, { deliveryStatus: "FAILED" });
        logger.warn({ event: "outbox.delivery.blocked", outcome: "failed", reason: "invalid-payload" }, "Invalid file Outbox record was not sent");
        return;
      }
      if (filePayload.dependsOnOutboxId) {
        const barrier = this.database.outboxDependencyState(filePayload.dependsOnOutboxId,
          this.config.wecom.allowedUserIds.includes(item.senderId) ? undefined : item.taskId!);
        if (barrier === "pending") return;
        if (barrier === "missing" || barrier === "failed" || barrier === "uncertain") {
          const deliveryStatus = barrier === "uncertain" ? "UNCERTAIN" : "FAILED";
          const lastError = "Explanatory text was not delivered; dependent file was not sent";
          this.database.updateOutbox(
            item.id,
            deliveryStatus,
            deliveryStatus === "FAILED" ? 8 : item.attempts,
            new Date().toISOString(),
            lastError,
          );
          if (item.artifactId) this.database.updateArtifactDelivery(item.artifactId, deliveryStatus);
          if (item.taskId) this.database.updateTask(item.taskId, { deliveryStatus });
          logger.warn({ event: "outbox.delivery.blocked", outcome: "discarded", reason: "dependency-unconfirmed", deliveryStatus }, "Dependent file was not sent");
          return;
        }
      }
    }
    const attempts = item.attempts + 1;
    if (!this.database.claimOutbox(item)) return;
    const startedAt = performance.now();
    logger.info({ event: "outbox.delivery.started", outcome: "started", attempts }, "Outbox delivery claimed");
    try {
      if (target.identity.senderIdentityId !== item.senderId) throw new DeliveryFailure("Outbox target changed", "rejected");
      const intent = { inputRevision: item.inputRevision ?? 0, intentId: item.intentId ?? item.id, taskId: item.taskId, artifactId: item.artifactId, channelKind: `proactive-${item.kind}` };
      const tracking = { kind: "durable" as const, intentId: intent.intentId,
        taskId: item.taskId, artifactId: item.artifactId };
      if (item.kind === "markdown") {
        await trackedSend(this.database, intent, async () => {
          requireAccepted(await this.wecom.send({ kind: "proactive-markdown", target,
            tracking, markdown: item.payload }));
        });
      } else {
        const artifact = item.taskId ? this.database.listArtifacts(item.taskId).find((record) => record.id === item.artifactId) : null;
        try {
          if (!artifact || artifact.safePath !== filePayload!.path) throw new Error("Outbox file is not bound to its artifact");
          await artifactDeliveryPath(this.config.stateDir, item.taskId!, artifact);
        } catch (error) {
          throw new DeliveryFailure("Outbox file is unavailable or outside its owner directory", "rejected", { cause: error });
        }
        const prepared = preparedArtifactFile(this.config.stateDir, item.taskId!, artifact!, path.basename(filePayload!.filename));
        await trackedSend(this.database, intent, async attemptId => {
          const file = guardedFile(this.database, prepared, attemptId, intent.intentId, () => {
            if (!current()) return false;
            try { this.resolveTarget(item); return true; } catch { return false; }
          });
          requireAccepted(await this.wecom.send({ kind: "proactive-file", target, tracking, file }));
        });
      }
      this.database.updateOutbox(item.id, "DELIVERED", attempts, new Date().toISOString());
      if (item.artifactId) this.database.updateArtifactDelivery(item.artifactId, "DELIVERED");
      if (item.taskId && current() && this.database.undeliveredOutboxCount(item.taskId) === 0
        && this.database.finalDeliveryAckedOrLegacy(item.taskId)
        && this.database.listArtifacts(item.taskId).every((artifact) => artifact.deliveryStatus === "DELIVERED")) {
        this.database.updateTask(item.taskId, { deliveryStatus: "DELIVERED" });
      }
      logger.info({ event: "outbox.delivery.completed", outcome: "succeeded", deliveryStatus: "DELIVERED", attempts, durationMs: Math.round(performance.now() - startedAt) }, "Outbox send acknowledged");
    } catch (error) {
      const failureKind = deliveryFailureKind(error) ?? "uncertain";
      // Only a definite not-sent result is retryable. An explicit rejection is
      // terminal, while an unknown/transport result is ambiguous and must not
      // be repeated because WeCom may already have accepted the message.
      const retryable = current() && failureKind === "not-sent" && (item.kind === "file"
        ? attempts < 2 && mayRetryUpload(this.database, item.intentId ?? item.id, error)
        : attempts < 8);
      const deliveryStatus = failureKind === "uncertain" ? "UNCERTAIN" : "FAILED";
      const storedAttempts = retryable ? attempts : deliveryStatus === "FAILED" ? Math.max(attempts, 8) : attempts;
      const nextAttemptAt = nextAttempt(attempts);
      this.database.updateOutbox(item.id, retryable ? "FAILED" : deliveryStatus, storedAttempts, nextAttemptAt, safeError(error));
      if (!retryable) {
        if (item.artifactId) this.database.updateArtifactDelivery(item.artifactId, deliveryStatus);
        if (item.taskId && current()) {
          this.database.updateTask(item.taskId, { deliveryStatus });
        }
      }
      logger.warn({
        event: "outbox.delivery.failed", ...(failureKind === "uncertain" ? {} : { outcome: "failed" }),
        attempts, failureKind, deliveryStatus, retryable, ...(retryable ? { nextAttemptAt } : {}),
        durationMs: Math.round(performance.now() - startedAt), error: diagnosticError(error),
      }, "Outbox delivery was not confirmed");
    }
  }
}
