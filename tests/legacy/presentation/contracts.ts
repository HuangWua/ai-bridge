export type MessageTone =
  | "neutral"
  | "info"
  | "running"
  | "success"
  | "warning"
  | "danger"
  | "approval";

export type MessageIntentKind =
  | "task-acknowledged"
  | "task-progress"
  | "task-final"
  | "task-status"
  | "approval-required"
  | "input-required"
  | "settings-summary"
  | "artifact-delivery"
  | "attachment-management"
  | "notice";

export interface MessageIntent {
  kind: MessageIntentKind;
  tone: MessageTone;
  interactive?: boolean;
  hasFiles?: boolean;
}

export interface DeliveryCapabilities {
  cards: boolean;
  interactiveCards: boolean;
  files: boolean;
  stream: boolean;
}

export interface DeliveryPlan {
  markdown: true;
  card: boolean;
  interactive: boolean;
  files: boolean;
  stream: boolean;
  priority: "normal" | "progress" | "urgent" | "final";
}
