import type { HistoricalConfig as BridgeConfig } from "../config.js";
import type { MaintenanceAdmissionGate } from "../../../src/runtime/maintenance.js";
import type { MemberSupport } from "../../../src/tasks/member-support.js";
import path from "node:path";
import { trackedSend } from "../../../src/delivery/tracker.js";
import { artifactDeliveryPath } from "../../../src/delivery/artifact-path.js";
import { preparedArtifactFile } from "../../../src/delivery/prepared-artifact.js";
import { requireAccepted } from "../../../src/delivery/channel-send.js";
import { targetForTask } from "../delivery/target.js";
import type { Logger } from "pino";
import { deliveryFailureKind, type ReplyChannel, type ChannelRuntimePort } from "../channel.js";
import { projectChannelInteraction, projectChannelMessage } from "../../../src/channels/projection.js";
import type { InboundChannelEvent, ReplyDeliveryTarget } from "../channel.js";
import type { AttachmentService, PreparedAttachmentRegistration } from "../../../src/attachments/service.js";
import { HELP_TEXT, HELP_TEXT_FULL, isBareApprovalDecision, parseCommand } from "../domain/commands.js";
import type { BridgeCommand } from "../domain/commands.js";
import type { InboundCardAction } from "../../../src/domain/types.js";
import type { ProjectRegistry } from "../domain/projects.js";
import { ArchivingSessionSelectionError, InactiveProjectSelectionError, type SessionService } from "../domain/sessions.js";
import type { SessionArchiveService } from "../context/session-archive-service.js";
import type { AttachmentInputSnapshot, InboundEnvelope, SessionRecord, TaskRecord } from "../../../src/domain/types.js";
import { InteractionService } from "../interactions/service.js";
import type { MessageIntentKind } from "../presentation/contracts.js";
import { attachmentListText, attachmentListView, attachmentClearMenu, attachmentClearPreviewView, attachmentClearResultView, type AttachmentCardView } from "../presentation/attachments.js";
import { compactCatalogDescription, effortDisplayName, modelDisplayName, taskDisplayTitle, taskSchedulingSummary } from "../presentation/content.js";
import { publicErrorMessage } from "../presentation/errors.js";
import {
  HARD_LINE_BREAK,
  compactDateTime,
  compactRows,
  inlineCode,
  renderArtifactSummary,
  renderInputReceipt,
  renderList,
  renderNotice,
  renderTaskSnapshot,
  sectionStack,
} from "../presentation/markdown.js";
import { planDelivery } from "../presentation/message-policy.js";
import { COMBINED_STREAM_CARD_CAPABILITY, resolveTaskMessageSnapshot } from "../presentation/message-routing.js";
import { renderActionReceiptCard } from "../presentation/task-card.js";
import { deliveryStatusLabel, taskStatusLabel } from "../presentation/theme.js";
import { safeError } from "../../../src/security/redaction.js";
import type { HistoricalDatabase as BridgeDatabase } from "../storage/database.js";
import type { ArtifactRecord } from "../../../src/storage/database.js";
import type { TaskOrchestrator } from "../tasks/orchestrator.js";
import { opaqueId } from "../../../src/utils/ids.js";
import { humanBytes, truncateUtf8 } from "../../../src/utils/text.js";
import { diagnosticError, diagnosticRef } from "../../../src/diagnostics/error.js";
import type { Clock, TimerHandle } from "../../../src/input-batches/clock.js";
import { InputBatchCoordinator, type InputBatchCoordinatorEvent } from "../../../src/input-batches/coordinator.js";
import { classifyInboundIntent, type InboundIntentClass } from "../input-batches/intent.js";
import { inputBatchScopeKeyHash } from "../../../src/input-batches/scope.js";
import type { InputBatchReplyBindings } from "../input-batches/dispatcher.js";
import type {
  InputBatchAggregate,
  InputBatchConfigSnapshot,
  InputBatchScope,
} from "../../../src/input-batches/types.js";

interface InteractionReplyState {
  responseUrlClaimed: boolean;
}

export interface BridgeInputBatchOptions {
  readonly coordinator: InputBatchCoordinator;
  readonly clock: Clock;
  readonly configSnapshot: InputBatchConfigSnapshot;
  readonly feedbackDelayMs?: number;
  readonly replyBindings?: InputBatchReplyBindings;
}

interface BatchFeedbackTimer {
  readonly batchId: string;
  readonly handle: TimerHandle;
}

interface BatchReplyBinding {
  readonly hintChannel: ReplyChannel;
  readonly finalChannel: ReplyChannel;
}

export class BridgeController {
  private running = false;
  private readonly interactions: InteractionService;
  private readonly artifactDeliveries = new Set<string>();
  private readonly attachmentCardsBusy = new Set<string>();
  private readonly batchFeedback = new Map<string, BatchFeedbackTimer>();
  private readonly batchReplies = new Map<string, BatchReplyBinding>();
  private readonly pendingBatchReplies = new Map<string, BatchReplyBinding>();
  private readonly inboundTails = new Map<string, Promise<void>>();
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribeChannel: (() => void) | null = null;
  private unsubscribeInputBatchObserver: (() => void) | null = null;

  constructor(
    private readonly config: BridgeConfig,
    private readonly expectedBotId: string,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
    private readonly sessions: SessionService,
    private readonly attachments: AttachmentService,
    private readonly tasks: TaskOrchestrator,
    private readonly wecom: ChannelRuntimePort,
    private readonly logger: Logger,
    interactions?: InteractionService,
    private readonly inputBatches?: BridgeInputBatchOptions,
    private readonly sessionArchive?: SessionArchiveService,
    private readonly admissionGate?: MaintenanceAdmissionGate,
    private readonly members?: MemberSupport,
  ) {
    this.interactions = interactions ?? new InteractionService(config, database);
    if (inputBatches?.feedbackDelayMs !== undefined
      && (!Number.isSafeInteger(inputBatches.feedbackDelayMs) || inputBatches.feedbackDelayMs < 0)) {
      throw new RangeError("feedbackDelayMs must be a non-negative safe integer");
    }
  }

  start(): void {
    if (this.running) return;
    this.members?.start(this.expectedBotId);
    this.running = true;
    if (this.inputBatches && !this.unsubscribeInputBatchObserver) {
      this.unsubscribeInputBatchObserver = this.inputBatches.coordinator.subscribe({ onEvent: this.onInputBatchEvent });
    }
    this.unsubscribeChannel = this.wecom.subscribeLegacyFixture
      ? this.wecom.subscribeLegacyFixture(this.handleChannelMessage.bind(this), this.handleChannelInteraction.bind(this))
      : this.wecom.onInbound(this.onChannelEvent);
    this.logger.info({ event: "bridge.controller.started", outcome: "succeeded" }, "Bridge controller started");
  }

  stop(): void {
    this.running = false;
    this.unsubscribeInputBatchObserver?.();
    this.unsubscribeInputBatchObserver = null;
    for (const timer of this.batchFeedback.values()) this.inputBatches?.clock.clearTimeout(timer.handle);
    this.batchFeedback.clear();
    this.batchReplies.clear();
    this.pendingBatchReplies.clear();
    this.inputBatches?.replyBindings?.clear();
    this.attachments.stop();
    this.unsubscribeChannel?.();
    this.unsubscribeChannel = null;
    this.logger.info({ event: "bridge.controller.stopped", outcome: "succeeded" }, "Bridge controller stopped");
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
    if (!this.running) await this.members?.stop();
  }

  private readonly onChannelEvent = (event: InboundChannelEvent): Promise<void> => {
    if (!this.running) return Promise.resolve();
    const identity = event.identity;
    if (this.members && (identity.installationId !== this.config.installationId
      || identity.channelAccountId !== this.expectedBotId || identity.channelKind !== this.wecom.kind
      || identity.conversation.kind !== "direct" || identity.conversation.id !== identity.senderIdentityId)) {
      return Promise.resolve();
    }
    this.logger.debug({ event: "channel.inbound.received", channelKind: event.identity.channelKind,
      channelAccountRef: diagnosticRef("channel-account", event.identity.channelAccountId, event.identity.installationId),
      eventRef: diagnosticRef("channel-event", event.kind === "message" ? event.providerMessageId : event.providerEventId,
        event.identity.installationId), inboundKind: event.kind }, "Channel event entered the bridge");
    const memberMessage = () => event.kind === "message" ? this.enqueueInbound(projectChannelMessage(event),
      () => this.members!.handle(event, this.attachments)) : Promise.resolve();
    const operation = this.members && !this.config.wecom.allowedUserIds.includes(identity.senderIdentityId)
      ? (this.admissionGate ? this.admissionGate.run(memberMessage) : memberMessage())
      : event.kind === "message"
      ? this.handleChannelMessage(projectChannelMessage(event))
      : this.handleChannelInteraction(projectChannelInteraction(event));
    this.inFlight.add(operation);
    void operation.finally(() => this.inFlight.delete(operation)).catch(() => undefined);
    return operation;
  };

  private async handleChannelMessage(envelope: InboundEnvelope): Promise<void> {
    try {
      const handle = () => this.inputBatches ? this.enqueueInbound(envelope) : this.handleLegacy(envelope);
      await (this.admissionGate ? this.admissionGate.run(handle) : handle());
    } catch (error) {
      if (!this.running) return;
      this.logger.error({ event: "channel.inbound.failed", outcome: "failed", error: diagnosticError(error),
        messageRef: diagnosticRef("message", envelope.messageId, this.config.installationId) }, "Inbound message failed");
      await this.safeReply(envelope, renderNotice("处理失败", publicErrorMessage(error), "danger", this.config.wecom.statusSymbols));
      throw error;
    }
  }

  private enqueueInbound(envelope: InboundEnvelope, handle = () => this.handle(envelope)): Promise<void> {
    const key = [envelope.installationId, envelope.botId, envelope.channelKey, envelope.senderId].join("\u001f");
    const previous = this.inboundTails.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(handle);
    const tail = operation.then(() => undefined, () => undefined);
    this.inboundTails.set(key, tail);
    void tail.finally(() => {
      if (this.inboundTails.get(key) === tail) this.inboundTails.delete(key);
    });
    return operation;
  }

  private async handleChannelInteraction(action: InboundCardAction): Promise<void> {
    try {
      const handle = () => this.handleInteraction(action);
      await (this.admissionGate ? this.admissionGate.run(handle) : handle());
    } catch (error) {
      this.logger.error({
        event: "channel.interaction.failed",
        outcome: "failed",
        error: diagnosticError(error),
        eventRef: diagnosticRef("card-event", action.eventId, this.config.installationId),
      }, "Card interaction failed");
      throw error;
    }
  }

  private readonly onInputBatchEvent = (event: InputBatchCoordinatorEvent): void => {
    if (event.name === "accepted") {
      const pending = this.pendingBatchReplies.get(event.scopeKeyHash);
      if (!pending) return;
      const current = this.batchReplies.get(event.batchId);
      const binding = current
        ? { hintChannel: current.hintChannel, finalChannel: pending.finalChannel }
        : pending;
      this.batchReplies.set(event.batchId, binding);
      this.inputBatches?.replyBindings?.bind(event.batchId, binding.finalChannel);
      return;
    }
    if (event.name === "dispatched") {
      this.batchReplies.delete(event.batchId);
      this.inputBatches?.replyBindings?.release(event.batchId);
      this.clearBatchFeedback(event.batchId);
      return;
    }
    if (event.name !== "finalized") return;
    const binding = this.batchReplies.get(event.batchId);
    this.batchReplies.delete(event.batchId);
    this.inputBatches?.replyBindings?.release(event.batchId);
    this.clearBatchFeedback(event.batchId);
    if (!binding || !this.running || event.status === "CANCELLED") return;

    if (event.status === "STORED") {
      const description = event.reason === "PARTIAL_ATTACHMENT_FAILURE"
        ? "本批可用附件已保留在当前会话附件库，失败或超时项未忽略；没有启动 Agent 任务。可发送 /attachments 查看后决定是否重试。"
        : "本批只有附件，已保存到当前会话附件库，没有启动 Agent 任务。后续可补充文字，或用 /attachments use 明确选择历史附件。";
      void this.safeBoundReply(binding.finalChannel, renderNotice(
        "附件已保存",
        description,
        event.reason ? "warning" : "success",
        this.config.wecom.statusSymbols,
      ), event.batchId);
      return;
    }

    const description = event.reason === "MEDIA_TIMEOUT"
      ? "本批附件在等待期限内没有全部就绪，任务未启动。已完成的附件仍保留在会话附件库；请用 /attachments 查看后重新提交。"
      : event.reason === "ATTACHMENT_REJECTED" || event.reason === "PARTIAL_ATTACHMENT_FAILURE"
        ? "本批有附件未通过接收或安全校验，任务未启动。请用 /attachments 查看并重新发送失败项。"
        : event.reason === "PROMPT_TOO_LARGE"
          ? "合并后的文字超过输入上限，任务未启动。请缩短内容后重新发送。"
          : event.reason === "QUEUE_CAPACITY"
            ? "当前任务队列已满，本批没有创建任务。请稍后重新发送；不会在后台无限重试。"
            : event.reason === "POLICY_CHANGED"
              ? "项目、写入或扩展授权在等待期间发生变化，本批没有创建任务。请检查当前项目设置后重新发送。"
              : event.reason === "SERVICE_STOPPED"
                ? "服务正在停止，本批没有创建任务。服务恢复后请重新发送。"
          : "本批输入未能进入任务队列，请重新发送或用 /input 查看当前状态。";
    void this.safeBoundReply(binding.finalChannel, renderNotice(
      "输入未提交",
      description,
      "warning",
      this.config.wecom.statusSymbols,
    ), event.batchId);
  };

  private async handle(envelope: InboundEnvelope): Promise<void> {
    if (this.rejectArchiveAttachments(envelope)) {
      await this.handleLegacy(envelope);
      return;
    }
    if (!this.inputBatches || !this.isBatchAwareEnvelope(envelope)) {
      await this.handleLegacy(envelope);
      return;
    }

    let session: SessionRecord;
    try {
      session = this.sessions.current(envelope);
    } catch (error) {
      if (!(error instanceof InactiveProjectSelectionError) && !(error instanceof ArchivingSessionSelectionError)) throw error;
      await this.handleLegacy(envelope);
      return;
    }
    const intent = classifyInboundIntent(envelope.text ?? "", {
      hasAttachments: envelope.attachments.length > 0,
      hasPendingApproval: Boolean(this.database.pendingApprovalForScope(this.archiveScope(envelope))),
    });
    if (intent.kind === "BATCH_INPUT") {
      await this.handleBatchInput(envelope, session, intent);
      return;
    }
    await this.handleDirectInput(envelope, session, intent);
  }

  private isBatchAwareEnvelope(envelope: InboundEnvelope): boolean {
    return envelope.installationId === this.config.installationId
      && envelope.botId === this.expectedBotId
      && this.config.wecom.allowedUserIds.includes(envelope.senderId)
      && envelope.chatType === "single"
      && !envelope.unsupportedType;
  }

  private batchScope(envelope: InboundEnvelope, session: SessionRecord): {
    scope: InputBatchScope;
    scopeKeyHash: string;
  } {
    const scope: InputBatchScope = {
      installationId: this.config.installationId,
      channelAccountId: envelope.botId,
      conversationScopeId: envelope.channelKey,
      senderIdentityId: envelope.senderId,
      projectAlias: session.projectAlias,
      bridgeSessionId: session.id,
    };
    return { scope, scopeKeyHash: inputBatchScopeKeyHash(scope) };
  }

  private async handleBatchInput(
    envelope: InboundEnvelope,
    session: SessionRecord,
    intent: Extract<InboundIntentClass, { kind: "BATCH_INPUT" }>,
  ): Promise<void> {
    if (!this.inputBatches) throw new Error("Input Batch ingress is not configured");
    const { scope, scopeKeyHash } = this.batchScope(envelope, session);
    const acceptedAt = this.inputBatches.clock.now().toISOString();
    const uniqueKey = [this.config.installationId, envelope.botId, envelope.messageId].join("|");
    const messageType = envelope.attachments.length > 0 ? (envelope.text ? "mixed" : "attachment") : "text";
    const messageRef = diagnosticRef("message", envelope.messageId, this.config.installationId);
    const prepared: PreparedAttachmentRegistration[] = [];
    const pendingBinding: BatchReplyBinding = {
      hintChannel: this.wecom.createReplyChannel(envelope, "input-batch-hint"),
      finalChannel: this.wecom.createReplyChannel(envelope, "input-batch-final"),
    };
    this.pendingBatchReplies.set(scopeKeyHash, pendingBinding);
    let committed = false;

    this.logger.info({
      event: "wecom.inbound.received",
      outcome: "started",
      messageRef,
      messageType,
      chatType: envelope.chatType,
      attachmentCount: envelope.attachments.length,
      hasText: Boolean(envelope.text?.trim()),
      route: "input_batch",
    }, "Inbound message accepted for Input Batch routing");

    try {
      for (const attachment of envelope.attachments) {
        prepared.push(this.attachments.prepareRegistration(envelope.senderId, session, attachment));
      }
      let partIndex = 0;
      const items = [];
      if (intent.promptPart !== null) {
        items.push({
          id: `IBI-${opaqueId()}`,
          partIndex: partIndex++,
          kind: "TEXT" as const,
          textContent: intent.promptPart,
          receivedAt: acceptedAt,
        });
      }
      for (const registration of prepared) {
        items.push({
          id: `IBI-${opaqueId()}`,
          partIndex: partIndex++,
          kind: "ATTACHMENT" as const,
          receiptId: registration.receipt.id,
          receivedAt: acceptedAt,
        });
      }
      const result = await this.inputBatches.coordinator.accept({
        command: {
          batch: {
            id: `IB-${opaqueId()}`,
            scope,
            scopeKeyHash,
            intentKind: intent.promptPart === null ? "ATTACHMENT_ONLY" : "EXECUTION",
            mode: intent.promptPart === null ? null : intent.execution === "edit" ? "edit" : "analyze",
            configSnapshot: { ...this.inputBatches.configSnapshot },
          },
          inbound: {
            uniqueKey,
            senderId: envelope.senderId,
            messageId: envelope.messageId,
            messageType,
            receivedAt: acceptedAt,
          },
          items,
          receipts: prepared.map((registration) => registration.receipt),
          acceptedAt,
        },
        ...(intent.execution === "run"
          ? { immediateSealReason: "EXPLICIT_RUN" as const }
          : intent.execution === "edit"
            ? { immediateSealReason: "EXPLICIT_EDIT" as const }
            : {}),
      });

      if (result.kind === "DUPLICATE") {
        for (const registration of prepared) this.attachments.discardRegistration(registration);
        this.logger.debug({ event: "wecom.inbound.duplicate", outcome: "discarded", messageRef, messageType }, "Duplicate Input Batch message ignored");
        return;
      }
      if (result.kind === "REJECTED") {
        for (const registration of prepared) this.attachments.discardRegistration(registration);
        if (!this.database.claimInbound(uniqueKey, envelope.senderId, envelope.messageId, messageType)) return;
        this.database.setInboundStatus(uniqueKey, `REJECTED_${result.reason}`);
        const guidance = result.reason === "PROMPT_TOO_LARGE"
          ? "本条文字超过任务输入上限，请缩短后重新发送；附件尚未开始接收。"
          : "本条输入超过单批次容量，请减少一次发送的内容后重试。";
        await this.safeReply(envelope, renderNotice("输入未接收", guidance, "warning", this.config.wecom.statusSymbols));
        return;
      }

      committed = true;
      for (const registration of prepared) {
        try {
          const started = this.attachments.startRegistration(registration, {
            batchId: result.aggregate.batch.id,
            onSettled: ({ batchId, receiptId }) => this.inputBatches?.coordinator.mediaSettled(batchId, receiptId),
          });
          void started.completion.catch(() => undefined);
        } catch (error) {
          this.database.transitionAttachmentReceipt(registration.receipt.id, "REJECTED");
          void Promise.resolve().then(() => this.inputBatches?.coordinator.mediaSettled(result.aggregate.batch.id, registration.receipt.id))
            .catch((settleError) => this.logger.error({
              event: "input_batch.media_settled_failed", outcome: "failed",
              batchRef: diagnosticRef("input-batch", result.aggregate.batch.id, this.config.installationId),
              receiptRef: diagnosticRef("attachment-receipt", registration.receipt.id, this.config.installationId),
              error: diagnosticError(settleError),
            }, "Committed Input Batch attachment could not be reconciled"));
          this.logger.warn({
            event: "input_batch.attachment_start_failed",
            outcome: "failed",
            batchRef: diagnosticRef("input-batch", result.aggregate.batch.id, this.config.installationId),
            receiptRef: diagnosticRef("attachment-receipt", registration.receipt.id, this.config.installationId),
            error: diagnosticError(error),
          }, "Committed Input Batch attachment could not start ingestion");
        }
      }

      if (result.created && result.aggregate.batch.status === "OPEN") {
        this.scheduleBatchFeedback(scope, scopeKeyHash, result.aggregate);
      } else if (result.aggregate.batch.status !== "OPEN") {
        this.clearBatchFeedback(result.aggregate.batch.id);
      }
      this.logger.info({
        event: "wecom.inbound.completed",
        outcome: "succeeded",
        messageRef,
        messageType,
        inboundStatus: "BATCHED",
        batchRef: diagnosticRef("input-batch", result.aggregate.batch.id, this.config.installationId),
        batchStatus: result.aggregate.batch.status,
      }, "Inbound message joined an Input Batch");
    } catch (error) {
      if (!committed) {
        for (const registration of prepared) this.attachments.discardRegistration(registration);
      }
      throw error;
    } finally {
      if (this.pendingBatchReplies.get(scopeKeyHash) === pendingBinding) {
        this.pendingBatchReplies.delete(scopeKeyHash);
      }
    }
  }

  private async handleDirectInput(
    envelope: InboundEnvelope,
    session: SessionRecord,
    intent: Exclude<InboundIntentClass, { kind: "BATCH_INPUT" }>,
  ): Promise<void> {
    if (!this.inputBatches) throw new Error("Input Batch ingress is not configured");
    const uniqueKey = [this.config.installationId, envelope.botId, envelope.messageId].join("|");
    const messageType = envelope.attachments.length > 0 ? (envelope.text ? "mixed" : "attachment") : "text";
    const messageRef = diagnosticRef("message", envelope.messageId, this.config.installationId);
    if (!this.database.claimInbound(uniqueKey, envelope.senderId, envelope.messageId, messageType)) {
      this.logger.debug({ event: "wecom.inbound.duplicate", outcome: "discarded", messageRef, messageType }, "Duplicate direct message ignored");
      return;
    }
    this.logger.info({
      event: "wecom.inbound.received", outcome: "started", messageRef, messageType,
      chatType: envelope.chatType, attachmentCount: envelope.attachments.length,
      hasText: Boolean(envelope.text?.trim()), route: intent.kind,
    }, "Inbound message accepted for direct routing");

    const registrations: Array<ReturnType<AttachmentService["register"]>> = [];
    const registrationErrors: unknown[] = [];
    for (const attachment of envelope.attachments) {
      try {
        registrations.push(this.attachments.register(envelope.senderId, session, attachment));
      } catch (error) {
        registrationErrors.push(error);
      }
    }
    const settlements = Promise.allSettled(registrations.map((registration) => registration.completion));
    const { scope, scopeKeyHash } = this.batchScope(envelope, session);
    try {
      if (intent.kind === "CONTEXT_MUTATION") {
        const active = await this.inputBatches.coordinator.status(scope, scopeKeyHash);
        if (active && (active.batch.status === "OPEN" || active.batch.status === "WAITING_MEDIA")) {
          await this.safeReply(envelope, renderNotice(
            "仍有待提交输入",
            sectionStack([
              this.inputBatchSummary(active),
              `请先发送 ${inlineCode("/input send")} 立即提交，或发送 ${inlineCode("/input cancel")} 放弃本批输入。当前设置和上下文未改变。`,
            ]),
            "warning",
            this.config.wecom.statusSymbols,
          ));
        } else {
          await this.route(envelope, session, envelope.text ?? "");
        }
      } else if (intent.kind === "DIRECT_CONTROL" && intent.command.type === "cancel") {
        await this.routeCancelWithBatch(envelope, session, intent.command, scope, scopeKeyHash);
      } else {
        await this.route(envelope, session, envelope.text ?? "");
      }
      this.database.setInboundStatus(uniqueKey, "PROCESSED");
      if (envelope.attachments.length > 0) {
        const attachmentReply = this.wecom.createReplyChannel(envelope, "direct-attachment-result");
        void this.reportDirectAttachmentOutcome(attachmentReply, settlements, registrationErrors);
      }
      this.logger.info({
        event: "wecom.inbound.completed", outcome: "succeeded", messageRef, messageType,
        inboundStatus: "PROCESSED", route: intent.kind,
      }, "Direct inbound routing finished");
    } catch (error) {
      this.database.setInboundStatus(uniqueKey, "FAILED");
      void settlements;
      throw error;
    }
  }

  private async reportDirectAttachmentOutcome(
    channel: ReplyChannel,
    settlements: Promise<PromiseSettledResult<Awaited<ReturnType<AttachmentService["ingest"]>>>[]>,
    registrationErrors: readonly unknown[],
  ): Promise<void> {
    const results = await settlements;
    if (!this.running) return;
    const stored = results.filter((result) => result.status === "fulfilled").length;
    const failed = results.length - stored + registrationErrors.length;
    await this.safeBoundReply(channel, renderNotice(
      failed === 0 ? "命令与附件均已处理" : "命令已处理，附件未全部成功",
      sectionStack([
        `本条命令已按直达路径处理；${stored} 个附件已保存到当前会话附件库，但没有提交给 Agent。`,
        failed > 0 ? `${failed} 个附件接收失败或已撤销，可发送 ${inlineCode("/attachments")} 查看。` : null,
      ]),
      failed === 0 ? "success" : "warning",
      this.config.wecom.statusSymbols,
    ), "direct-attachment");
  }

  private scheduleBatchFeedback(
    scope: InputBatchScope,
    scopeKeyHash: string,
    aggregate: InputBatchAggregate,
  ): void {
    if (!this.inputBatches || this.batchFeedback.has(aggregate.batch.id)) return;
    const delayMs = this.inputBatches.feedbackDelayMs ?? 1_000;
    const handle = this.inputBatches.clock.setTimeout(() => {
      this.batchFeedback.delete(aggregate.batch.id);
      void this.inputBatches?.coordinator.status(scope, scopeKeyHash).then(async (current) => {
        if (!this.running || current?.batch.id !== aggregate.batch.id || current.batch.status !== "OPEN") return;
        const binding = this.batchReplies.get(aggregate.batch.id);
        if (!binding) return;
        await this.safeBoundReply(binding.hintChannel, renderInputReceipt(current.batch.configSnapshot, this.config.wecom.statusSymbols), aggregate.batch.id);
      }).catch((error: unknown) => {
        this.logger.warn({ event: "input_batch.feedback_failed", outcome: "failed", error: diagnosticError(error) }, "Input Batch feedback failed");
      });
    }, delayMs);
    this.batchFeedback.set(aggregate.batch.id, { batchId: aggregate.batch.id, handle });
  }

  private clearBatchFeedback(batchId: string): void {
    const timer = this.batchFeedback.get(batchId);
    if (!timer) return;
    this.inputBatches?.clock.clearTimeout(timer.handle);
    this.batchFeedback.delete(batchId);
  }

  private async safeBoundReply(channel: ReplyChannel, content: string, ref: string): Promise<void> {
    try {
      const send = () => channel.update(truncateUtf8(content, this.config.messageDesign.stream.contentBudgetBytes), true, true);
      await (this.admissionGate ? this.admissionGate.run(send) : send());
    } catch (error) {
      this.logger.warn({
        event: "input_batch.reply_failed",
        outcome: "failed",
        batchRef: diagnosticRef("input-batch", ref, this.config.installationId),
        error: diagnosticError(error),
      }, "Could not deliver an Input Batch reply");
    }
  }

  private inputBatchSummary(aggregate: InputBatchAggregate): string {
    const attachmentCount = aggregate.items.filter((item) => item.kind === "ATTACHMENT").length;
    const status = aggregate.batch.status === "OPEN" ? "收集中"
      : aggregate.batch.status === "WAITING_MEDIA" ? "等待附件"
        : aggregate.batch.status === "SEALED" ? "已封口" : aggregate.batch.status;
    return compactRows([
      `状态　${status}`,
      `消息　${aggregate.eventCount} 条`,
      `附件　${attachmentCount} 个`,
      aggregate.batch.status === "OPEN" ? `最晚封口　${compactDateTime(aggregate.batch.hardDeadlineAt)}` : null,
      aggregate.batch.status === "WAITING_MEDIA" && aggregate.batch.mediaDeadlineAt
        ? `媒体截止　${compactDateTime(aggregate.batch.mediaDeadlineAt)}` : null,
    ]);
  }

  private async routeCancelWithBatch(
    envelope: InboundEnvelope,
    session: SessionRecord,
    command: Extract<BridgeCommand, { type: "cancel" }>,
    scope: InputBatchScope,
    scopeKeyHash: string,
  ): Promise<void> {
    if (!this.inputBatches) throw new Error("Input Batch ingress is not configured");
    const batchResult = await this.inputBatches.coordinator.cancel(scope, scopeKeyHash);
    if (batchResult.kind === "CANCELLED") this.clearBatchFeedback(batchResult.aggregate.batch.id);
    const task = command.taskId ? this.database.getTask(command.taskId)
      : this.database.currentScopedTask(this.archiveScope(envelope));
    const ownedTask = this.taskInScope(envelope, task) ? task : null;
    let taskError: unknown;
    if (ownedTask) {
      try {
        await this.route(envelope, session, envelope.text ?? "");
      } catch (error) {
        taskError = error;
      }
    } else if (batchResult.kind === "NO_ACTIVE") {
      await this.route(envelope, session, envelope.text ?? "");
    }

    if (batchResult.kind !== "NO_ACTIVE") {
      const description = batchResult.kind === "CANCELLED"
        ? "当前会话中尚未提交的一批输入已取消；已安全落盘的附件仍保留在会话附件库。"
        : batchResult.kind === "NOT_CANCELLABLE"
          ? "当前输入已封口，不能再作为待提交输入取消。"
          : "输入状态刚刚发生变化，请发送 /input 查看最新状态。";
      await this.safeReply(envelope, renderNotice(
        batchResult.kind === "CANCELLED" ? "待提交输入已取消" : "待提交输入未取消",
        sectionStack([description, ownedTask ? "任务停止结果见上一条回执。" : "当前没有可停止的活动任务。"]),
        batchResult.kind === "CANCELLED" ? "neutral" : "warning",
        this.config.wecom.statusSymbols,
      ));
    }
    if (taskError) throw taskError;
  }

  private async routeInputCommand(
    envelope: InboundEnvelope,
    session: SessionRecord,
    command: Extract<BridgeCommand, { type: "input" }>,
  ): Promise<void> {
    if (!this.inputBatches) {
      await this.safeReply(envelope, renderNotice(
        "输入合并尚未启用",
        "当前仍按单条消息提交任务。",
        "neutral",
        this.config.wecom.statusSymbols,
      ));
      return;
    }
    const { scope, scopeKeyHash } = this.batchScope(envelope, session);
    if (command.action === "status") {
      const current = await this.inputBatches.coordinator.status(scope, scopeKeyHash);
      if (current) {
        await this.safeReply(envelope, renderNotice(
          "待提交输入",
          this.inputBatchSummary(current),
          "info",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      const latest = await this.inputBatches.coordinator.latest(scope, scopeKeyHash);
      if (latest?.batch.status === "INTERRUPTED") {
        await this.safeReply(envelope, renderNotice(
          "上次输入已中断",
          sectionStack([
            "服务停止或重启前，这组输入尚未提交，因此没有创建 Agent 任务。",
            "请重新发送文字；已安全接收的附件仍保留在当前会话附件库。",
          ]),
          "warning",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      await this.safeReply(envelope, renderNotice(
        "没有待提交输入",
        "当前会话没有正在收集或等待附件的输入。",
        "neutral",
        this.config.wecom.statusSymbols,
      ));
      return;
    }
    if (command.action === "send") {
      const result = await this.inputBatches.coordinator.forceSeal(scope, scopeKeyHash, "MANUAL_SEND");
      if (result.kind === "NO_ACTIVE") {
        await this.safeReply(envelope, renderNotice("没有待提交输入", "当前会话没有可立即提交的输入。", "neutral", this.config.wecom.statusSymbols));
        return;
      }
      this.clearBatchFeedback(result.aggregate.batch.id);
      const status = result.aggregate.batch.status;
      const description = status === "WAITING_MEDIA"
        ? "已结束收集，正在等待本批附件完成安全接收。"
        : status === "DISPATCHED"
          ? `已创建任务${result.aggregate.taskId ? ` ${inlineCode(result.aggregate.taskId)}` : ""}，并进入全局单任务队列。`
        : status === "STORED"
          ? "本批只有附件；附件已保留在当前会话附件库，没有启动 Agent 任务。"
          : status === "FAILED"
            ? "本批输入未能提交，请发送 /input 查看状态后重新发送。"
            : status === "SEALED"
              ? "已结束收集并冻结输入，正在进入任务派发流程。"
              : "本批输入已经结束收集，无需重复提交。";
      await this.safeReply(envelope, renderNotice(
        result.kind === "SEALED" ? "输入已提交" : "输入已封口",
        sectionStack([description, this.inputBatchSummary(result.aggregate)]),
        status === "FAILED" ? "warning" : "success",
        this.config.wecom.statusSymbols,
      ));
      return;
    }

    const result = await this.inputBatches.coordinator.cancel(scope, scopeKeyHash);
    if (result.kind === "NO_ACTIVE") {
      await this.safeReply(envelope, renderNotice("没有待取消输入", "当前会话没有正在收集或等待附件的输入。", "neutral", this.config.wecom.statusSymbols));
      return;
    }
    if (result.kind === "CANCELLED") {
      this.clearBatchFeedback(result.aggregate.batch.id);
      await this.safeReply(envelope, renderNotice(
        "待提交输入已取消",
        "未创建 Agent 任务；已安全落盘的附件仍保留在当前会话附件库。",
        "neutral",
        this.config.wecom.statusSymbols,
      ));
      return;
    }
    await this.safeReply(envelope, renderNotice(
      "待提交输入未取消",
      result.kind === "NOT_CANCELLABLE" ? "该批输入已封口，不能再取消。" : "输入状态刚刚发生变化，请重试或发送 /input 查看。",
      "warning",
      this.config.wecom.statusSymbols,
    ));
  }

  private async handleLegacy(envelope: InboundEnvelope): Promise<void> {
    if (!this.running) return;
    const uniqueKey = [this.config.installationId, envelope.botId, envelope.messageId].join("|");
    const messageType = envelope.attachments.length > 0 ? (envelope.text ? "mixed" : "attachment") : "text";
    const messageRef = diagnosticRef("message", envelope.messageId, this.config.installationId);
    if (!this.database.claimInbound(uniqueKey, envelope.senderId, envelope.messageId, messageType)) {
      this.logger.debug({ event: "wecom.inbound.duplicate", outcome: "discarded", messageRef, messageType }, "Duplicate inbound message ignored");
      return;
    }
    this.logger.info({
      event: "wecom.inbound.received",
      outcome: "started",
      messageRef,
      messageType,
      chatType: envelope.chatType,
      attachmentCount: envelope.attachments.length,
      hasText: Boolean(envelope.text?.trim()),
    }, "Inbound message accepted for routing");

    let inputSnapshot: AttachmentInputSnapshot | undefined;
    const startedAt = performance.now();
    let inboundStatus = "STOPPED";
    const setStatus = (status: string): void => {
      this.database.setInboundStatus(uniqueKey, status);
      inboundStatus = status;
    };
    try {
      if (envelope.installationId !== this.config.installationId || envelope.botId !== this.expectedBotId) {
        setStatus("REJECTED_BOT");
        this.database.audit("inbound.rejected_bot", null, null, { messageId: envelope.messageId });
        return;
      }
      if (!this.config.wecom.allowedUserIds.includes(envelope.senderId)) {
        setStatus("REJECTED_USER");
        this.database.audit("inbound.rejected_user", envelope.senderId, null, { messageId: envelope.messageId });
        await this.safeReply(envelope, renderNotice("账号未授权", "当前企业微信账号不在个人助手白名单中。", "warning", this.config.wecom.statusSymbols));
        return;
      }
      if (envelope.chatType !== "single") {
        setStatus("REJECTED_CHAT");
        await this.safeReply(envelope, renderNotice("仅支持单聊", "个人版不会执行群聊消息。", "warning", this.config.wecom.statusSymbols));
        return;
      }
      if (envelope.unsupportedType) {
        setStatus("PROCESSED");
        const guidance = envelope.unsupportedType === "video"
          ? "暂不直接接收视频附件。请改发关键截图、导出的文件，或用文字说明需要分析的时间段。"
          : `暂不支持这种消息类型（${envelope.unsupportedType}）。请改发文字、图片、文件或语音转写。`;
        await this.safeReply(envelope, renderNotice("暂不支持该消息", guidance, "warning", this.config.wecom.statusSymbols));
        return;
      }

      if (this.rejectArchiveAttachments(envelope)) {
        setStatus("PROCESSED");
        await this.safeReply(envelope, renderNotice("归档指令未执行", "请把 /archive 指令单独作为纯文字发送；本条附件未登记。", "warning", this.config.wecom.statusSymbols));
        return;
      }

      let session: SessionRecord;
      try {
        session = this.sessions.current(envelope);
      } catch (error) {
        if (error instanceof InactiveProjectSelectionError) {
          await this.routeInactiveProject(envelope, envelope.text ?? "", error.projectAlias);
        } else if (error instanceof ArchivingSessionSelectionError) {
          await this.routeArchivingSession(envelope, envelope.text ?? "", error.sessionId);
        } else throw error;
        setStatus("PROCESSED");
        return;
      }
      const registrations = envelope.attachments.map((item) => this.attachments.register(envelope.senderId, session, item));
      for (const { receipt } of registrations) {
        this.logger.info({ event: "wecom.inbound.attachment_linked", messageRef, receiptId: receipt.id, sessionId: session.id }, "Inbound attachment linked to receipt");
      }
      const submitting = parseCommand(envelope.text ?? "").type === "submit";
      // Freeze all already-registered inputs, including this callback's entire
      // group, before any await. Future callbacks belong to the next request.
      if (submitting) inputSnapshot = this.database.captureAttachmentInput(envelope.senderId, session.id);
      if (inputSnapshot) {
        try {
          await this.attachments.awaitSnapshot(inputSnapshot);
        } catch (error) {
          if (!this.running) return;
          setStatus("ATTACHMENT_FAILED");
          await this.safeReply(envelope, renderNotice(
            "任务输入未就绪", publicErrorMessage(error), "warning", this.config.wecom.statusSymbols,
          ));
          return;
        }
      } else if (registrations.length > 0) {
        const settled = await Promise.allSettled(registrations.map((item) => item.completion));
        if (!this.running) return;
        const failures = settled.filter((item) => item.status === "rejected");
        const stored = settled.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
        if (failures.length) {
          setStatus("ATTACHMENT_FAILED");
          await this.safeReply(envelope, renderNotice("附件处理未全部成功", sectionStack([
            `${stored.length} 个接收成功，${failures.length} 个失败或已撤销。${envelope.text?.trim() ? "本条文字指令未执行。" : "未提交任务。"}`,
            publicErrorMessage(failures[0]!.reason, "attachment"),
            "成功项和失败项可用 /attachments 分别查看；如需忽略失败项，请用 /attachments clear-failed 确认后再提交任务。",
          ]), "warning", this.config.wecom.statusSymbols));
          return;
        }
        if (!envelope.text?.trim()) {
          setStatus("PROCESSED");
          const pending = new Set(this.database.pendingAttachments(envelope.senderId, session.id).map((item) => item.id));
          const available = stored.filter((item) => pending.has(item.id));
          const missed = this.database.attachmentMissedLatestInput(session.id, registrations.map((item) => item.receipt.id));
          await this.safeReply(envelope, sectionStack([renderList(
            `附件接收完成 · 可用 ${new Set(available.map((item) => item.id)).size} 个`,
            [...new Map(stored.map((item) => [item.id, item])).values()].map((item) => {
              const current = this.database.getAttachment(item.id);
              const state = pending.has(item.id) ? "已加入会话附件库" : "已撤销或过期";
              return `${item.originalName} · ${humanBytes(item.sizeBytes)} · ${state}${HARD_LINE_BREAK}附件 ${inlineCode(item.id)}`;
            }),
            "没有可用附件。",
            this.config.wecom.statusSymbols,
          ), missed && available.length ? "这些附件未加入此前提交的任务输入清单；不会自动补进已提交任务。" : null,
          available.length ? `新附件将在本会话下一条 ${inlineCode("/run")} 或 ${inlineCode("/edit")} 自动加入一次，并继续保留在附件库。会话 ${inlineCode(session.id)}` : "未给后续任务留下新的会话附件。"]));
          return;
        }
      }

      if (!this.running) return;
      await this.route(envelope, session, envelope.text ?? "", inputSnapshot?.id);
      if (!this.running) return;
      setStatus("PROCESSED");
    } catch (error) {
      if (!this.running) return;
      setStatus("FAILED");
      throw error;
    } finally {
      // Routing completion is not a task result or a transport acknowledgement.
      this.logger.info({
        event: "wecom.inbound.completed", messageRef, messageType, inboundStatus,
        outcome: inboundStatus === "PROCESSED" ? "succeeded" : inboundStatus === "STOPPED" ? "cancelled"
          : inboundStatus.startsWith("REJECTED_") ? "discarded" : "failed",
        durationMs: Math.round(performance.now() - startedAt),
        ...(inputSnapshot ? { snapshotId: inputSnapshot.id } : {}),
      }, "Inbound routing finished");
      if (this.running && inputSnapshot) this.database.abortAttachmentInput(inputSnapshot.id);
    }
  }

  private async routeInactiveProject(envelope: InboundEnvelope, text: string, inactiveAlias: string): Promise<void> {
    const command = parseCommand(text);
    if (command.type === "help") {
      await this.safeReply(envelope, command.detailed ? HELP_TEXT_FULL : HELP_TEXT);
      return;
    }
    if (command.type === "projects") {
      await this.replyProjects(envelope);
      return;
    }
    if (command.type === "project") {
      const session = this.sessions.switchProject(envelope, command.alias);
      await this.safeReply(envelope, renderNotice(
        "项目已切换",
        compactRows([inlineCode(session.projectAlias), `当前会话　${inlineCode(session.id)}`]),
        "success",
        this.config.wecom.statusSymbols,
      ));
      return;
    }
    if (["archive", "sessions", "resume", "status", "tasks", "artifacts"].includes(command.type)) {
      const session = this.database.listScopedSessions(this.archiveScope(envelope), 1)[0];
      if (session) {
        await this.route(envelope, session, text);
        return;
      }
    }
    await this.safeReply(envelope, renderNotice(
      "当前项目已停用",
      sectionStack([
        `原项目 ${inlineCode(inactiveAlias)} 的历史记录仍保留，但不会自动切换到其他项目。`,
        `请先发送 ${inlineCode("/projects")} 查看可用项目，再用 ${inlineCode("/project <别名>")} 明确选择。`,
      ]),
      "warning",
      this.config.wecom.statusSymbols,
    ));
  }

  private rejectArchiveAttachments(envelope: InboundEnvelope): boolean {
    return envelope.attachments.length > 0 && parseCommand(envelope.text ?? "").type === "archive";
  }

  private archiveScope(envelope: InboundEnvelope): {
    installationId: string; botId: string; senderId: string; channelKey: string;
  } {
    return {
      installationId: this.config.installationId, botId: envelope.botId,
      senderId: envelope.senderId, channelKey: envelope.channelKey,
    };
  }

  private taskInScope(source: InboundEnvelope | InboundCardAction, task: TaskRecord | null): task is TaskRecord {
    if (!task || task.senderId !== source.senderId || source.installationId !== this.config.installationId) return false;
    const owner = this.database.getSession(task.sessionId);
    return !!owner && owner.installationId === source.installationId && owner.botId === source.botId
      && owner.senderId === source.senderId && owner.channelKey === source.channelKey;
  }

  private assertApprovalInScope(envelope: InboundEnvelope, approvalId: string): void {
    const approval = this.database.getApproval(approvalId);
    const task = approval ? this.database.getTask(approval.taskId) : null;
    if (!this.taskInScope(envelope, task)) throw new Error("审批不存在或不属于当前用户与会话通道");
  }

  private async routeArchivingSession(envelope: InboundEnvelope, text: string, id: string): Promise<void> {
    if (envelope.attachments.length > 0) {
      await this.safeReply(envelope, renderNotice("附件未接收", "当前会话正在归档。请先切换或新建会话，再单独发送附件。", "warning", this.config.wecom.statusSymbols));
      return;
    }
    const command = parseCommand(text);
    if (["help", "projects", "project", "new-session", "session", "sessions", "resume", "archive",
      "status", "tasks", "artifacts"].includes(command.type)) {
      const session = this.database.getSession(id);
      if (session) {
        await this.route(envelope, session, text);
        return;
      }
    }
    await this.safeReply(envelope, renderNotice("会话正在归档", "新任务与附件暂不能进入此会话。请用 /sessions 查看状态，或用 /project、/new 切换。", "warning", this.config.wecom.statusSymbols));
  }

  private async replyProjects(envelope: InboundEnvelope): Promise<void> {
    await this.safeReply(envelope, renderList(
      "已启用项目",
      this.projects.list().map((project) => (
        `${inlineCode(project.alias)} · ${project.displayName}${HARD_LINE_BREAK}${project.allowWrite ? "可隔离修改" : "仅只读"}`
      )),
      "没有已启用项目。",
      this.config.wecom.statusSymbols,
    ));
  }

  private async route(envelope: InboundEnvelope, initialSession: SessionRecord, text: string, attachmentSnapshotId?: string): Promise<void> {
    const command = parseCommand(text);
    if (command.type === "submit" && isBareApprovalDecision(text)) {
      const pending = this.database.pendingApprovalForScope(this.archiveScope(envelope));
      if (pending) {
        const answerRequired = pending.requestType === "user-input" || pending.requestType === "mcp-elicitation";
        const guidance = answerRequired
          ? `请使用审批通知中的完整 ${inlineCode("/answer <审批号> <一次性码> <回答>")} 指令。`
          : `请点击审批卡片，或使用审批通知中带一次性码的完整 ${inlineCode("/approve")} / ${inlineCode("/deny")} 指令。`;
        await this.safeReply(envelope, renderNotice(
          "审批尚未确认",
          sectionStack([
            "普通文字“允许/拒绝”不会执行审批，本条消息也没有创建新任务。",
            compactRows([`待确认　${inlineCode(pending.id)}`, `任务　${inlineCode(pending.taskId)}`]),
            guidance,
            !this.config.wecom.proactiveSend
              ? `当前独立消息发送关闭，审批卡片不会发送。若未看到含一次性码的文字通知，可先用 ${inlineCode(`/cancel ${pending.taskId}`)} 停止该任务。`
              : null,
          ]),
          "warning",
          this.config.wecom.statusSymbols,
        ));
        this.database.audit("approval.bare_decision_rejected", envelope.senderId, pending.taskId, {
          approvalId: pending.id,
          requestType: pending.requestType,
        });
        this.logger.info({
          event: "approval.bare_decision_rejected",
          outcome: "discarded",
          taskId: pending.taskId,
          requestType: pending.requestType,
        }, "Bare approval decision rejected without creating a task");
        return;
      }
    }
    switch (command.type) {
      case "help":
        await this.safeReply(envelope, command.detailed ? HELP_TEXT_FULL : HELP_TEXT);
        return;
      case "invalid":
        await this.safeReply(envelope, renderNotice("指令不可用", command.message, "warning", this.config.wecom.statusSymbols));
        return;
      case "projects":
        await this.replyProjects(envelope);
        return;
      case "project": {
        const session = this.sessions.switchProject(envelope, command.alias);
        await this.safeReply(envelope, renderNotice(
          "项目已切换",
          compactRows([inlineCode(session.projectAlias), `当前会话　${inlineCode(session.id)}`]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "new-session": {
        const session = this.sessions.newSession(envelope);
        await this.safeReply(envelope, renderNotice(
          "新会话已创建",
          compactRows([inlineCode(session.id), `项目　${inlineCode(session.projectAlias)}`]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "session": {
        const binding = this.database.currentThreadBinding(initialSession.id);
        const workspace = this.tasks.currentWorkspace(initialSession);
        const attachmentCount = this.database.pendingAttachments(initialSession.senderId, initialSession.id).length;
        const threadHistory = this.database.listThreadBindings(initialSession.id).length;
        await this.safeReply(envelope, sectionStack([
          renderNotice("当前会话", compactRows([
            `会话　${inlineCode(initialSession.id)}`,
            `项目　${inlineCode(initialSession.projectAlias)}`,
            `生命周期　${initialSession.lifecycleState ?? "ACTIVE"}`,
            binding
              ? `上下文　Codex Thread 第 ${binding.generation} 代 · 可持续恢复${threadHistory > 1 ? ` · 历史 ${threadHistory - 1} 代` : ""}`
              : "上下文　尚未建立 Codex Thread",
            workspace
              ? `编辑工作区　${workspace.state} · ${workspace.dirtyState === "CHANGED" ? "有变更" : workspace.dirtyState === "CLEAN" ? "干净" : "待检查"}`
              : "编辑工作区　未创建",
            `附件库　${attachmentCount} 个可用附件`,
          ]), "info", this.config.wecom.statusSymbols),
          "同一企微会话、发送者、项目和 Bridge 会话会持续使用以上上下文；/new 会新建会话，切换项目会进入该项目自己的上下文。",
        ]));
        return;
      }
      case "sessions": {
        const records = this.database.listScopedSessions(this.archiveScope(envelope));
        await this.safeReply(envelope, renderList(
          "最近会话",
          records.slice(0, 5).map((session) => {
              const selection = this.tasks.currentModelSelection(session);
              const inactive = !this.projects.has(session.projectAlias);
              const skillSource = session.selectedSkillPluginId ? ` · ${session.selectedSkillPluginId}` : "";
              const binding = this.database.currentThreadBinding(session.id);
              const archivedBinding = !binding && session.lifecycleState === "ARCHIVED"
                ? this.database.listThreadBindings(session.id, 1)[0] : undefined;
              const threadLabel = binding ? `Thread 第 ${binding.generation} 代`
                : archivedBinding ? `历史 Thread 第 ${archivedBinding.generation} 代` : "未建立";
              const workspace = this.database.activeWorkspace(session.id);
              const unavailable = inactive || session.lifecycleState !== "ACTIVE";
              return `${inlineCode(session.projectAlias)} / ${session.sessionAlias}${inactive ? " · 项目已停用" : ""} · ${session.lifecycleState ?? "ACTIVE"} · ${compactDateTime(session.updatedAt)}${HARD_LINE_BREAK}${modelDisplayName(selection.model)} · 推理 ${effortDisplayName(selection.reasoningEffort)}${session.selectedSkill ? ` · $${session.selectedSkill}${skillSource}` : ""}${HARD_LINE_BREAK}上下文 ${threadLabel} · 工作区 ${workspace ? workspace.state : "无"}${HARD_LINE_BREAK}${unavailable ? "仅保留历史，不可恢复" : `恢复 ${inlineCode(`/resume ${session.id}`)}`}`;
            }),
          "还没有会话记录。",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "resume": {
        const session = this.sessions.resume(envelope, command.sessionId);
        await this.safeReply(envelope, renderNotice(
          "会话已恢复",
          compactRows([inlineCode(session.id), `项目　${inlineCode(session.projectAlias)}`]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "archive": {
        if (!this.sessionArchive) throw new Error("会话归档服务尚未启用。");
        if (!command.token) {
          const preview = this.sessionArchive.preview(envelope, command.sessionId);
          const lines = [
            `会话　${inlineCode(preview.session.id)}`,
            `项目　${inlineCode(preview.session.projectAlias)}`,
            "归档保留任务、Thread、工作区、附件及成果历史；不会删除文件。",
            preview.failedDeliveries > 0 ? `有 ${preview.failedDeliveries} 项确定失败的交付，归档后仍需手动核对。` : null,
            preview.blockers.length > 0 ? `阻断：${preview.blockers.join("、")}。处理后重新预览。` : null,
            preview.token ? `确认：${inlineCode(`/archive ${preview.session.id} ${preview.token}`)}（2 分钟内有效）` : null,
          ];
          await this.safeReply(envelope, renderNotice("会话归档预览", sectionStack(lines), preview.blockers.length ? "warning" : "info", this.config.wecom.statusSymbols));
          return;
        }
        const result = await this.sessionArchive.confirm(envelope, command.sessionId, command.token);
        await this.safeReply(envelope, renderNotice(
          result.state === "ARCHIVED" ? "会话已归档" : "会话归档待核对",
          result.state === "ARCHIVED"
            ? `会话 ${inlineCode(result.sessionId)} 已停止接收新工作，历史资源仍保留；可用 /sessions 查看。`
            : `会话 ${inlineCode(result.sessionId)} 已持久阻断新工作。订阅或完成步骤尚未确认（${result.errorKind ?? "待复核"}）；操作号 ${inlineCode(result.operationId)}。重启会重试，必要时由本机维护处理。`,
          result.state === "ARCHIVED" ? "success" : "warning",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "status": {
        const task = command.taskId ? this.database.getTask(command.taskId)
          : this.database.currentScopedTask(this.archiveScope(envelope));
        if (!this.taskInScope(envelope, task)) throw new Error("任务不存在或不属于当前用户与会话通道");
        const artifactNames = this.database.listArtifacts(task.id).map((artifact) => path.basename(artifact.safePath));
        const taskSession = this.database.getSession(task.sessionId) ?? initialSession;
        const card = this.config.wecom.statusCards ? this.interactions.taskStatus(task, taskSession) : undefined;
        const scheduling = taskSchedulingSummary(task.status, this.database.taskSchedulingContext(task.id));
        await this.safeReply(
          envelope,
          sectionStack([
            renderTaskSnapshot(task, { symbols: this.config.wecom.statusSymbols, scheduling }),
            renderArtifactSummary(artifactNames),
          ]),
          card,
          "task-status",
        );
        return;
      }
      case "tasks": {
        const tasks = this.database.listScopedTasks(this.archiveScope(envelope), 5);
        await this.safeReply(envelope, renderList(
          "最近任务",
          tasks.map((task) => `${taskDisplayTitle(task.prompt)} · ${taskStatusLabel(task.status)}${HARD_LINE_BREAK}${task.projectAlias} · ${compactDateTime(task.createdAt)} · ${deliveryStatusLabel(task.deliveryStatus)}${HARD_LINE_BREAK}查看 ${inlineCode(`/status ${task.id}`)}`),
          "还没有任务记录。",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "input": {
        await this.routeInputCommand(envelope, initialSession, command);
        return;
      }
      case "cancel": {
        const target = command.taskId ? this.database.getTask(command.taskId)
          : this.database.currentScopedTask(this.archiveScope(envelope));
        if (!this.taskInScope(envelope, target)) throw new Error("任务不存在或不属于当前用户与会话通道");
        const task = await this.tasks.cancel(envelope.senderId, target.id);
        const stopped = task.status === "CANCELLED";
        const summary = this.database.runtimeSummary();
        await this.safeReply(envelope, renderNotice(
          stopped ? "任务已停止" : "正在停止任务",
          compactRows([
            task.phase,
            `状态　${taskStatusLabel(task.status)}`,
            `任务　${inlineCode(task.id)}`,
            `调度　活动 ${summary.activeTasks} · 排队 ${summary.queuedTasks}`,
            task.status === "CANCEL_REQUESTED" ? "该任务完成停止前仍计入活动数，稍后可查询最终状态。" : null,
          ]),
          stopped ? "neutral" : "warning",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "skills": {
        const skills = await this.tasks.listSkills(initialSession);
        const names = new Map<string, number>();
        for (const skill of skills) names.set(skill.name, (names.get(skill.name) ?? 0) + 1);
        const skillList = renderList(
          "Codex 当前可用技能",
          skills.slice(0, 8).map((skill) => {
            const source = skill.pluginId
              ? (names.get(skill.name) ?? 0) > 1 ? `插件 ${inlineCode(skill.pluginId)}` : "插件"
              : "独立";
            const description = compactCatalogDescription([
              skill.interface?.shortDescription,
              skill.shortDescription,
              skill.description,
            ]);
            return `${inlineCode(`$${skill.name}`)} · ${source}${HARD_LINE_BREAK}${description}`;
          }),
          "当前项目没有可用技能，或相关本地扩展已被显式关闭。",
          this.config.wecom.statusSymbols,
        );
        await this.safeReply(envelope, sectionStack([
          `**当前技能**　${initialSession.selectedSkill ? `${inlineCode(`$${initialSession.selectedSkill}`)}${initialSession.selectedSkillPluginId ? ` · ${inlineCode(initialSession.selectedSkillPluginId)}` : ""}` : "无"}`,
          skillList,
        ]));
        return;
      }
      case "tools": {
        const project = this.projects.get(initialSession.projectAlias);
        const managedServers = Object.values(project.mcpServers);
        const taskApprovalServers = managedServers.filter((server) => server.enabled && server.approvalMode === "task").length;
        const taskApprovalTools = managedServers.flatMap((server) => Object.values(server.tools)).filter((tool) => tool.enabled && tool.approvalMode === "task").length;
        const enabledPlugins = Object.values(project.plugins).filter((plugin) => plugin.enabled).length;
        await this.safeReply(envelope, sectionStack([
          renderNotice("当前运行边界", `项目 ${inlineCode(project.alias)}`, "info", this.config.wecom.statusSymbols),
          compactRows([
            `项目　可读取 · ${project.allowWrite ? "可用 /edit 隔离修改" : "不可写入"}`,
            `网络　Codex 原生联网能力跟随本机 Codex · 命令进程${this.config.codex.networkAccess && project.networkAccess ? "可申请联网" : "不联网"}`,
            `本地扩展　当前 Skill ${initialSession.selectedSkill ? `$${initialSession.selectedSkill}` : "无"} · MCP 覆盖 ${managedServers.length} 项 · 插件显式开启 ${enabledPlugins}`,
            `额外确认　Server ${taskApprovalServers} 项 · 工具覆盖 ${taskApprovalTools} 项`,
            "Codex 官方、系统与未覆盖能力继承本机配置。",
            "运行　单智能体 · 单任务",
          ]),
        ]));
        return;
      }
      case "models": {
        const models = await this.tasks.listModels();
        const current = this.tasks.currentModelSelection(initialSession);
        const visibleModels = models.filter((model) => !model.hidden);
        const preferredModels = command.detailed
          ? visibleModels
          : [
              ...visibleModels.filter((model) => model.model === current.model),
              ...visibleModels.filter((model) => model.model !== current.model && model.isDefault),
              ...visibleModels.filter((model) => model.model !== current.model && !model.isDefault),
            ].slice(0, 3);
        const modelList = renderList(
          command.detailed ? "全部可用模型" : "常用模型",
          preferredModels.map((model) => {
            const efforts = model.supportedReasoningEfforts.map((option) => option.reasoningEffort).join("/");
            const friendly = modelDisplayName(model.model);
            const label = friendly === model.model ? inlineCode(model.model) : `${friendly} · ${inlineCode(model.model)}`;
            return `${label}${model.isDefault ? " · 默认" : ""}${HARD_LINE_BREAK}推理 ${efforts || "无可选档"} · 默认 ${model.defaultReasoningEffort}`;
          }),
          "没有可用模型。",
          this.config.wecom.statusSymbols,
        );
        const content = sectionStack([
          `**当前设置**  \n模型　${modelDisplayName(current.model)}  \n推理　${effortDisplayName(current.reasoningEffort)}`,
          modelList,
          !command.detailed && visibleModels.length > preferredModels.length ? `完整清单　${inlineCode("/models all")}` : null,
          `切换　${inlineCode("/model <模型>")}　${inlineCode("/effort <档位>")}${HARD_LINE_BREAK}${inlineCode("inherit")} 表示继承本机默认。`,
        ]);
        await this.safeReply(
          envelope,
          content,
          this.interactions.modelSettings(initialSession, current.model ?? "继承 Codex", models) ?? undefined,
          "settings-summary",
        );
        return;
      }
      case "model": {
        const current = this.tasks.currentModelSelection(initialSession);
        if (!command.name) {
          await this.safeReply(envelope, sectionStack([
            `**当前模型**　${inlineCode(current.model ?? "继承 Codex")}`,
            compactRows([
              `会话覆盖　${initialSession.selectedModel ? inlineCode(initialSession.selectedModel) : "无"}`,
              `切换方式　${inlineCode("/model <模型|inherit>")}`,
            ]),
          ]));
          return;
        }
        const inherit = ["inherit", "default", "默认", "继承"].includes(command.name.toLowerCase());
        const configured = await this.tasks.configureModel(initialSession, inherit ? null : command.name);
        const effective = this.tasks.currentModelSelection(configured.session);
        await this.safeReply(envelope, renderNotice(
          "模型设置已更新",
          compactRows([
            `模型已切换为　${inlineCode(effective.model ?? "继承 Codex")}`,
            `推理强度　${inlineCode(effective.reasoningEffort ?? "继承默认")}`,
            configured.effortAdjusted ? "原推理档位不兼容，已调整为新模型的默认档。" : null,
            "从下一项任务开始生效。",
          ]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "effort": {
        if (!command.name) {
          const models = await this.tasks.listModels();
          const current = this.tasks.currentModelSelection(initialSession);
          const model = models.find((item) => item.model === current.model || item.id === current.model) ?? models.find((item) => item.isDefault);
          const efforts = model?.supportedReasoningEfforts.map((item) => item.reasoningEffort) ?? [];
          await this.safeReply(
            envelope,
            sectionStack([
              `**当前推理强度**　${inlineCode(current.reasoningEffort ?? "继承默认")}`,
              compactRows([
                `当前模型　${inlineCode(current.model ?? "继承 Codex")}`,
                `切换方式　${inlineCode("/effort <档位|inherit>")}`,
              ]),
            ]),
            this.interactions.effortSettings(initialSession, current.reasoningEffort ?? "继承模型默认", efforts) ?? undefined,
            "settings-summary",
          );
          return;
        }
        const inherit = ["inherit", "default", "默认", "继承"].includes(command.name);
        const configured = await this.tasks.configureReasoningEffort(initialSession, inherit ? null : command.name);
        const effective = this.tasks.currentModelSelection(configured.session);
        await this.safeReply(envelope, renderNotice(
          "推理设置已更新",
          compactRows([
            `推理强度已切换为　${inlineCode(effective.reasoningEffort ?? "继承默认")}`,
            `当前模型　${inlineCode(effective.model ?? "继承 Codex")}`,
            "从下一项任务开始生效。",
          ]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "use-skill": {
        if (["none", "off", "关闭", "无"].includes(command.name.toLowerCase())) {
          this.database.setSessionSkill(initialSession.id, null);
          await this.safeReply(envelope, renderNotice("已取消指定技能", "下一任务由 Codex 自动选择合适的可用技能。", "success", this.config.wecom.statusSymbols));
          return;
        }
        const skills = await this.tasks.listSkills(initialSession);
        const separator = command.name.indexOf("::");
        const requestedPlugin = separator > 0 ? command.name.slice(0, separator) : null;
        const requestedName = separator > 0 ? command.name.slice(separator + 2) : command.name.replace(/^\$/u, "");
        const matches = skills.filter((skill) => (
          skill.name === requestedName && (requestedPlugin === null || skill.pluginId === requestedPlugin)
        ));
        if (matches.length === 0) throw new Error(`技能 ${command.name} 当前不可用，或已被项目关闭`);
        if (matches.length > 1) {
          throw new Error(`技能名存在多个来源，请使用 /use-skill <pluginId>::${requestedName} 精确选择`);
        }
        const selected = matches[0]!;
        this.database.setSessionSkill(initialSession.id, selected.name, selected.pluginId);
        await this.safeReply(envelope, renderNotice(
          "技能已选择",
          compactRows([inlineCode(`$${selected.name}`), selected.pluginId ? `来源　${inlineCode(selected.pluginId)}` : "来源　独立 Skill", "从下一项任务开始生效。"]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "attachments": {
        const page = this.attachments.list(initialSession, command.page);
        const card = !command.textOnly && this.config.wecom.taskCards && this.config.wecom.controlCards
          ? this.interactions.attachmentManagement(initialSession, attachmentListView(page)) : undefined;
        await this.safeReply(envelope, attachmentListText(page), card, "attachment-management");
        return;
      }
      case "use-attachment": {
        const selected = this.attachments.useForNextTask(initialSession, command.attachmentId);
        await this.safeReply(envelope, renderNotice(
          "附件已加入下一任务",
          compactRows([
            inlineCode(selected.originalName),
            `附件　${inlineCode(selected.id)}`,
            "只影响下一条 /run 或 /edit；使用后仍保留在当前会话附件库。",
          ]),
          "success",
          this.config.wecom.statusSymbols,
        ));
        return;
      }
      case "clear-attachments": {
        if (command.token) {
          const result = await this.attachments.confirmClear(initialSession, command.token);
          await this.safeReply(envelope, renderNotice("附件清理结果", sectionStack([
            `已撤销 ${result.receipts} 条接收登记，移除 ${result.files - result.removalFailures} 个暂存文件。`,
            result.removalFailures ? `${result.removalFailures} 个本地文件暂未删除，已退出任务输入，等待保留期清理。` : null,
            "活动任务正在使用、历史成果和预览后新增的附件均保留。",
          ]), result.removalFailures ? "warning" : "success", this.config.wecom.statusSymbols));
        } else {
          const preview = this.attachments.previewClear(initialSession, command.failedOnly);
          await this.safeReply(envelope, preview.names.length ? sectionStack([
            renderList(command.failedOnly ? "确认忽略失败/过期附件" : "确认清理会话附件", preview.names, "", this.config.wecom.statusSymbols),
            `尚未删除。仅处理上列 ${preview.names.length} 条，活动任务引用会被保留。${preview.remaining ? `另 ${preview.remaining} 条未纳入，可再次预览清理。` : ""}2 分钟内发送：${HARD_LINE_BREAK}${inlineCode(`/attachments clear ${preview.token}`)}`,
          ]) : renderNotice("无需清理", "当前会话附件库没有符合条件的项目。", "neutral", this.config.wecom.statusSymbols));
        }
        return;
      }
      case "worktrees": {
        const workspace = this.tasks.currentWorkspace(initialSession);
        const legacy = this.tasks.listWorktrees(envelope.senderId);
        await this.safeReply(envelope, sectionStack([
          workspace ? sectionStack([
            renderNotice("当前会话编辑工作区", compactRows([
            `状态　${workspace.state}`,
            `内容　${workspace.dirtyState === "CHANGED" ? "有变更" : workspace.dirtyState === "CLEAN" ? "干净" : "待人工检查"}`,
            `项目　${inlineCode(workspace.projectAlias)}`,
            `工作区　${inlineCode(workspace.id)}`,
            workspace.lastTaskId ? `最近任务　${inlineCode(workspace.lastTaskId)}` : null,
            `建立时间　${compactDateTime(workspace.createdAt)}`,
            ]), workspace.state === "NEEDS_REVIEW" ? "warning" : "info", this.config.wecom.statusSymbols),
            workspace.state === "ACTIVE" || workspace.state === "REVIEWABLE"
              ? `预览清理　${inlineCode("/cleanup-worktrees")}（二次确认；不会清理 Codex 上下文）`
              : "该工作区已停止自动复用，请在本机人工检查后处理。",
          ]) : renderNotice("当前会话没有编辑工作区", "下一条 /edit 会创建一个会话级隔离工作区，并供后续任务持续复用。", "neutral", this.config.wecom.statusSymbols),
          legacy.length ? renderList(
            "升级前遗留工作树",
            legacy.map((task) => `${inlineCode(task.id)}　${taskStatusLabel(task.status)}　${inlineCode(task.projectAlias)}`),
            "",
            this.config.wecom.statusSymbols,
          ) : null,
          legacy.length
            ? `安全清理遗留项　${inlineCode("/cleanup-worktrees legacy")}（二次确认；逐项核验内容）`
            : null,
        ]));
        return;
      }
      case "cleanup-worktrees": {
        if (command.legacy) {
          if (command.token) {
            const result = await this.tasks.confirmLegacyWorktreeCleanup(initialSession, command.token);
            await this.safeReply(envelope, renderNotice(
              "遗留工作树清理结果",
              compactRows([
                `检查 ${result.examined}　·　删除 ${result.removed}　·　核销 ${result.reconciled}`,
                ...result.skipped.map((item) => `保留 ${item.taskId}：${item.reason}`),
                "未通过 Git 内容核验的项目会继续保留，不会强制丢弃改动。",
              ]),
              result.skipped.length ? "warning" : "success",
              this.config.wecom.statusSymbols,
            ));
          } else {
            const preview = this.tasks.previewLegacyWorktreeCleanup(initialSession);
            await this.safeReply(envelope, renderNotice(
              "确认清理升级前遗留工作树？",
              compactRows([
                ...preview.tasks.map((task) => `${inlineCode(task.id)}　${taskStatusLabel(task.status)}　${inlineCode(task.projectAlias)}`),
                preview.remaining ? `另有 ${preview.remaining} 项将在下一批处理。` : null,
                "确认后仍会逐项核验 Git 归属、HEAD 和已交付补丁；不一致项目会保留。",
                `2 分钟内确认　${inlineCode(`/cleanup-worktrees legacy ${preview.token}`)}`,
              ]),
              "warning",
              this.config.wecom.statusSymbols,
            ));
          }
          return;
        }
        if (command.token) {
          const result = await this.tasks.confirmWorkspaceCleanup(initialSession, command.token);
          await this.safeReply(envelope, renderNotice(
            "会话工作区清理结果",
            compactRows([
              `检查 ${result.examined}　·　删除 ${result.removed}　·　核销 ${result.reconciled}`,
              ...result.skipped.map((item) => `保留 ${item.workspaceId}：${item.reason}`),
              "Codex Thread 与会话附件库均未清理；下一条 /edit 会创建新工作区。",
            ]),
            result.skipped.length ? "warning" : "success",
            this.config.wecom.statusSymbols,
          ));
        } else {
          const preview = await this.tasks.previewWorkspaceCleanup(initialSession);
          await this.safeReply(envelope, renderNotice(
            "确认清理会话编辑工作区？",
            compactRows([
              `工作区　${inlineCode(preview.workspace.id)}`,
              `内容　${preview.workspace.dirtyState === "CHANGED" ? "有变更，最新补丁已确认交付" : "干净"}`,
              "清理后文件不可继续编辑；Codex Thread、聊天上下文和附件库保持不变。",
              `2 分钟内确认　${inlineCode(`/cleanup-worktrees ${preview.token}`)}`,
            ]),
            "warning",
            this.config.wecom.statusSymbols,
          ));
        }
        return;
      }
      case "artifacts": {
        const { task, artifacts } = this.ownedArtifacts(envelope, command.taskId);
        if (artifacts.length === 0) {
          await this.safeReply(envelope, renderNotice("没有可用成果", "该任务没有可重新获取的本地产物。", "neutral", this.config.wecom.statusSymbols));
          return;
        }
        await this.resendArtifacts(envelope, task, artifacts);
        return;
      }
      case "approve": {
        this.assertApprovalInScope(envelope, command.approvalId);
        const result = await this.tasks.approve(envelope.senderId, command.approvalId, command.code, true);
        await this.safeReply(envelope, result.message);
        return;
      }
      case "deny": {
        this.assertApprovalInScope(envelope, command.approvalId);
        const result = await this.tasks.approve(envelope.senderId, command.approvalId, command.code, false);
        await this.safeReply(envelope, result.message);
        return;
      }
      case "answer": {
        this.assertApprovalInScope(envelope, command.approvalId);
        const result = await this.tasks.answer(envelope.senderId, command.approvalId, command.code, command.answer);
        await this.safeReply(envelope, result.message);
        return;
      }
      case "retry": {
        const original = this.database.getTask(command.taskId);
        if (!this.taskInScope(envelope, original)) throw new Error("任务不存在或不属于当前用户与会话通道");
        const channel = this.wecom.createReplyChannel(envelope, "codex-task");
        await this.tasks.retryPreflight(initialSession, command.taskId, command.freshConversation, channel);
        return;
      }
      case "submit": {
        const project = this.projects.get(initialSession.projectAlias);
        if (command.mode === "edit" && !project.allowWrite) throw new Error(`项目 ${project.alias} 未允许写入；/run 仍可正常使用`);
        const messageSnapshot = resolveTaskMessageSnapshot(
          this.config,
          this.database.getMessageCapability(COMBINED_STREAM_CARD_CAPABILITY),
          Date.now(),
          this.wecom.declaredCapabilities(),
        );
        const channel = this.wecom.createReplyChannel(envelope, "codex-task", {
          taskMessageRoute: messageSnapshot.route,
          byteBudget: messageSnapshot.profile?.stream.contentBudgetBytes,
        });
        const task = await this.tasks.submit(initialSession, command.prompt, command.mode, channel, attachmentSnapshotId, messageSnapshot);
        this.logger.info({
          event: "wecom.inbound.task_linked", outcome: "succeeded", taskId: task.id,
          messageRef: diagnosticRef("message", envelope.messageId, this.config.installationId),
          ...(attachmentSnapshotId ? { snapshotId: attachmentSnapshotId } : {}),
        }, "Inbound message linked to submitted task");
        return;
      }
    }
  }

  private async handleInteraction(action: InboundCardAction): Promise<void> {
    if (!this.running) return;
    const replyState: InteractionReplyState = { responseUrlClaimed: false };
    const uniqueKey = [this.config.installationId, action.botId, "card", action.eventId].join("|");
    if (!this.database.claimInbound(uniqueKey, action.senderId, action.eventId, "card-action")) return;
    if (action.installationId !== this.config.installationId || action.botId !== this.expectedBotId) {
      this.database.setInboundStatus(uniqueKey, "REJECTED_BOT");
      return;
    }
    if (!this.config.wecom.allowedUserIds.includes(action.senderId)) {
      this.database.setInboundStatus(uniqueKey, "REJECTED_USER");
      return;
    }
    if (action.chatType !== "single") {
      this.database.setInboundStatus(uniqueKey, "REJECTED_CHAT");
      return;
    }

    const bound = this.database.getCardInstance(action.cardInstanceId);
    let attachmentSession: SessionRecord | undefined;
    if (bound?.kind === "attachment-management") {
      const known = this.database.getCardAction(bound.id, action.actionKey);
      const session = bound.sessionId ? this.database.getSession(bound.sessionId) : null;
      const preference = this.database.getChannelPreference({
        installationId: action.installationId,
        botId: action.botId,
        senderId: action.senderId,
        channelKey: action.channelKey,
      }) ?? { projectAlias: this.projects.defaultAlias, sessionAlias: "default" };
      if (!known || !session || session.installationId !== action.installationId || bound.senderId !== action.senderId
        || bound.botId !== action.botId || bound.channelKey !== action.channelKey || session.senderId !== action.senderId
        || session.botId !== action.botId || session.channelKey !== action.channelKey) {
        this.database.setInboundStatus(uniqueKey, "REJECTED_SCOPE");
        return;
      }
      if (this.attachmentCardsBusy.has(bound.id)) {
        this.database.setInboundStatus(uniqueKey, "REJECTED_BUSY");
        return; // Do not consume a fresh key or overwrite an in-flight view.
      }
      if (this.database.hasPreferenceRollbackConflict(action.senderId)
        || !this.config.wecom.taskCards || !this.config.wecom.controlCards || !this.projects.has(session.projectAlias)
        || preference.projectAlias !== session.projectAlias || preference.sessionAlias !== session.sessionAlias) {
        this.database.setInboundStatus(uniqueKey, "REJECTED_SESSION");
        await this.safeUpdateCard(action, renderActionReceiptCard({
          cardId: bound.id, title: "附件卡片不可用", status: "未执行",
          description: "当前会话或卡片配置已变化，未操作附件。请发送 /attachments 重新查看。", tone: "warning",
        }), replyState);
        return;
      }
      attachmentSession = session;
    }
    const claim = this.interactions.claim(action);
    if (!claim.ok) {
      if (claim.reason === "CONSUMED") {
        const snapshot = this.interactions.recoverStatusSnapshot(action);
        if (snapshot) {
          const delivered = await this.safeUpdateCard(action, snapshot, replyState);
          this.database.setInboundStatus(uniqueKey, delivered ? "PROCESSED" : "RECEIPT_FAILED");
          this.database.audit("card_action.status_recovered", action.senderId, claim.instance?.taskId ?? null, { delivered });
          return;
        }
      }
      this.database.setInboundStatus(uniqueKey, `REJECTED_${claim.reason}`);
      this.database.audit("card_action.rejected", action.senderId, claim.instance?.taskId ?? null, { cardInstanceId: action.cardInstanceId, reason: claim.reason });
      if (claim.instance && claim.reason !== "FORBIDDEN" && claim.instance.status !== "ACTIVE") {
        await this.safeUpdateCard(action, renderActionReceiptCard({
          cardId: action.cardInstanceId,
          taskId: claim.instance.taskId,
          title: "操作不可用",
          status: claim.reason === "EXPIRED" ? "已过期" : "已处理",
          description: claim.reason === "EXPIRED" ? "请发送对应文字指令或重新查询以获取新卡片。" : "这张卡片已经处理，未重复执行操作。",
          tone: "warning",
          symbols: this.config.wecom.statusSymbols,
        }), replyState);
      }
      return;
    }

    const { instance, action: registered } = claim;
    let receiptDelivered = false;
    let attachmentClearApplied = false;
    if (attachmentSession) this.attachmentCardsBusy.add(instance.id);
    try {
      switch (registered.kind) {
        case "attachment-list":
        case "attachment-clear-preview":
        case "attachment-clear-confirm": {
          if (!attachmentSession || instance.kind !== "attachment-management") throw new Error("附件卡片没有绑定当前会话");
          const target = registered.targetId ?? "";
          let view: AttachmentCardView;
          if (registered.kind === "attachment-list") {
            if (/^cancel:[a-f0-9]{64}$/u.test(target)) {
              this.database.cancelAttachmentClear(target.slice(7), action.senderId, attachmentSession.id);
            } else if (!/^[1-9]\d{0,5}$/u.test(target)) throw new Error("附件页码无效");
            view = attachmentListView(this.attachments.list(attachmentSession, target.startsWith("cancel:") ? 1 : Number(target)));
          } else if (registered.kind === "attachment-clear-preview") {
            if (target === "menu") view = attachmentClearMenu(this.attachments.list(attachmentSession));
            else {
              if (target !== "all" && target !== "failed") throw new Error("清理范围无效");
              view = attachmentClearPreviewView(this.attachments.previewClear(attachmentSession, target === "failed", 3));
            }
          } else {
            if (!/^[a-f0-9]{64}$/u.test(target)) throw new Error("清理确认无效");
            const result = await this.attachments.confirmClearHash(attachmentSession, target);
            attachmentClearApplied = true;
            view = attachmentClearResultView(result);
          }
          receiptDelivered = await this.safeUpdateCard(action, this.interactions.attachmentManagement(attachmentSession, view, instance), replyState);
          break;
        }
        case "status": {
          const task = registered.targetId ? this.database.getTask(registered.targetId) : null;
          if (!this.taskInScope(action, task) || task.id !== instance.taskId) throw new Error("任务不存在或不属于当前卡片");
          receiptDelivered = await this.safeUpdateCard(action, this.interactions.refreshTaskStatus(task, instance), replyState);
          break;
        }
        case "artifacts": {
          if (instance.kind !== "task-control" || !registered.targetId || registered.targetId !== instance.taskId) {
            throw new Error("成果目标与卡片任务不匹配");
          }
          const { task, artifacts } = this.ownedArtifacts(action, registered.targetId);
          if (task.sessionId !== instance.sessionId) throw new Error("成果任务与卡片会话不匹配");
          const busy = this.artifactDeliveries.has(task.id) || this.database.hasRetryableArtifactDelivery(task.id) || this.database.hasSendingDelivery(task.id);
          const send = artifacts.length > 0 && this.config.wecom.proactiveSend && !busy;
          // Reserve before the first await, including the receipt ACK. A fresh
          // card or /artifacts request must not overlap this file batch.
          if (send) this.artifactDeliveries.add(task.id);
          try {
            const snapshot = this.interactions.refreshTaskStatus(task, instance, send || busy);
            const receipt = {
              ...snapshot,
              title: busy ? "成果正在发送" : !artifacts.length ? "成果尚未生成" : send ? "成果请求已接收" : "成果获取方式",
              tone: "info" as const,
              description: busy ? `已有发送请求正在处理或等待补发，请刷新状态核对；未重复发送。`
                : !artifacts.length ? `该任务暂无可获取的成果；请稍后刷新状态。`
                : send ? `已接收 ${artifacts.length} 个文件的获取请求。文件将独立发送，请刷新状态核对交付结果。`
                : `已有 ${artifacts.length} 个成果文件。未开启主动发送，请发送 /artifacts ${task.id} 获取。`,
            };
            // Callback is only used for the native card update. Never turn
            // this event into a fabricated message envelope or media reply.
            receiptDelivered = await this.safeUpdateCard(action, receipt, replyState);
            if (!receiptDelivered) {
              this.interactions.complete(registered.id, false, "Artifact receipt not acknowledged; no files sent");
              this.database.setInboundStatus(uniqueKey, "RECEIPT_FAILED");
              this.database.audit("card_action.artifacts_not_sent", action.senderId, task.id, { receiptDelivered: false });
              return;
            }
            if (send) await this.sendArtifactFiles(task, artifacts);
          } finally {
            if (send) this.artifactDeliveries.delete(task.id);
          }
          break;
        }
        case "cancel": {
          if (!registered.targetId || registered.targetId !== instance.taskId) throw new Error("停止目标与卡片任务不匹配");
          const receipt = renderActionReceiptCard({
            cardId: instance.id,
            taskId: registered.targetId,
            title: "停止请求已接收",
            status: "正在处理",
            description: "正在通知任务停止；可稍后发送 /status 查询最终状态。",
            tone: "warning",
            symbols: this.config.wecom.statusSymbols,
          });
          receiptDelivered = await this.safeUpdateCard(action, receipt, replyState, false);
          await this.tasks.cancel(action.senderId, registered.targetId);
          if (!receiptDelivered) receiptDelivered = await this.safeUpdateCard(action, receipt, replyState);
          break;
        }
        case "approve":
        case "deny": {
          if (!registered.targetId || registered.taskId !== instance.taskId) throw new Error("审批目标与卡片任务不匹配");
          const allow = registered.kind === "approve";
          const result = await this.tasks.approveFromCard(action.senderId, registered.targetId, allow, async () => {
            const task = instance.taskId ? this.database.getTask(instance.taskId) : null;
            const snapshot = task ? this.interactions.refreshTaskStatus(task, instance, true) : null;
            const receipt = renderActionReceiptCard({
              cardId: instance.id, taskId: instance.taskId,
              title: "决定已记录", status: allow ? "允许本次" : "拒绝本次",
              description: "决定已保存，不会重复应用。执行结果请点击查看任务；本卡片不是执行成功回执。",
              tone: "info", symbols: this.config.wecom.statusSymbols,
            });
            receiptDelivered = await this.safeUpdateCard(action, { ...receipt, ...(snapshot?.actions ? { actions: snapshot.actions } : {}) }, replyState);
          });
          if (!result.ok && !result.decisionRecorded) throw new Error(result.message);
          if (!result.ok) {
            this.interactions.complete(registered.id, false, result.message);
            this.database.setInboundStatus(uniqueKey, "APPLICATION_UNCONFIRMED");
            return;
          }
          break;
        }
        case "set-model":
        case "set-effort": {
          if (!instance.sessionId) throw new Error("设置卡片没有绑定会话");
          const session = this.database.getSession(instance.sessionId);
          if (!session || session.senderId !== action.senderId || session.botId !== action.botId || session.channelKey !== action.channelKey) {
            throw new Error("设置卡片不属于当前会话");
          }
          if (session.updatedAt !== instance.expectedSessionUpdatedAt) throw new Error("会话设置已经变化，请重新打开设置卡片");
          const target = InteractionService.decodeSettingTarget(registered.targetId, registered.kind, action.selectedItems);
          const receipt = renderActionReceiptCard({
            cardId: instance.id,
            title: "设置请求已接收",
            status: target ?? "继承默认",
            description: "正在校验并保存设置；只影响下一项任务。",
            tone: "info",
            symbols: this.config.wecom.statusSymbols,
          });
          receiptDelivered = await this.safeUpdateCard(action, receipt, replyState, false);
          if (registered.kind === "set-model") await this.tasks.configureModel(session, target);
          else await this.tasks.configureReasoningEffort(session, target);
          if (!receiptDelivered) receiptDelivered = await this.safeUpdateCard(action, receipt, replyState);
          break;
        }
      }
      this.interactions.complete(registered.id, true);
      this.database.setInboundStatus(uniqueKey, "PROCESSED");
      this.database.audit("card_action.completed", action.senderId, registered.taskId, {
        cardInstanceId: instance.id,
        kind: registered.kind,
        receiptDelivered,
      });
    } catch (error) {
      const detail = safeError(error);
      this.interactions.complete(registered.id, false, detail);
      this.database.setInboundStatus(uniqueKey, "FAILED");
      const failureDelivered = await this.safeUpdateCard(action, renderActionReceiptCard({
        cardId: instance.id,
        taskId: instance.taskId,
        title: attachmentClearApplied ? "清理已处理，回执异常" : "操作未执行",
        status: attachmentClearApplied ? "请核对" : "失败",
        description: attachmentClearApplied ? "清理决定已经应用，请发送 /attachments 核对；不要重复确认。"
          : attachmentSession ? `${publicErrorMessage(error, "interaction")} 请发送 /attachments 重新查看。` : publicErrorMessage(error, "interaction"),
        tone: "danger",
        symbols: this.config.wecom.statusSymbols,
      }), replyState);
      receiptDelivered ||= failureDelivered;
      this.database.audit("card_action.failed", action.senderId, registered.taskId, {
        cardInstanceId: instance.id,
        kind: registered.kind,
        receiptDelivered,
        error: detail,
      });
    } finally {
      if (attachmentSession) this.attachmentCardsBusy.delete(instance.id);
    }
  }

  private async safeUpdateCard(
    action: InboundCardAction,
    card: Parameters<ChannelRuntimePort["updateCard"]>[1],
    replyState: InteractionReplyState,
    allowResponseFallback = true,
  ): Promise<boolean> {
    const bound = this.database.getCardInstance(action.cardInstanceId);
    const intent = { intentId: `callback:${action.eventId}:${action.cardInstanceId}`, taskId: bound?.taskId ?? null, artifactId: null };
    try {
      await trackedSend(this.database, { ...intent, channelKind: "native-card-update" }, async () => {
        if (action.replyCapability && !this.wecom.subscribeLegacyFixture) {
          requireAccepted(await this.wecom.send({ kind: "interaction-update", target: this.replyTarget(action),
            tracking: { kind: "durable", ...intent }, card }));
        } else {
          await this.wecom.updateCard(action, card); // Existing local fixtures have no opaque callback capability.
        }
      });
      return true;
    } catch (error) {
      const failureKind = deliveryFailureKind(error) ?? "uncertain";
      this.logger.warn({ error: diagnosticError(error), failureKind,
        eventRef: diagnosticRef("card-event", action.eventId, this.config.installationId) },
      "Could not update WeCom card within callback context");
      const expiresAt = action.replyCapability ? new Date(action.replyCapability.expiresAt).getTime() : Number.NaN;
      if (
        failureKind !== "uncertain"
        && allowResponseFallback
        && !replyState.responseUrlClaimed
        && action.replyCapability?.actions.includes("text")
        && Number.isFinite(expiresAt)
        && expiresAt > Date.now()
      ) {
        try {
          // A callback response_url is single-use. Claim it before sending so
          // a later error path cannot replay an ambiguous HTTP request.
          replyState.responseUrlClaimed = true;
          const receipt = sectionStack([
            `**${card.title}**`,
            card.description,
            compactRows([
              `状态　${card.status}`,
              ...card.fields.map((field) => `${field.key}　${field.value}`),
            ]),
            bound?.kind === "attachment-management" ? "原卡片未能更新；请发送 `/attachments` 核对并继续。" : "原卡片未能更新；如需继续操作，请重新发送 `/status`。",
          ]);
          await trackedSend(this.database, { ...intent, channelKind: "response-url-card-receipt" }, async () => {
            if (this.wecom.subscribeLegacyFixture) await this.wecom.sendResponseUrl(action, receipt);
            else requireAccepted(await this.wecom.send({ kind: "reply-text", target: this.replyTarget(action),
              tracking: { kind: "durable", ...intent }, markdown: receipt }));
          });
          return true;
        } catch (fallbackError) {
          this.logger.warn({ error: diagnosticError(fallbackError),
            eventRef: diagnosticRef("card-event", action.eventId, this.config.installationId) },
          "Could not deliver card receipt through response URL");
        }
      }
      return false;
    }
  }

  private replyTarget(source: InboundEnvelope | InboundCardAction): ReplyDeliveryTarget {
    if (!source.replyCapability) throw new Error("Channel reply capability is unavailable");
    return { mode: "reply", capability: source.replyCapability,
      identity: { installationId: source.installationId, channelKind: this.wecom.kind,
        channelAccountId: source.botId,
        conversation: { kind: source.chatType === "single" ? "direct" : "group", id: source.channelKey },
        senderIdentityId: source.senderId } };
  }

  private async resendArtifacts(envelope: InboundEnvelope, task: TaskRecord, artifacts: ArtifactRecord[]): Promise<void> {
    if (this.artifactDeliveries.has(task.id) || this.database.hasRetryableArtifactDelivery(task.id) || this.database.hasSendingDelivery(task.id)) {
      await this.safeReply(envelope, renderNotice("成果正在发送", `已有发送请求正在处理或等待补发；请用 /status ${task.id} 核对。`, "info", this.config.wecom.statusSymbols));
      return;
    }
    this.artifactDeliveries.add(task.id);
    try {
      await this.resendArtifactReply(envelope, task, artifacts);
    } finally {
      this.artifactDeliveries.delete(task.id);
    }
  }

  private ownedArtifacts(source: InboundEnvelope | InboundCardAction, taskId: string): { task: TaskRecord; artifacts: ArtifactRecord[] } {
    const task = this.database.getTask(taskId);
    if (!this.taskInScope(source, task) || !this.config.wecom.allowedUserIds.includes(source.senderId)) {
      throw new Error("任务不存在或不属于当前用户与会话通道");
    }
    return { task, artifacts: this.database.listArtifacts(task.id) };
  }

  private async resendArtifactReply(envelope: InboundEnvelope, task: TaskRecord, artifacts: ArtifactRecord[]): Promise<void> {
    const channel = this.wecom.createReplyChannel(envelope, "task-artifacts");
    const introduction = renderNotice(
      "正在发送成果",
      sectionStack([
        `${inlineCode(task.id)}　·　${artifacts.length} 个文件`,
        `如文件缺失，可用 ${inlineCode(`/status ${task.id}`)} 核对交付状态。`,
      ]),
      "info",
      this.config.wecom.statusSymbols,
    );
    let textDelivered = false;
    let replyContextUsable = false;
    let textUncertain = false;
    const introductionIntent = { intentId: `artifacts-intro:${opaqueId()}`, taskId: task.id, artifactId: null };
    try {
      await trackedSend(this.database, { ...introductionIntent, channelKind: "reply-artifacts-intro" }, () => channel.update(introduction, true, true));
      textDelivered = true;
      replyContextUsable = true;
    } catch (error) {
      const kind = deliveryFailureKind(error) ?? "uncertain";
      textUncertain = kind === "uncertain";
      this.logger.warn({ taskId: task.id, failureKind: kind, error: safeError(error) }, "Artifact introduction reply failed");
      if (!textUncertain && channel.hasFallback) {
        try {
          await trackedSend(this.database, { ...introductionIntent, channelKind: "response-url-artifacts-intro" }, () => channel.sendFallback(introduction));
          textDelivered = true;
        } catch (fallbackError) {
          const fallbackKind = deliveryFailureKind(fallbackError) ?? "uncertain";
          textUncertain = fallbackKind === "uncertain";
          this.logger.warn({ taskId: task.id, failureKind: fallbackKind, error: safeError(fallbackError) }, "Artifact introduction response URL failed");
        }
      }
    }
    if (!textDelivered) {
      // No file attempt occurred. Preserve previous artifact delivery facts.
      this.database.updateTask(task.id, { deliveryStatus: textUncertain ? "UNCERTAIN" : "FAILED" });
      return;
    }

    await this.sendArtifactFiles(task, artifacts, replyContextUsable ? channel : undefined,
      replyContextUsable && envelope.replyCapability && !this.wecom.subscribeLegacyFixture
        ? this.replyTarget(envelope) : undefined);
  }

  private async sendArtifactFiles(task: TaskRecord, artifacts: ArtifactRecord[], channel?: ReplyChannel,
    replyTarget?: ReplyDeliveryTarget): Promise<void> {
    let failed = false;
    let uncertain = false;
    let queued = false;
    const batchId = opaqueId();
    for (const artifact of artifacts) {
      const fileIntent = { intentId: `${batchId}:file:${artifact.id}`, taskId: task.id, artifactId: artifact.id };
      let safePath: string;
      try {
        safePath = await artifactDeliveryPath(this.config.stateDir, task.id, artifact);
      } catch (error) {
        failed = true;
        this.database.updateArtifactDelivery(artifact.id, "FAILED");
        this.logger.warn({ taskId: task.id, artifactId: artifact.id, error: safeError(error) }, "Artifact path is unavailable for redelivery");
        continue;
      }

      if (channel) {
        try {
          await trackedSend(this.database, { ...fileIntent, channelKind: "reply-file" }, async () => {
            if (replyTarget) {
              const file = preparedArtifactFile(this.config.stateDir, task.id, artifact, path.basename(safePath));
              requireAccepted(await this.wecom.send({ kind: "reply-file", target: replyTarget,
                tracking: { kind: "durable", ...fileIntent }, file }));
            } else await channel.sendFile(safePath, path.basename(safePath));
          });
          this.database.updateArtifactDelivery(artifact.id, "DELIVERED");
          continue;
        } catch (error) {
          const replyFailure = deliveryFailureKind(error) ?? "uncertain";
          this.logger.warn({ taskId: task.id, artifactId: artifact.id, failureKind: replyFailure, error: safeError(error) }, "Reply-context artifact redelivery failed");
          if (replyFailure === "uncertain") {
            uncertain = true;
            this.database.updateArtifactDelivery(artifact.id, "UNCERTAIN");
            continue;
          }
        }
      }

      if (!this.config.wecom.proactiveSend) {
        failed = true;
        this.database.updateArtifactDelivery(artifact.id, "FAILED");
        continue;
      }
      try {
        const target = targetForTask(this.config, this.database, task.id, task.senderId);
        const file = preparedArtifactFile(this.config.stateDir, task.id, artifact, path.basename(safePath));
        await trackedSend(this.database, { ...fileIntent, channelKind: "proactive-file" }, async () => {
          requireAccepted(await this.wecom.send({ kind: "proactive-file", target,
            tracking: { kind: "durable", ...fileIntent }, file }));
        });
        this.database.updateArtifactDelivery(artifact.id, "DELIVERED");
      } catch (error) {
        const kind = deliveryFailureKind(error) ?? "uncertain";
        this.logger.warn({ taskId: task.id, artifactId: artifact.id, failureKind: kind, error: safeError(error) }, "Proactive artifact redelivery failed");
        if (kind === "not-sent") {
          this.database.enqueueOutbox({
            id: opaqueId(),
            intentId: fileIntent.intentId,
            taskId: task.id,
            artifactId: artifact.id,
            senderId: task.senderId,
            kind: "file",
            payload: JSON.stringify({ path: safePath, filename: path.basename(safePath) }),
            nextAttemptAt: new Date().toISOString(),
          });
          queued = true;
          this.database.updateArtifactDelivery(artifact.id, "PENDING");
        } else if (kind === "uncertain") {
          uncertain = true;
          this.database.updateArtifactDelivery(artifact.id, "UNCERTAIN");
        } else {
          failed = true;
          this.database.updateArtifactDelivery(artifact.id, "FAILED");
        }
      }
    }
    this.database.updateTask(task.id, {
      deliveryStatus: uncertain ? "UNCERTAIN" : failed ? "FAILED" : queued ? "PENDING" : "DELIVERED",
    });
  }

  private async safeReply(
    envelope: InboundEnvelope,
    content: string,
    card?: Parameters<ChannelRuntimePort["updateCard"]>[1],
    intentKind: MessageIntentKind = "notice",
  ): Promise<void> {
    const messageRef = diagnosticRef("message", envelope.messageId, this.config.installationId);
    const acknowledged = (transport: "reply-card" | "reply-text" | "stream-frame" | "legacy-reply"): void => {
      this.logger.info({ event: "channel.reply.acknowledged", outcome: "acked", messageRef, transport },
        "Reply transport acknowledged the message");
    };
    try {
      const safe = truncateUtf8(content, this.config.messageDesign.stream.contentBudgetBytes);
      const plan = planDelivery(
        { kind: intentKind, tone: card?.tone ?? "info", interactive: Boolean(card?.actions?.length) },
        { cards: Boolean(card), interactiveCards: Boolean(card?.actions?.length), files: false, stream: false },
      );
      if (!this.wecom.subscribeLegacyFixture) {
        if (!envelope.replyCapability) {
          this.logger.warn({
            event: "channel.reply.skipped", outcome: "skipped", reason: "reply-capability-unavailable",
            messageRef,
          }, "Reply was skipped because the inbound capability is unavailable");
          return;
        }
        const target = this.replyTarget(envelope);
        const tracking = { kind: "best-effort" as const, operationRef: `notice:${envelope.messageId}` };
        if (card && plan.card && (intentKind === "task-status" || intentKind === "attachment-management")) {
          const cardReceipt = await this.wecom.send({ kind: "reply-card", target, tracking, card });
          if (cardReceipt.outcome === "ACKED") {
            acknowledged("reply-card");
            return;
          }
          if (cardReceipt.outcome === "UNCERTAIN") requireAccepted(cardReceipt);
          requireAccepted(await this.wecom.send({ kind: "reply-text", target, tracking, markdown: safe }));
          acknowledged("reply-text");
          return;
        }
        if (card && plan.card) {
          const streamKey = `notice:${envelope.messageId}`;
          const first = await this.wecom.send({ kind: "stream-frame", target, tracking, streamKey,
            markdown: safe, final: false, guaranteed: true, card });
          if (first.outcome !== "ACKED") {
            if (first.outcome === "UNCERTAIN") requireAccepted(first);
            requireAccepted(await this.wecom.send({ kind: "reply-text", target, tracking, markdown: safe }));
            acknowledged("reply-text");
            return;
          }
          requireAccepted(await this.wecom.send({ kind: "stream-frame", target, tracking, streamKey,
            markdown: safe, final: true, guaranteed: true }));
          acknowledged("stream-frame");
          return;
        }
        requireAccepted(await this.wecom.send({ kind: "reply-text", target, tracking, markdown: safe }));
        acknowledged("reply-text");
        return;
      }
      if (card && plan.card) {
        const channel = this.wecom.createReplyChannel(envelope, "reply-card");
        if (intentKind === "task-status" || intentKind === "attachment-management") {
          try {
            // A fresh /status request can reply with one native card. Never
            // hide it inside the combined type that failed the P0 probes.
            await channel.sendCard(card);
          } catch (error) {
            if ((deliveryFailureKind(error) ?? "uncertain") === "uncertain") throw error;
            try { await channel.update(safe, true, true); } catch (textError) {
              if ((deliveryFailureKind(textError) ?? "uncertain") === "uncertain" || !channel.hasFallback) throw textError;
              await channel.sendFallback(safe);
            }
          }
          acknowledged("legacy-reply");
          return;
        }
        // Settings/listing replies retain their complete copyable text. The
        // channel can add an independent card only with proactive permission.
        let firstFrameSent = false;
        try {
          await channel.update(safe, false, true, card);
          firstFrameSent = true;
          await channel.update(safe, true, true);
        } catch (error) {
          const kind = deliveryFailureKind(error) ?? "uncertain";
          if (firstFrameSent || kind === "uncertain" || !channel.hasFallback) throw error;
          // Never duplicate a text stream whose first frame was acknowledged.
          await channel.sendFallback(safe);
        }
        acknowledged("legacy-reply");
      } else {
        await this.wecom.reply(envelope, safe);
        acknowledged("legacy-reply");
      }
    } catch (error) {
      this.logger.warn({ event: "channel.reply.failed", outcome: "failed", error: diagnosticError(error), messageRef },
      "Could not reply to WeCom message");
    }
  }
}
