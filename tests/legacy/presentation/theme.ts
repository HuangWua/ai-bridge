import type { DeliveryStatus, TaskStatus } from "../../../src/domain/types.js";
import type { MessageTone } from "./contracts.js";

export interface ThemeToken {
  symbol: string;
  sourceColor: 0 | 1 | 2 | 3;
  sourceLabel: string;
}

export const PROFESSIONAL_THEME: Readonly<Record<MessageTone, ThemeToken>> = {
  neutral: { symbol: "•", sourceColor: 0, sourceLabel: "AI Bridge · 企微助手" },
  info: { symbol: "💡", sourceColor: 1, sourceLabel: "AI Bridge · 信息" },
  // Queued receipts and running snapshots share this tone. Only the title identifies the state.
  running: { symbol: "⏳", sourceColor: 1, sourceLabel: "AI Bridge · 任务进度" },
  success: { symbol: "✅", sourceColor: 3, sourceLabel: "AI Bridge · 已完成" },
  warning: { symbol: "⚠️", sourceColor: 2, sourceLabel: "AI Bridge · 需要注意" },
  danger: { symbol: "❌", sourceColor: 2, sourceLabel: "AI Bridge · 发生错误" },
  approval: { symbol: "🔐", sourceColor: 2, sourceLabel: "AI Bridge · 等待确认" },
};

const STATUS_LABELS: Readonly<Record<TaskStatus, string>> = {
  RECEIVED: "已接收",
  QUEUED: "排队中",
  PREPARING: "准备中",
  RUNNING: "运行中",
  WAITING_APPROVAL: "等待审批/回答",
  WAITING_INPUT: "等待补充",
  SUCCEEDED: "回复已完成",
  FAILED: "失败",
  CANCEL_REQUESTED: "正在停止",
  CANCELLED: "已停止",
  NEEDS_RECONCILIATION: "待核对",
};

const STATUS_HEADLINES: Readonly<Record<TaskStatus, string>> = {
  RECEIVED: "任务已接收",
  QUEUED: "任务已受理",
  PREPARING: "正在准备",
  RUNNING: "正在执行",
  WAITING_APPROVAL: "需要你的确认",
  WAITING_INPUT: "等你补充",
  SUCCEEDED: "本轮回复已完成",
  FAILED: "任务执行失败",
  CANCEL_REQUESTED: "正在停止任务",
  CANCELLED: "任务已停止",
  NEEDS_RECONCILIATION: "任务需要核对",
};

const STATUS_TONES: Readonly<Record<TaskStatus, MessageTone>> = {
  RECEIVED: "info",
  QUEUED: "running",
  PREPARING: "running",
  RUNNING: "running",
  WAITING_APPROVAL: "approval",
  WAITING_INPUT: "warning",
  SUCCEEDED: "success",
  FAILED: "danger",
  CANCEL_REQUESTED: "warning",
  CANCELLED: "neutral",
  NEEDS_RECONCILIATION: "warning",
};

const DELIVERY_STATUS_LABELS: Readonly<Record<DeliveryStatus, string>> = {
  NOT_STARTED: "未开始",
  PENDING: "投递中",
  DELIVERED: "已送达",
  FAILED: "待重试",
  UNCERTAIN: "待核对",
};

export function themeToken(tone: MessageTone): ThemeToken {
  return PROFESSIONAL_THEME[tone];
}

export function taskStatusLabel(status: TaskStatus, phase?: string): string {
  if (status === "WAITING_APPROVAL" && phase === "等待本人回答") return "等待补充信息";
  if (status === "SUCCEEDED" && ["流程受阻", "流程等待确认"].includes(phase ?? "")) return phase!;
  return STATUS_LABELS[status];
}

export function taskStatusHeadline(status: TaskStatus, phase?: string): string {
  if (status === "WAITING_APPROVAL" && phase === "等待本人回答") return "请补充信息";
  if (status === "SUCCEEDED" && ["流程受阻", "流程等待确认"].includes(phase ?? "")) return phase!;
  return STATUS_HEADLINES[status];
}

export function taskStatusTone(status: TaskStatus, phase?: string): MessageTone {
  if (status === "WAITING_APPROVAL" && phase === "等待本人回答") return "info";
  if (status === "SUCCEEDED" && phase === "流程受阻") return "warning";
  if (status === "SUCCEEDED" && phase === "流程等待确认") return "approval";
  return STATUS_TONES[status];
}

export function deliveryStatusLabel(status: DeliveryStatus): string {
  return DELIVERY_STATUS_LABELS[status];
}

export function themedLabel(label: string, tone: MessageTone, symbols = true): string {
  return symbols ? `${themeToken(tone).symbol} ${label}` : label;
}
