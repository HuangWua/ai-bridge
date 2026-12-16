import type { BridgeConfig } from "../config.js";
import type { BridgeDatabase, ChannelPreferenceScope } from "../../../src/storage/database.js";
import { sessionId } from "../../../src/utils/ids.js";
import type { InboundEnvelope, SessionRecord } from "../../../src/domain/types.js";
import type { ProjectRegistry } from "./projects.js";

export class InactiveProjectSelectionError extends Error {
  constructor(readonly projectAlias: string) {
    super(`Project '${projectAlias}' is no longer enabled`);
    this.name = "InactiveProjectSelectionError";
  }
}

export class ArchivingSessionSelectionError extends Error {
  constructor(readonly sessionId: string) {
    super("当前会话正在归档；可用 /sessions、/project、/new 或原确认码查看和切换。");
    this.name = "ArchivingSessionSelectionError";
  }
}

export class SessionService {
  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
  ) {}

  current(envelope: InboundEnvelope): SessionRecord {
    return this.selected(envelope, false);
  }

  private selected(envelope: InboundEnvelope, member: boolean): SessionRecord {
    return this.database.transaction(() => {
      const preference = this.database.resolveChannelPreference(this.preferenceScope(envelope), this.projects.defaultAlias);
      if (preference.sessionAlias.startsWith("member-") !== member) throw new Error("会话角色不匹配");
      if (!this.projects.has(preference.projectAlias)) throw new InactiveProjectSelectionError(preference.projectAlias);
      const key = this.key(envelope, preference.projectAlias, preference.sessionAlias);
      const existing = this.database.getSessionByKey(key);
      if (existing?.lifecycleState === "ARCHIVING") throw new ArchivingSessionSelectionError(existing.id);
      if (member && existing?.lifecycleState === "ARCHIVED") throw new Error("会话已归档");
      if (existing?.lifecycleState === "ARCHIVED") return this.switchProject(envelope, preference.projectAlias);
      if (existing) return existing;
      const now = new Date().toISOString();
      const record: SessionRecord = {
        id: sessionId(), sessionKey: key, installationId: this.config.installationId,
        botId: envelope.botId, senderId: envelope.senderId, channelKey: envelope.channelKey,
        projectAlias: preference.projectAlias, sessionAlias: preference.sessionAlias,
        codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
        selectedModel: null, selectedReasoningEffort: null, lifecycleState: "ACTIVE",
        createdAt: now, updatedAt: now,
      };
      this.database.createSession(record);
      return this.database.getSession(record.id)!;
    });
  }

  switchProject(envelope: InboundEnvelope, alias: string): SessionRecord {
    this.projects.get(alias);
    this.database.transaction(() => {
      const defaultSession = this.database.getSessionByKey(this.key(envelope, alias, "default"));
      const alternate = defaultSession && defaultSession.lifecycleState !== "ACTIVE"
        ? this.database.latestActiveSession(this.preferenceScope(envelope), alias)
        : null;
      const targetAlias = !defaultSession || defaultSession.lifecycleState === "ACTIVE" ? "default"
        : alternate?.sessionAlias ?? `session-${sessionId().slice(2).toLowerCase()}`;
      this.database.setChannelPreference(this.preferenceScope(envelope), alias, targetAlias);
    });
    return this.current(envelope);
  }

  newSession(envelope: InboundEnvelope): SessionRecord {
    const currentProject = this.database.resolveChannelPreference(this.preferenceScope(envelope), this.projects.defaultAlias).projectAlias;
    if (!this.projects.has(currentProject)) throw new InactiveProjectSelectionError(currentProject);
    const alias = `session-${sessionId().slice(2).toLowerCase()}`;
    this.database.setChannelPreference(this.preferenceScope(envelope), currentProject, alias);
    return this.current(envelope);
  }

  resume(envelope: InboundEnvelope, id: string): SessionRecord {
    const session = this.database.getSession(id);
    if (!session
      || session.sessionAlias.startsWith("member-")
      || session.senderId !== envelope.senderId
      || session.installationId !== this.config.installationId
      || session.botId !== envelope.botId
      || session.channelKey !== envelope.channelKey
    ) throw new Error("会话不存在或不属于当前用户与会话通道");
    if (session.lifecycleState !== "ACTIVE") throw new Error("会话正在归档或已归档，不能恢复；历史仍可查看。");
    if (!this.projects.has(session.projectAlias)) throw new InactiveProjectSelectionError(session.projectAlias);
    this.database.setChannelPreference(this.preferenceScope(envelope), session.projectAlias, session.sessionAlias);
    return session;
  }

  private preferenceScope(envelope: InboundEnvelope): ChannelPreferenceScope {
    return {
      installationId: this.config.installationId,
      botId: envelope.botId,
      senderId: envelope.senderId,
      channelKey: envelope.channelKey,
    };
  }

  private key(envelope: InboundEnvelope, projectAlias: string, sessionAlias: string): string {
    return [this.config.installationId, envelope.botId, envelope.senderId, envelope.channelKey, projectAlias, sessionAlias].join("|");
  }
}
