import type { BridgeConfig } from "../config.js";
import { durableTarget } from "../../../src/channels/target.js";
import { DeliveryFailure, type DurableDeliveryTarget } from "../channel.js";
import type { BridgeDatabase } from "../../../src/storage/database.js";

export function targetForTask(config: BridgeConfig, database: BridgeDatabase, taskId: string,
  senderId: string, expectedAccountId?: string): DurableDeliveryTarget {
  const task = database.getTask(taskId);
  const session = task ? database.getSession(task.sessionId) : null;
  if (!task || !session || task.senderId !== senderId || session.senderId !== senderId
    || task.projectAlias !== session.projectAlias || session.installationId !== config.installationId
    || session.channelKey !== session.senderId || (expectedAccountId && session.botId !== expectedAccountId)
    || !config.wecom.proactiveSend || !config.wecom.allowedUserIds.includes(senderId)) {
    throw new DeliveryFailure("Task delivery target is not currently authorized", "not-sent");
  }
  return durableTarget({ installationId: session.installationId,
    channelKind: "wecom", channelAccountId: session.botId,
    conversation: { kind: "direct", id: session.channelKey }, senderIdentityId: senderId });
}

