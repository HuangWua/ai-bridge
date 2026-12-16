import { isDeepStrictEqual } from "node:util";
import type { InboundCardAction, InboundEnvelope } from "../../src/domain/types.js";
import { DeliveryFailure, type ChannelDelivery, type ChannelHealth,
  type ChannelIdentity, type ChannelMediaRef, type ChannelRuntimePort, type DeliveryReceipt,
  type DownloadedMedia, type InboundChannelEvent, type ReplyChannel, type ReplyChannelOptions,
  type TaskCard } from "../legacy/channel.js";
import { FakeReplyChannel } from "../helpers.js";

export class FakeChannelAdapter implements ChannelRuntimePort {
  readonly kind = "wecom";
  private state: ChannelHealth["state"] = "STOPPED";
  private handler: ((event: InboundChannelEvent) => Promise<void>) | null = null;
  private readonly media = new Map<string, { identity: ChannelIdentity; bytes: Uint8Array }>();
  readonly deliveries: ChannelDelivery[] = [];
  readonly replies: string[] = [];
  readonly cards: TaskCard[] = [];
  readonly channels: FakeReplyChannel[] = [];
  readonly envelopes: InboundEnvelope[] = [];
  nextReceipt: DeliveryReceipt | null = null;

  get connected(): boolean { return this.state === "READY"; }
  health(): ChannelHealth { return { state: this.state }; }
  declaredCapabilities(): ReadonlySet<string> { return new Set(["C-IN-TEXT", "C-IN-FILE", "C-REPLY-STREAM", "C-CARD-CREATE/UPDATE/INTERACT", "C-PROACTIVE-TEXT/FILE"]); }
  async start(): Promise<void> { this.state = "READY"; }
  async stop(): Promise<void> { this.state = "STOPPED"; this.media.clear(); }
  onInbound(handler: (event: InboundChannelEvent) => Promise<void>): () => void {
    if (this.handler) throw new Error("duplicate inbound handler");
    this.handler = handler;
    return () => { if (this.handler === handler) this.handler = null; };
  }
  async publish(event: InboundChannelEvent): Promise<void> {
    if (this.state !== "READY" || !this.handler) throw new Error("channel not ready");
    await this.handler(event);
  }
  addMedia(handle: string, identity: ChannelIdentity, bytes: Uint8Array): void {
    this.media.set(handle, { identity, bytes });
  }
  async fetchMedia(reference: ChannelMediaRef, identity: ChannelIdentity): Promise<DownloadedMedia> {
    const item = this.media.get(reference.handle);
    if (!item || !isDeepStrictEqual(item.identity, identity)
      || new Date(reference.expiresAt).getTime() <= Date.now()) throw new Error("media capability unavailable");
    this.media.delete(reference.handle);
    return { bytes: item.bytes };
  }
  async send(delivery: ChannelDelivery): Promise<DeliveryReceipt> {
    this.deliveries.push(delivery);
    const receipt = this.nextReceipt ?? { outcome: "ACKED" as const };
    this.nextReceipt = null;
    return receipt;
  }
  createReplyChannel(envelope: InboundEnvelope, _streamPrefix?: string, _options?: ReplyChannelOptions): ReplyChannel {
    const channel = new FakeReplyChannel();
    this.channels.push(channel);
    this.envelopes.push(envelope);
    return channel;
  }
  async reply(_envelope: InboundEnvelope, content: string): Promise<void> { this.replies.push(content); }
  async updateCard(_action: InboundCardAction, card: TaskCard): Promise<void> { this.cards.push(card); }
  async sendResponseUrl(_action: InboundCardAction, content: string): Promise<void> { this.replies.push(content); }
  async sendProactive(_senderId: string, content: string): Promise<void> { this.replies.push(content); }
  async sendProactiveFile(): Promise<void> { throw new DeliveryFailure("file fixture requires prepared artifact", "not-sent"); }
}
