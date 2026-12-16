import type { Logger } from "pino";
import type { AgentAdapter } from "../../../src/agents/types.js";
import type { BridgeConfig } from "../config.js";
import type { ProjectRegistry } from "../domain/projects.js";
import type { InboundEnvelope, SessionRecord } from "../../../src/domain/types.js";
import type { BridgeDatabase, ChannelPreferenceScope } from "../../../src/storage/database.js";
import { SessionArchiveRepository, type SessionArchivePreview } from "../../../src/storage/session-archive.js";
import { diagnosticError } from "../../../src/diagnostics/error.js";

export interface SessionArchiveResult {
  state: "ARCHIVING" | "ARCHIVED";
  sessionId: string;
  operationId: string;
  errorKind: string | null;
}

/** External unsubscribe runs outside the SQLite transaction. A failed or unknown RPC keeps the durable fence. */
export class SessionArchiveService {
  readonly repository: SessionArchiveRepository;

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
    private readonly agent: Pick<AgentAdapter, "kind" | "readConversationStatus" | "releaseConversation">,
    private readonly logger: Logger,
  ) {
    this.repository = new SessionArchiveRepository(database);
  }

  private scope(envelope: InboundEnvelope): ChannelPreferenceScope {
    return {
      installationId: this.config.installationId,
      botId: envelope.botId,
      senderId: envelope.senderId,
      channelKey: envelope.channelKey,
    };
  }

  preview(envelope: InboundEnvelope, id: string): SessionArchivePreview {
    const session = this.scopedSession(envelope, id);
    if (!this.projects.has(session.projectAlias) && !this.projects.has(this.projects.defaultAlias)) {
      throw new Error("目标项目与默认项目均不可用；归档没有开始，请先修复配置。");
    }
    return this.repository.preview(this.scope(envelope), id);
  }

  async confirm(envelope: InboundEnvelope, id: string, token: string): Promise<SessionArchiveResult> {
    const session = this.scopedSession(envelope, id);
    if (!this.projects.has(session.projectAlias) && !this.projects.has(this.projects.defaultAlias)) {
      throw new Error("目标项目与默认项目均不可用；归档没有开始，请先修复配置。");
    }
    const operationId = this.repository.begin(this.scope(envelope), id, token);
    return this.continue(id, operationId);
  }

  private scopedSession(envelope: InboundEnvelope, id: string): SessionRecord {
    const session = this.database.getSession(id);
    if (!session || session.installationId !== this.config.installationId || session.botId !== envelope.botId
      || session.senderId !== envelope.senderId || session.channelKey !== envelope.channelKey) {
      throw new Error("会话不存在或不属于当前用户与会话通道。");
    }
    return session;
  }

  async recoverPending(): Promise<{ examined: number; archived: number; pending: number }> {
    const pending = this.repository.listArchiving();
    let archived = 0;
    for (const session of pending) {
      if (!session.archiveOperationId) continue;
      const result = await this.continue(session.id, session.archiveOperationId);
      if (result.state === "ARCHIVED") archived += 1;
    }
    return { examined: pending.length, archived, pending: pending.length - archived };
  }

  private async continue(id: string, operationId: string): Promise<SessionArchiveResult> {
    const session = this.database.getSession(id);
    if (!session || session.archiveOperationId !== operationId) throw new Error("归档操作与会话不匹配。");
    if (session.lifecycleState === "ARCHIVED") {
      return { state: "ARCHIVED", sessionId: id, operationId, errorKind: null };
    }
    if (session.lifecycleState !== "ARCHIVING") throw new Error("会话不处于归档中。");
    try {
      await this.releaseSubscription(session);
      const projectAlias = this.projects.has(session.projectAlias)
        ? session.projectAlias : this.projects.defaultAlias;
      if (!this.projects.has(projectAlias)) throw new ArchivePendingError("FALLBACK_UNAVAILABLE");
      this.repository.finish(id, operationId, projectAlias);
      return { state: "ARCHIVED", sessionId: id, operationId, errorKind: null };
    } catch (error) {
      const kind = error instanceof ArchivePendingError ? error.kind : "ARCHIVE_RETRY_REQUIRED";
      this.repository.markError(id, operationId, kind);
      this.logger.warn({
        event: "session.archive.pending", outcome: "blocked", sessionId: id,
        errorKind: kind, error: diagnosticError(error),
      }, "Session archive remains fenced pending safe reconciliation");
      return { state: "ARCHIVING", sessionId: id, operationId, errorKind: kind };
    }
  }

  private async releaseSubscription(session: SessionRecord): Promise<void> {
    const binding = this.database.currentAgentConversationBinding(session.id);
    if (binding && binding.agentKind !== this.agent.kind) throw new ArchivePendingError("AGENT_INSTANCE_MISMATCH");
    const threadId = binding?.externalConversationId ?? session.codexThreadId;
    if (!threadId) return;
    let status: Awaited<ReturnType<AgentAdapter["readConversationStatus"]>>;
    try {
      status = await this.agent.readConversationStatus(threadId);
    } catch {
      throw new ArchivePendingError("THREAD_STATUS_UNKNOWN");
    }
    if (status === "active") throw new ArchivePendingError("THREAD_ACTIVE");
    if (status === "systemError") throw new ArchivePendingError("THREAD_SYSTEM_ERROR");
    if (status === "idle") {
      try {
        await this.agent.releaseConversation(threadId);
        if (await this.agent.readConversationStatus(threadId) !== "notLoaded") {
          throw new ArchivePendingError("THREAD_RELEASE_UNCONFIRMED");
        }
      } catch {
        throw new ArchivePendingError("THREAD_RELEASE_UNCONFIRMED");
      }
    }
    if (binding) this.database.setThreadBindingSubscription(binding.id, "RELEASED");
  }
}

class ArchivePendingError extends Error {
  constructor(readonly kind: string) {
    super(kind);
  }
}
