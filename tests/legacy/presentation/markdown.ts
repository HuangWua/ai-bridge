import type { TaskMessageProfile, TaskProgress, TaskRecord } from "../../../src/domain/types.js";
import { truncateUtf8 } from "../../../src/utils/text.js";
import { effortDisplayName, modelDisplayName, summarizeResult, taskContextField, taskDisplayTitle } from "./content.js";
import type { MessageTone } from "./contracts.js";
import { publicErrorMessage } from "./errors.js";
import { planResultDelivery, resultReasonLabel } from "./result-policy.js";
import { inlineCode, sanitizeMarkdownForChat } from "../../../src/presentation/markdown-safety.js";
import { deliveryStatusLabel, taskStatusHeadline, taskStatusTone, themedLabel } from "./theme.js";

export const HARD_LINE_BREAK = "  \n";
export const SECTION_BREAK = "\n\n";
export const TASK_SNAPSHOT_PREVIEW_BYTES = 1_200;

function present(values: Array<string | null | undefined>): string[] {
  return values.map((value) => value?.trim()).filter((value): value is string => Boolean(value));
}

function compactText(value: string): string {
  return value.trim().replace(/[ \t]*\n+[ \t]*/gu, HARD_LINE_BREAK);
}

export function compactRows(values: Array<string | null | undefined>): string {
  return present(values).map(compactText).join(HARD_LINE_BREAK);
}

export function sectionStack(values: Array<string | null | undefined>): string {
  return present(values).join(SECTION_BREAK);
}

export { inlineCode } from "../../../src/presentation/markdown-safety.js";

export function renderHeading(title: string, tone: MessageTone = "info", symbols = true): string {
  return `**${themedLabel(title, tone, symbols)}**`;
}

export function renderNotice(title: string, body?: string, tone: MessageTone = "info", symbols = true): string {
  return sectionStack([renderHeading(title, tone, symbols), body]);
}

export function renderInputReceipt(windows: { quietWindowMs: number; hardWindowMs: number }, symbols: boolean) {
  return renderNotice(
    "已收到，等待补充",
    `可在 ${Math.round(windows.quietWindowMs / 1_000)} 秒内继续补充；最晚 ${Math.round(windows.hardWindowMs / 1_000)} 秒后提交。发送 ${inlineCode("/input send")} 可立即提交。`,
    "info",
    symbols,
  );
}

export function renderList(title: string, items: string[], empty: string, symbols = true): string {
  if (items.length === 0) return renderNotice(title, empty, "neutral", symbols);
  return sectionStack([
    `**${title}**　${items.length}`,
    compactRows(items.map((item) => `• ${item}`)),
  ]);
}

export function compactDateTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(parsed);
}

export function taskProgress(task: TaskRecord, detail?: string, activity?: string[]) {
  return {
    taskId: task.id,
    projectAlias: task.projectAlias,
    prompt: task.prompt,
    status: task.status,
    phase: task.phase,
    mode: task.mode,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    ...(detail ? { detail } : {}),
    ...(activity?.length ? { activity } : {}),
  };
}

function contextLabel(projectAlias: string): string {
  const { key, value } = taskContextField(projectAlias);
  return `${key} ${inlineCode(value)}`;
}

export function renderProgressMessage(progress: TaskProgress, symbols = true, profile?: TaskMessageProfile["stream"] | null): string {
  const tone = taskStatusTone(progress.status, progress.phase);
  const lead = progress.detail?.trim() || progress.phase;
  if (profile) {
    const context = profile.showTaskContext ? compactRows([
      progress.mode
        ? `${contextLabel(progress.projectAlias)}　·　${progress.mode === "edit" ? "隔离修改" : "只读分析"}`
        : contextLabel(progress.projectAlias),
      progress.mode ? `${modelDisplayName(progress.model)}　·　推理 ${effortDisplayName(progress.reasoningEffort)}` : null,
      `任务 ${inlineCode(progress.taskId)}`,
    ]) : null;
    const activities = profile.detailLevel === "activity" && profile.showToolActivity
      ? progress.activity?.slice(-profile.maxActivityItems) ?? []
      : [];
    return sectionStack([
      renderHeading(taskStatusHeadline(progress.status, progress.phase), tone, symbols),
      progress.prompt ? `**${taskDisplayTitle(progress.prompt)}**` : null,
      lead,
      activities.length ? `**执行动态**${HARD_LINE_BREAK}${compactRows(activities.map((item) => `• ${item}`))}` : null,
      profile.showCompletedSteps && progress.completedSteps?.length
        ? `**已完成**　${progress.completedSteps.join("、")}`
        : null,
      context ? `**任务信息**${HARD_LINE_BREAK}${context}` : null,
    ]);
  }
  const context = [progress.mode
    ? `${contextLabel(progress.projectAlias)}　·　${progress.mode === "edit" ? "隔离修改" : "只读分析"}`
    : contextLabel(progress.projectAlias)];
  if (progress.mode) {
    context.push(
      `${modelDisplayName(progress.model)}　·　推理 ${effortDisplayName(progress.reasoningEffort)}`,
    );
  }
  context.push(`任务 ${inlineCode(progress.taskId)}`);
  return sectionStack([
    renderHeading(taskStatusHeadline(progress.status, progress.phase), tone, symbols),
    progress.prompt ? `**${taskDisplayTitle(progress.prompt)}**` : null,
    lead,
    compactRows(context),
    progress.completedSteps?.length ? `**已完成**　${progress.completedSteps.join("、")}` : null,
  ]);
}

export function renderFinalMessage(progress: TaskProgress, finalText: string, symbols = true, profile?: TaskMessageProfile["stream"] | null): string {
  const tone = taskStatusTone(progress.status, progress.phase);
  if (profile) {
    const context = profile.showTaskContext ? compactRows([
      `${contextLabel(progress.projectAlias)}　·　${progress.mode === "edit" ? "隔离修改" : "只读分析"}`,
      progress.mode ? `${modelDisplayName(progress.model)}　·　推理 ${effortDisplayName(progress.reasoningEffort)}` : null,
      `任务 ${inlineCode(progress.taskId)}`,
    ]) : null;
    return sectionStack([
      renderHeading(taskStatusHeadline(progress.status, progress.phase), tone, symbols),
      progress.prompt ? `**${taskDisplayTitle(progress.prompt)}**` : null,
      finalText,
      context ? `**任务信息**${HARD_LINE_BREAK}${context}` : null,
    ]);
  }
  const context = compactRows([
    `${contextLabel(progress.projectAlias)}　·　${progress.mode === "edit" ? "隔离修改" : "只读分析"}`,
    progress.mode
      ? `${modelDisplayName(progress.model)}　·　推理 ${effortDisplayName(progress.reasoningEffort)}`
      : null,
    `任务 ${inlineCode(progress.taskId)}`,
  ]);
  return sectionStack([
    renderHeading(taskStatusHeadline(progress.status, progress.phase), tone, symbols),
    progress.prompt ? `**${taskDisplayTitle(progress.prompt)}**` : null,
    finalText,
    `**任务信息**${HARD_LINE_BREAK}${context}`,
  ]);
}

export function renderStreamingAnswer(
  progress: TaskProgress,
  answerPrefix: string,
  documentPlanned: boolean,
  symbols = true,
  profile?: TaskMessageProfile["stream"] | null,
): string {
  const answer = documentPlanned
    ? "结果已超过当前单条消息上限，完成后将交付 `result.md`；任务仍在继续。"
    : answerPrefix.trim();
  return sectionStack([
    renderProgressMessage(progress, symbols, profile),
    answer ? `**阶段性结果**${HARD_LINE_BREAK}${answer}` : null,
  ]);
}

export function renderTaskSnapshot(task: TaskRecord, options: { symbols?: boolean; resultBudgetBytes?: number; scheduling?: string | null } = {}): string {
  const symbols = options.symbols ?? true;
  const tone = taskStatusTone(task.status, task.phase);
  const information = compactRows([
    `${contextLabel(task.projectAlias)}　·　${task.mode === "edit" ? "隔离修改" : "只读分析"}`,
    `${modelDisplayName(task.model)}　·　推理 ${effortDisplayName(task.reasoningEffort)}`,
    `交付 ${deliveryStatusLabel(task.deliveryStatus)}　·　${compactDateTime(task.createdAt)}`,
    options.scheduling ? `调度 ${options.scheduling}` : null,
    `任务 ${inlineCode(task.id)}`,
  ]);
  const profile = task.messageSnapshot?.profile;
  const resultPlan = task.resultText && profile && profile.result.routingMode !== "size-only-v1"
    ? planResultDelivery(task.resultText, profile.result, { frameBudgetBytes: profile.stream.contentBudgetBytes })
    : null;
  const resultDetail = profile?.result.routingMode === "size-only-v1"
    ? compactRows([
        "载体 统一长度规则",
        `单条消息上限 ${profile.stream.contentBudgetBytes.toLocaleString("en-US")} B`,
      ])
    : resultPlan
    ? compactRows([
        `载体 ${resultPlan.resultAsFile ? `聊天摘要 + ${inlineCode("result.md")}` : "聊天内联"}`,
        resultPlan.reasons.length > 0 ? `原因 ${resultPlan.reasons.slice(0, 3).map(resultReasonLabel).join("；")}` : null,
      ])
    : null;
  return sectionStack([
    renderHeading(taskStatusHeadline(task.status, task.phase), tone, symbols),
    `**${taskDisplayTitle(task.prompt)}**`,
    task.errorText ? publicErrorMessage(task.errorText) : (task.resultText ? null : task.phase),
    task.resultText && !task.errorText
      ? `**结果摘要**${HARD_LINE_BREAK}${profile?.result.routingMode === "size-only-v1"
          ? truncateUtf8(
              sanitizeMarkdownForChat(task.resultText),
              options.resultBudgetBytes ?? TASK_SNAPSHOT_PREVIEW_BYTES,
            )
          : summarizeResult(
              sanitizeMarkdownForChat(task.resultText),
              options.resultBudgetBytes ?? profile?.result.summaryMaxBytes ?? TASK_SNAPSHOT_PREVIEW_BYTES,
            )}`
      : null,
    resultDetail ? `**结果交付**${HARD_LINE_BREAK}${resultDetail}` : null,
    `**任务信息**${HARD_LINE_BREAK}${information}`,
    task.worktreePath ? `隔离工作树已保留，可用 ${inlineCode("/worktrees")} 检查。` : null,
  ]);
}

export function renderArtifactSummary(artifactNames: string[]): string | null {
  if (artifactNames.length === 0) return null;
  return `**成果**　${artifactNames.map(inlineCode).join("　")}`;
}

export function renderFinalDelivery(
  taskId: string,
  result: string,
  artifactNames: string[],
  options: {
    resultAsFile: boolean;
    byteBudget: number;
    summaryMaxBytes?: number;
    documentReasons?: string[];
    routingMode?: "historical" | "size-only-v1";
    renderedBytes?: number;
  },
): string {
  const additionalArtifacts = artifactNames.filter((name) => !(options.resultAsFile && name === "result.md"));
  const sizeOnly = options.routingMode === "size-only-v1";
  const chatText = options.resultAsFile && sizeOnly ? "" : sanitizeMarkdownForChat(result);
  const visibleResult = options.resultAsFile && sizeOnly
    ? ((options.renderedBytes ?? 0) > options.byteBudget
      ? `结果共 ${(options.renderedBytes ?? 0).toLocaleString("en-US")} B，超过当前单条消息上限 ${options.byteBudget.toLocaleString("en-US")} B，已整理为 ${inlineCode("result.md")}。`
      : `本任务执行中已切换为文件交付，完整结果已整理为 ${inlineCode("result.md")}。`)
    : options.resultAsFile
    ? summarizeResult(
        chatText,
        Math.min(options.summaryMaxBytes ?? 1_200, Math.max(512, options.byteBudget - 1_024)),
        { includeFileHint: false },
      )
    : sizeOnly
      ? chatText
      : truncateUtf8(chatText, Math.max(1_000, options.byteBudget - 600));
  const notes = compactRows([
    options.resultAsFile ? `完整结果　${inlineCode("result.md")}` : null,
    options.resultAsFile && !sizeOnly && options.documentReasons?.length
      ? `转为文档　${options.documentReasons.slice(0, 3).join("；")}`
      : null,
    additionalArtifacts.length ? `成果文件　${additionalArtifacts.map(inlineCode).join("　")}` : null,
    `再次获取　${inlineCode(`/artifacts ${taskId}`)}`,
  ]);
  return sectionStack([visibleResult, `**交付信息**${HARD_LINE_BREAK}${notes}`]);
}
