import type { DeliveryCapabilities, DeliveryPlan, MessageIntent } from "./contracts.js";

const CARD_INTENTS = new Set<MessageIntent["kind"]>([
  "task-acknowledged",
  "task-final",
  "task-status",
  "approval-required",
  "settings-summary",
]);

export function planDelivery(intent: MessageIntent, capabilities: DeliveryCapabilities): DeliveryPlan {
  const interactive = Boolean(intent.interactive && capabilities.cards && capabilities.interactiveCards);
  const card = capabilities.cards && (interactive || CARD_INTENTS.has(intent.kind));
  const priority = intent.kind === "task-final"
    ? "final"
    : intent.kind === "approval-required" || intent.kind === "input-required"
      ? "urgent"
      : intent.kind === "task-progress"
        ? "progress"
        : "normal";
  return {
    markdown: true,
    card,
    interactive,
    files: Boolean(intent.hasFiles && capabilities.files),
    stream: capabilities.stream && ["task-acknowledged", "task-progress", "task-final", "approval-required", "input-required"].includes(intent.kind),
    priority,
  };
}
