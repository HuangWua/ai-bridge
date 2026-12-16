import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type { BridgeConfig } from "../config/schema.js";
import { diagnosticRef } from "../diagnostics/error.js";
import type { AgentConversationBinding, SessionThreadBinding, SessionWorkspace, TaskRecord } from "../domain/types.js";
import { BridgeDatabase } from "../storage/database.js";
import { SessionArchiveRepository } from "../storage/session-archive.js";

export interface SessionThreadContextSnapshot {
  id: string;
  generation: number;
  threadId: string;
  agentKind: string;
  agentInstanceId: string | null;
  instanceOrigin: AgentConversationBinding["instanceOrigin"];
  externalConversationId: string;
  state: SessionThreadBinding["state"];
  subscriptionState: SessionThreadBinding["subscriptionState"];
  initialCwd: string;
  lastCwd: string;
  runtimeDigest: string;
  supersedeReason: string | null;
  createdAt: string;
  lastUsedAt: string;
  releasedAt: string | null;
  endedAt: string | null;
}

export interface SessionWorkspaceContextSnapshot {
  id: string;
  projectAlias: string;
  path: string;
  baseCommit: string;
  state: SessionWorkspace["state"];
  scope: SessionWorkspace["scope"];
  dirtyState: SessionWorkspace["dirtyState"];
  creatorTaskId: string | null;
  lastTaskId: string | null;
  lastPatchArtifactId: string | null;
  sourceDirtyAtCreate: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  cleanupReason: string | null;
}

export interface SessionTaskContextSnapshot {
  total: number;
  queued: number;
  active: number;
  needsAttention: number;
  latestTaskId: string | null;
  latestStatus: TaskRecord["status"] | null;
  latestMode: TaskRecord["mode"] | null;
  latestPhase: string | null;
  latestAt: string | null;
}

export interface SessionAttachmentContextSnapshot {
  available: number;
  selected: number;
  referenced: number;
  receiving: number;
  failedReceipts: number;
  expiredFiles: number;
}

export interface SessionContextSummary {
  id: string;
  senderRef: string;
  channelRef: string;
  projectAlias: string;
  projectDisplayName: string;
  sessionAlias: string;
  lifecycleState: "ACTIVE" | "ARCHIVING" | "ARCHIVED";
  archivedAt: string | null;
  archiveErrorKind: string | null;
  archiveOperationId: string | null;
  archiveBlockers: string[];
  isCurrentSelection: boolean;
  selectionConflict: boolean;
  selectionSource: string | null;
  selectedModel: string | null;
  selectedReasoningEffort: string | null;
  selectedSkill: string | null;
  selectedSkillPluginId: string | null;
  createdAt: string;
  updatedAt: string;
  currentThread: SessionThreadContextSnapshot | null;
  threadHistory: SessionThreadContextSnapshot[];
  currentWorkspace: SessionWorkspaceContextSnapshot | null;
  workspaceHistory: SessionWorkspaceContextSnapshot[];
  nextExecutionLocation: "BLOCKED";
  attachments: SessionAttachmentContextSnapshot;
  tasks: SessionTaskContextSnapshot;
}

export interface SessionContextSnapshot {
  capturedAt: string;
  sessions: SessionContextSummary[];
}

const toThread = (binding: AgentConversationBinding): SessionThreadContextSnapshot => ({
  id: binding.id,
  generation: binding.generation,
  threadId: binding.externalConversationId,
  agentKind: binding.agentKind,
  agentInstanceId: binding.agentInstanceId,
  instanceOrigin: binding.instanceOrigin,
  externalConversationId: binding.externalConversationId,
  state: binding.state,
  subscriptionState: binding.subscriptionState,
  initialCwd: binding.initialCwd,
  lastCwd: binding.lastCwd,
  runtimeDigest: binding.runtimeDigest,
  supersedeReason: binding.supersedeReason,
  createdAt: binding.createdAt,
  lastUsedAt: binding.lastUsedAt,
  releasedAt: binding.releasedAt,
  endedAt: binding.endedAt,
});

const toWorkspace = (workspace: SessionWorkspace): SessionWorkspaceContextSnapshot => ({
  id: workspace.id,
  projectAlias: workspace.projectAlias,
  path: workspace.path,
  baseCommit: workspace.baseCommit,
  state: workspace.state,
  scope: workspace.scope,
  dirtyState: workspace.dirtyState,
  creatorTaskId: workspace.creatorTaskId,
  lastTaskId: workspace.lastTaskId,
  lastPatchArtifactId: workspace.lastPatchArtifactId,
  sourceDirtyAtCreate: workspace.sourceDirtyAtCreate,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
  closedAt: workspace.closedAt,
  cleanupReason: workspace.cleanupReason,
});

export function buildSessionContextSnapshot(
  database: BridgeDatabase,
  config: Pick<BridgeConfig, "installationId">,
  capturedAt = new Date().toISOString(),
  limit = 50,
): SessionContextSnapshot {
  const scopedPreferencesAvailable = !!database.db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_preferences'",
  ).get();
  const archiveAvailable = !!database.db.prepare("SELECT 1 FROM schema_migrations WHERE version=18").get();
  const archiveRepository = archiveAvailable ? new SessionArchiveRepository(database) : null;
  // The local history view only includes legacy project sessions. Private chats stay out of this snapshot.
  const sessions = database.listRecentSessions(limit, config.installationId)
    .map((session): SessionContextSummary => {
      const tasks = database.sessionTaskSummary(session.id);
      const selectionConflict = scopedPreferencesAvailable && database.hasPreferenceRollbackConflict(session.senderId);
      const preferenceScope = {
        installationId: session.installationId,
        botId: session.botId,
        senderId: session.senderId,
        channelKey: session.channelKey,
      };
      const preference = selectionConflict ? null : scopedPreferencesAvailable
        ? database.getChannelPreference(preferenceScope) : database.getPreference(session.senderId);
      const currentThread = database.currentAgentConversationBinding(session.id);
      const currentWorkspace = database.activeWorkspace(session.id);
      const updatedAt = tasks.latest && tasks.latest.updatedAt > session.updatedAt
        ? tasks.latest.updatedAt
        : session.updatedAt;
      return {
        id: session.id,
        senderRef: diagnosticRef("sender", session.senderId, config.installationId),
        channelRef: diagnosticRef("channel", session.channelKey, config.installationId),
        projectAlias: session.projectAlias,
        projectDisplayName: session.projectAlias,
        sessionAlias: session.sessionAlias,
        lifecycleState: session.lifecycleState ?? "ACTIVE",
        archivedAt: session.archivedAt ?? null,
        archiveErrorKind: session.archiveErrorKind ?? null,
        archiveOperationId: session.archiveOperationId ?? null,
        archiveBlockers: archiveRepository?.blockers(session.id).reasons ?? [],
        isCurrentSelection: preference?.projectAlias === session.projectAlias
          && preference.sessionAlias === session.sessionAlias,
        selectionConflict,
        selectionSource: selectionConflict ? "ROLLBACK_CONFLICT" : scopedPreferencesAvailable
          ? database.getChannelPreferenceSource(preferenceScope)
          : preference ? "LEGACY_SENDER" : null,
        selectedModel: session.selectedModel,
        selectedReasoningEffort: session.selectedReasoningEffort,
        selectedSkill: session.selectedSkill,
        selectedSkillPluginId: session.selectedSkillPluginId,
        createdAt: session.createdAt,
        updatedAt,
        currentThread: currentThread ? toThread(currentThread) : null,
        threadHistory: database.listAgentConversationBindings(session.id, 6).map(toThread),
        currentWorkspace: currentWorkspace ? toWorkspace(currentWorkspace) : null,
        workspaceHistory: database.listSessionWorkspaces(session.id, 6).map(toWorkspace),
        nextExecutionLocation: "BLOCKED",
        attachments: database.sessionAttachmentSummary(session.id, capturedAt),
        tasks: {
          total: tasks.total,
          queued: tasks.queued,
          active: tasks.active,
          needsAttention: tasks.needsAttention,
          latestTaskId: tasks.latest?.id ?? null,
          latestStatus: tasks.latest?.status ?? null,
          latestMode: tasks.latest?.mode ?? null,
          latestPhase: tasks.latest?.phase ?? null,
          latestAt: tasks.latest?.updatedAt ?? null,
        },
      };
    });
  return { capturedAt, sessions };
}

export async function readSessionContextSnapshot(config: BridgeConfig): Promise<SessionContextSnapshot> {
  const databasePath = path.join(config.stateDir, "bridge.sqlite");
  try {
    await access(databasePath, constants.R_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { capturedAt: new Date().toISOString(), sessions: [] };
    }
    throw error;
  }

  const database = new BridgeDatabase(databasePath, { readOnly: true });
  try {
    return buildSessionContextSnapshot(database, config);
  } finally {
    database.close();
  }
}
