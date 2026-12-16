import type { InboundCardAction, InboundEnvelope } from "../domain/types.js";
import type { ChannelIdentity, InboundChannelEvent, MessagePart } from "./types.js";

const MAX_ID_BYTES = 256;

function bounded(value: string, label: string): string {
  if (!value || Buffer.byteLength(value, "utf8") > MAX_ID_BYTES || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Invalid channel ${label}`);
  }
  return value;
}

export function validateChannelIdentity(identity: ChannelIdentity): ChannelIdentity {
  bounded(identity.installationId, "installation");
  bounded(identity.channelKind, "kind");
  bounded(identity.channelAccountId, "account");
  bounded(identity.conversation.id, "conversation");
  bounded(identity.senderIdentityId, "sender");
  if (!["direct", "group", "thread"].includes(identity.conversation.kind)) throw new Error("Invalid channel conversation kind");
  return identity;
}

/** Length-prefix all components so user-controlled separators cannot collide. */
export function genericEventKey(event: InboundChannelEvent): string {
  const identity = validateChannelIdentity(event.identity);
  const components = [identity.installationId, identity.channelKind, identity.channelAccountId,
    event.kind, event.kind === "message" ? event.providerMessageId : event.providerEventId];
  return components.map((value) => `${Buffer.byteLength(bounded(value, "event key"), "utf8")}:${value}`).join("");
}

/** Preserve the deployed WeCom keys. The claim remains in Batch/legacy/card storage. */
export function deployedWeComEventKey(event: InboundChannelEvent): string {
  if (event.identity.channelKind !== "wecom") throw new Error("Not a WeCom event");
  return event.kind === "message"
    ? [event.identity.installationId, event.identity.channelAccountId, event.providerMessageId].join("|")
    : [event.identity.installationId, event.identity.channelAccountId, "card", event.providerEventId].join("|");
}

function orderedParts(parts: readonly MessagePart[]): readonly MessagePart[] {
  if (parts.length > 100) throw new Error("Channel event has too many parts");
  const ordinals = new Set<number>();
  for (const part of parts) {
    if (!Number.isSafeInteger(part.ordinal) || part.ordinal < 0 || ordinals.has(part.ordinal)) {
      throw new Error("Channel event has invalid part order");
    }
    ordinals.add(part.ordinal);
  }
  return [...parts].sort((left, right) => left.ordinal - right.ordinal);
}

export function projectChannelMessage(event: Extract<InboundChannelEvent, { kind: "message" }>): InboundEnvelope {
  const identity = validateChannelIdentity(event.identity);
  bounded(event.providerMessageId, "message ID");
  const parts = orderedParts(event.parts);
  const bodyText = parts.filter((part): part is Extract<MessagePart, { kind: "text" }> => part.kind === "text")
    .map((part) => part.text).join("\n").trim();
  const quoteText = parts.filter((part): part is Extract<MessagePart, { kind: "quote" }> => part.kind === "quote")
    .map((part) => part.text).filter((value): value is string => !!value).join("\n");
  const text = [bodyText, quoteText].filter(Boolean).join("\n\n") || null;
  const attachments = parts.filter((part): part is Extract<MessagePart, { kind: "media" }> => part.kind === "media")
    .map((part) => ({ type: part.media.mediaKind, mediaRef: part.media, ...(part.name ? { originalName: part.name } : {}),
      receivedAt: event.occurredAt, urlExpiresAt: part.media.expiresAt }));
  const unsupported = parts.find((part): part is Extract<MessagePart, { kind: "unsupported" }> => part.kind === "unsupported");
  return {
    installationId: identity.installationId,
    botId: identity.channelAccountId,
    messageId: event.providerMessageId,
    requestId: event.eventRef,
    senderId: identity.senderIdentityId,
    chatType: identity.conversation.kind === "direct" ? "single" : "group",
    channelKey: identity.conversation.id,
    text,
    attachments,
    ...(unsupported ? { unsupportedType: unsupported.providerType } : {}),
    ...(event.reply ? { replyCapability: event.reply } : {}),
  };
}

export function projectChannelInteraction(event: Extract<InboundChannelEvent, { kind: "interaction" }>): InboundCardAction {
  const identity = validateChannelIdentity(event.identity);
  bounded(event.providerEventId, "interaction ID");
  bounded(event.cardInstanceId, "card instance ID");
  bounded(event.actionKey, "action key");
  return {
    installationId: identity.installationId,
    botId: identity.channelAccountId,
    eventId: event.providerEventId,
    requestId: event.eventRef,
    senderId: identity.senderIdentityId,
    chatType: identity.conversation.kind === "direct" ? "single" : "group",
    channelKey: identity.conversation.id,
    cardInstanceId: event.cardInstanceId,
    actionKey: event.actionKey,
    selectedItems: event.selectedItems.map((item) => ({ questionKey: item.questionKey, optionIds: [...item.optionIds] })),
    ...(event.reply ? { replyCapability: event.reply } : {}),
  };
}
