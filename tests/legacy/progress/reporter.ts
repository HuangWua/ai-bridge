import type { HistoricalConfig as BridgeConfig } from "../config.js";
import type { TaskMessageProfile, TaskMessageSnapshot, TaskProgress } from "../../../src/domain/types.js";
import { DeliveryFailure, deliveryFailureKind, type DeliveryFailureKind, type ReplyChannel, type TaskCard } from "../channel.js";
import { renderTaskCard } from "../presentation/task-card.js";
import { renderFinalMessage, renderProgressMessage, renderStreamingAnswer } from "../presentation/markdown.js";
import { publicErrorMessage } from "../presentation/errors.js";
import { cardInstanceId, opaqueId } from "../../../src/utils/ids.js";
import type { BridgeDatabase } from "../../../src/storage/database.js";
import { trackedSend } from "../../../src/delivery/tracker.js";
import { resolveTaskMessageSnapshot } from "../presentation/message-routing.js";
import { planRenderedPayloadDelivery, stableMarkdownPrefix } from "../presentation/result-policy.js";
import { sanitizeMarkdownForChat } from "../../../src/presentation/markdown-safety.js";
import { truncateUtf8 } from "../../../src/utils/text.js";

export function renderProgress(progress: TaskProgress): string {
  return renderProgressMessage(progress);
}

export interface UrgentDeliveryResult {
  textAcked: boolean;
  card: "not-requested" | "acked" | DeliveryFailureKind;
}

export class ProgressReporter {
  private pending: TaskProgress | null = null;
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private softDeadline: NodeJS.Timeout | null = null;
  private last: TaskProgress;
  private closed = false;
  private detached = false;
  private detachedFailureKind: DeliveryFailureKind | null = null;
  private sends: Promise<void> = Promise.resolve();
  private openPromise: Promise<void> | null = null;
  private finishPromise: Promise<void> | null = null;
  private handoffPromise: Promise<void> | null = null;
  private flushing = false;
  private progressDrained = false;
  private heartbeatPending = false;
  private revision = 0;
  private retriedRevision: number | null = null;
  private answerSnapshot: { text: string; documentPlanned: boolean } | null = null;
  private terminalClaim: "final" | "handoff" | null = null;
  private openedAt: number | null = null;
  private readonly messageSnapshot: TaskMessageSnapshot;

  constructor(
    private readonly config: BridgeConfig,
    private readonly channel: ReplyChannel,
    initial: TaskProgress,
    private readonly initialCard?: TaskCard,
    private readonly database?: BridgeDatabase,
    messageSnapshot?: TaskMessageSnapshot,
  ) {
    this.last = initial;
    this.messageSnapshot = messageSnapshot ?? resolveTaskMessageSnapshot(config);
  }

  open(): Promise<void> {
    if (this.openPromise) return this.openPromise;
    if (this.closed) return Promise.reject(this.unavailable());
    this.openedAt = Date.now();
    const initial = this.last;
    if (this.stageUpdatesEnabled()) this.startHeartbeatIfNeeded();
    const maxLifetimeMs = this.messageSnapshot.profile?.stream.maxLifetimeMs ?? 280_000;
    this.softDeadline = setTimeout(() => this.detach(), maxLifetimeMs);
    this.softDeadline.unref();
    this.database?.audit("task.stream.opening", null, this.last.taskId, {
      policyVersion: this.policyVersion(),
      outcome: "started",
      maxLifetimeMs,
      frameBudgetBytes: this.frameBudgetBytes(),
    });
    this.openPromise = this.enqueue(async () => {
      const card = this.config.wecom.taskCards && this.messageSnapshot.route !== "stream-only"
        ? this.initialCard ?? renderTaskCard(initial, {
            symbols: this.config.wecom.statusSymbols,
            profile: this.designerCardProfile(),
          })
        : undefined;
      try {
        await this.guaranteedFrame(
          "reply-open",
          this.progressText(initial),
          false,
          this.messageSnapshot.route === "combined-stream-card" ? card : undefined,
        );
        this.database?.audit("task.stream.opened", null, this.last.taskId, {
          policyVersion: this.policyVersion(),
          route: this.messageSnapshot.route,
          outcome: "succeeded",
        });
      } catch (error) {
        this.detachAfterFailure(error);
        throw error;
      }
      if (card && ["classic", "stream-plus-card"].includes(this.messageSnapshot.route)) {
        // A separate card failure must not turn an acknowledged text frame
        // into a failed send or imply the card was acknowledged too.
        await this.auxiliary("entry-card", () => this.channel.sendCard(card)).catch(() => undefined);
      }
    });
    return this.openPromise;
  }

  async drainProgress(): Promise<void> {
    // A non-blocking update may still resolve as skipped while we await its
    // result. Close the progress lane before clearing it, leaving finish live.
    this.progressDrained = true;
    this.clearTimers();
    await this.sends;
  }

  dispose(): Promise<void> {
    this.closed = true;
    return this.drainProgress();
  }

  get isLive(): boolean {
    return !this.closed && !this.detached;
  }

  private get acceptsProgress(): boolean {
    return this.isLive && !this.progressDrained;
  }

  get fallbackSafe(): boolean {
    return this.detachedFailureKind !== "uncertain";
  }

  get documentPlanned(): boolean {
    return this.answerSnapshot?.documentPlanned === true;
  }

  update(progress: TaskProgress): void {
    if (!this.acceptsProgress) return;
    this.last = progress;
    // Progress metadata is part of the actual outbound Markdown. A status
    // change can therefore cross the byte boundary even when the answer text
    // itself did not change.
    this.frameText(progress);
    this.revision += 1;
    if (!this.stageUpdatesEnabled() && !this.answerSnapshot) return;
    this.pending = progress;
    this.scheduleFlush();
  }

  updateAnswerSnapshot(cumulativeVisibleText: string, documentPlanned = false): boolean {
    if (!this.acceptsProgress || !this.answerUpdatesEnabled()) return this.answerSnapshot?.documentPlanned ?? documentPlanned;
    const frameBudget = this.frameBudgetBytes();
    const sizeOnly = this.messageSnapshot.profile?.result.routingMode === "size-only-v1";
    const textBudget = sizeOnly ? frameBudget : Math.max(512, frameBudget - 4_096);
    const stablePrefixBudget = sizeOnly
      ? Math.max(frameBudget, Buffer.byteLength(cumulativeVisibleText, "utf8"))
      : textBudget;
    const stableText = documentPlanned
      ? ""
      : sanitizeMarkdownForChat(stableMarkdownPrefix(cumulativeVisibleText, stablePrefixBudget));
    const wasDocumentPlanned = this.answerSnapshot?.documentPlanned === true;
    const candidate = renderStreamingAnswer(
      this.last,
      stableText,
      documentPlanned || wasDocumentPlanned,
      this.config.wecom.statusSymbols,
      this.designerStreamProfile(),
    );
    const decision = sizeOnly
      ? planRenderedPayloadDelivery(candidate, frameBudget, documentPlanned || wasDocumentPlanned)
      : null;
    const nextDocumentPlanned = documentPlanned || wasDocumentPlanned || decision?.documentPlanned === true;
    const nextText = nextDocumentPlanned ? "" : stableText;
    if (this.answerSnapshot?.text === nextText && this.answerSnapshot.documentPlanned === nextDocumentPlanned) {
      return nextDocumentPlanned;
    }
    this.answerSnapshot = { text: nextText, documentPlanned: nextDocumentPlanned };
    if (!wasDocumentPlanned && nextDocumentPlanned) {
      this.database?.audit("task.stream.document_planned", null, this.last.taskId, {
        policyVersion: this.policyVersion(),
        outcome: "succeeded",
        documentPlanned: true,
        renderedBytes: decision?.renderedBytes,
        limitBytes: decision?.limitBytes,
        reason: decision?.reason ?? "DOCUMENT_ALREADY_PLANNED",
        streamAgeMs: this.streamAgeMs(),
      });
    }
    this.startHeartbeatIfNeeded();
    this.pending = this.last;
    this.revision += 1;
    this.scheduleFlush();
    return nextDocumentPlanned;
  }

  async urgent(progress: TaskProgress, card?: TaskCard): Promise<UrgentDeliveryResult> {
    if (this.closed) return { textAcked: false, card: card ? "not-sent" : "not-requested" };
    this.last = progress;
    this.revision += 1;
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return this.enqueue(async () => {
      if (this.detached) return { textAcked: false, card: card ? "not-sent" : "not-requested" };
      try {
        await this.guaranteedFrame("reply-urgent", this.progressText(progress), false);
      } catch (error) {
        this.detachAfterFailure(error);
        return { textAcked: false, card: card ? "not-sent" : "not-requested" };
      }
      if (!card) return { textAcked: true, card: "not-requested" };
      try {
        await this.auxiliary("approval-card", () => this.channel.sendCard(card));
        return { textAcked: true, card: "acked" };
      } catch (error) {
        // Text already includes the command alternative. Never duplicate it
        // because an independent card was rejected or its ACK is ambiguous.
        return { textAcked: true, card: deliveryFailureKind(error) ?? "uncertain" };
      }
    });
  }

  finish(progress: TaskProgress, finalText: string): Promise<void> {
    const content = renderFinalMessage(progress, finalText, this.config.wecom.statusSymbols, this.designerStreamProfile());
    return this.finishPayload(progress, content);
  }

  finishPayload(progress: TaskProgress, content: string): Promise<void> {
    // Claim the terminal frame synchronously; all callers share its actual ACK.
    if (this.finishPromise) return this.finishPromise;
    if (this.terminalClaim === "handoff") {
      this.finishPromise = (this.handoffPromise ?? Promise.resolve()).then(
        () => { throw this.unavailable(); },
        () => { throw this.unavailable(); },
      );
      return this.finishPromise;
    }
    if (this.terminalClaim !== null || this.closed) return Promise.reject(this.unavailable());
    if (this.messageSnapshot.profile?.result.routingMode === "size-only-v1"
      && Buffer.byteLength(content, "utf8") > this.frameBudgetBytes()) {
      return Promise.reject(new DeliveryFailure("Final frame exceeds the configured message byte limit", "not-sent"));
    }
    this.terminalClaim = "final";
    this.closed = true;
    this.clearTimers();
    this.finishPromise = this.enqueue(async () => {
      if (this.detached) throw this.unavailable();
      try {
        const sent = await this.channel.update(content, true, true);
        if (sent !== "sent") throw new DeliveryFailure("Final frame was not sent", "not-sent");
      } catch (error) {
        this.detachAfterFailure(error);
        throw error;
      }
      if (progress.status !== "WAITING_APPROVAL" && this.config.wecom.completionCards && !this.config.wecom.taskCards) {
        await this.auxiliary("completion-card", () => this.channel.sendCard(renderTaskCard(progress, {
          cardId: cardInstanceId(), symbols: this.config.wecom.statusSymbols,
          profile: this.designerCardProfile(),
        }))).catch(() => undefined);
      }
    });
    return this.finishPromise;
  }

  async fail(progress: TaskProgress, error: unknown): Promise<void> {
    await this.finish(progress, publicErrorMessage(error));
  }

  private async flush(): Promise<void> {
    const current = this.pending;
    this.pending = null;
    this.timer = null;
    if (!current || !this.acceptsProgress) return;
    const revision = this.revision;
    this.flushing = true;
    try {
      await this.enqueue(async () => {
        if (!this.acceptsProgress || revision !== this.revision) return;
        const content = this.boundedFrame(this.frameText(current));
        this.database?.audit("task.stream.snapshot_queued", null, this.last.taskId, {
          policyVersion: this.policyVersion(),
          outcome: "started",
          revision,
          frameBytes: Buffer.byteLength(content, "utf8"),
          documentPlanned: this.answerSnapshot?.documentPlanned === true,
        });
        const sent = await this.auxiliary("reply-stage", () => this.channel.update(content, false, false));
        if (sent === "skipped") {
          // Only an explicit SDK skip proves nothing was sent. Let the usual
          // throttle retry the latest revision once, never an ambiguous send.
          const retry = this.acceptsProgress && revision === this.revision
            && this.retriedRevision !== revision
            && ["RECEIVED", "QUEUED", "PREPARING", "RUNNING"].includes(current.status);
          if (retry) {
            this.retriedRevision = revision;
            this.pending = current;
          }
          this.database?.audit("task.stream.snapshot_skipped", null, this.last.taskId, {
            policyVersion: this.policyVersion(),
            outcome: "discarded",
            deliveryOutcome: "NOT_SENT",
            revision,
            retry,
          });
          return;
        }
        this.database?.audit("task.stream.snapshot_acked", null, this.last.taskId, {
          policyVersion: this.policyVersion(),
          outcome: "succeeded",
          deliveryOutcome: "ACKED",
          revision,
          frameBytes: Buffer.byteLength(content, "utf8"),
        });
      });
    } catch (error) {
      this.detachAfterFailure(error);
    } finally {
      this.flushing = false;
      this.scheduleFlush();
    }
  }

  private async sendHeartbeat(): Promise<void> {
    if (!this.acceptsProgress || this.heartbeatPending || this.pending || this.flushing) return;
    this.heartbeatPending = true;
    const revision = this.revision;
    try {
      await this.enqueue(async () => {
        if (!this.acceptsProgress || revision !== this.revision) return;
        const suffix = this.messageSnapshot.mode === "designer-v1"
          ? `\n\n任务仍在运行 · 已用 ${Math.floor(this.streamAgeMs() / 1_000)} 秒。`
          : "\n\n任务仍在运行。";
        await this.auxiliary("reply-heartbeat", () => this.channel.update(
          this.boundedFrame(this.frameText(this.last, suffix)),
        ));
      });
    } catch (error) {
      this.detachAfterFailure(error);
    } finally {
      this.heartbeatPending = false;
    }
  }

  private detach(): void {
    if (this.closed || this.terminalClaim !== null) return;
    this.terminalClaim = "handoff";
    this.closed = true;
    this.detachedFailureKind = "uncertain";
    this.clearTimers();
    this.database?.audit("task.stream.handoff_started", null, this.last.taskId, {
      policyVersion: this.policyVersion(),
      outcome: "started",
      streamAgeMs: this.streamAgeMs(),
      proactiveSend: this.config.wecom.proactiveSend,
    });
    this.handoffPromise = this.enqueue(async () => {
      if (this.detached) return; // Preserve any earlier in-flight failure.
      this.detached = true;
      const next = this.config.wecom.proactiveSend
        ? `任务继续在后台运行；完成后将尝试独立通知，也可用 /status ${this.last.taskId} 查询。`
        : `任务继续在后台运行；未开启主动通知，请用 /status ${this.last.taskId} 查询，完成后用 /artifacts ${this.last.taskId} 获取成果。`;
      try {
        await this.guaranteedFrame("reply-handoff", this.frameText(this.last, `\n\n本次回复流结束。${next}`), true);
        this.detachedFailureKind = "not-sent"; // Business final has NOT been sent.
        this.database?.audit("task.stream.handoff_completed", null, this.last.taskId, {
          policyVersion: this.policyVersion(),
          outcome: "succeeded",
          deliveryOutcome: "ACKED",
          streamAgeMs: this.streamAgeMs(),
        });
      } catch (error) {
        this.detachAfterFailure(error);
        const failureKind = deliveryFailureKind(error) ?? "uncertain";
        this.database?.audit("task.stream.handoff_completed", null, this.last.taskId, {
          policyVersion: this.policyVersion(),
          outcome: "failed",
          deliveryOutcome: failureKind === "not-sent" ? "NOT_SENT" : failureKind === "rejected" ? "REJECTED" : "UNCERTAIN",
          streamAgeMs: this.streamAgeMs(),
        });
      }
    });
    void this.handoffPromise.catch(() => undefined);
  }

  private scheduleFlush(): void {
    if (!this.acceptsProgress || !this.pending || this.timer || this.flushing) return;
    const intervalMs = this.answerSnapshot || this.messageSnapshot.mode === "designer-v1"
      ? this.messageSnapshot.profile?.stream.updateIntervalMs ?? this.config.progress.coalesceMs
      : this.config.progress.coalesceMs;
    this.timer = setTimeout(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  private startHeartbeatIfNeeded(): void {
    const heartbeatMs = this.messageSnapshot.profile?.stream.heartbeatMs ?? 30_000;
    if (!this.acceptsProgress || this.heartbeat || heartbeatMs === 0) return;
    this.heartbeat = setInterval(() => void this.sendHeartbeat(), heartbeatMs);
    this.heartbeat.unref();
  }

  private enqueue<T>(send: () => Promise<T>): Promise<T> {
    const result = this.sends.then(send);
    this.sends = result.then(() => undefined, () => undefined);
    return result;
  }

  private auxiliary<T>(channelKind: string, send: () => Promise<T>): Promise<T> {
    if (!this.database) return send();
    return trackedSend(this.database, {
      intentId: `${this.last.taskId}:${channelKind}:${opaqueId()}`,
      taskId: this.last.taskId, artifactId: null, channelKind,
    }, send);
  }

  private async guaranteedFrame(kind: "reply-open" | "reply-urgent" | "reply-handoff", content: string, finish: boolean, card?: TaskCard): Promise<void> {
    const sent = await this.auxiliary(kind, () => this.channel.update(this.boundedFrame(content), finish, true, card));
    if (sent !== "sent") throw new DeliveryFailure("Guaranteed frame was not sent", "not-sent");
  }

  private progressText(progress: TaskProgress): string {
    return renderProgressMessage(progress, this.config.wecom.statusSymbols, this.designerStreamProfile());
  }

  private frameText(progress: TaskProgress, suffix = ""): string {
    if (!this.answerSnapshot) return `${this.progressText(progress)}${suffix}`;
    let content = `${renderStreamingAnswer(
      progress,
      this.answerSnapshot.text,
      this.answerSnapshot.documentPlanned,
      this.config.wecom.statusSymbols,
      this.designerStreamProfile(),
    )}${suffix}`;
    if (this.messageSnapshot.profile?.result.routingMode !== "size-only-v1"
      || this.answerSnapshot.documentPlanned) return content;

    const decision = planRenderedPayloadDelivery(content, this.frameBudgetBytes());
    if (!decision.documentPlanned) return content;
    this.answerSnapshot = { text: "", documentPlanned: true };
    this.database?.audit("task.stream.document_planned", null, this.last.taskId, {
      policyVersion: this.policyVersion(),
      outcome: "succeeded",
      documentPlanned: true,
      renderedBytes: decision.renderedBytes,
      limitBytes: decision.limitBytes,
      reason: decision.reason,
      streamAgeMs: this.streamAgeMs(),
    });
    content = `${renderStreamingAnswer(
      progress,
      "",
      true,
      this.config.wecom.statusSymbols,
      this.designerStreamProfile(),
    )}${suffix}`;
    return content;
  }

  private stageUpdatesEnabled(): boolean {
    if (this.messageSnapshot.mode === "designer-v1") {
      return this.messageSnapshot.profile?.stream.detailLevel === "activity";
    }
    return this.config.progress.mode === "stage-summary";
  }

  private answerUpdatesEnabled(): boolean {
    return ["adaptive-v1", "size-only-v1"].includes(this.messageSnapshot.profile?.result.routingMode ?? "");
  }

  private policyVersion(): "result-policy/v1" | "result-policy/v2" {
    return this.messageSnapshot.profile?.result.routingMode === "size-only-v1"
      ? "result-policy/v2"
      : "result-policy/v1";
  }

  private frameBudgetBytes(): number {
    return this.messageSnapshot.profile?.stream.contentBudgetBytes ?? 20_480;
  }

  private boundedFrame(content: string): string {
    return Buffer.byteLength(content, "utf8") <= this.frameBudgetBytes()
      ? content
      : truncateUtf8(content, this.frameBudgetBytes());
  }

  private designerStreamProfile(): TaskMessageProfile["stream"] | null {
    return this.messageSnapshot.mode === "designer-v1" ? this.messageSnapshot.profile?.stream ?? null : null;
  }

  private designerCardProfile(): TaskMessageProfile["cards"] | undefined {
    return this.messageSnapshot.mode === "designer-v1" ? this.messageSnapshot.profile?.cards : undefined;
  }

  private unavailable(): DeliveryFailure {
    return new DeliveryFailure("WeCom reply stream is no longer available", this.detachedFailureKind === "uncertain" ? "uncertain" : "not-sent");
  }

  private streamAgeMs(): number {
    return this.openedAt === null ? 0 : Math.max(0, Date.now() - this.openedAt);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.softDeadline) clearTimeout(this.softDeadline);
    this.timer = null;
    this.heartbeat = null;
    this.softDeadline = null;
    this.pending = null;
  }

  private detachAfterFailure(error: unknown): void {
    this.detached = true;
    this.closed = true;
    this.terminalClaim ??= "handoff";
    this.detachedFailureKind = deliveryFailureKind(error) ?? "uncertain";
    this.clearTimers();
  }
}
