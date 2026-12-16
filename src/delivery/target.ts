import { assistantScope } from "../domain/assistant.js";
import type { BridgeConfig } from "../config/schema.js";
import type { BridgeDatabase } from "../storage/database.js";

export function ownedMemberTask(config: BridgeConfig, database: BridgeDatabase,
  botId: string, taskId: string, senderId: string, projectAlias: string) {
  const task = database.getTask(taskId);
  const session = task && database.getSession(task.sessionId);
  return task && session && task.senderId === senderId && session.senderId === senderId
    && session.channelKey === senderId && session.botId === botId && session.installationId === config.installationId
    && session.lifecycleState === "ACTIVE" && session.sessionAlias.startsWith("member-")
    && task.projectAlias === projectAlias && session.projectAlias === projectAlias && task.mode === "analyze"
    && !session.activeWorkspaceId ? task : null;
}

// Recheck ownership at send time, including when replaying the outbox.
export function memberDeliveryAllowed(config: BridgeConfig, database: BridgeDatabase,
  botId: string, taskId: string, senderId: string): boolean {
  if (!config.members?.enabled || !config.wecom.proactiveSend) return false;
  const task = ownedMemberTask(config, database, botId, taskId, senderId, assistantScope(config));
  return !!task?.finishedAt && Date.parse(task.finishedAt) >= Date.now() - config.retention.artifactDays * 86_400_000
    && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(task.status);
}
