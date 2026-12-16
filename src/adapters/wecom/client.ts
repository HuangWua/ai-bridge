import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { BridgeWSClient, notSentReason, transferFile } from "./sdk.js";
import {
  generateReqId,
  decryptFile,
  type BaseMessage,
  type Logger as WeComLogger,
  type MixedMessage,
  type WsFrame,
  type WSClient,
} from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import { WECOM_STREAM_HARD_LIMIT_BYTES, type BridgeConfig } from "../../config/schema.js";
import type { ChannelDelivery, ChannelHealth, ChannelIdentity, ChannelMediaRef, DeliveryReceipt, DownloadedMedia, InboundChannelEvent, MessagePart, ReplyCapability } from "../../channels/types.js";
import { SecureWeComDownloader } from "../../attachments/download.js";
import { diagnosticError, diagnosticRef } from "../../diagnostics/error.js";
import type { InboundAttachment, InboundEnvelope } from "../../domain/types.js";
import { safeError } from "../../security/redaction.js";
import { truncateUtf8 } from "../../utils/text.js";
import { opaqueId } from "../../utils/ids.js";
import { DeliveryFailure, deliveryFailureKind, type ReplyChannel, type ReplyChannelOptions, type WeComAdapter, type WeComAdapterEvents } from "./types.js";

const RESPONSE_URL_HOST = "qyapi.weixin.qq.com";
const RESPONSE_URL_PATH = "/cgi-bin/aibot/response";
const MEDIA_URL_TTL_MS = 5 * 60_000;
const RECEIVED_MEDIA_TTL_MS = 2 * 60_000;
const RESPONSE_URL_TTL_MS = 60 * 60_000;
// A live authenticated callback may omit create_time. Keep its process-local
// reply window bounded while allowing the documented long-running task path.
const RECEIVED_REPLY_TTL_MS = 15 * 60_000;
const RESPONSE_URL_TIMEOUT_MS = 10_000;
type NewMessagePart = MessagePart extends infer Part ? Part extends MessagePart ? Omit<Part, "ordinal"> : never : never;

function sdkLogMessage(value: unknown): string {
  return safeError(value)
    .replace(/(\bbody=)[\s\S]*$/i, "$1[REDACTED]")
    .replace(/(\burl=)[^\s,]+/gi, "$1[REDACTED]")
    .replace(/(\bfilename=).*?(?=,\s*size=|$)/gi, "$1[REDACTED]")
    .replace(/\b(reqId|upload_id|media_id)=[^\s,]+/gi, "$1=[REDACTED]");
}

function sdkLogArgs(message: unknown, args: unknown[]): unknown {
  if (/unknown frame|invalid message format|event callback without eventtype/i.test(String(message))) {
    return { argumentCount: args.length, payload: "[REDACTED]" };
  }
  return {
    argumentCount: args.length,
    argumentTypes: args.slice(0, 12).map((value) => Array.isArray(value) ? "array" : value === null ? "null" : typeof value),
  };
}

function sdkLogger(logger: Logger): WeComLogger {
  return {
    debug(message, ...args) { logger.debug({ component: "wecom-sdk", args: sdkLogArgs(message, args) }, sdkLogMessage(message)); },
    info(message, ...args) { logger.info({ component: "wecom-sdk", args: sdkLogArgs(message, args) }, sdkLogMessage(message)); },
    warn(message, ...args) { logger.warn({ component: "wecom-sdk", args: sdkLogArgs(message, args) }, sdkLogMessage(message)); },
    error(message, ...args) { logger.error({ component: "wecom-sdk", args: sdkLogArgs(message, args) }, sdkLogMessage(message)); },
  };
}

function deliveryFailure(error: unknown, fallbackKind: "not-sent" | "uncertain" = "uncertain"): DeliveryFailure {
  if (error instanceof DeliveryFailure) return error;
  const reason = notSentReason(error);
  if (reason) return new DeliveryFailure("Reply unavailable", "not-sent", undefined, reason);
  if (isExplicitWeComRejection(error)) {
    return new DeliveryFailure("WeCom rejected the message", "rejected", { cause: error });
  }
  const message = safeError(error).toLowerCase();
  if (message.includes("websocket not connected") || message.includes("reply queue") && message.includes("exceeds max size")) {
    return new DeliveryFailure("WeCom message was not sent", "not-sent", { cause: error });
  }
  if (message.includes("ack timeout") || message.includes("disconnected")) {
    return new DeliveryFailure("WeCom message delivery is uncertain", "uncertain", { cause: error });
  }
  return new DeliveryFailure(
    fallbackKind === "not-sent" ? "WeCom message was not sent" : "WeCom message delivery is uncertain",
    fallbackKind,
    { cause: error },
  );
}

function parseResponseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new DeliveryFailure("WeCom response URL is invalid", "not-sent", { cause: error });
  }
  if (
    url.protocol !== "https:"
    || url.hostname.toLowerCase() !== RESPONSE_URL_HOST
    || url.port !== ""
    || url.username !== ""
    || url.password !== ""
    || url.pathname !== RESPONSE_URL_PATH
    || url.hash !== ""
  ) {
    throw new DeliveryFailure("WeCom response URL is outside the allowed endpoint", "not-sent");
  }
  return url;
}

type ResponseUrlFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export async function postResponseUrl(
  responseUrl: string,
  content: string,
  fetchImpl: ResponseUrlFetch = fetch,
): Promise<void> {
  const url = parseResponseUrl(responseUrl);
  const payload = { msgtype: "markdown", markdown: { content } };
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(RESPONSE_URL_TIMEOUT_MS),
    });
  } catch (error) {
    // Once fetch starts, a transport failure cannot prove whether WeCom
    // accepted the request. Treat it as ambiguous and never blind-retry it on
    // another channel.
    throw new DeliveryFailure("WeCom response URL delivery is uncertain", "uncertain", { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 500) {
      throw new DeliveryFailure("WeCom response URL server acknowledgement is uncertain", "uncertain");
    }
    throw new DeliveryFailure("WeCom response URL rejected the message", "rejected");
  }
  let acknowledgement: unknown = null;
  try {
    const text = await response.text();
    acknowledgement = text ? JSON.parse(text) : null;
  } catch (error) {
    throw new DeliveryFailure("WeCom response URL acknowledgement is invalid", "uncertain", { cause: error });
  }
  const errcode = acknowledgement && typeof acknowledgement === "object" && !Array.isArray(acknowledgement)
    ? (acknowledgement as { errcode?: unknown }).errcode : undefined;
  if (typeof errcode !== "number" || !Number.isSafeInteger(errcode)) {
    throw new DeliveryFailure("WeCom response URL acknowledgement is invalid", "uncertain");
  }
  if (errcode !== 0) {
    throw new DeliveryFailure("WeCom response URL rejected the message", "rejected");
  }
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

function appendMediaAttachment(
  attachments: InboundAttachment[],
  type: "image" | "file",
  media: { url?: unknown; aeskey?: unknown; filename?: unknown; name?: unknown } | undefined,
  receivedAt: string,
  urlExpiresAt: string,
  fallbackName: string,
): boolean {
  if (!media || typeof media.url !== "string" || !media.url
    || typeof media.aeskey !== "string" || !media.aeskey) return false;
  const originalName = typeof media.filename === "string"
    ? media.filename
    : typeof media.name === "string"
      ? media.name
      : fallbackName;
  attachments.push({
    type,
    url: media.url,
    aesKey: media.aeskey,
    originalName,
    receivedAt,
    urlExpiresAt,
  });
  return true;
}

function quoteContent(body: BaseMessage, attachments: InboundAttachment[], receivedAt: string, urlExpiresAt: string): string | null {
  const quote = body.quote;
  if (!quote) return null;
  if (quote.msgtype === "text" && quote.text?.content) return `引用内容：${quote.text.content}`;
  if (quote.msgtype === "voice" && quote.voice?.content) return `引用语音：${quote.voice.content}`;
  if (quote.msgtype === "image") appendMediaAttachment(attachments, "image", quote.image, receivedAt, urlExpiresAt, "quoted-image");
  if (quote.msgtype === "file") appendMediaAttachment(attachments, "file", quote.file, receivedAt, urlExpiresAt, "quoted-file");
  if (quote.msgtype === "mixed" && quote.mixed?.msg_item) {
    const text = quote.mixed.msg_item
      .filter((item) => item.msgtype === "text" && item.text?.content)
      .map((item) => item.text!.content)
      .join("\n")
      .trim();
    for (const item of quote.mixed.msg_item) {
      if (item.msgtype === "image") appendMediaAttachment(attachments, "image", item.image, receivedAt, urlExpiresAt, "quoted-image");
    }
    return text ? `引用内容：${text}` : null;
  }
  return null;
}

function incompleteMedia(body: BaseMessage): boolean {
  const valid = (media: { url?: unknown; aeskey?: unknown } | undefined) =>
    typeof media?.url === "string" && !!media.url && typeof media.aeskey === "string" && !!media.aeskey;
  if (body.msgtype === "image" && !valid(body.image)) return true;
  if (body.msgtype === "file" && !valid(body.file)) return true;
  if (body.msgtype === "mixed") {
    const items = (body as MixedMessage).mixed?.msg_item;
    if (!Array.isArray(items) || items.some((item) => item.msgtype !== "text" && item.msgtype !== "image")) return true;
    if (items.some((item) => item.msgtype === "image" && !valid(item.image))) return true;
  }
  const quote = body.quote;
  if (quote?.msgtype === "image" && !valid(quote.image)) return true;
  if (quote?.msgtype === "file" && !valid(quote.file)) return true;
  if (quote?.msgtype === "mixed") {
    const items = quote.mixed?.msg_item;
    if (!Array.isArray(items) || items.some((item) => item.msgtype !== "text" && item.msgtype !== "image")) return true;
    if (items.some((item) => item.msgtype === "image" && !valid(item.image))) return true;
  }
  return !!quote && !["text", "voice", "image", "file", "mixed"].includes(quote.msgtype);
}

export function normalize(frame: WsFrame<BaseMessage>, trustedReceivedAt?: number): InboundEnvelope {
  const body = frame.body;
  if (!body) throw new Error("WeCom message has no body");
  const botId = requiredCallbackId(body.aibotid, "bot ID");
  const messageId = requiredCallbackId(body.msgid, "message ID");
  const requestId = requiredCallbackId(frame.headers?.req_id, "request ID");
  const senderId = requiredCallbackId(body.from?.userid, "sender userid");
  if (body.chattype !== "single" && body.chattype !== "group") throw new Error("WeCom message has invalid chat type");
  const chatType = body.chattype;
  const channelKey = chatType === "group" ? requiredCallbackId(body.chatid, "group chat ID") : senderId;
  const attachments: InboundAttachment[] = [];
  const providerTime = hasProviderTime(body.create_time);
  const mediaBaseTime = providerTime ? callbackTime(body.create_time)
    : body.create_time === undefined && trustedReceivedAt !== undefined ? trustedReceivedAt : Date.now();
  const receivedAt = new Date(mediaBaseTime).toISOString();
  const urlExpiresAt = new Date(mediaBaseTime + (providerTime ? MEDIA_URL_TTL_MS : RECEIVED_MEDIA_TTL_MS)).toISOString();
  let messageText: string | null = null;
  if (body.msgtype === "text" && body.text && typeof body.text.content === "string") {
    messageText = body.text.content;
  } else if (body.msgtype === "mixed") {
    const mixed = body as MixedMessage;
    const textParts: string[] = [];
    for (const item of mixed.mixed.msg_item) {
      if (item.msgtype === "text" && item.text?.content) textParts.push(item.text.content);
      if (item.msgtype === "image") appendMediaAttachment(attachments, "image", item.image, receivedAt, urlExpiresAt, "image");
    }
    messageText = textParts.join("\n").trim() || null;
  } else if (body.msgtype === "image") appendMediaAttachment(attachments, "image", body.image, receivedAt, urlExpiresAt, "image");
  else if (body.msgtype === "file") appendMediaAttachment(attachments, "file", body.file, receivedAt, urlExpiresAt, "file");
  else if (body.msgtype === "voice" && typeof body.voice?.content === "string") messageText = body.voice.content.trim() || null;
  const quoted = quoteContent(body, attachments, receivedAt, urlExpiresAt);
  if (quoted) messageText = [messageText, quoted].filter(Boolean).join("\n\n");
  const responseUrl = typeof body.response_url === "string" && body.response_url ? body.response_url : undefined;
  const supported = new Set(["text", "mixed", "image", "file", "voice"]);
  const mediaTimeVerified = providerTime
    || (body.create_time === undefined && trustedReceivedAt !== undefined);
  const mediaIncomplete = incompleteMedia(body) || (!!attachments.length && !mediaTimeVerified);
  return {
    installationId: "",
    botId,
    messageId,
    requestId,
    senderId,
    chatType,
    channelKey,
    text: messageText,
    attachments,
    ...(responseUrl && hasProviderTime(body.create_time) ? {
      responseUrl,
      responseUrlExpiresAt: new Date(callbackTime(body.create_time) + RESPONSE_URL_TTL_MS).toISOString(),
    } : {}),
    ...(!supported.has(body.msgtype) ? { unsupportedType: body.msgtype }
      : mediaIncomplete ? { unsupportedType: "incomplete-media" }
        : body.msgtype === "voice" && !messageText ? { unsupportedType: "voice-without-transcript" } : {}),
    rawReplyContext: frame,
  };
}

export class WeComReplyChannel implements ReplyChannel {
  private fallbackUsed = false;

  constructor(
    readonly streamId: string,
    private readonly client: WSClient,
    private readonly frame: WsFrame,
    private readonly byteBudget: number,
    private readonly logger: Logger,
    private readonly responseUrl: string | undefined = undefined,
    private readonly responseUrlExpiresAt: string | undefined = undefined,
    private readonly responseSender: ((responseUrl: string, content: string) => Promise<void>) | undefined = undefined,
    private readonly fileAckTimeoutMs = 30_000,
  ) {}

  get hasFallback(): boolean {
    if (this.fallbackUsed || !this.responseUrl || !this.responseSender || !this.responseUrlExpiresAt) return false;
    const expiresAt = new Date(this.responseUrlExpiresAt).getTime();
    return Number.isFinite(expiresAt) && expiresAt > Date.now();
  }

  async sendFallback(content: string): Promise<void> {
    if (!this.hasFallback || !this.responseUrl || !this.responseSender) {
      throw new DeliveryFailure("WeCom response URL is missing, expired, or already consumed", "not-sent");
    }
    // response_url is single-use. Claim it before the request starts and never
    // retry the same secret, including after an ambiguous transport failure.
    this.fallbackUsed = true;
    await this.responseSender(this.responseUrl, truncateUtf8(content, this.byteBudget));
  }

  async update(content: string, finish = false, guaranteed = false): Promise<"sent" | "skipped"> {
    const safe = truncateUtf8(content, this.byteBudget);
    if (guaranteed || finish) {
      try {
        await this.client.replyStream(this.frame, this.streamId, safe, finish);
      } catch (error) {
        throw deliveryFailure(error);
      }
      return "sent";
    }
    let result: Awaited<ReturnType<WSClient["replyStreamNonBlocking"]>>;
    try {
      result = await this.client.replyStreamNonBlocking(this.frame, this.streamId, safe, finish);
    } catch (error) {
      throw deliveryFailure(error);
    }
    return result === "skipped" ? "skipped" : "sent";
  }

  async sendFile(filePath: string, filename: string): Promise<void> {
    const data = await readFile(filePath);
    await transferFile({ client: this.client, logger: this.logger, bytes: data, filename: path.basename(filename),
      destination: this.frame, timeoutMs: this.fileAckTimeoutMs, failure: deliveryFailure });
  }
}

export async function sendReplyWithFallback(channel: ReplyChannel, content: string): Promise<void> {
  try {
    await channel.update(content, true, true);
  } catch (error) {
    const kind = deliveryFailureKind(error) ?? "uncertain";
    if (kind === "uncertain" || !channel.hasFallback) throw error;
    await channel.sendFallback(content);
  }
}

function isExplicitWeComRejection(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  const value = error as { errcode?: unknown };
  return typeof value.errcode === "number" && value.errcode !== 0;
}

export class WeComBotClient extends EventEmitter implements WeComAdapter {
  readonly kind = "wecom";
  private readonly client: WSClient;
  private readonly mediaDownloader: SecureWeComDownloader;
  private inboundHandler: ((event: InboundChannelEvent) => Promise<void>) | null = null;
  private readonly replyContexts = new Map<string, { identity: ChannelIdentity; expiresAt: number; responseUrlUsed: boolean;
    envelope: InboundEnvelope }>();
  private readonly mediaContexts = new Map<string, { identity: ChannelIdentity; expiresAt: number; attachment: InboundAttachment }>();
  private readonly streamContexts = new Map<string, { channel: ReplyChannel; final: boolean; tail: Promise<unknown> }>();
  private lifecycle: ChannelHealth["state"] = "STOPPED";
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private isAuthenticated = false;

  constructor(
    private readonly config: BridgeConfig,
    private readonly botId: string,
    botSecret: string,
    private readonly logger: Logger,
    private readonly authorizeMemberDelivery?: (taskId: string, senderId: string) => boolean,
  ) {
    super();
    this.mediaDownloader = new SecureWeComDownloader(config, { decrypt: decryptFile });
    this.on("error", (error) => this.logger.error({ event: "wecom.client.error", error: safeError(error) }, "WeCom client error"));
    this.client = new BridgeWSClient({
      fileAckTimeoutMs: config.wecom.fileAckTimeoutMs,
      botId,
      secret: botSecret,
      maxReconnectAttempts: -1,
      maxAuthFailureAttempts: 3,
      // Let the SDK retry even if the WebSocket handshake never completes.
      wsOptions: { handshakeTimeout: 10_000 },
      heartbeatInterval: 30_000,
      requestTimeout: 10_000,
      maxReplyQueueSize: 50,
      logger: sdkLogger(logger),
    });
    this.client.on("connected", () => {
      this.logger.info({ event: "wecom.transport.connected", outcome: "succeeded" }, "WeCom transport connected");
      this.emit("connected");
    });
    this.client.on("authenticated", () => {
      this.isAuthenticated = true;
      this.lifecycle = "READY";
      this.logger.info({ event: "wecom.transport.authenticated", outcome: "succeeded" }, "WeCom transport authenticated");
      this.emit("authenticated");
    });
    this.client.on("disconnected", (reason) => {
      this.isAuthenticated = false;
      if (this.lifecycle !== "STOPPED") this.lifecycle = "DISCONNECTED";
      this.logger.warn({ event: "wecom.transport.disconnected", outcome: "failed", reason: safeError(reason) }, "WeCom transport disconnected");
      this.emit("disconnected", reason);
    });
    this.client.on("error", (error) => this.emit("error", error));
    this.client.on("message", (frame) => {
      try {
        // Only an authenticated, currently connected SDK callback can use the
        // local receipt clock when this optional provider field is absent.
        const trustedReceivedAt = this.connected && frame.body?.create_time === undefined ? Date.now() : undefined;
        const envelope = normalize(frame, trustedReceivedAt);
        envelope.installationId = this.config.installationId;
        this.dispatchInbound(this.messageEvent(envelope, frame, trustedReceivedAt));
      } catch (error) {
        this.logger.warn({ event: "wecom.inbound.malformed", outcome: "discarded", error: safeError(error) }, "Rejected malformed WeCom message");
      }
    });
  }

  override on<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this {
    return super.on(event, listener);
  }

  override off<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this {
    return super.off(event, listener);
  }

  health(): ChannelHealth {
    return { state: this.connected ? "READY" : this.lifecycle };
  }

  declaredCapabilities(): ReadonlySet<string> {
    return new Set([
      "C-IN-TEXT", "C-IN-MIXED", "C-IN-FILE", "C-IN-VOICE", "C-IN-QUOTE",
      "C-REPLY-STREAM",
      "C-PROACTIVE-TEXT/FILE", "C-RESPONSE-URL", "C-LIMITS",
    ]);
  }

  onInbound(handler: (event: InboundChannelEvent) => Promise<void>): () => void {
    if (this.inboundHandler) throw new Error("A ChannelAdapter has one authoritative inbound handler");
    this.inboundHandler = handler;
    return () => { if (this.inboundHandler === handler) this.inboundHandler = null; };
  }

  private dispatchInbound(event: InboundChannelEvent): void {
    if (!this.inboundHandler) return;
    try {
      void Promise.resolve(this.inboundHandler(event)).catch((error: unknown) => {
        this.logger.warn({ event: "channel.inbound.handler_failed", eventRef: event.eventRef,
          error: diagnosticError(error) }, "Channel inbound handler failed before or after route acceptance");
      });
    } catch (error) {
      this.logger.warn({ event: "channel.inbound.handler_failed", eventRef: event.eventRef,
        error: diagnosticError(error) }, "Channel inbound handler failed before route acceptance");
    }
  }

  private identity(botId: string, senderId: string, chatType: "single" | "group", channelKey: string): ChannelIdentity {
    return { installationId: this.config.installationId, channelKind: this.kind,
      channelAccountId: botId, conversation: { kind: chatType === "single" ? "direct" : "group", id: channelKey },
      senderIdentityId: senderId };
  }

  private pruneContexts(): void {
    const now = Date.now();
    for (const [key, value] of this.replyContexts) if (value.expiresAt <= now) this.replyContexts.delete(key);
    for (const [key, value] of this.mediaContexts) if (value.expiresAt <= now) this.mediaContexts.delete(key);
    for (const key of this.streamContexts.keys()) if (!this.replyContexts.has(key.split("\u001f", 1)[0]!)) this.streamContexts.delete(key);
  }

  private replyCapability(identity: ChannelIdentity, occurredAt: number, envelope: InboundEnvelope,
    ttlMs = RESPONSE_URL_TTL_MS): ReplyCapability | undefined {
    if (!Number.isFinite(occurredAt) || occurredAt <= Date.now() - ttlMs) return undefined;
    const expiresAt = occurredAt + ttlMs;
    const handle = opaqueId();
    this.replyContexts.set(handle, { identity, expiresAt, responseUrlUsed: false, envelope });
    return { handle, expiresAt: new Date(expiresAt).toISOString(), actions: ["text", "stream", "file"] };
  }

  private messageEvent(envelope: InboundEnvelope, frame: WsFrame<BaseMessage>, trustedReceivedAt?: number): InboundChannelEvent {
    this.pruneContexts();
    const body = frame.body!;
    const identity = this.identity(envelope.botId, envelope.senderId, envelope.chatType, envelope.channelKey);
    const providerTime = hasProviderTime(body.create_time);
    const receivedTimeVerified = body.create_time === undefined && trustedReceivedAt !== undefined;
    const occurredAt = providerTime ? callbackTime(body.create_time) : trustedReceivedAt ?? Date.now();
    const attachments = [...envelope.attachments];
    const parts: MessagePart[] = [];
    const add = (part: NewMessagePart) => parts.push({ ...part, ordinal: parts.length } as MessagePart);
    const media = (origin: "body" | "quote") => {
      const attachment = attachments.shift();
      if (!attachment?.url || !attachment.aesKey || (!providerTime && !receivedTimeVerified)) {
        add({ kind: "unsupported", providerType: "incomplete-media" });
        return;
      }
      const expiresAt = new Date(attachment.urlExpiresAt ?? 0).getTime();
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        add({ kind: "unsupported", providerType: "expired-media" });
        return;
      }
      const handle = opaqueId();
      this.mediaContexts.set(handle, { identity, expiresAt, attachment });
      add({ kind: "media", media: { handle, expiresAt: new Date(expiresAt).toISOString(), mediaKind: attachment.type },
        origin, ...(attachment.originalName ? { name: attachment.originalName } : {}) });
    };
    if (body.msgtype === "text") {
      if (typeof body.text?.content === "string") add({ kind: "text", text: body.text.content, source: "typed" });
      else add({ kind: "unsupported", providerType: "invalid-text" });
    } else if (body.msgtype === "mixed") {
      for (const item of (body as MixedMessage).mixed?.msg_item ?? []) {
        if (item.msgtype === "text" && typeof item.text?.content === "string") add({ kind: "text", text: item.text.content, source: "mixed" });
        else if (item.msgtype === "image") media("body");
        else add({ kind: "unsupported", providerType: "mixed-part" });
      }
    } else if (body.msgtype === "image" || body.msgtype === "file") media("body");
    else if (body.msgtype === "voice" && envelope.text) add({ kind: "text", text: body.voice?.content?.trim() ?? "", source: "voice-transcript" });
    else add({ kind: "unsupported", providerType: body.msgtype });
    const quote = body.quote;
    if (quote?.msgtype === "text" && quote.text?.content) add({ kind: "quote", text: `引用内容：${quote.text.content}` });
    else if (quote?.msgtype === "voice" && quote.voice?.content) add({ kind: "quote", text: `引用语音：${quote.voice.content}` });
    else if (quote?.msgtype === "image" || quote?.msgtype === "file") media("quote");
    else if (quote?.msgtype === "mixed") {
      const text = quote.mixed?.msg_item?.filter((item) => item.msgtype === "text" && item.text?.content)
        .map((item) => item.text!.content).join("\n").trim();
      if (text) add({ kind: "quote", text: `引用内容：${text}` });
      for (const item of quote.mixed?.msg_item ?? []) {
        if (item.msgtype === "image") media("quote");
        else if (item.msgtype !== "text") add({ kind: "unsupported", providerType: "quote-part" });
      }
    } else if (quote) add({ kind: "unsupported", providerType: "quote-part" });
    if (envelope.unsupportedType && !parts.some((part) => part.kind === "unsupported")) {
      add({ kind: "unsupported", providerType: envelope.unsupportedType });
    }
    const reply = providerTime
      ? this.replyCapability(identity, occurredAt, envelope)
      : receivedTimeVerified
        ? this.replyCapability(identity, occurredAt, envelope, RECEIVED_REPLY_TTL_MS)
        : undefined;
    if (!reply) {
      this.logger.warn({
        event: "channel.reply.capability_unavailable", outcome: "skipped",
        eventRef: diagnosticRef("channel-message", envelope.messageId, identity.installationId),
        reason: providerTime ? "provider-timestamp-expired" : "provider-timestamp-unverified",
        timestampType: typeof body.create_time,
      }, "Inbound message has no safe reply capability");
    }
    return { kind: "message", identity, providerMessageId: envelope.messageId,
      occurredAt: new Date(occurredAt).toISOString(), timeSource: providerTime ? "provider" : "received",
      parts, ...(reply ? { reply } : {}), eventRef: diagnosticRef("channel-message", envelope.messageId, identity.installationId) };
  }

  get connected(): boolean {
    return this.client.isConnected && this.isAuthenticated;
  }

  async start(): Promise<void> {
    if (this.connected) return;
    if (this.startPromise) return this.startPromise;
    if (this.stopPromise) await this.stopPromise;
    this.lifecycle = "STARTING";
    const operation = this.startOnce();
    this.startPromise = operation;
    try { await operation; } finally { if (this.startPromise === operation) this.startPromise = null; }
  }

  private async startOnce(): Promise<void> {
    let cleanup: () => void = () => undefined;
    const authenticated = new Promise<void>((resolve, reject) => {
      const onAuthenticated = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        if (error.name.includes("Auth") || error.message.toLowerCase().includes("auth")) {
          cleanup();
          reject(error);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("WeCom authentication timed out"));
      }, 20_000);
      cleanup = () => {
        clearTimeout(timer);
        this.off("authenticated", onAuthenticated);
        this.off("error", onError);
      };
      this.once("authenticated", onAuthenticated);
      this.on("error", onError);
    });
    try {
      this.client.connect();
      await authenticated;
    } catch (error) {
      cleanup();
      this.client.disconnect();
      this.isAuthenticated = false;
      this.lifecycle = "STOPPED";
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const operation = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => undefined);
      this.lifecycle = "STOPPED";
      this.client.disconnect();
      this.isAuthenticated = false;
      this.replyContexts.clear();
      this.mediaContexts.clear();
      this.streamContexts.clear();
    })();
    this.stopPromise = operation;
    try { await operation; } finally { if (this.stopPromise === operation) this.stopPromise = null; }
  }

  private sameIdentity(left: ChannelIdentity, right: ChannelIdentity): boolean {
    return left.installationId === right.installationId && left.channelKind === right.channelKind
      && left.channelAccountId === right.channelAccountId && left.senderIdentityId === right.senderIdentityId
      && left.conversation.kind === right.conversation.kind && left.conversation.id === right.conversation.id;
  }

  private resolveReply(capability: ReplyCapability, identity: ChannelIdentity, action: ReplyCapability["actions"][number]) {
    const context = this.replyContexts.get(capability.handle);
    const expiresAt = new Date(capability.expiresAt).getTime();
    if (identity.installationId !== this.config.installationId || identity.channelKind !== this.kind
      || identity.channelAccountId !== this.botId || !context || !this.sameIdentity(context.identity, identity)
      || !capability.actions.includes(action)
      || !Number.isFinite(expiresAt) || expiresAt !== context.expiresAt || expiresAt <= Date.now()) {
      throw new DeliveryFailure("Reply capability is missing, expired, or bound to another conversation", "not-sent");
    }
    return context;
  }

  async fetchMedia(reference: ChannelMediaRef, identity: ChannelIdentity): Promise<DownloadedMedia> {
    const context = this.mediaContexts.get(reference.handle);
    const expiresAt = new Date(reference.expiresAt).getTime();
    if (!context || !this.sameIdentity(context.identity, identity) || reference.mediaKind !== context.attachment.type
      || expiresAt !== context.expiresAt || expiresAt <= Date.now()) {
      throw new Error("Media capability is missing, expired, or bound to another conversation");
    }
    // One use, claimed before IO. The downloader owns bounded retries within this attempt.
    this.mediaContexts.delete(reference.handle);
    if (!context.attachment.url || !context.attachment.aesKey) throw new Error("Media transport context is incomplete");
    const result = await this.mediaDownloader.download(context.attachment.url, context.attachment.aesKey,
      { urlExpiresAt: reference.expiresAt });
    return { bytes: result.buffer, ...(result.filename ? { suggestedName: result.filename } : {}),
      ...(result.contentType ? { contentType: result.contentType } : {}) };
  }

  private assertProactiveTarget(identity: ChannelIdentity, tracking: ChannelDelivery["tracking"]): string {
    const member = this.config.members?.enabled && tracking.kind === "durable" && tracking.taskId
      && this.authorizeMemberDelivery?.(tracking.taskId, identity.senderIdentityId);
    if (identity.installationId !== this.config.installationId || identity.channelKind !== this.kind
      || identity.channelAccountId !== this.botId || identity.conversation.kind !== "direct"
      || identity.conversation.id !== identity.senderIdentityId
      || !this.config.wecom.proactiveSend || !member) {
      throw new DeliveryFailure("Proactive target is not authorized", "not-sent");
    }
    if (!this.connected) throw new DeliveryFailure("Channel is disconnected", "not-sent");
    return identity.senderIdentityId;
  }

  private async preparedBytes(file: Extract<ChannelDelivery, { kind: "reply-file" | "proactive-file" }>["file"]): Promise<Buffer> {
    if (!file.artifactId || !file.safeFilename || path.basename(file.safeFilename) !== file.safeFilename
      || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) {
      throw new DeliveryFailure("Prepared artifact is invalid", "not-sent");
    }
    let bytes: Buffer;
    try { bytes = Buffer.from(await file.readValidated()); }
    catch (error) { throw new DeliveryFailure("Prepared artifact is unavailable", "not-sent", { cause: error }); }
    if (bytes.byteLength !== file.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      throw new DeliveryFailure("Prepared artifact changed before sending", "not-sent");
    }
    return bytes;
  }

  async send(delivery: ChannelDelivery): Promise<DeliveryReceipt> {
    try {
      if (!this.connected) throw new DeliveryFailure("Channel is disconnected", "not-sent");
      if (!["proactive-file","proactive-markdown","reply-file","reply-text","stream-frame"].includes(delivery.kind))
        throw new DeliveryFailure("Unsupported delivery", "not-sent");
      if ((delivery.kind === "proactive-markdown" || delivery.kind === "proactive-file")
        && delivery.tracking.kind !== "durable") throw new DeliveryFailure("Proactive delivery requires a stable intent", "not-sent");
      if (delivery.kind === "reply-file"
        && delivery.tracking.kind !== "durable") throw new DeliveryFailure("Tracked delivery requires a stable intent", "not-sent");
      if (delivery.kind === "proactive-markdown") {
        await this.sendProactive(this.assertProactiveTarget(delivery.target.identity, delivery.tracking), delivery.markdown);
      } else if (delivery.kind === "proactive-file") {
        const sender = this.assertProactiveTarget(delivery.target.identity, delivery.tracking);
        const bytes = await this.preparedBytes(delivery.file);
        await transferFile({ client: this.client, logger: this.logger, bytes, filename: delivery.file.safeFilename,
          destination: sender, timeoutMs: this.config.wecom.fileAckTimeoutMs, file: delivery.file,
          verify: async () => { await this.preparedBytes(delivery.file); },
          check: () => { this.assertProactiveTarget(delivery.target.identity, delivery.tracking); }, failure: deliveryFailure });
      } else {
        const context = this.resolveReply(delivery.target.capability, delivery.target.identity,
          delivery.kind === "stream-frame" ? "stream" : delivery.kind === "reply-file" ? "file" : "text");
        if (delivery.kind === "reply-text") {
          const byteBudget = Math.min(delivery.byteBudget ?? WECOM_STREAM_HARD_LIMIT_BYTES, WECOM_STREAM_HARD_LIMIT_BYTES);
          await sendReplyWithFallback(this.createReplyChannel(context.envelope, "reply", { byteBudget }), delivery.markdown);
        } else if (delivery.kind === "reply-file") {
          const bytes = await this.preparedBytes(delivery.file);
          await transferFile({ client: this.client, logger: this.logger, bytes, filename: delivery.file.safeFilename,
            destination: context.envelope.rawReplyContext as WsFrame, timeoutMs: this.config.wecom.fileAckTimeoutMs,
            file: delivery.file, expiresAt: context.expiresAt,
            verify: async () => { await this.preparedBytes(delivery.file); },
            check: () => {
              this.resolveReply(delivery.target.capability, delivery.target.identity, "file");
              if (!this.connected) throw new DeliveryFailure("Channel is disconnected", "not-sent", undefined, "disconnected");
            }, failure: deliveryFailure });
        } else {
          const key = `${delivery.target.capability.handle}\u001f${delivery.streamKey}`;
          let stream = this.streamContexts.get(key);
          if (!stream) {
            stream = { channel: this.createReplyChannel(context.envelope, delivery.streamKey), final: false, tail: Promise.resolve() };
            this.streamContexts.set(key, stream);
          }
          const selected = stream;
          const operation = selected.tail.then(async () => {
            if (selected.final) throw new DeliveryFailure("Stream was already finalized", "not-sent");
            const result = await selected.channel.update(delivery.markdown, delivery.final,
              delivery.guaranteed === true || delivery.tracking.kind === "durable");
            if (delivery.final && result === "sent") selected.final = true;
            return result;
          });
          selected.tail = operation.catch(() => undefined);
          if (await operation === "skipped") return { outcome: "NOT_SENT", reasonCode: "stream-skipped" };
        }
      }
      return { outcome: "ACKED" };
    } catch (error) {
      const kind = deliveryFailureKind(error) ?? "uncertain";
      return { outcome: kind === "not-sent" ? "NOT_SENT" : kind === "rejected" ? "REJECTED" : "UNCERTAIN",
        reasonCode: error instanceof DeliveryFailure && error.reasonCode ? error.reasonCode : kind === "not-sent" ? "not-sent" : kind === "rejected" ? "provider-rejected" : "ack-uncertain" };
    }
  }

  createReplyChannel(envelope: InboundEnvelope, streamPrefix = "task", options: ReplyChannelOptions = {}): ReplyChannel {
    let replyContext: { responseUrlUsed: boolean } | undefined;
    if (envelope.replyCapability) {
      const context = this.resolveReply(envelope.replyCapability, this.identity(envelope.botId, envelope.senderId, envelope.chatType, envelope.channelKey), "stream");
      replyContext = context;
      envelope = context.envelope;
    }
    return new WeComReplyChannel(
      generateReqId(streamPrefix),
      this.client,
      envelope.rawReplyContext as WsFrame,
      options.byteBudget ?? WECOM_STREAM_HARD_LIMIT_BYTES,
      this.logger,
      envelope.responseUrl,
      envelope.responseUrlExpiresAt,
      (responseUrl, content) => {
        if (replyContext?.responseUrlUsed) throw new DeliveryFailure("WeCom response URL was already consumed", "not-sent");
        if (replyContext) replyContext.responseUrlUsed = true;
        return postResponseUrl(responseUrl, truncateUtf8(content, WECOM_STREAM_HARD_LIMIT_BYTES));
      },
      this.config.wecom.fileAckTimeoutMs,
    );
  }

  async reply(envelope: InboundEnvelope, content: string): Promise<void> {
    const channel = this.createReplyChannel(envelope, "reply");
    await sendReplyWithFallback(channel, content);
  }

  async sendProactive(senderId: string, content: string): Promise<void> {
    if (!this.config.wecom.proactiveSend) throw new Error("Proactive WeCom delivery is disabled until verified");
    try {
      await this.client.sendMessage(senderId, {
        msgtype: "markdown",
        markdown: { content: truncateUtf8(content, WECOM_STREAM_HARD_LIMIT_BYTES) },
      });
    } catch (error) {
      throw deliveryFailure(error);
    }
  }

  async sendProactiveFile(senderId: string, filePath: string, filename: string): Promise<void> {
    if (!this.config.wecom.proactiveSend) throw new Error("Proactive WeCom delivery is disabled until verified");
    const data = await readFile(filePath);
    await transferFile({ client: this.client, logger: this.logger, bytes: data, filename: path.basename(filename),
      destination: senderId, timeoutMs: this.config.wecom.fileAckTimeoutMs, failure: deliveryFailure });
  }
}
