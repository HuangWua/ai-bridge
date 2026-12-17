import path from "node:path";
import { DeliveryFailure, deliveryFailureKind, type ChannelAdapter, type ReplyDeliveryTarget } from "../channels/types.js";
import { WECOM_STREAM_HARD_LIMIT_BYTES, type BridgeConfig } from "../config/schema.js";
import type { DeliveryStatus, TaskRecord } from "../domain/types.js";
import type { ArtifactRecord, BridgeDatabase } from "../storage/database.js";
import { conversationResult, deliveryNotice, fileFailureText } from "../presentation/conversation.js";
import type { ConversationStream } from "../progress/conversation.js";
import { opaqueId } from "../utils/ids.js";
import { requireAccepted } from "./channel-send.js";
import { preparedArtifactFile } from "./prepared-artifact.js";
import { guardedFile, mayRetryUpload } from "./file-transfer.js";
import { assistantScope } from "../domain/assistant.js";
import { memberDeliveryAllowed, ownedMemberTask } from "./target.js";
import { trackedSend } from "./tracker.js";

type Item = ArtifactRecord | null;
export const FILE_SAVE_FAILED = "FILE_SAVE_FAILED";
export function resultIntent(task: TaskRecord, file: Item) {
  const prefix = task.id + (task.inputRevision ? ":reply:" + task.inputRevision : "");
  return prefix + (file ? ":file:" + file.id : ":final");
}
const text = (task: TaskRecord, files: ArtifactRecord[]) => {
  const hasFullText = files.some(f => path.basename(f.safePath) === "result.md");
  // Reuse the persisted delivery decision. Changing the threshold cannot
  // create a new file or drop an existing one during recovery or collection.
  const warning = task.errorText === FILE_SAVE_FAILED ? "\n\n有文件未能保存，因此未随答复发出。" : "";
  return conversationResult(task.resultText ?? task.phase, files.length, {
    hasFullText, allowFile: hasFullText, inlineMaxBytes: WECOM_STREAM_HARD_LIMIT_BYTES - Buffer.byteLength(warning),
  }).payload + warning;
};

// Include explicit collection, but never confuse a file notice with the body.
export function memberBodyReceipt(db: BridgeDatabase, task: TaskRecord) {
  const body = resultIntent(task, null);
  return db.db.prepare(`SELECT outcome FROM delivery_attempts
    WHERE task_id=? AND input_revision=? AND artifact_id IS NULL AND (intent_id=? OR instr(intent_id,?)=1)
    ORDER BY outcome='ACKED' DESC,outcome='UNCERTAIN' DESC,rowid DESC LIMIT 1`).get(task.id, task.inputRevision ?? 0, body, body + ":manual:")?.outcome;
}

// The same result is projected after live replies, outbox sends and manual
// requests. A failed notice never changes the original result.
export function refreshMemberDelivery(db: BridgeDatabase, task: TaskRecord) {
  const current = db.getTask(task.id);
  if (!current || current.inputRevision !== task.inputRevision || current.status !== task.status) return;
  const revision = task.inputRevision ?? 0;
  const files = task.status === "SUCCEEDED" || task.status === "NEEDS_RECONCILIATION" && task.resultText ? db.listArtifacts(task.id) : [];
  const receipt = memberBodyReceipt(db, task);
  const pending = db.db.prepare(`SELECT 1 FROM outbox WHERE task_id=? AND input_revision=?
    AND instr(intent_id,':file-notice')=0 AND (status IN ('PENDING','SENDING') OR (status='FAILED' AND attempts<8)) LIMIT 1`).get(task.id, revision);
  const status: DeliveryStatus = receipt === "UNCERTAIN" || files.some(f => f.deliveryStatus === "UNCERTAIN") ? "UNCERTAIN"
    : pending ? "PENDING" : (receipt === "ACKED" || db.hasAckedSend(resultIntent(task, null)))
      && current.errorText !== FILE_SAVE_FAILED && files.every(file => file.deliveryStatus === "DELIVERED") ? "DELIVERED" : "FAILED";
  if (current.deliveryStatus !== status) db.updateTask(task.id, { deliveryStatus: status });
}

export class MemberDelivery {
  constructor(private readonly config: BridgeConfig, private readonly db: BridgeDatabase,
    private readonly channel: ChannelAdapter, private readonly botId: string, private readonly projectAlias = assistantScope(config)) {}

  private current(task: TaskRecord) {
    const current = ownedMemberTask(this.config, this.db, this.botId, task.id, task.senderId, this.projectAlias);
    return !!current && current.inputRevision === (task.inputRevision ?? 0) && current.status === task.status;
  }

  recover() {
    for (const task of this.db.unfinishedMemberDeliveries()) {
      if (!this.current(task)) continue;
      const files = task.status === "SUCCEEDED" ? this.db.listArtifacts(task.id) : [];
      const remaining = [null, ...files].filter(file => !this.db.hasAckedSend(resultIntent(task, file)));
      for (const file of remaining) {
        const id = resultIntent(task, file);
        const last = this.db.db.prepare("SELECT outcome, reason_code FROM delivery_attempts WHERE intent_id=? ORDER BY rowid DESC LIMIT 1").get(id);
        if (file && file.deliveryStatus !== "NOT_STARTED") continue;
        if (this.db.db.prepare("SELECT 1 FROM outbox WHERE intent_id=?").get(id)) continue;
        if (last && (last.outcome !== "NOT_SENT" || (file && last.reason_code && !mayRetryUpload(this.db, id,
          new DeliveryFailure("Interrupted upload", "not-sent", undefined, String(last.reason_code)))))) continue;
        if (!this.queue(task, file) && file) this.db.updateArtifactDelivery(file.id, "FAILED");
      }
      if (this.current(task)) refreshMemberDelivery(this.db, task);
    }
  }

  private queue(task: TaskRecord, file: Item) {
    if (!this.current(task) || !memberDeliveryAllowed(this.config, this.db, this.botId, task.id, task.senderId)) return false;
    this.db.transaction(() => {
      const intentId = resultIntent(task, file);
      if (this.db.db.prepare("SELECT 1 FROM outbox WHERE intent_id=?").get(intentId)) return;
      this.db.enqueueOutbox({
        id: opaqueId(), taskId: task.id, senderId: task.senderId, artifactId: file?.id ?? null,
        intentId, kind: file ? "file" : "markdown",
        payload: file ? JSON.stringify({ path: file.safePath, filename: path.basename(file.safePath) })
          : text(task, this.db.listArtifacts(task.id)),
        nextAttemptAt: new Date().toISOString(),
      });
      if (file) this.db.updateArtifactDelivery(file.id, "PENDING");
      this.db.updateTask(task.id, { deliveryStatus: "PENDING" });
    });
    return true;
  }

  /** Text, siblings and a retry all have independent send facts. Never persist the live callback. */
  async send(task: TaskRecord, target: ReplyDeliveryTarget | undefined, files: ArtifactRecord[],
    manualKey?: string, reporter?: ConversationStream, mode: "all" | "text" | "files" = "all") {
    if (!this.current(task)) return;
    if (target && (target.identity.senderIdentityId !== task.senderId || target.identity.channelAccountId !== this.botId
      || target.identity.conversation.kind !== "direct" || target.identity.conversation.id !== task.senderId
      || target.identity.installationId !== this.config.installationId)) {
      this.db.updateTask(task.id, { deliveryStatus: "FAILED" });
      return;
    }
    await reporter?.drainProgress();
    const items: Item[] = mode === "files" ? [...files] : mode === "text" ? [null] : [null, ...files];
    const problems: string[] = [];
    const retry = new Set<string>();
    let unavailable = reporter?.passiveUnavailable ?? false;
    for (const artifact of items) {
      if (!this.current(task)) return;
      const id = resultIntent(task, artifact);
      const intent = { intentId: manualKey ? id + ":manual:" + manualKey : id, taskId: task.id,
        artifactId: artifact?.id ?? null, inputRevision: task.inputRevision ?? 0 };
      const tracking = { kind: "durable" as const, ...intent };
      if (this.db.hasAckedSend(intent.intentId)) continue;
      try {
        if (!target || unavailable || !(Date.parse(target.capability.expiresAt) > Date.now())
          || !target.capability.actions.includes(artifact ? "file" : "text")) {
          throw new DeliveryFailure("Original reply unavailable", "not-sent", undefined, "unavailable");
        }
        const stream = !artifact && reporter?.isLive;
        await trackedSend(this.db, { ...intent, channelKind: artifact ? "reply-file" : stream ? "reply-final" : "reply-text" }, async attemptId => {
          if (artifact) {
            const file = guardedFile(this.db, preparedArtifactFile(this.config.stateDir, task.id, artifact),
              attemptId, intent.intentId, () => this.current(task));
            requireAccepted(await this.channel.send({ kind: "reply-file", target, tracking, file }));
          } else {
            const markdown = text(task, mode === "text" ? [] : files);
            if (stream) await reporter.finishPayload(markdown);
            else requireAccepted(await this.channel.send({ kind: "reply-text", target, tracking, markdown }));
          }
        });
      } catch (error) {
        if (!this.current(task)) return;
        const kind = deliveryFailureKind(error) ?? "uncertain";
        const reason = error instanceof DeliveryFailure ? error.reasonCode ?? "" : "";
        if (kind === "uncertain" || reason === "callback-uncertain") unavailable = true;
        if (artifact && !retry.has(id) && mayRetryUpload(this.db, intent.intentId, error)) {
          retry.add(id);
          items.push(artifact);
          continue;
        }
        if (!manualKey && kind === "not-sent" && (!artifact || ["", "unavailable", "not-sent", "expired", "callback-uncertain",
          "file-expired", "disconnected"].includes(reason)) && this.queue(task, artifact)) continue;
        if (artifact) {
          this.db.updateArtifactDelivery(artifact.id, kind === "uncertain" ? "UNCERTAIN" : "FAILED");
          problems.push(fileFailureText(path.basename(artifact.safePath), reason, kind === "uncertain"));
        }
      }
    }
    if (this.current(task)) refreshMemberDelivery(this.db, task);
    if (problems.length && target && this.current(task)) {
      const delivered = this.db.listArtifacts(task.id).filter(f => f.deliveryStatus === "DELIVERED"
        && files.some(requested => f.id === requested.id));
      const markdown = deliveryNotice(problems, delivered.map(f => path.basename(f.safePath)));
      const notice = resultIntent(task, null) + ":file-notice" + (manualKey ? ":" + manualKey : "");
      if (unavailable || Date.parse(target.capability.expiresAt) <= Date.now()) {
        if (memberDeliveryAllowed(this.config, this.db, this.botId, task.id, task.senderId)) {
          this.db.enqueueOutbox({ id: opaqueId(), taskId: task.id, senderId: task.senderId, artifactId: null,
            intentId: notice, kind: "markdown", payload: markdown, nextAttemptAt: new Date().toISOString() });
        }
      } else {
        const intent = { intentId: notice, taskId: task.id, artifactId: null, inputRevision: task.inputRevision ?? 0 };
        await trackedSend(this.db, { ...intent, channelKind: "file-notice" }, async () => {
          requireAccepted(await this.channel.send({ kind: "reply-text", target, tracking: { kind: "durable", ...intent }, markdown }));
        }).catch(() => undefined);
      }
    }
  }
}
