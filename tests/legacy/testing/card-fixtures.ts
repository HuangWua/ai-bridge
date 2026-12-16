// Pure wire fixtures for the archived interaction tests. No SDK client or network.
import type { TemplateCard, EventMessageWith, TemplateCardEventData, WsFrame } from "@wecom/aibot-node-sdk";
import type { TaskCard } from "../channel.js";
import type { InboundCardAction } from "../../../src/domain/types.js";
import { themeToken } from "../presentation/theme.js";

const WECOM_CARD_FALLBACK_URL = "https://work.weixin.qq.com/?from=openApi";
const RESPONSE_URL_TTL_MS = 60 * 60_000;
function clip(value: string, maxCharacters: number): string {
  const segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
  const characters = [...segmenter.segment(value)].map((item) => item.segment);
  return characters.length <= maxCharacters ? value : `${characters.slice(0, Math.max(1, maxCharacters - 1)).join("")}…`;
}

function requireOpaqueId(value: string, label: string): string {
  if (!/^[A-Za-z0-9_@-]{1,128}$/u.test(value)) throw new Error(`${label} must be a bounded opaque identifier`);
  return value;
}

export function buildWeComTaskCard(card: TaskCard): TemplateCard {
  const token = themeToken(card.tone ?? "info");
  const cardId = requireOpaqueId(card.cardId ?? card.taskId, "Card task_id");
  if ((card.actions?.length ?? 0) > 2) throw new Error("Card supports at most two primary buttons until a three-button layout is device-verified");
  if (card.selection && (card.actions?.length || !card.submitAction)) throw new Error("Selection cards require one submit action and no primary button list");
  if (!card.selection && card.submitAction) throw new Error("Submit action requires a card selection");
  const actionKeys = [
    ...(card.actions?.map((action) => requireOpaqueId(action.key, "Card action key")) ?? []),
    ...(card.submitAction ? [requireOpaqueId(card.submitAction.key, "Card submit action key")] : []),
  ];
  if (new Set(actionKeys).size !== actionKeys.length) throw new Error("Card action keys must be unique");
  const interactive = actionKeys.length > 0;
  const selection = card.selection;
  if (selection) {
    requireOpaqueId(selection.questionKey, "Card selection question key");
    if (selection.options.length < 1 || selection.options.length > 10) throw new Error("Card selection must contain between one and ten options");
    const optionIds = selection.options.map((option) => {
      if (!option.id || Buffer.byteLength(option.id, "utf8") > 128) throw new Error("Card selection option id must be between one and 128 bytes");
      return option.id;
    });
    if (new Set(optionIds).size !== optionIds.length) throw new Error("Card selection option ids must be unique");
    if (selection.selectedId && !optionIds.includes(selection.selectedId)) throw new Error("Card selection selected id must reference an available option");
  }
  return {
    card_type: selection || card.actions?.length ? "button_interaction" : "text_notice",
    source: { desc: token.sourceLabel, desc_color: token.sourceColor },
    main_title: { title: clip(card.title, 26), desc: clip(card.subtitle, 30) },
    ...(card.description.trim() ? { sub_title_text: clip(card.description, 112) } : {}),
    ...(card.fields.length ? {
      horizontal_content_list: card.fields.slice(0, 3).map((field) => ({
        keyname: clip(field.key, 5),
        value: clip(field.value, 26),
      })),
    } : {}),
    // WeCom requires text_notice cards to have a navigable card_action;
    // type=0 is accepted for button cards but rejected when replacing them
    // with a non-interactive text notice (errcode 42045).
    card_action: interactive
      ? { type: 0 }
      : { type: 1, url: WECOM_CARD_FALLBACK_URL },
    ...((selection || card.actions?.length) ? {
      button_list: (selection ? [card.submitAction!] : card.actions!).map((action) => ({
        text: clip(action.text, 10), key: action.key, ...(action.style ? { style: action.style } : {}),
      })),
    } : {}),
    ...(selection ? {
      button_selection: {
        question_key: selection.questionKey,
        title: clip(selection.title, 13),
        ...(selection.selectedId ? { selected_id: selection.selectedId } : {}),
        option_list: selection.options.map((option) => ({ id: option.id, text: clip(option.text, 10) })),
      },
    } : {}),
    task_id: cardId,
  };
}

function callbackTime(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return Date.now();
  return value < 10_000_000_000 ? value * 1_000 : value;
}

function hasProviderTime(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    && Math.abs(callbackTime(value) - Date.now()) < 24 * 60 * 60_000;
}

function requiredCallbackId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 128
    || /[\u0000-\u001f\u007f|]/u.test(value)) throw new Error(`WeCom ${label} is missing or invalid`);
  return value;
}

export function normalizeCardAction(frame: WsFrame<EventMessageWith<TemplateCardEventData>>): InboundCardAction {
  const body = frame.body;
  if (!body) throw new Error("WeCom card event has no body");
  const botId = requiredCallbackId(body.aibotid, "bot ID");
  const eventId = requiredCallbackId(body.msgid, "event ID");
  const requestId = requiredCallbackId(frame.headers?.req_id, "request ID");
  // Current WeCom callbacks wrap the card payload in
  // event.template_card_event, while SDK 1.0.7 still types and documents the
  // older flat event.task_id/event.event_key shape. Accept both wire formats
  // and keep the same strict validation below.
  const event = body.event as TemplateCardEventData & {
    selected_items?: { selected_item?: Array<{ question_key?: unknown; option_ids?: { option_id?: unknown } }> };
    template_card_event?: {
      task_id?: unknown;
      event_key?: unknown;
      selected_items?: { selected_item?: Array<{ question_key?: unknown; option_ids?: { option_id?: unknown } }> };
    };
  };
  const nested = event?.template_card_event;
  const cardInstanceId = typeof nested?.task_id === "string" ? nested.task_id : event?.task_id;
  const actionKey = typeof nested?.event_key === "string" ? nested.event_key : event?.event_key;
  const senderId = requiredCallbackId(body.from?.userid, "sender userid");
  if (!cardInstanceId || !/^[A-Za-z0-9_@-]{1,128}$/.test(cardInstanceId)) throw new Error("WeCom card event has an invalid task_id");
  if (!actionKey || Buffer.byteLength(actionKey, "utf8") > 1024 || !/^[A-Za-z0-9_@-]+$/.test(actionKey)) {
    throw new Error("WeCom card event has an invalid event_key");
  }
  if (body.chattype !== undefined && body.chattype !== "single" && body.chattype !== "group") throw new Error("WeCom card event has invalid chat type");
  if (body.chattype === undefined && body.chatid) throw new Error("WeCom card event has ambiguous chat type");
  const chatType = body.chattype === "group" ? "group" : "single";
  const channelKey = chatType === "group" ? requiredCallbackId(body.chatid, "group chat ID") : senderId;
  const selectedItems = (nested?.selected_items?.selected_item ?? event.selected_items?.selected_item ?? []).slice(0, 3).map((item) => {
    const questionKey = typeof item.question_key === "string" ? item.question_key : "";
    const optionIds = Array.isArray(item.option_ids?.option_id)
      ? item.option_ids.option_id.filter((value): value is string => typeof value === "string").slice(0, 20)
      : [];
    if (!questionKey || Buffer.byteLength(questionKey, "utf8") > 1024) throw new Error("WeCom card event has invalid selected_items");
    if (optionIds.some((value) => !value || Buffer.byteLength(value, "utf8") > 128)) throw new Error("WeCom card event has invalid selected_items");
    return { questionKey, optionIds };
  });
  const eventBody = body as typeof body & { response_url?: unknown; create_time?: unknown };
  const responseUrl = typeof eventBody.response_url === "string" && eventBody.response_url ? eventBody.response_url : undefined;
  return {
    installationId: "",
    botId,
    eventId,
    requestId,
    senderId,
    chatType,
    channelKey,
    cardInstanceId,
    actionKey,
    ...(selectedItems.length ? { selectedItems } : {}),
    ...(responseUrl && hasProviderTime(eventBody.create_time) ? {
      responseUrl,
      responseUrlExpiresAt: new Date(callbackTime(eventBody.create_time) + RESPONSE_URL_TTL_MS).toISOString(),
    } : {}),
    rawReplyContext: frame,
  };
}
