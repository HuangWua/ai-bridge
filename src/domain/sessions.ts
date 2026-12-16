import { assistantScope } from "./assistant.js";
import type { BridgeConfig } from "../config/schema.js";
import type { BridgeDatabase } from "../storage/database.js";
import { sessionId } from "../utils/ids.js";
import type { InboundEnvelope, SessionRecord } from "./types.js";

export class SessionService {
  constructor(private readonly config: BridgeConfig, private readonly database: BridgeDatabase) {}

  member(envelope: InboundEnvelope, projectAlias: string, select?: "new" | { resume: string }): SessionRecord {
    const { installationId, botId, senderId, channelKey } = envelope;
    if (envelope.chatType !== "single" || !senderId || channelKey !== senderId || !botId
      || installationId !== this.config.installationId || projectAlias !== assistantScope(this.config)) {
      throw new Error("无效的私聊或共享范围");
    }
    const scope = { installationId, botId, senderId, channelKey };
    return this.database.transaction(() => {
      const previous = this.database.getChannelPreference(scope);
      let sessionAlias = previous?.projectAlias.startsWith("assistant-") && previous.sessionAlias.startsWith("member-")
        ? previous.sessionAlias : "member-default";
      if (select === "new") sessionAlias = "member-" + sessionId().toLowerCase();
      else if (select) {
        const session = this.database.getSession(select.resume);
        if (!session || !session.projectAlias.startsWith("assistant-") || !session.sessionAlias.startsWith("member-")
          || session.lifecycleState !== "ACTIVE" || session.senderId !== senderId || session.activeWorkspaceId
          || session.channelKey !== channelKey || session.botId !== botId || session.installationId !== installationId)
          throw new Error("会话不可用");
        // Only reuse the name when crossing grants. Never adopt the previous
        // task, selected skill, files, external thread or pending questions.
        sessionAlias = session.sessionAlias;
      }
      const key = [installationId, botId, senderId, channelKey, projectAlias, sessionAlias].join("|");
      const existing = this.database.getSessionByKey(key);
      if (existing && (existing.lifecycleState !== "ACTIVE" || existing.activeWorkspaceId
        || existing.botId !== botId || existing.senderId !== senderId || existing.channelKey !== channelKey
        || existing.projectAlias !== projectAlias || existing.installationId !== installationId
        || existing.sessionAlias !== sessionAlias)) throw new Error("会话不可用");
      this.database.setChannelPreference(scope, projectAlias, sessionAlias);
      if (existing) return existing;
      const now = new Date().toISOString();
      const record: SessionRecord = {
        id: sessionId(), sessionKey: key, ...scope, projectAlias, sessionAlias,
        codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
        selectedModel: null, selectedReasoningEffort: null, lifecycleState: "ACTIVE",
        createdAt: now, updatedAt: now,
      };
      this.database.createSession(record);
      return this.database.getSession(record.id)!;
    });
  }
}
