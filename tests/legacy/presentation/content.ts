import { truncateUtf8 } from "../../../src/utils/text.js";
import { redactText } from "../../../src/security/redaction.js";
import type { TaskSchedulingContext, TaskStatus } from "../../../src/domain/types.js";
import { taskStatusLabel } from "./theme.js";
import {
  buildResultSummary,
  hasLegacyStructuredResult,
  LEGACY_INLINE_MAX_BYTES,
  LEGACY_INLINE_MAX_LINES,
} from "./result-policy.js";

const MODEL_LABELS: Readonly<Record<string, string>> = {
  "gpt-6-astra": "Astra",
  "gpt-5.6-sol": "Sol",
  "gpt-5.6-terra": "Terra",
  "gpt-5.6-luna": "Luna",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.3-codex-spark": "Codex Spark",
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "快速",
  medium: "标准",
  high: "深入",
  xhigh: "深度",
  max: "最高",
  ultra: "超高",
  persistent: "持续",
};

function clipCharacters(value: string, maximum: number): string {
  const characters = [...value];
  return characters.length <= maximum ? value : `${characters.slice(0, Math.max(1, maximum - 1)).join("")}…`;
}

export const DEFAULT_TASK_TITLE = "AI Bridge 任务";

// The assistant namespace contains a policy digest for internal session binding.
export function isPrivateChatScope(projectAlias: string): boolean {
  return projectAlias.startsWith("assistant-");
}

export function taskContextField(projectAlias: string): { key: string; value: string } {
  return isPrivateChatScope(projectAlias)
    ? { key: "会话", value: "企微私聊" }
    : { key: "项目", value: projectAlias };
}

export function taskDisplaySummary(prompt: string | null | undefined, fallback = DEFAULT_TASK_TITLE): string {
  // Redact before clipping so even short card titles cannot reveal a secret prefix.
  const plain = (prompt ?? "").replace(/!?\[([^\[\]\n]*)\]\([^)\n]*\)/gu, "$1");
  const cleaned = redactText(plain)
    .replace(/\[(?:URL )?REDACTED\]|<path>/gu, "…")
    .replace(/^\s*\/(?:run|edit)\s+/iu, "")
    .replace(/[`*_#<>]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned || fallback;
}

export function taskDisplayTitle(prompt: string | null | undefined, fallback = DEFAULT_TASK_TITLE, maximum = 24): string {
  return clipCharacters(taskDisplaySummary(prompt, fallback), maximum);
}

export function compactCatalogDescription(
  candidates: Array<string | null | undefined>,
  maxBytes = 360,
): string {
  const source = candidates.find((value) => Boolean(value?.trim()))?.trim() ?? "暂无说明";
  const normalized = source
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/[`*_#>]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const boundary = [...normalized.matchAll(/[。！？!?]|\.(?=\s+[A-Z])/gu)]
    .find((match) => (match.index ?? 0) >= 12 && (match.index ?? 0) < 180);
  const oneSentence = boundary?.index === undefined ? normalized : normalized.slice(0, boundary.index + boundary[0].length);
  return truncateUtf8(oneSentence || "暂无说明", maxBytes, "…");
}

export function modelDisplayName(model: string | null | undefined): string {
  if (!model) return "继承默认";
  return MODEL_LABELS[model.toLowerCase()] ?? model;
}

export function effortDisplayName(effort: string | null | undefined): string {
  if (!effort) return "默认";
  return EFFORT_LABELS[effort.toLowerCase()] ?? effort;
}

export function taskSchedulingSummary(status: TaskStatus, context: TaskSchedulingContext | null): string | null {
  if (!context) return null;
  if (status === "QUEUED" && context.queuePosition !== null) {
    const ahead = context.activeTasks + context.queuedAhead;
    if (ahead === 0) return `队列第 ${context.queuePosition} 位 · 等待调度`;
    const blocker = context.blockingStatus ? ` · 前方活动：${taskStatusLabel(context.blockingStatus)}` : "";
    return `队列第 ${context.queuePosition} 位 · 前方 ${ahead} 项${blocker}`;
  }
  if (["PREPARING", "RUNNING", "WAITING_APPROVAL", "CANCEL_REQUESTED"].includes(status)) {
    return context.queuedTasks > 0 ? `当前活动任务 · 后方 ${context.queuedTasks} 项等待` : "当前活动任务";
  }
  return null;
}

export function hasStructuredResult(result: string): boolean {
  return hasLegacyStructuredResult(result);
}

export function shouldDeliverResultFile(result: string): boolean {
  return Buffer.byteLength(result, "utf8") > LEGACY_INLINE_MAX_BYTES
    || result.split(/\r?\n/u).length > LEGACY_INLINE_MAX_LINES
    || hasStructuredResult(result);
}

export function summarizeResult(
  result: string,
  maxBytes = 1_200,
  options: { includeFileHint?: boolean } = {},
): string {
  const includeFileHint = options.includeFileHint ?? true;
  const summary = buildResultSummary(result, maxBytes, { includeFileHint });
  if (!includeFileHint || !shouldDeliverResultFile(result) || /result\.md/u.test(summary)) return summary;
  return truncateUtf8(`${summary}\n\n完整结果已整理到 \`result.md\`。`, maxBytes);
}
