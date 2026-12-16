import type { HistoricalConfig as BridgeConfig } from "../config.js";
import type { AgentModel } from "../../../src/agents/types.js";
import type { TaskCard, TaskCardAction } from "../channel.js";
import type {
  ApprovalRecord,
  CardActionKind,
  CardActionRecord,
  CardInstanceKind,
  CardInstanceRecord,
  InboundCardAction,
  SessionRecord,
  TaskRecord,
} from "../../../src/domain/types.js";
import {
  renderApprovalCard,
  renderSettingsCard,
  renderTaskCard,
  renderTaskEntryCard,
  renderTaskStatusCard,
} from "../presentation/task-card.js";
import { taskSchedulingSummary } from "../presentation/content.js";
import type { HistoricalDatabase as BridgeDatabase, CardActionClaimResult } from "../storage/database.js";
import { cardActionKey, cardInstanceId, opaqueId } from "../../../src/utils/ids.js";
import type { AttachmentCardView } from "../presentation/attachments.js";

const INHERIT = "__inherit__";
const MODEL_SELECTION = "__selected_model__";
const EFFORT_SELECTION = "__selected_effort__";

const CARD_LABEL = {
  status: "状态",
  stop: "停止",
  detail: "详情",
  files: "文件",
  allow: "允许",
  deny: "拒绝",
  apply: "应用",
} as const;

interface ActionDefinition {
  kind: CardActionKind;
  targetId: string | null;
  text: string;
  style?: number;
}

interface Registration {
  cardId: string;
  actions: TaskCardAction[];
}

function taskProgress(task: TaskRecord) {
  return {
    taskId: task.id,
    projectAlias: task.projectAlias,
    prompt: task.prompt,
    status: task.status,
    phase: task.phase,
    mode: task.mode,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
  };
}

function terminal(task: TaskRecord): boolean {
  return ["SUCCEEDED", "FAILED", "CANCELLED", "NEEDS_RECONCILIATION"].includes(task.status);
}

export class InteractionService {
  constructor(private readonly config: BridgeConfig, private readonly database: BridgeDatabase) {}

  taskAcknowledgement(task: TaskRecord, session: SessionRecord): TaskCard {
    if (!this.config.wecom.controlCards) {
      return renderTaskCard(taskProgress(task), {
        symbols: this.config.wecom.statusSymbols,
        profile: task.messageSnapshot?.profile?.cards,
      });
    }
    const registration = this.register("task-control", session, task, this.taskControls(task));
    return renderTaskEntryCard(taskProgress(task), {
      cardId: registration.cardId,
      actions: registration.actions,
      profile: task.messageSnapshot?.profile?.cards,
    });
  }

  taskStatus(task: TaskRecord, session: SessionRecord): TaskCard {
    const scheduling = taskSchedulingSummary(task.status, this.database.taskSchedulingContext(task.id));
    if (!this.config.wecom.controlCards) {
      return renderTaskStatusCard(task, {
        cardId: cardInstanceId(),
        symbols: this.config.wecom.statusSymbols,
        scheduling,
      });
    }
    const definitions = this.taskControls(task);
    const registration = this.register("task-control", session, task, definitions);
    return renderTaskStatusCard(task, {
      cardId: registration.cardId,
      symbols: this.config.wecom.statusSymbols,
      actions: registration.actions,
      scheduling,
    });
  }

  refreshTaskStatus(task: TaskRecord, instance: CardInstanceRecord, statusOnly = false): TaskCard {
    const approvalStatus = this.database.latestApprovalApplication(task.id);
    if ((instance.kind !== "task-control" && !(instance.kind === "approval" && approvalStatus)) || instance.taskId !== task.id || !instance.sessionId) {
      throw new Error("状态卡片与任务不匹配");
    }
    const definitions = this.taskControls(task, statusOnly || instance.kind === "approval");
    const expiresAt = new Date(Date.now() + this.config.wecom.cardActionTtlMs).toISOString();
    const records = this.actionRecords(instance, definitions, expiresAt);
    this.database.rotateCardActions(instance.id, records, expiresAt);
    const card = renderTaskStatusCard(task, {
      cardId: instance.id,
      symbols: this.config.wecom.statusSymbols,
      actions: this.cardActions(records, definitions),
      scheduling: taskSchedulingSummary(task.status, this.database.taskSchedulingContext(task.id)),
    });
    if (approvalStatus) {
      const labels = { PENDING: "决定已记录", APPLYING: "正在提交决定", DISPATCHED: "决定已提交，执行结果见任务", APPLIED: "任务授权已应用", FAILED: "决定提交失败，未自动重试", UNCERTAIN: "决定提交待核对，禁止重放" };
      card.fields.push({ key: "审批", value: labels[approvalStatus] });
    }
    return card;
  }

  private taskControls(task: TaskRecord, statusOnly = false): ActionDefinition[] {
    const definitions: ActionDefinition[] = [{
      kind: "status",
      targetId: task.id,
      text: terminal(task) ? CARD_LABEL.detail : CARD_LABEL.status,
      style: 1,
    }];
    if (statusOnly) return definitions;
    if (!terminal(task)) {
      if (task.status !== "CANCEL_REQUESTED") definitions.push({ kind: "cancel", targetId: task.id, text: CARD_LABEL.stop, style: 2 });
      return definitions;
    }
    definitions.push({ kind: "artifacts", targetId: task.id, text: CARD_LABEL.files, style: 2 });
    return definitions;
  }

  approval(approval: ApprovalRecord, session: SessionRecord, summary: string): TaskCard | null {
    if (!this.config.wecom.approvalCards || approval.requestType === "user-input") return null;
    const task = this.database.getTask(approval.taskId);
    if (!task) return null;
    const registration = this.register(
      "approval",
      session,
      task,
      [
        { kind: "approve", targetId: approval.id, text: CARD_LABEL.allow, style: 1 },
        { kind: "deny", targetId: approval.id, text: CARD_LABEL.deny, style: 2 },
      ],
      approval.expiresAt,
    );
    return renderApprovalCard(approval, summary, {
      cardId: registration.cardId,
      symbols: this.config.wecom.statusSymbols,
      actions: registration.actions,
      projectAlias: task.projectAlias,
    });
  }

  recoverStatusSnapshot(action: InboundCardAction): TaskCard | null {
    const instance = this.database.getCardInstance(action.cardInstanceId);
    const historical = this.database.getCardAction(action.cardInstanceId, action.actionKey);
    const now = new Date().toISOString();
    // Only a known, consumed READ action can recover the current visible
    // version. Never re-claim approval/cancel/settings or install new keys.
    if (action.chatType !== "single" || !instance || !["task-control", "approval"].includes(instance.kind) || instance.status !== "ACTIVE"
      || instance.senderId !== action.senderId || instance.botId !== action.botId
      || instance.channelKey !== action.channelKey || instance.expiresAt <= now
      || !historical || historical.kind !== "status" || historical.status === "PENDING"
      || historical.expiresAt <= now || historical.targetId !== instance.taskId) return null;
    const task = instance.taskId ? this.database.getTask(instance.taskId) : null;
    if (!task || task.senderId !== action.senderId) return null;
    const records = this.database.pendingCardActions(instance.id);
    if (!records.some((record) => record.kind === "status")) return null;
    return renderTaskStatusCard(task, {
      cardId: instance.id,
      symbols: this.config.wecom.statusSymbols,
      actions: records.filter((record) => record.kind === "status" || record.kind === "artifacts" || (record.kind === "cancel" && !terminal(task)))
        .map((record) => ({
          key: record.actionKey,
          text: record.kind === "status" ? (terminal(task) ? CARD_LABEL.detail : CARD_LABEL.status)
            : record.kind === "artifacts" ? CARD_LABEL.files : CARD_LABEL.stop,
          style: record.kind === "status" ? 1 : 2,
        })),
      scheduling: taskSchedulingSummary(task.status, this.database.taskSchedulingContext(task.id)),
    });
  }

  modelSettings(session: SessionRecord, current: string, models: AgentModel[]): TaskCard | null {
    if (!this.config.wecom.settingsCards) return null;
    const visible = models.filter((model) => !model.hidden);
    const preferred = [
      ...visible.filter((model) => model.model === session.selectedModel),
      ...visible.filter((model) => model.model !== session.selectedModel && model.isDefault),
      ...visible.filter((model) => model.model !== session.selectedModel && !model.isDefault),
    ].slice(0, 9);
    const registration = this.register("model-settings", session, null, [
      { kind: "set-model", targetId: MODEL_SELECTION, text: CARD_LABEL.apply },
    ]);
    return renderSettingsCard({
      cardId: registration.cardId,
      taskId: registration.cardId,
      title: "Codex 引擎设置",
      current,
      description: visible.length > preferred.length ? "下拉框保留常用引擎；完整名称与清单见本消息正文或 /models all。应用后只影响下一项任务。" : "完整引擎名称见本消息正文。应用后只影响下一项任务。",
      symbols: this.config.wecom.statusSymbols,
      selection: {
        questionKey: "model",
        title: "引擎",
        selectedId: session.selectedModel && preferred.some((model) => model.model === session.selectedModel) ? session.selectedModel : INHERIT,
        options: [
          ...preferred.map((model) => ({ id: model.model, text: model.displayName || model.model })),
          { id: INHERIT, text: "继承默认" },
        ],
      },
      submitAction: registration.actions[0]!,
    });
  }

  effortSettings(session: SessionRecord, current: string, efforts: string[]): TaskCard | null {
    if (!this.config.wecom.settingsCards) return null;
    const preferred = [
      ...efforts.filter((effort) => effort === current),
      ...efforts.filter((effort) => effort !== current),
    ].slice(0, 9);
    const registration = this.register("effort-settings", session, null, [
      { kind: "set-effort", targetId: EFFORT_SELECTION, text: CARD_LABEL.apply },
    ]);
    return renderSettingsCard({
      cardId: registration.cardId,
      taskId: registration.cardId,
      title: "思考档位设置",
      current,
      description: "选择思考档位后点击应用；只影响下一项任务，不改变正在运行的任务或授权范围。",
      symbols: this.config.wecom.statusSymbols,
      selection: {
        questionKey: "effort",
        title: "思考",
        selectedId: session.selectedReasoningEffort && preferred.includes(session.selectedReasoningEffort) ? session.selectedReasoningEffort : INHERIT,
        options: [...preferred.map((effort) => ({ id: effort, text: effort })), { id: INHERIT, text: "继承默认" }],
      },
      submitAction: registration.actions[0]!,
    });
  }

  claim(action: InboundCardAction): CardActionClaimResult {
    return this.database.claimCardAction(
      action.cardInstanceId,
      action.actionKey,
      action.senderId,
      action.botId,
      action.channelKey,
    );
  }

  attachmentManagement(session: SessionRecord, view: AttachmentCardView, instance?: CardInstanceRecord): TaskCard {
    const expiresAt = new Date(Math.min(
      Date.now() + this.config.wecom.cardActionTtlMs,
      view.expiresAt ? Date.parse(view.expiresAt) : Infinity,
    )).toISOString();
    let registration: Registration;
    if (instance) {
      // Rotation is only permitted after a successful claim, not recovery of
      // an old, expired or failed attachment action.
      const current = this.database.getCardInstance(instance.id);
      if (instance.kind !== "attachment-management" || instance.sessionId !== session.id || instance.taskId
        || current?.status !== "CONSUMED" || instance.senderId !== session.senderId
        || instance.botId !== session.botId || instance.channelKey !== session.channelKey) {
        throw new Error("附件卡片未领取或不属于当前会话");
      }
      const records = this.actionRecords(instance, view.actions, expiresAt);
      this.database.rotateCardActions(instance.id, records, expiresAt);
      registration = { cardId: instance.id, actions: this.cardActions(records, view.actions) };
    } else registration = this.register("attachment-management", session, null, view.actions, expiresAt);
    return { ...view.card, taskId: registration.cardId, cardId: registration.cardId, actions: registration.actions };
  }

  complete(actionId: string, success: boolean, error?: string): void {
    this.database.completeCardAction(actionId, success, error);
  }

  static decodeSettingTarget(targetId: string | null, kind?: CardActionKind, selectedItems?: InboundCardAction["selectedItems"]): string | null {
    if (targetId === MODEL_SELECTION || targetId === EFFORT_SELECTION) {
      const expectedKind = targetId === MODEL_SELECTION ? "set-model" : "set-effort";
      const expectedQuestion = targetId === MODEL_SELECTION ? "model" : "effort";
      if (kind !== expectedKind || selectedItems?.length !== 1 || selectedItems[0]?.questionKey !== expectedQuestion
        || selectedItems[0].optionIds.length !== 1) {
        throw new Error("设置选择无效，请重新打开设置卡片");
      }
      const selected = selectedItems[0].optionIds[0]!;
      return selected === INHERIT ? null : selected;
    }
    return targetId === INHERIT ? null : targetId;
  }

  private register(
    kind: CardInstanceKind,
    session: SessionRecord,
    task: TaskRecord | null,
    definitions: ActionDefinition[],
    explicitExpiry?: string,
  ): Registration {
    const createdAt = new Date().toISOString();
    const expiresAt = explicitExpiry ?? new Date(Date.now() + this.config.wecom.cardActionTtlMs).toISOString();
    const id = cardInstanceId();
    const instance: CardInstanceRecord = {
      id,
      botId: session.botId,
      senderId: session.senderId,
      channelKey: session.channelKey,
      sessionId: session.id,
      taskId: task?.id ?? null,
      kind,
      status: "ACTIVE",
      expectedSessionUpdatedAt: kind === "model-settings" || kind === "effort-settings" ? session.updatedAt : null,
      createdAt,
      expiresAt,
      updatedAt: createdAt,
    };
    const records = this.actionRecords(instance, definitions, expiresAt);
    this.database.createCardInstance(instance, records);
    return {
      cardId: id,
      actions: this.cardActions(records, definitions),
    };
  }

  private actionRecords(instance: CardInstanceRecord, definitions: ActionDefinition[], expiresAt: string): CardActionRecord[] {
    const createdAt = new Date().toISOString();
    return definitions.map((definition) => ({
      id: opaqueId(),
      cardInstanceId: instance.id,
      actionKey: cardActionKey(),
      senderId: instance.senderId,
      taskId: instance.taskId,
      kind: definition.kind,
      targetId: definition.targetId,
      status: "PENDING",
      createdAt,
      expiresAt,
      resolvedAt: null,
      lastError: null,
    }));
  }

  private cardActions(records: CardActionRecord[], definitions: ActionDefinition[]): TaskCardAction[] {
    return records.map((record, index) => ({
      key: record.actionKey,
      text: definitions[index]!.text,
      ...(definitions[index]!.style ? { style: definitions[index]!.style } : {}),
    }));
  }
}
