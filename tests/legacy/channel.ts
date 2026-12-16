// Test-only contracts for archived card and interaction fixtures.
import type { InboundCardAction, InboundEnvelope, TaskMessageRoute } from "../../src/domain/types.js";
import type { MessageTone } from "./presentation/contracts.js";
import type { ChannelRuntimePort as Runtime, ChannelDelivery as Delivery, ReplyDeliveryTarget, DeliveryTracking, DeliveryReceipt } from "../../src/channels/types.js";
export * from "../../src/channels/types.js";

export interface TaskCardAction { key: string; text: string; style?: number }
export interface TaskCardSelection {
  questionKey: string;
  title: string;
  selectedId?: string;
  options: Array<{ id: string; text: string }>;
}
export interface TaskCard {
  taskId: string;
  cardId?: string;
  tone?: MessageTone;
  title: string;
  subtitle: string;
  status: string;
  description: string;
  fields: Array<{ key: string; value: string }>;
  actions?: TaskCardAction[];
  selection?: TaskCardSelection;
  submitAction?: TaskCardAction;
}

export interface ReplyChannel {
  readonly streamId: string;
  readonly hasFallback: boolean;
  update(content: string, finish?: boolean, guaranteed?: boolean, card?: TaskCard): Promise<"sent" | "skipped">;
  sendFallback(content: string, card?: TaskCard): Promise<void>;
  sendCard(card: TaskCard): Promise<void>;
  sendFile(filePath: string, filename: string): Promise<void>;
}

export interface ReplyChannelOptions {
  taskMessageRoute?: TaskMessageRoute | undefined;
  byteBudget?: number | undefined;
}

export type ChannelDelivery = Delivery
  | (Extract<Delivery,{kind: "stream-frame"}> & {card?: TaskCard})
  | Readonly<{ kind: "reply-card" | "interaction-update"; target: ReplyDeliveryTarget; tracking: DeliveryTracking; card: TaskCard }>;
export interface ChannelRuntimePort extends Runtime {
  send(delivery: ChannelDelivery): Promise<DeliveryReceipt>;
  subscribeLegacyFixture?(message: (envelope: InboundEnvelope) => Promise<void>,
    interaction: (action: InboundCardAction) => Promise<void>): () => void;
  createReplyChannel(envelope: InboundEnvelope, streamPrefix?: string, options?: ReplyChannelOptions): ReplyChannel;
  reply(envelope: InboundEnvelope, content: string): Promise<void>;
  updateCard(action: InboundCardAction, card: TaskCard): Promise<void>;
  sendResponseUrl(action: InboundCardAction, content: string, card?: TaskCard): Promise<void>;
}
export interface WeComAdapterEvents {
  inbound: [InboundEnvelope];
  interaction: [InboundCardAction];
  connected: [];
  authenticated: [];
  disconnected: [string];
  error: [Error];
}

export interface WeComAdapter extends ChannelRuntimePort {
  on<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this;
  off<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this;
}
