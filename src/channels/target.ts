import { validateChannelIdentity } from "./projection.js";
import type { ChannelIdentity, DurableDeliveryTarget } from "./types.js";

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

export function durableTarget(identity: ChannelIdentity): DurableDeliveryTarget {
  validateChannelIdentity(identity);
  if (identity.conversation.kind !== "direct" || identity.conversation.id !== identity.senderIdentityId) {
    throw new Error("Only direct conversation targets are durable in V2.6");
  }
  return { version: 1, mode: "proactive", identity };
}

export function serializeDurableTarget(target: DurableDeliveryTarget): string {
  if (target.version !== 1 || target.mode !== "proactive") throw new Error("Unsupported durable target version");
  return JSON.stringify(durableTarget(target.identity));
}

export function parseDurableTarget(serialized: string): DurableDeliveryTarget {
  const value: unknown = JSON.parse(serialized);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid durable target");
  const root = value as Record<string, unknown>;
  if (!exactKeys(root, ["version", "mode", "identity"]) || root.version !== 1 || root.mode !== "proactive") {
    throw new Error("Unsupported durable target shape");
  }
  const candidate = root.identity;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw new Error("Invalid durable target identity");
  const fields = candidate as Record<string, unknown>;
  if (!exactKeys(fields, ["installationId", "channelKind", "channelAccountId", "conversation", "senderIdentityId"])) {
    throw new Error("Invalid durable target identity fields");
  }
  const conversation = fields.conversation;
  if (!conversation || typeof conversation !== "object" || Array.isArray(conversation)
    || !exactKeys(conversation as Record<string, unknown>, ["kind", "id"])) {
    throw new Error("Invalid durable target conversation");
  }
  const scope = conversation as Record<string, unknown>;
  for (const field of ["installationId", "channelKind", "channelAccountId", "senderIdentityId"] as const) {
    if (typeof fields[field] !== "string") throw new Error("Invalid durable target identity value");
  }
  if (scope.kind !== "direct" || typeof scope.id !== "string") throw new Error("Unsupported durable target conversation");
  return durableTarget({
    installationId: fields.installationId as string,
    channelKind: fields.channelKind as string,
    channelAccountId: fields.channelAccountId as string,
    conversation: { kind: "direct", id: scope.id },
    senderIdentityId: fields.senderIdentityId as string,
  });
}
