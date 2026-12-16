import type { InboundEnvelope } from "../../domain/types.js";
import type { ChannelRuntimePort } from "../../channels/types.js";

export { DeliveryFailure, deliveryFailureKind } from "../../channels/types.js";
export type {
  DeliveryFailureKind,
  ReplyChannel,
  ReplyChannelOptions,
} from "../../channels/types.js";

export interface WeComAdapterEvents {
  inbound: [InboundEnvelope];
  connected: [];
  authenticated: [];
  disconnected: [string];
  error: [Error];
}

export interface WeComAdapter extends ChannelRuntimePort {
  on<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this;
  off<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this;
}
