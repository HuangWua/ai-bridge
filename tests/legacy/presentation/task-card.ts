import type { ApprovalRecord, TaskMessageProfile, TaskProgress, TaskRecord } from "../../../src/domain/types.js";
import type { TaskCard } from "../channel.js";
import { DEFAULT_TASK_TITLE, effortDisplayName, isPrivateChatScope, modelDisplayName, taskContextField, taskDisplaySummary, taskDisplayTitle } from "./content.js";
import { publicErrorMessage } from "./errors.js";
import { deliveryStatusLabel, taskStatusHeadline, taskStatusLabel, taskStatusTone, themedLabel } from "./theme.js";

export { taskStatusLabel } from "./theme.js";

function firstLine(value: string | null | undefined): string | null {
  const line = value?.split(/\r?\n/u).map((item) => item.trim()).find(Boolean);
  return line ? line.replace(/^#+\s*/u, "").replace(/[*_`]/gu, "") : null;
}

function approvalTypeLabel(type: ApprovalRecord["requestType"]): string {
  const labels: Record<ApprovalRecord["requestType"], string> = {
    command: "命令执行",
    "file-change": "文件修改",
    permissions: "权限申请",
    "user-input": "补充信息",
    "mcp-elicitation": "外部工具确认",
    "task-capabilities": "任务外部工具",
  };
  return labels[type];
}

function expiryLabel(expiresAt: string): string {
  const minutes = Math.max(1, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 60_000));
  return `${minutes} 分钟内有效`;
}

type CardProfile = TaskMessageProfile["cards"];

function characters(value: string): string[] {
  const segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
  return [...segmenter.segment(value)].map((item) => item.segment);
}

function clipText(value: string, maximum: number): { text: string; truncated: boolean } {
  const parts = characters(value);
  if (parts.length <= maximum) return { text: value, truncated: false };
  return { text: `${parts.slice(0, Math.max(1, maximum - 1)).join("")}…`, truncated: true };
}

function titleLimit(profile: CardProfile): number {
  return Math.min(26, Math.max(12, profile.titleMaxChars ?? 24));
}

function descriptionLimit(profile: CardProfile): number {
  return Math.min(112, Math.max(48, profile.descriptionMaxChars ?? 112));
}

function composeDescription(prompt: string, detail: string, maximum: number): string {
  if (!prompt) return clipText(detail, maximum).text;
  if (!detail) return clipText(`任务：${prompt}`, maximum).text;
  if (maximum < 18) return clipText(`任务：${prompt} ${detail}`, maximum).text;
  const detailBudget = Math.min(40, Math.max(16, Math.floor(maximum * 0.35)));
  const promptBudget = Math.max(1, maximum - detailBudget - 1);
  const promptLine = clipText(`任务：${prompt}`, promptBudget).text;
  const remaining = Math.max(1, maximum - characters(promptLine).length - 1);
  return `${promptLine}\n${clipText(detail, remaining).text}`;
}

function actionGuidance(actions: TaskCard["actions"]): string {
  if (!actions?.length) return "";
  const descriptions: Record<string, string> = {
    状态: "刷新任务状态",
    停止: "请求停止任务",
    详情: "查看任务详情",
    文件: "获取任务产物",
  };
  const items = actions.map((action) => descriptions[action.text] ? `${action.text}=${descriptions[action.text]}` : "").filter(Boolean);
  return items.length ? `操作：${items.join("；")}。` : "";
}

function appendActionGuidance(description: string, actions: TaskCard["actions"], maximum = 112): string {
  const guidance = actionGuidance(actions);
  if (!guidance) return clipText(description, maximum).text;
  const guidanceLength = characters(guidance).length;
  const detailBudget = maximum - guidanceLength - 1;
  if (detailBudget < 1) return clipText(guidance, maximum).text;
  return `${clipText(description, detailBudget).text}\n${guidance}`;
}

function arrangeTaskCopy(baseTitle: string, prompt: string | null | undefined, detail: string, profile: CardProfile): {
  title: string;
  description: string;
} {
  const summary = profile.showPrompt ? taskDisplaySummary(prompt, "") : "";
  const placement = profile.promptPlacement ?? "title";
  const titleSource = summary && placement === "title" ? `${baseTitle} · ${summary}` : baseTitle;
  const clippedTitle = clipText(titleSource, titleLimit(profile));
  const moveOverflow = (profile.promptOverflow ?? "ellipsis") === "move-to-description" && clippedTitle.truncated;
  const descriptionPrompt = summary && (placement === "description" || moveOverflow) ? summary : "";
  return {
    title: clippedTitle.text,
    description: composeDescription(descriptionPrompt, detail, descriptionLimit(profile)),
  };
}

function snapshotDescription(task: TaskRecord, maximum = 112, prompt = ""): string {
  const summary = task.errorText ? publicErrorMessage(task.errorText) : (firstLine(task.resultText) ?? task.phase);
  if (!task.resultText && !task.errorText) return composeDescription(prompt, summary, maximum);
  const hint = `获取完整成果：/artifacts ${task.id}`;
  // Reserve space for the complete command before the configured/native
  // description limit. Never turn an opaque task ID into a truncated command.
  const budget = maximum - characters(hint).length - 1;
  if (budget < 1) return clipText(hint, maximum).text;
  const prefix = composeDescription(prompt, summary, budget);
  return `${prefix}\n${hint}`;
}

export function renderTaskCard(
  progress: TaskProgress,
  options: { cardId?: string; symbols?: boolean; actions?: TaskCard["actions"]; profile?: TaskMessageProfile["cards"] | null | undefined } = {},
): TaskCard {
  const tone = taskStatusTone(progress.status, progress.phase);
  const context = taskContextField(progress.projectAlias);
  const execution = progress.mode === "edit" ? "隔离修改" : "只读分析";
  const profile = options.profile;
  const baseTitle = themedLabel(taskStatusHeadline(progress.status, progress.phase), tone, options.symbols ?? true);
  // A private receipt is never refreshed. Keep transient queue details in the live message.
  const receipt = progress.status === "QUEUED" && !options.actions?.length && isPrivateChatScope(progress.projectAlias);
  const compact = profile?.density === "compact";
  const baseDescription = receipt
    ? (compact ? "受理回执，不自动刷新。" : "此卡仅确认受理。后续进度和结果请查看对话。")
    : (compact ? progress.phase : progress.detail?.trim() || progress.phase);
  const copy = profile ? arrangeTaskCopy(baseTitle, progress.prompt, baseDescription, profile) : null;
  const fields = profile ? [
    ...(profile.showExecution ? [{ key: "执行", value: execution }] : []),
    ...(profile.showProject ? [context] : []),
    ...(profile.showModel || profile.showReasoningEffort ? [{
      key: "配置",
      value: [
        profile.showModel ? modelDisplayName(progress.model) : null,
        profile.showReasoningEffort ? effortDisplayName(progress.reasoningEffort) : null,
      ].filter(Boolean).join(" · "),
    }] : []),
  ].slice(0, profile.maxFields) : [
    { key: "执行", value: execution },
    { key: "配置", value: `${modelDisplayName(progress.model)} · ${effortDisplayName(progress.reasoningEffort)}` },
  ];
  return {
    taskId: progress.taskId,
    ...(options.cardId ? { cardId: options.cardId } : {}),
    tone,
    title: copy?.title ?? baseTitle,
    subtitle: profile
      ? ([profile.showProject ? context.value : null, profile.showExecution ? execution : null].filter(Boolean).join(" · ") || DEFAULT_TASK_TITLE)
      : progress.prompt ? `${taskDisplayTitle(progress.prompt)} · ${context.value}` : `${context.value} · ${execution}`,
    status: taskStatusLabel(progress.status, progress.phase),
    description: copy?.description ?? baseDescription,
    fields,
    ...(options.actions?.length ? { actions: options.actions.slice(0, 2) } : {}),
  };
}

export function renderTaskStatusCard(
  task: TaskRecord,
  options: { cardId: string; symbols?: boolean; actions?: TaskCard["actions"]; scheduling?: string | null },
): TaskCard {
  const tone = taskStatusTone(task.status, task.phase);
  const profile = task.messageSnapshot?.profile?.cards ?? null;
  const context = taskContextField(task.projectAlias);
  const baseTitle = themedLabel(taskStatusLabel(task.status, task.phase), tone, options.symbols ?? true);
  const prompt = profile?.showPrompt ? taskDisplaySummary(task.prompt, "") : "";
  const placement = profile?.promptPlacement ?? "title";
  const titleSource = profile && prompt && placement === "title" ? `${baseTitle} · ${prompt}` : baseTitle;
  const clippedTitle = profile ? clipText(titleSource, titleLimit(profile)) : null;
  const moveOverflow = Boolean(profile && prompt && (profile.promptOverflow ?? "ellipsis") === "move-to-description" && clippedTitle?.truncated);
  const descriptionPrompt = profile && prompt && (placement === "description" || moveOverflow) ? prompt : "";
  const fields = profile ? [
    // Scheduling is the decision-critical answer on a status snapshot. Keep it
    // ahead of optional metadata so a bounded three-field card cannot hide why
    // a task is queued or which task currently owns the single execution slot.
    ...(options.scheduling ? [{ key: "调度", value: options.scheduling }] : []),
    ...(profile.showExecution ? [{ key: "执行", value: task.mode === "edit" ? "隔离修改" : "只读分析" }] : []),
    ...(profile.showProject ? [context] : []),
    ...(profile.showModel || profile.showReasoningEffort ? [{
      key: "配置",
      value: [profile.showModel ? modelDisplayName(task.model) : null, profile.showReasoningEffort ? effortDisplayName(task.reasoningEffort) : null].filter(Boolean).join(" · "),
    }] : []),
    ...(profile.showDelivery ? [{ key: "交付", value: deliveryStatusLabel(task.deliveryStatus) }] : []),
  ].slice(0, profile.maxFields) : [
    { key: "执行", value: task.mode === "edit" ? "隔离修改" : "只读分析" },
    context,
    { key: "交付", value: deliveryStatusLabel(task.deliveryStatus) },
    ...(options.scheduling ? [{ key: "调度", value: options.scheduling }] : []),
  ];
  return {
    taskId: task.id,
    cardId: options.cardId,
    tone,
    title: clippedTitle?.text ?? themedLabel(`${taskStatusLabel(task.status, task.phase)} · ${taskDisplayTitle(task.prompt)}`, tone, options.symbols ?? true),
    subtitle: profile?.showSnapshotTime === false
      ? "任务状态快照"
      : `${new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date())} 快照`,
    status: taskStatusLabel(task.status, task.phase),
    description: appendActionGuidance(profile?.density === "compact"
      ? composeDescription(descriptionPrompt, task.errorText ? publicErrorMessage(task.errorText) : task.phase, descriptionLimit(profile))
      : snapshotDescription(task, profile ? descriptionLimit(profile) : 112, descriptionPrompt),
    options.actions, profile ? descriptionLimit(profile) : 112),
    fields,
    ...(options.actions?.length ? { actions: options.actions.slice(0, 2) } : {}),
  };
}

/** Stable operation entry: it must not imply background card auto-refresh. */
export function renderTaskEntryCard(
  progress: TaskProgress,
  options: { cardId: string; actions: NonNullable<TaskCard["actions"]>; profile?: TaskMessageProfile["cards"] | null | undefined },
): TaskCard {
  const profile = options.profile;
  const context = taskContextField(progress.projectAlias);
  const baseDescription = profile?.density === "compact" ? "卡片不自动刷新。" : "此卡片不自动刷新；按钮只操作当前任务。";
  const copy = profile ? arrangeTaskCopy("任务入口", progress.prompt, baseDescription, profile) : null;
  const fields = profile ? [
    ...(profile.showProject ? [context] : []),
    ...(profile.showExecution ? [{ key: "执行", value: progress.mode === "edit" ? "隔离修改" : "只读分析" }] : []),
    ...(profile.showModel || profile.showReasoningEffort ? [{
      key: "配置",
      value: [profile.showModel ? modelDisplayName(progress.model) : null, profile.showReasoningEffort ? effortDisplayName(progress.reasoningEffort) : null].filter(Boolean).join(" · "),
    }] : []),
  ].slice(0, profile.maxFields) : [
    context,
    { key: "执行", value: progress.mode === "edit" ? "隔离修改" : "只读分析" },
  ];
  return {
    taskId: progress.taskId, cardId: options.cardId, tone: "neutral",
    title: copy?.title ?? (profile?.showPrompt === false ? "本次任务" : progress.prompt ? taskDisplayTitle(progress.prompt) : "本次任务"),
    subtitle: "任务操作入口 · 点击查看最新状态",
    status: "操作入口",
    description: appendActionGuidance(copy?.description ?? baseDescription, options.actions, profile ? descriptionLimit(profile) : 112),
    fields,
    actions: options.actions,
  };
}

export function renderApprovalCard(
  approval: ApprovalRecord,
  summary: string,
  options: { cardId: string; symbols?: boolean; actions: NonNullable<TaskCard["actions"]>; projectAlias: string },
): TaskCard {
  return {
    taskId: approval.taskId,
    cardId: options.cardId,
    tone: "approval",
    title: themedLabel("需要你的确认", "approval", options.symbols ?? true),
    subtitle: expiryLabel(approval.expiresAt),
    status: "等待处理",
    description: firstLine(summary) ?? "Codex 请求执行一项受保护操作。",
    fields: [
      { key: "操作", value: approvalTypeLabel(approval.requestType) },
      { key: "影响", value: "仅授权本次请求" },
      { key: "范围", value: `${taskContextField(options.projectAlias).value} · 当前任务` },
    ],
    actions: options.actions.slice(0, 2),
  };
}

export function renderSettingsCard(options: {
  cardId: string;
  taskId: string;
  title: string;
  current: string;
  description: string;
  symbols?: boolean;
  selection: NonNullable<TaskCard["selection"]>;
  submitAction: NonNullable<TaskCard["submitAction"]>;
}): TaskCard {
  return {
    taskId: options.taskId,
    cardId: options.cardId,
    tone: "info",
    title: themedLabel(options.title, "info", options.symbols ?? true),
    subtitle: "从下一项任务开始生效",
    status: options.current,
    description: options.description,
    fields: [{ key: "当前", value: options.current }],
    selection: options.selection,
    submitAction: options.submitAction,
  };
}

export function renderActionReceiptCard(options: {
  cardId: string;
  taskId?: string | null;
  title: string;
  status: string;
  description: string;
  tone: TaskCard["tone"];
  symbols?: boolean;
}): TaskCard {
  const tone = options.tone ?? "info";
  return {
    taskId: options.taskId ?? options.cardId,
    cardId: options.cardId,
    tone,
    title: themedLabel(options.title, tone, options.symbols ?? true),
    subtitle: "AI Bridge",
    status: options.status,
    description: options.description,
    fields: [],
  };
}
