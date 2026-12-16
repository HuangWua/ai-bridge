import type { InboundEnvelope } from "../domain/types.js";

export type ChannelKind = string;
export type ConversationKind = "direct" | "group" | "thread";

export interface ChannelIdentity {
  installationId: string;
  channelKind: ChannelKind;
  channelAccountId: string;
  conversation: Readonly<{ kind: ConversationKind; id: string }>;
  senderIdentityId: string;
}

export type ReplyAction = "text" | "stream" | "card" | "card-update" | "file";
export interface ReplyCapability {
  readonly handle: string;
  readonly expiresAt: string;
  readonly actions: readonly ReplyAction[];
}

export interface ChannelMediaRef {
  readonly handle: string;
  readonly expiresAt: string;
  readonly mediaKind: "image" | "file";
}

export type MessagePart =
  | Readonly<{ kind: "text"; text: string; source: "typed" | "mixed" | "voice-transcript"; ordinal: number }>
  | Readonly<{ kind: "media"; media: ChannelMediaRef; origin: "body" | "quote"; name?: string; ordinal: number }>
  | Readonly<{ kind: "quote"; quotedMessageId?: string; text?: string; ordinal: number }>
  | Readonly<{ kind: "unsupported"; providerType: string; ordinal: number }>;

export type InboundChannelEvent =
  | Readonly<{ kind: "message"; identity: ChannelIdentity; providerMessageId: string;
      occurredAt: string; timeSource: "provider" | "received";
      parts: readonly MessagePart[]; reply?: ReplyCapability; eventRef: string }>
  | Readonly<{ kind: "interaction"; identity: ChannelIdentity; providerEventId: string;
      cardInstanceId: string; actionKey: string;
      selectedItems: readonly { questionKey: string; optionIds: readonly string[] }[];
      occurredAt: string; timeSource: "provider" | "received";
      reply?: ReplyCapability; eventRef: string }>;

export interface DurableDeliveryTarget {
  readonly version: 1;
  readonly mode: "proactive";
  readonly identity: ChannelIdentity;
}
export interface ReplyDeliveryTarget {
  readonly mode: "reply";
  readonly identity: ChannelIdentity;
  readonly capability: ReplyCapability;
}

export type DeliveryReceipt =
  | Readonly<{ outcome: "ACKED"; providerMessageRef?: string }>
  | Readonly<{ outcome: "NOT_SENT" | "REJECTED" | "UNCERTAIN"; reasonCode: string }>;

export type DeliveryTracking =
  | Readonly<{ kind: "best-effort"; operationRef: string }>
  | Readonly<{ kind: "durable"; intentId: string; taskId: string | null; artifactId: string | null }>;

export type ChannelHealthState = "STOPPED" | "STARTING" | "READY" | "DEGRADED" | "DISCONNECTED";
export interface ChannelHealth {
  readonly state: ChannelHealthState;
  readonly reasonCode?: string;
}

export interface DownloadedMedia {
  readonly bytes: Uint8Array;
  readonly suggestedName?: string;
  readonly contentType?: string;
}

export type FileTransferStage = "init" | "chunk" | "finish" | "message";
export interface FileTransferEvent {
  stage: FileTransferStage;
  index?: number;
  elapsedMs: number;
  waitMs: number;
  outcome: "started" | "confirmed" | "failed";
}

export interface PreparedArtifactFile {
  readonly artifactId: string;
  readonly safeFilename: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readValidated(): Promise<Uint8Array>;
  /** Local-only hooks. Never serialize these into a channel request. */
  readonly deadline?: number;
  readonly beforeTransfer?: (stage: FileTransferStage) => boolean;
  readonly onTransfer?: (event: FileTransferEvent) => void;
}

export type DeliveryFailureKind = "rejected" | "not-sent" | "uncertain";
export class DeliveryFailure extends Error {
  constructor(message: string, readonly kind: DeliveryFailureKind, options?: ErrorOptions, readonly reasonCode?: string) {
    super(message, options);
    this.name = "DeliveryFailure";
  }
}
export function deliveryFailureKind(error: unknown): DeliveryFailureKind | null {
  return error instanceof DeliveryFailure ? error.kind : null;
}

export interface ReplyChannel {
  readonly streamId: string;
  readonly hasFallback: boolean;
  update(content: string, finish?: boolean, guaranteed?: boolean): Promise<"sent" | "skipped">;
  sendFallback(content: string): Promise<void>;
  sendFile(filePath: string, filename: string): Promise<void>;
}

export interface ReplyChannelOptions {
  byteBudget?: number | undefined;
}

export type ChannelDelivery =
  | Readonly<{ kind: "reply-text"; target: ReplyDeliveryTarget; tracking: DeliveryTracking; markdown: string; byteBudget?: number | undefined }>
  | Readonly<{ kind: "stream-frame"; target: ReplyDeliveryTarget; tracking: DeliveryTracking;
      streamKey: string; markdown: string; final: boolean; guaranteed?: boolean }>
  | Readonly<{ kind: "reply-file"; target: ReplyDeliveryTarget; tracking: DeliveryTracking; file: PreparedArtifactFile }>
  | Readonly<{ kind: "proactive-markdown"; target: DurableDeliveryTarget; tracking: DeliveryTracking; markdown: string }>
  | Readonly<{ kind: "proactive-file"; target: DurableDeliveryTarget; tracking: DeliveryTracking; file: PreparedArtifactFile }>;

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): ChannelHealth;
  declaredCapabilities(): ReadonlySet<string>;
  onInbound(handler: (event: InboundChannelEvent) => Promise<void>): () => void;
  send(delivery: ChannelDelivery): Promise<DeliveryReceipt>;
  fetchMedia(reference: ChannelMediaRef, identity: ChannelIdentity): Promise<DownloadedMedia>;
}

export interface ChannelRuntimePort extends ChannelAdapter {
  readonly connected: boolean;
  createReplyChannel(envelope: InboundEnvelope, streamPrefix?: string, options?: ReplyChannelOptions): ReplyChannel;
  reply(envelope: InboundEnvelope, content: string): Promise<void>;
  sendProactive(senderId: string, content: string): Promise<void>;
  sendProactiveFile(senderId: string, filePath: string, filename: string): Promise<void>;
}
