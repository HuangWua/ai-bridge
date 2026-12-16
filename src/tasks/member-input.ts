import type { AttachmentService, PreparedAttachmentRegistration } from "../attachments/service.js";
import type { ReplyDeliveryTarget } from "../channels/types.js";
import type { BridgeConfig } from "../config/schema.js";
import type { InboundEnvelope, SessionRecord, TaskRecord } from "../domain/types.js";
import { SqliteInputBatchMediaGate } from "../input-batches/attachment-media.js";
import { SystemClock } from "../input-batches/clock.js";
import { InputBatchCoordinator } from "../input-batches/coordinator.js";
import { inputBatchScopeKeyHash } from "../input-batches/scope.js";
import { SqliteInputBatchStore, type InputBatchItemDraft } from "../input-batches/store.js";
import type { InputBatchAggregate, InputBatchDispatchOutcome } from "../input-batches/types.js";
import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import type { BridgeDatabase } from "../storage/database.js";
import { opaqueId } from "../utils/ids.js";

type Reply = { observedAt: number; target: ReplyDeliveryTarget; userText: string; notify(text: string): Promise<void> };

function scopeOf(s: SessionRecord) {
  return { installationId: s.installationId, channelAccountId: s.botId, conversationScopeId: s.channelKey,
    senderIdentityId: s.senderId, projectAlias: s.projectAlias, bridgeSessionId: s.id };
}

// Keep reply capabilities in memory. Admission and attachment snapshots
// use the same transaction, then the member queue starts eligible work.
export class MemberInput {
  private readonly replies = new Map<string, Reply & { envelope: InboundEnvelope }>();
  private readonly store: SqliteInputBatchStore;
  private readonly batches: InputBatchCoordinator;

  constructor(private readonly config: BridgeConfig, private readonly db: BridgeDatabase,
    private readonly build: (s: SessionRecord, prompt: string) => TaskRecord,
    private readonly canStart: (senderId: string) => boolean,
    private readonly start: (task: TaskRecord, reply: Reply & { envelope: InboundEnvelope }) => void, gate?: MaintenanceAdmissionGate) {
    this.store = new SqliteInputBatchStore(db);
    this.batches = new InputBatchCoordinator(this.store, {
      ...(gate ? { admissionGate: gate } : {}), clock: new SystemClock(), maxPromptChars: config.limits.maxPromptChars,
      mediaGate: new SqliteInputBatchMediaGate(db), dispatcher: { dispatch: batch => this.dispatch(batch) },
      observer: { onEvent: e => {
        if (e.name !== "finalized" && e.name !== "dispatched" && e.name !== "callback_failed") return;
        const reply = this.replies.get(e.batchId);
        this.replies.delete(e.batchId);
        if (!reply || e.name === "dispatched" || (e.name === "finalized" && e.status === "CANCELLED")) return;
        void reply.notify(e.name === "finalized" && e.status === "STORED"
          ? e.reason ? "部分附件未收到，请重发失败的附件后再提问。" : "已收到附件，请在本会话继续提问。"
          : e.name === "finalized" && e.reason === "QUEUE_CAPACITY" ? "队列已满，请稍后再试。"
          : "本批输入未提交，请检查附件格式、大小和接收状态后重发。Excel 请用 .xlsx 或 .csv，日志请用 .log 或 .txt。");
      } },
    });
  }

  async collect(envelope: InboundEnvelope, session: SessionRecord, key: string, prompt: string | null,
    immediate: boolean, attachments: AttachmentService, reply: Reply, compatibilityKey?: string) {
    const scope = scopeOf(session);
    const scopeKeyHash = inputBatchScopeKeyHash(scope);
    const prepared: PreparedAttachmentRegistration[] = [];
    const items: InputBatchItemDraft[] = [];
    const receivedAt = new Date().toISOString();
    const part = () => ({ id: "IBI-" + opaqueId(), partIndex: items.length, receivedAt });
    try {
      if (prompt) items.push({ ...part(), kind: "TEXT", textContent: prompt });
      for (const file of envelope.attachments) {
        const registration = attachments.prepareRegistration(session.senderId, session, file);
        prepared.push(registration);
        items.push({ ...part(), kind: "ATTACHMENT", receiptId: registration.receipt.id });
      }
      const { enabled, ...windows } = this.config.inputBatch;
      const result = await this.batches.accept({ command: {
        batch: { id: "IB-" + opaqueId(), scope, scopeKeyHash, intentKind: prompt ? "EXECUTION" : "ATTACHMENT_ONLY",
          mode: prompt ? "analyze" : null, configSnapshot: { ...windows, configRevision: this.config.revision } },
        inbound: { uniqueKey: key, ...(compatibilityKey ? { compatibilityKey } : {}),
          senderId: session.senderId, messageId: envelope.messageId, receivedAt,
          messageType: prepared.length ? prompt ? "mixed" : "attachment" : "text" },
        items, receipts: prepared.map(r => r.receipt), acceptedAt: receivedAt,
      } });
      if (result.kind === "DUPLICATE") return;
      if (result.kind === "REJECTED") {
        if (this.db.claimInbound(key, session.senderId, envelope.messageId, prepared.length ? "attachment" : "text", compatibilityKey)) {
          this.db.setInboundStatus(key, "REJECTED_" + result.reason);
          await reply.notify("输入超过长度或数量限制，请分批重发。");
        }
        return;
      }
      const batchId = result.aggregate.batch.id;
      const previous = this.replies.get(batchId);
      const userText = [previous?.userText, reply.userText].filter(Boolean).join("\n\n");
      // Keep every accepted part, but a delayed callback cannot steal the reply.
      this.replies.set(batchId, previous && previous.observedAt > reply.observedAt
        ? { ...previous, userText } : { ...reply, userText, envelope });
      for (const registration of prepared) {
        try {
          const started = attachments.startRegistration(registration, { batchId,
            onSettled: ({ receiptId }) => this.batches.mediaSettled(batchId, receiptId) });
          void started.completion.catch(() => undefined);
        } catch {
          this.db.transitionAttachmentReceipt(registration.receipt.id, "REJECTED");
          await this.batches.mediaSettled(batchId, registration.receipt.id);
        }
      }
      if (immediate || !enabled) await this.batches.forceSeal(scope, scopeKeyHash, immediate ? "EXPLICIT_RUN" : "MANUAL_SEND");

    } finally {
      for (const registration of prepared) attachments.discardRegistration(registration);
    }
  }

  async separateQuestion(session: SessionRecord) {
    const scope = scopeOf(session);
    const key = inputBatchScopeKeyHash(scope);
    const current = await this.batches.status(scope, key);
    if (current?.batch.status === "OPEN" && current.items.some(item => item.kind === "TEXT")) {
      await this.batches.forceSeal(scope, key, "MANUAL_SEND");
    }
  }

  async control(session: SessionRecord, action: "send" | "status" | "cancel", empty: string | null = "当前没有待提交的输入。") {
    const scope = scopeOf(session);
    const key = inputBatchScopeKeyHash(scope);
    if (action === "cancel") {
      const result = await this.batches.cancel(scope, key);
      if (result.kind === "NO_ACTIVE") return empty;
      return result.kind === "CANCELLED" ? "已取消待提交的输入。" : "本批输入已封口。";
    }
    const current = await this.batches.status(scope, key);
    if (!current) return empty;
    if (action === "send" && current.batch.status === "OPEN") {
      await this.batches.forceSeal(scope, key, "MANUAL_SEND");
      return null;
    }
    const state = current.batch.status === "WAITING_MEDIA" ? "正在等待附件。" : "正在收集本次输入。";
    if (empty === null) return state;
    const texts = current.items.filter(item => item.kind === "TEXT").length;
    return state + "已收到 " + texts + " 条文字、" + (current.items.length - texts) + " 份附件。";
  }

  private async dispatch({ batch }: InputBatchAggregate): Promise<InputBatchDispatchOutcome> {
    const reply = this.replies.get(batch.id);
    const session = this.db.getSession(batch.scope.bridgeSessionId);
    const rejected = { kind: "REJECTED", reason: "POLICY_CHANGED" } as const;
    if (!reply || !session?.sessionAlias.startsWith("member-") || !batch.promptText || batch.mode !== "analyze"
      || inputBatchScopeKeyHash(scopeOf(session)) !== batch.scopeKeyHash
      || !(Date.parse(reply.target.capability.expiresAt) > Date.now())) return rejected;
    const expired = this.db.db.prepare(`SELECT 1 FROM session_attachment_selections s
      LEFT JOIN attachments a ON a.id=s.attachment_id AND a.session_id=s.session_id AND a.sender_id=?
      WHERE s.session_id=? AND (a.id IS NULL OR a.status<>'AVAILABLE' OR a.expires_at<=?) LIMIT 1`)
      .get(session.senderId, session.id, new Date().toISOString());
    if (expired) {
      this.db.clearAttachmentSelection(session.senderId, session.id);
      this.replies.delete(batch.id);
      await reply.notify("所选附件中有文件已失效，本次未提交。请用 /attachments 重新选择，或补发缺少的原件。");
      return rejected;
    }
    const result = this.store.dispatch({ batchId: batch.id, expectedRevision: batch.revision,
      canStartImmediately: this.canStart(session.senderId),
      task: this.build(session, batch.promptText), admission: this.config.limits, dispatchedAt: new Date().toISOString() });
    if (result.kind === "REJECTED") return { kind: "REJECTED", reason: result.reason };
    if (result.kind !== "DISPATCHED" && result.kind !== "EXISTING") return rejected;
    if (result.kind === "DISPATCHED") this.start(result.task, reply);
    return { kind: result.kind, taskId: result.task.id };
  }

  pause() { return this.batches.pause(); }
  resume() { this.batches.resume(); }

  async stop() {
    await this.batches.stop();
    // A stopped member controller no longer owns a live reply capability.
    // Leave personal batches to their own shutdown handler.
    for (const batchId of this.replies.keys()) {
      const pending = this.store.getById(batchId);
      if (pending) this.store.finalize({ batchId, expectedRevision: pending.batch.revision,
        targetStatus: "INTERRUPTED", terminalReason: "SERVICE_STOPPED", terminalAt: new Date().toISOString() });
    }
    this.replies.clear();
  }
}
