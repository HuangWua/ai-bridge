import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  ApprovalRecord,
  AgentConversationBinding,
  AttachmentRecord,
  AttachmentReceipt,
  AttachmentInputSnapshot,
  CardActionRecord,
  CardInstanceRecord,
  DeliveryStatus,
  SessionRecord,
  SessionThreadBinding,
  SessionWorkspace,
  TaskMessageProfile,
  TaskMessageRoute,
  TaskAttachmentSource,
  TaskRecord,
  TaskSchedulingContext,
  TaskStatus,
} from "../domain/types.js";
import { protectsTaskInput } from "./conversation.js";
import { isHistoricalTaskResultPolicySnapshot } from "../domain/types.js";
import { opaqueId } from "../utils/ids.js";
import { LEGACY_RESULT_POLICY_SNAPSHOT, messageDesignSchema } from "./task-snapshot.js";
import { durableTarget, serializeDurableTarget } from "../channels/target.js";
import type { AgentCapabilities, AgentTokenUsage } from "../agents/types.js";

type Row = Record<string, SQLInputValue>;

export interface ChannelPreferenceScope {
  installationId: string;
  botId: string;
  senderId: string;
  channelKey: string;
}

type MemberQueueScope = Pick<SessionRecord, "installationId" | "botId" | "projectAlias">;

// Match ownedMemberTask when selecting work, before any status change or queue admission.
const scopedMemberTask = `s.project_alias=? AND t.project_alias=s.project_alias
  AND t.sender_id=s.sender_id AND s.channel_key=s.sender_id AND t.mode='analyze'
  AND s.lifecycle_state='ACTIVE' AND s.active_workspace_id IS NULL`;

function queueFilter(lane: "owner" | "member", scope?: MemberQueueScope) {
  if (lane === "member" && scope) {
    return {
      where: `s.session_alias GLOB 'member-*' AND s.installation_id=? AND s.bot_id=? AND ${scopedMemberTask}`,
      args: [scope.installationId, scope.botId, scope.projectAlias],
    };
  }
  return { where: "(s.session_alias GLOB 'member-*')=?", args: [Number(lane === "member")] };
}

export interface ChannelPreference {
  projectAlias: string;
  sessionAlias: string;
}

export class PreferenceRollbackConflictError extends Error {
  constructor() {
    super("选择偏好在旧版本运行期间发生变化，请先核对当前会话");
    this.name = "PreferenceRollbackConflictError";
  }
}

function text(row: Row, key: string): string {
  return String(row[key]);
}

function nullableText(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function nextIsoTimestamp(previous: string | null): string {
  const current = Date.now();
  const previousMs = previous ? new Date(previous).getTime() : Number.NaN;
  return new Date(Number.isFinite(previousMs) && previousMs >= current ? previousMs + 1 : current).toISOString();
}

function taskFromRow(row: Row): TaskRecord {
  const messageMode = ["classic", "designer-v1"].includes(String(row.message_mode))
    ? String(row.message_mode) as "classic" | "designer-v1"
    : "classic";
  const messageRoute = ["classic", "combined-stream-card", "stream-plus-card", "stream-only"].includes(String(row.message_route))
    ? String(row.message_route) as TaskMessageRoute
    : "classic";
  let messageProfile: TaskMessageProfile | null = null;
  if (typeof row.message_profile_json === "string") {
    try {
      const parsed = JSON.parse(row.message_profile_json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const candidate = parsed as Record<string, unknown>;
        const storedStream = candidate.stream;
        const hasStoredProfile = storedStream && typeof storedStream === "object" && !Array.isArray(storedStream);
        if (!hasStoredProfile) throw new Error("Historical task has no frozen message profile");
        const storedCards = candidate.cards;
        // Designer V1 snapshots created before configurable card copy must keep
        // their original title-first behavior. Runtime configuration is parsed
        // separately and receives the new description-first defaults.
        const cards = storedCards && typeof storedCards === "object" && !Array.isArray(storedCards)
          ? {
              promptPlacement: "title",
              titleMaxChars: 24,
              descriptionMaxChars: 112,
              promptOverflow: "ellipsis",
              ...storedCards as Record<string, unknown>,
            }
          : storedCards;
        const historicalResult = isHistoricalTaskResultPolicySnapshot(candidate.result)
          ? candidate.result
          : null;
        const validated = messageDesignSchema.safeParse({
          mode: messageMode,
          stream: {
            heartbeatMs: 30_000,
            maxLifetimeMs: 280_000,
            ...storedStream as Record<string, unknown>,
          },
          result: historicalResult ? { routingMode: "size-only-v1" } : candidate.result ?? { routingMode: "legacy" },
          cards,
        });
        if (validated.success) {
          messageProfile = {
            ...(typeof candidate.statusSymbols === "boolean" ? { statusSymbols: candidate.statusSymbols } : {}),
            stream: validated.data.stream,
            result: historicalResult
              ?? (validated.data.result.routingMode === "legacy"
                ? { ...LEGACY_RESULT_POLICY_SNAPSHOT }
                : { routingMode: "size-only-v1" }),
            cards: validated.data.cards,
          };
        }
      }
    } catch {
      messageProfile = null;
    }
  }
  const messageTemplateVersion = text(row, "message_template_version") === "designer-v1" && messageMode === "designer-v1"
    ? "designer-v1"
    : "classic-v3";
  return {
    id: text(row, "id"),
    inputBatchId: nullableText(row, "input_batch_id"),
    inputRevision: Number(row.input_revision ?? 0),
    executionMs: Number(row.execution_ms ?? 0),
    sessionId: text(row, "session_id"),
    senderId: text(row, "sender_id"),
    projectAlias: text(row, "project_alias"),
    prompt: text(row, "prompt"),
    mode: text(row, "mode") as TaskRecord["mode"],
    status: text(row, "status") as TaskStatus,
    phase: text(row, "phase"),
    codexThreadId: nullableText(row, "codex_thread_id"),
    codexTurnId: nullableText(row, "codex_turn_id"),
    threadBindingId: nullableText(row, "thread_binding_id"),
    workspaceId: nullableText(row, "workspace_id"),
    executionCwd: nullableText(row, "execution_cwd"),
    runtimePolicyDigest: nullableText(row, "runtime_policy_digest") ?? text(row, "policy_digest"),
    extensionRuntimeDigest: nullableText(row, "extension_runtime_digest") ?? "",
    threadResolution: (["NONE", "CREATED", "RESUMED", "RECOVERED"].includes(String(row.thread_resolution))
      ? String(row.thread_resolution)
      : "NONE") as "NONE" | "CREATED" | "RESUMED" | "RECOVERED",
    model: nullableText(row, "model"),
    reasoningEffort: nullableText(row, "reasoning_effort"),
    configRevision: Number(row.config_revision ?? 1),
    policyDigest: text(row, "policy_digest"),
    messageSnapshot: {
      mode: messageMode,
      templateVersion: messageTemplateVersion,
      route: messageRoute,
      profile: messageProfile,
    },
    worktreePath: nullableText(row, "worktree_path"),
    worktreeBaseCommit: nullableText(row, "worktree_base_commit"),
    resultText: nullableText(row, "result_text"),
    errorText: nullableText(row, "error_text"),
    deliveryStatus: text(row, "delivery_status") as DeliveryStatus,
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    startedAt: nullableText(row, "started_at"),
    finishedAt: nullableText(row, "finished_at"),
  };
}

function sessionFromRow(row: Row): SessionRecord {
  return {
    id: text(row, "id"),
    sessionKey: text(row, "session_key"),
    installationId: text(row, "installation_id"),
    botId: text(row, "bot_id"),
    senderId: text(row, "sender_id"),
    channelKey: text(row, "channel_key"),
    projectAlias: text(row, "project_alias"),
    sessionAlias: text(row, "session_alias"),
    codexThreadId: nullableText(row, "codex_thread_id"),
    activeThreadBindingId: nullableText(row, "active_thread_binding_id"),
    activeWorkspaceId: nullableText(row, "active_workspace_id"),
    pendingWorkspaceNote: nullableText(row, "pending_workspace_note"),
    selectedSkill: nullableText(row, "selected_skill"),
    selectedSkillPluginId: nullableText(row, "selected_skill_plugin_id"),
    selectedModel: nullableText(row, "selected_model"),
    selectedReasoningEffort: nullableText(row, "selected_reasoning_effort"),
    lifecycleState: row.lifecycle_state === undefined ? "ACTIVE" : text(row, "lifecycle_state") as NonNullable<SessionRecord["lifecycleState"]>,
    archiveRequestedAt: nullableText(row, "archive_requested_at"),
    archivedAt: nullableText(row, "archived_at"),
    archiveOperationId: nullableText(row, "archive_operation_id"),
    archiveErrorKind: nullableText(row, "archive_error_kind"),
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function threadBindingFromRow(row: Row): SessionThreadBinding {
  return {
    id: text(row, "id"),
    sessionId: text(row, "session_id"),
    generation: Number(row.generation),
    codexThreadId: text(row, "codex_thread_id"),
    state: text(row, "state") as SessionThreadBinding["state"],
    subscriptionState: text(row, "subscription_state") as SessionThreadBinding["subscriptionState"],
    createdByTaskId: nullableText(row, "created_by_task_id"),
    runtimeDigest: text(row, "runtime_digest"),
    initialCwd: text(row, "initial_cwd"),
    lastCwd: text(row, "last_cwd"),
    supersedeReason: nullableText(row, "supersede_reason"),
    createdAt: text(row, "created_at"),
    lastUsedAt: text(row, "last_used_at"),
    releasedAt: nullableText(row, "released_at"),
    endedAt: nullableText(row, "ended_at"),
  };
}

function agentBindingFromRow(row: Row): AgentConversationBinding {
  return {
    id: text(row, "id"), sessionId: text(row, "session_id"), generation: Number(row.generation),
    agentKind: text(row, "agent_kind"), agentInstanceId: nullableText(row, "agent_instance_id"),
    instanceOrigin: text(row, "instance_origin") as AgentConversationBinding["instanceOrigin"],
    externalConversationId: text(row, "external_conversation_id"),
    capabilitySnapshotJson: nullableText(row, "capability_snapshot_json"),
    state: text(row, "state") as AgentConversationBinding["state"],
    subscriptionState: text(row, "subscription_state") as AgentConversationBinding["subscriptionState"],
    createdByTaskId: nullableText(row, "created_by_task_id"), runtimeDigest: text(row, "runtime_digest"),
    initialCwd: text(row, "initial_cwd"), lastCwd: text(row, "last_cwd"),
    supersedeReason: nullableText(row, "supersede_reason"), createdAt: text(row, "created_at"),
    lastUsedAt: text(row, "last_used_at"), releasedAt: nullableText(row, "released_at"),
    endedAt: nullableText(row, "ended_at"),
  };
}

function legacyBindingFromAgent(binding: AgentConversationBinding): SessionThreadBinding {
  if (binding.agentKind !== "codex") throw new Error("当前运行时仅支持 Codex 会话绑定");
  const { agentKind: _kind, agentInstanceId: _instance, instanceOrigin: _origin,
    externalConversationId, capabilitySnapshotJson: _capabilities, ...common } = binding;
  return { ...common, codexThreadId: externalConversationId };
}

function agentBindingFromLegacyRow(row: Row): AgentConversationBinding {
  const binding = threadBindingFromRow(row);
  const { codexThreadId, ...common } = binding;
  return {
    ...common, agentKind: "codex", agentInstanceId: null, instanceOrigin: "LEGACY_UNRECORDED",
    externalConversationId: codexThreadId, capabilitySnapshotJson: null,
  };
}

function workspaceFromRow(row: Row): SessionWorkspace {
  return {
    id: text(row, "id"),
    sessionId: text(row, "session_id"),
    projectAlias: text(row, "project_alias"),
    path: text(row, "path"),
    baseCommit: text(row, "base_commit"),
    state: text(row, "state") as SessionWorkspace["state"],
    scope: text(row, "scope") as SessionWorkspace["scope"],
    creatorTaskId: nullableText(row, "creator_task_id"),
    lastTaskId: nullableText(row, "last_task_id"),
    lastPatchArtifactId: nullableText(row, "last_patch_artifact_id"),
    dirtyState: text(row, "dirty_state") as SessionWorkspace["dirtyState"],
    sourceDirtyAtCreate: Number(row.source_dirty_at_create) === 1,
    createdAt: text(row, "created_at"),
    updatedAt: text(row, "updated_at"),
    closedAt: nullableText(row, "closed_at"),
    cleanupReason: nullableText(row, "cleanup_reason"),
  };
}

function attachmentFromRow(row: Row): AttachmentRecord {
  return {
    id: text(row, "id"),
    senderId: text(row, "sender_id"),
    sessionId: text(row, "session_id"),
    taskId: nullableText(row, "task_id"),
    originalName: text(row, "original_name"),
    safePath: text(row, "safe_path"),
    sha256: text(row, "sha256"),
    sizeBytes: Number(row.size_bytes),
    mimeType: text(row, "mime_type"),
    kind: text(row, "kind") as AttachmentRecord["kind"],
    status: text(row, "status") as AttachmentRecord["status"],
    createdAt: text(row, "created_at"),
    expiresAt: text(row, "expires_at"),
  };
}

function receiptFromRow(row: Row): AttachmentReceipt {
  return {
    id: text(row, "id"), senderId: text(row, "sender_id"), sessionId: text(row, "session_id"),
    originalName: text(row, "original_name"), status: text(row, "status") as AttachmentReceipt["status"],
    attachmentId: nullableText(row, "attachment_id"), createdAt: text(row, "created_at"), expiresAt: text(row, "expires_at"),
  };
}

function approvalFromRow(row: Row): ApprovalRecord {
  return {
    id: text(row, "id"),
    taskId: text(row, "task_id"),
    senderId: text(row, "sender_id"),
    serverRequestId: text(row, "server_request_id"),
    requestType: text(row, "request_type") as ApprovalRecord["requestType"],
    summary: text(row, "summary"),
    summaryHash: text(row, "summary_hash"),
    tokenHash: text(row, "token_hash"),
    status: text(row, "status") as ApprovalRecord["status"],
    createdAt: text(row, "created_at"),
    expiresAt: text(row, "expires_at"),
    resolvedAt: nullableText(row, "resolved_at"),
  };
}

function cardInstanceFromRow(row: Row): CardInstanceRecord {
  return {
    id: text(row, "id"),
    botId: text(row, "bot_id"),
    senderId: text(row, "sender_id"),
    channelKey: text(row, "channel_key"),
    sessionId: nullableText(row, "session_id"),
    taskId: nullableText(row, "task_id"),
    kind: text(row, "kind") as CardInstanceRecord["kind"],
    status: text(row, "status") as CardInstanceRecord["status"],
    expectedSessionUpdatedAt: nullableText(row, "expected_session_updated_at"),
    createdAt: text(row, "created_at"),
    expiresAt: text(row, "expires_at"),
    updatedAt: text(row, "updated_at"),
  };
}

function cardActionFromRow(row: Row): CardActionRecord {
  return {
    id: text(row, "id"),
    cardInstanceId: text(row, "card_instance_id"),
    actionKey: text(row, "action_key"),
    senderId: text(row, "sender_id"),
    taskId: nullableText(row, "task_id"),
    kind: text(row, "kind") as CardActionRecord["kind"],
    targetId: nullableText(row, "target_id"),
    status: text(row, "status") as CardActionRecord["status"],
    createdAt: text(row, "created_at"),
    expiresAt: text(row, "expires_at"),
    resolvedAt: nullableText(row, "resolved_at"),
    lastError: nullableText(row, "last_error"),
  };
}

export interface OutboxRecord {
  id: string;
  inputRevision?: number;
  intentId?: string;
  taskId: string | null;
  artifactId: string | null;
  senderId: string;
  kind: "markdown" | "file";
  payload: string;
  status: "PENDING" | "SENDING" | "DELIVERED" | "FAILED" | "UNCERTAIN";
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  channelTargetJson?: string | null;
}

export type OutboxDependencyState = "missing" | "pending" | "delivered" | "failed" | "uncertain";

export type ApprovalApplicationStatus = "PENDING" | "APPLYING" | "DISPATCHED" | "APPLIED" | "FAILED" | "UNCERTAIN";
export type SendOutcome = "SENDING" | "ACKED" | "NOT_SENT" | "REJECTED" | "UNCERTAIN";
export interface SendAttempt {
  id: string;
  intentId: string;
  taskId: string | null;
  artifactId: string | null;
  channelKind: string;
  inputRevision?: number;
  templateVersion?: string;
  messageRoute?: TaskMessageRoute;
}

export interface ArtifactRecord {
  id: string;
  taskId: string;
  safePath: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  deliveryStatus: DeliveryStatus;
  createdAt: string;
}

export interface RetainedFileRecord {
  id: string;
  safePath: string;
}

export class BridgeDatabase {
  readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(readonly filePath: string, options: { readOnly?: boolean } = {}) {
    if (!options.readOnly) mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filePath, { readOnly: options.readOnly ?? false });
    this.db.exec(options.readOnly
      ? "PRAGMA query_only=ON; PRAGMA busy_timeout=5000;"
      : "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  }

  initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS inbound_messages (
        unique_key TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        received_at TEXT NOT NULL,
        status TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS user_preferences (
        sender_id TEXT PRIMARY KEY,
        project_alias TEXT NOT NULL,
        session_alias TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL UNIQUE,
        installation_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        project_alias TEXT NOT NULL,
        session_alias TEXT NOT NULL,
        codex_thread_id TEXT,
        active_thread_binding_id TEXT,
        active_workspace_id TEXT,
        pending_workspace_note TEXT,
        selected_skill TEXT,
        selected_skill_plugin_id TEXT,
        selected_model TEXT,
        selected_reasoning_effort TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_sessions_sender ON sessions(sender_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        sender_id TEXT NOT NULL,
        project_alias TEXT NOT NULL,
        prompt TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('analyze', 'edit')),
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        codex_thread_id TEXT,
        codex_turn_id TEXT,
        thread_binding_id TEXT,
        workspace_id TEXT,
        execution_cwd TEXT,
        runtime_policy_digest TEXT NOT NULL DEFAULT '',
        extension_runtime_digest TEXT NOT NULL DEFAULT '',
        thread_resolution TEXT NOT NULL DEFAULT 'NONE' CHECK(thread_resolution IN ('NONE','CREATED','RESUMED','RECOVERED')),
        model TEXT,
        reasoning_effort TEXT,
        config_revision INTEGER NOT NULL DEFAULT 1,
        policy_digest TEXT NOT NULL DEFAULT '',
        message_mode TEXT NOT NULL DEFAULT 'classic' CHECK(message_mode IN ('classic','designer-v1')),
        message_template_version TEXT NOT NULL DEFAULT 'classic-v3',
        message_route TEXT NOT NULL DEFAULT 'classic' CHECK(message_route IN ('classic','combined-stream-card','stream-plus-card','stream-only')),
        message_profile_json TEXT NOT NULL DEFAULT '{}',
        worktree_path TEXT,
        worktree_base_commit TEXT,
        result_text TEXT,
        error_text TEXT,
        delivery_status TEXT NOT NULL DEFAULT 'NOT_STARTED',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_sender ON tasks(sender_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        task_id TEXT REFERENCES tasks(id),
        original_name TEXT NOT NULL,
        safe_path TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_attachments_pending ON attachments(sender_id, session_id, status, created_at);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        sender_id TEXT NOT NULL,
        server_request_id TEXT NOT NULL,
        request_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        summary_hash TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(task_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tasks(id),
        artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
        sender_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(status, next_attempt_at);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        safe_path TEXT NOT NULL UNIQUE,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_id TEXT,
        task_id TEXT,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS card_instances (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id),
        task_id TEXT REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK(kind IN ('task-control','approval','model-settings','effort-settings')),
        status TEXT NOT NULL CHECK(status IN ('ACTIVE','CONSUMED','EXPIRED','FAILED')),
        expected_session_updated_at TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_card_instances_expiry ON card_instances(status, expires_at);

      CREATE TABLE IF NOT EXISTS card_actions (
        id TEXT PRIMARY KEY,
        card_instance_id TEXT NOT NULL REFERENCES card_instances(id) ON DELETE CASCADE,
        action_key TEXT NOT NULL UNIQUE,
        sender_id TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK(kind IN ('status','artifacts','cancel','approve','deny','set-model','set-effort')),
        target_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('PENDING','CLAIMED','SUCCEEDED','FAILED','SUPERSEDED','EXPIRED')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        last_error TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_card_actions_instance ON card_actions(card_instance_id, status);
    `);
    const outboxColumns = this.db.prepare("PRAGMA table_info(outbox)").all() as Row[];
    if (!outboxColumns.some((row) => text(row, "name") === "artifact_id")) {
      this.db.exec("ALTER TABLE outbox ADD COLUMN artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL");
    }
    const sessionColumns = this.db.prepare("PRAGMA table_info(sessions)").all() as Row[];
    if (!sessionColumns.some((row) => text(row, "name") === "selected_model")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN selected_model TEXT");
    }
    if (!sessionColumns.some((row) => text(row, "name") === "selected_reasoning_effort")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN selected_reasoning_effort TEXT");
    }
    if (!sessionColumns.some((row) => text(row, "name") === "selected_skill_plugin_id")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN selected_skill_plugin_id TEXT");
    }
    const taskColumns = this.db.prepare("PRAGMA table_info(tasks)").all() as Row[];
    if (!taskColumns.some((row) => text(row, "name") === "model")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN model TEXT");
    }
    if (!taskColumns.some((row) => text(row, "name") === "reasoning_effort")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN reasoning_effort TEXT");
    }
    if (!taskColumns.some((row) => text(row, "name") === "worktree_base_commit")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN worktree_base_commit TEXT");
    }
    if (!taskColumns.some((row) => text(row, "name") === "config_revision")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN config_revision INTEGER NOT NULL DEFAULT 1");
    }
    if (!taskColumns.some((row) => text(row, "name") === "policy_digest")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN policy_digest TEXT NOT NULL DEFAULT ''");
    }
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(1, ?)").run(new Date().toISOString());
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(2, ?)").run(new Date().toISOString());
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(3, ?)").run(new Date().toISOString());
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(4, ?)").run(new Date().toISOString());
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(5, ?)").run(new Date().toISOString());
    this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(6, ?)").run(new Date().toISOString());
    // SQLite cannot extend a CHECK in place. Rebuild only the leaf action
    // table, preserving opaque keys, historical claims and foreign keys.
    this.transaction(() => {
      const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='card_actions'").get() as Row;
      if (!text(schema, "sql").includes("'artifacts'")) {
        this.db.exec(`
          CREATE TABLE card_actions_v7 (
            id TEXT PRIMARY KEY,
            card_instance_id TEXT NOT NULL REFERENCES card_instances(id) ON DELETE CASCADE,
            action_key TEXT NOT NULL UNIQUE,
            sender_id TEXT NOT NULL,
            task_id TEXT REFERENCES tasks(id),
            kind TEXT NOT NULL CHECK(kind IN ('status','artifacts','cancel','approve','deny','set-model','set-effort')),
            target_id TEXT,
            status TEXT NOT NULL CHECK(status IN ('PENDING','CLAIMED','SUCCEEDED','FAILED','SUPERSEDED','EXPIRED')),
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT, last_error TEXT
          ) STRICT;
          INSERT INTO card_actions_v7(id, card_instance_id, action_key, sender_id, task_id, kind, target_id, status, created_at, expires_at, resolved_at, last_error)
            SELECT id, card_instance_id, action_key, sender_id, task_id, kind, target_id, status, created_at, expires_at, resolved_at, last_error FROM card_actions ORDER BY rowid;
          DROP TABLE card_actions;
          ALTER TABLE card_actions_v7 RENAME TO card_actions;
          CREATE INDEX idx_card_actions_instance ON card_actions(card_instance_id, status);
        `);
      }
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(7, ?)").run(new Date().toISOString());
    });
    this.transaction(() => {
      if (!(this.db.prepare("PRAGMA table_info(outbox)").all() as Row[]).some((row) => text(row, "name") === "intent_id")) {
        this.db.exec("ALTER TABLE outbox ADD COLUMN intent_id TEXT");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS delivery_attempts (
          id TEXT PRIMARY KEY, intent_id TEXT NOT NULL,
          task_id TEXT REFERENCES tasks(id), artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
          channel_kind TEXT NOT NULL, template_version TEXT NOT NULL DEFAULT 'classic-v3',
          message_route TEXT NOT NULL DEFAULT 'classic',
          outcome TEXT NOT NULL CHECK(outcome IN ('SENDING','ACKED','NOT_SENT','REJECTED','UNCERTAIN')),
          started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_delivery_intent ON delivery_attempts(intent_id, outcome);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_artifact_sending ON delivery_attempts(artifact_id) WHERE outcome='SENDING';
        CREATE TABLE IF NOT EXISTS approval_applications (
          approval_id TEXT PRIMARY KEY REFERENCES approvals(id),
          status TEXT NOT NULL CHECK(status IN ('PENDING','APPLYING','DISPATCHED','APPLIED','FAILED','UNCERTAIN')),
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(8, ?)").run(new Date().toISOString());
    });
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS attachment_receipts (
          id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
          original_name TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('RECEIVING','VALIDATING','READY','CLAIMED','REJECTED','EXPIRED','CLEARED')),
          attachment_id TEXT REFERENCES attachments(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_attachment_receipts_session ON attachment_receipts(sender_id, session_id, status);
        CREATE TABLE IF NOT EXISTS attachment_input_snapshots (
          id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
          attachment_ids TEXT NOT NULL, receipt_ids TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('WAITING','CLAIMED','ABORTED')),
          task_id TEXT UNIQUE REFERENCES tasks(id), created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_attachment_snapshots_session ON attachment_input_snapshots(session_id, created_at);
        CREATE TABLE IF NOT EXISTS attachment_clear_confirmations (
          token_hash TEXT PRIMARY KEY, sender_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
          attachment_ids TEXT NOT NULL, receipt_ids TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('PENDING','USED','EXPIRED')),
          created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        ) STRICT;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(9, ?)").run(new Date().toISOString());
    });
    // Both tables must migrate together: dropping the parent first would
    // cascade-delete historical opaque actions. Keep foreign keys enabled.
    this.transaction(() => {
      const schema = (name: string) => text(this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as Row, "sql");
      if (!schema("card_instances").includes("'attachment-management'")
        || ["attachment-list", "attachment-clear-preview", "attachment-clear-confirm"].some((kind) => !schema("card_actions").includes(`'${kind}'`))) {
        this.db.exec(`
          CREATE TABLE card_instances_v10 (
            id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, sender_id TEXT NOT NULL, channel_key TEXT NOT NULL,
            session_id TEXT REFERENCES sessions(id), task_id TEXT REFERENCES tasks(id),
            kind TEXT NOT NULL CHECK(kind IN ('task-control','approval','model-settings','effort-settings','attachment-management')),
            status TEXT NOT NULL CHECK(status IN ('ACTIVE','CONSUMED','EXPIRED','FAILED')),
            expected_session_updated_at TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, updated_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO card_instances_v10(id,bot_id,sender_id,channel_key,session_id,task_id,kind,status,expected_session_updated_at,created_at,expires_at,updated_at)
            SELECT id,bot_id,sender_id,channel_key,session_id,task_id,kind,status,expected_session_updated_at,created_at,expires_at,updated_at FROM card_instances ORDER BY rowid;
          CREATE TABLE card_actions_v10 (
            id TEXT PRIMARY KEY, card_instance_id TEXT NOT NULL REFERENCES card_instances_v10(id) ON DELETE CASCADE,
            action_key TEXT NOT NULL UNIQUE, sender_id TEXT NOT NULL, task_id TEXT REFERENCES tasks(id),
            kind TEXT NOT NULL CHECK(kind IN ('status','artifacts','cancel','approve','deny','set-model','set-effort','attachment-list','attachment-clear-preview','attachment-clear-confirm')),
            target_id TEXT, status TEXT NOT NULL CHECK(status IN ('PENDING','CLAIMED','SUCCEEDED','FAILED','SUPERSEDED','EXPIRED')),
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT, last_error TEXT
          ) STRICT;
          INSERT INTO card_actions_v10(id,card_instance_id,action_key,sender_id,task_id,kind,target_id,status,created_at,expires_at,resolved_at,last_error)
            SELECT id,card_instance_id,action_key,sender_id,task_id,kind,target_id,status,created_at,expires_at,resolved_at,last_error FROM card_actions ORDER BY rowid;
          DROP TABLE card_actions;
          DROP TABLE card_instances;
          ALTER TABLE card_instances_v10 RENAME TO card_instances;
          ALTER TABLE card_actions_v10 RENAME TO card_actions;
          CREATE INDEX idx_card_instances_expiry ON card_instances(status, expires_at);
          CREATE INDEX idx_card_actions_instance ON card_actions(card_instance_id, status);
        `);
      }
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(10, ?)").run(new Date().toISOString());
    });
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(tasks)").all() as Row[];
      if (!columns.some((row) => text(row, "name") === "message_mode")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN message_mode TEXT NOT NULL DEFAULT 'classic' CHECK(message_mode IN ('classic','designer-v1'))");
      }
      if (!columns.some((row) => text(row, "name") === "message_template_version")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN message_template_version TEXT NOT NULL DEFAULT 'classic-v3'");
      }
      if (!columns.some((row) => text(row, "name") === "message_route")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN message_route TEXT NOT NULL DEFAULT 'classic' CHECK(message_route IN ('classic','combined-stream-card','stream-plus-card','stream-only'))");
      }
      if (!columns.some((row) => text(row, "name") === "message_profile_json")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN message_profile_json TEXT NOT NULL DEFAULT '{}'");
      }
      const deliveryColumns = this.db.prepare("PRAGMA table_info(delivery_attempts)").all() as Row[];
      if (!deliveryColumns.some((row) => text(row, "name") === "message_route")) {
        this.db.exec("ALTER TABLE delivery_attempts ADD COLUMN message_route TEXT NOT NULL DEFAULT 'classic'");
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS message_capabilities (
          capability TEXT PRIMARY KEY CHECK(capability IN ('combined-stream-card')),
          status TEXT NOT NULL CHECK(status IN ('VERIFIED','UNSUPPORTED')),
          source TEXT NOT NULL CHECK(source IN ('native-visual-probe')),
          observed_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(11, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=12").get()) this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS session_thread_bindings (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          generation INTEGER NOT NULL CHECK(generation > 0),
          codex_thread_id TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL CHECK(state IN ('CURRENT','SUPERSEDED','BROKEN','ARCHIVED')),
          subscription_state TEXT NOT NULL CHECK(subscription_state IN ('RELEASED','LOADED','RELEASE_PENDING','UNKNOWN')),
          created_by_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          runtime_digest TEXT NOT NULL DEFAULT '',
          initial_cwd TEXT NOT NULL DEFAULT '',
          last_cwd TEXT NOT NULL DEFAULT '',
          supersede_reason TEXT,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          released_at TEXT,
          ended_at TEXT,
          UNIQUE(session_id, generation)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_session_current_thread
          ON session_thread_bindings(session_id) WHERE state='CURRENT';
        CREATE INDEX IF NOT EXISTS idx_thread_bindings_subscription
          ON session_thread_bindings(subscription_state, last_used_at);

        CREATE TABLE IF NOT EXISTS session_workspaces (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          project_alias TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          base_commit TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('CREATING','ACTIVE','REVIEWABLE','NEEDS_REVIEW','CLEANING','CLEANED','MISSING')),
          scope TEXT NOT NULL CHECK(scope IN ('SESSION','LEGACY_TASK')),
          creator_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          last_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          last_patch_artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
          dirty_state TEXT NOT NULL CHECK(dirty_state IN ('CLEAN','CHANGED','UNKNOWN')),
          source_dirty_at_create INTEGER NOT NULL CHECK(source_dirty_at_create IN (0,1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          closed_at TEXT,
          cleanup_reason TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_session_active_workspace
          ON session_workspaces(session_id)
          WHERE scope='SESSION' AND state IN ('CREATING','ACTIVE','REVIEWABLE','NEEDS_REVIEW','CLEANING');
        CREATE INDEX IF NOT EXISTS idx_workspaces_state ON session_workspaces(state, updated_at);

        CREATE TABLE IF NOT EXISTS task_attachment_refs (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
          source TEXT NOT NULL CHECK(source IN ('NEW','EXPLICIT','CONTEXT_REOPEN','LEGACY')),
          injected INTEGER NOT NULL CHECK(injected IN (0,1)),
          referenced_at TEXT NOT NULL,
          PRIMARY KEY(task_id, attachment_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_attachment_refs_attachment
          ON task_attachment_refs(attachment_id, referenced_at);

        CREATE TABLE IF NOT EXISTS session_attachment_selections (
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
          source TEXT NOT NULL CHECK(source IN ('EXPLICIT','CONTEXT_REOPEN')),
          selected_at TEXT NOT NULL,
          PRIMARY KEY(session_id, attachment_id)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS workspace_cleanup_confirmations (
          token_hash TEXT PRIMARY KEY,
          sender_id TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          workspace_ids TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'SESSION' CHECK(kind IN ('SESSION','LEGACY')),
          status TEXT NOT NULL CHECK(status IN ('PENDING','USED','EXPIRED')),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        ) STRICT;
      `);
      const sessionV12Columns = this.db.prepare("PRAGMA table_info(sessions)").all() as Row[];
      if (!sessionV12Columns.some((row) => text(row, "name") === "active_thread_binding_id")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN active_thread_binding_id TEXT");
      }
      if (!sessionV12Columns.some((row) => text(row, "name") === "active_workspace_id")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN active_workspace_id TEXT");
      }
      if (!sessionV12Columns.some((row) => text(row, "name") === "pending_workspace_note")) {
        this.db.exec("ALTER TABLE sessions ADD COLUMN pending_workspace_note TEXT");
      }
      const taskV12Columns = this.db.prepare("PRAGMA table_info(tasks)").all() as Row[];
      const addTaskColumn = (name: string, definition: string) => {
        if (!taskV12Columns.some((row) => text(row, "name") === name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${definition}`);
      };
      addTaskColumn("thread_binding_id", "thread_binding_id TEXT");
      addTaskColumn("workspace_id", "workspace_id TEXT");
      addTaskColumn("execution_cwd", "execution_cwd TEXT");
      addTaskColumn("runtime_policy_digest", "runtime_policy_digest TEXT NOT NULL DEFAULT ''");
      addTaskColumn("extension_runtime_digest", "extension_runtime_digest TEXT NOT NULL DEFAULT ''");
      addTaskColumn("thread_resolution", "thread_resolution TEXT NOT NULL DEFAULT 'NONE' CHECK(thread_resolution IN ('NONE','CREATED','RESUMED','RECOVERED'))");

      const sessions = this.db.prepare("SELECT * FROM sessions ORDER BY created_at, rowid").all() as Row[];
      for (const session of sessions) {
        const sessionId = text(session, "id");
        const currentThreadId = nullableText(session, "codex_thread_id");
        const usedThreads = this.db.prepare(`
          SELECT codex_thread_id, MIN(created_at) AS first_at, MAX(updated_at) AS last_at
          FROM tasks
          WHERE session_id=? AND codex_thread_id IS NOT NULL AND codex_turn_id IS NOT NULL
          GROUP BY codex_thread_id
          ORDER BY first_at, codex_thread_id
        `).all(sessionId) as Row[];
        if (currentThreadId && !usedThreads.some((row) => text(row, "codex_thread_id") === currentThreadId)) {
          usedThreads.push({ codex_thread_id: currentThreadId, first_at: text(session, "created_at"), last_at: text(session, "updated_at") });
        }
        let generation = 0;
        let currentBindingId: string | null = null;
        let detachCurrentThread = false;
        for (const used of usedThreads) {
          generation += 1;
          const threadId = text(used, "codex_thread_id");
          const firstTask = this.db.prepare(`
            SELECT id, policy_digest FROM tasks
            WHERE session_id=? AND codex_thread_id=? AND codex_turn_id IS NOT NULL
            ORDER BY created_at, rowid LIMIT 1
          `).get(sessionId, threadId) as Row | undefined;
          const lastTask = this.db.prepare(`
            SELECT policy_digest FROM tasks
            WHERE session_id=? AND codex_thread_id=? AND codex_turn_id IS NOT NULL
            ORDER BY updated_at DESC, rowid DESC LIMIT 1
          `).get(sessionId, threadId) as Row | undefined;
          const bindingId = `B-${sessionId}-${generation}`;
          const state = threadId === currentThreadId ? "CURRENT" : "SUPERSEDED";
          const existingOwner = this.db.prepare(`
            SELECT id,session_id FROM session_thread_bindings WHERE codex_thread_id=?
          `).get(threadId) as Row | undefined;
          if (existingOwner && text(existingOwner, "session_id") !== sessionId) {
            if (state === "CURRENT") detachCurrentThread = true;
            this.db.prepare(`
              UPDATE tasks SET thread_binding_id=NULL, thread_resolution='NONE',
                runtime_policy_digest=CASE WHEN runtime_policy_digest='' THEN policy_digest ELSE runtime_policy_digest END
              WHERE session_id=? AND codex_thread_id=? AND codex_turn_id IS NOT NULL
            `).run(sessionId, threadId);
            this.db.prepare(`
              INSERT INTO audit_events(event_type,actor_id,task_id,detail_json,created_at)
              VALUES('migration.thread_binding_conflict',NULL,NULL,?,?)
            `).run(JSON.stringify({ sessionId, threadOwnerSessionId: text(existingOwner, "session_id") }), new Date().toISOString());
            continue;
          }
          const effectiveBindingId = existingOwner ? text(existingOwner, "id") : bindingId;
          if (!existingOwner) this.db.prepare(`
            INSERT INTO session_thread_bindings(
              id,session_id,generation,codex_thread_id,state,subscription_state,created_by_task_id,
              runtime_digest,initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
            ) VALUES(?,?,?,?,?,'RELEASED',?,?,?,?,?,?,?,?,?)
          `).run(
            bindingId, sessionId, generation, threadId, state, firstTask ? text(firstTask, "id") : null,
            lastTask ? text(lastTask, "policy_digest") : "", "", "",
            state === "CURRENT" ? null : "legacy-migration", text(used, "first_at"), text(used, "last_at"),
            text(used, "last_at"), state === "CURRENT" ? null : text(used, "last_at"),
          );
          if (state === "CURRENT") currentBindingId = effectiveBindingId;
          this.db.prepare(`
            UPDATE tasks SET thread_binding_id=?, thread_resolution=CASE WHEN id=? THEN 'CREATED' ELSE 'RESUMED' END,
              runtime_policy_digest=CASE WHEN runtime_policy_digest='' THEN policy_digest ELSE runtime_policy_digest END
            WHERE session_id=? AND codex_thread_id=? AND codex_turn_id IS NOT NULL
          `).run(effectiveBindingId, firstTask ? text(firstTask, "id") : "", sessionId, threadId);
        }
        this.db.prepare(`
          UPDATE sessions SET active_thread_binding_id=?, codex_thread_id=CASE WHEN ?=1 THEN NULL ELSE codex_thread_id END
          WHERE id=?
        `).run(currentBindingId, detachCurrentThread ? 1 : 0, sessionId);
      }

      const legacyWorktrees = this.db.prepare(`
        SELECT id,session_id,project_alias,worktree_path,worktree_base_commit,status,delivery_status,created_at,updated_at,finished_at
        FROM tasks WHERE worktree_path IS NOT NULL AND worktree_base_commit IS NOT NULL
        ORDER BY created_at, rowid
      `).all() as Row[];
      for (const task of legacyWorktrees) {
        const workspaceId = `W-LEGACY-${text(task, "id")}`;
        const reviewable = text(task, "status") === "SUCCEEDED" && text(task, "delivery_status") === "DELIVERED";
        this.db.prepare(`
          INSERT OR IGNORE INTO session_workspaces(
            id,session_id,project_alias,path,base_commit,state,scope,creator_task_id,last_task_id,last_patch_artifact_id,
            dirty_state,source_dirty_at_create,created_at,updated_at,closed_at,cleanup_reason
          ) VALUES(?,?,?,?,?,?,'LEGACY_TASK',?,?,NULL,'UNKNOWN',0,?,?,NULL,NULL)
        `).run(
          workspaceId, text(task, "session_id"), text(task, "project_alias"), text(task, "worktree_path"),
          text(task, "worktree_base_commit"), reviewable ? "REVIEWABLE" : "NEEDS_REVIEW", text(task, "id"),
          text(task, "id"), text(task, "created_at"), text(task, "updated_at"),
        );
        this.db.prepare("UPDATE tasks SET workspace_id=?, execution_cwd=? WHERE id=?")
          .run(workspaceId, text(task, "worktree_path"), text(task, "id"));
      }

      this.db.exec(`
        INSERT OR IGNORE INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at)
          SELECT task_id,id,'LEGACY',1,created_at FROM attachments WHERE task_id IS NOT NULL;
        UPDATE attachments SET status='AVAILABLE' WHERE status IN ('PENDING','CLAIMED');
        UPDATE tasks SET runtime_policy_digest=policy_digest WHERE runtime_policy_digest='';
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(12, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=13").get()) this.transaction(() => {
      const confirmationColumns = this.db.prepare("PRAGMA table_info(workspace_cleanup_confirmations)").all() as Row[];
      if (!confirmationColumns.some((row) => text(row, "name") === "kind")) {
        this.db.exec("ALTER TABLE workspace_cleanup_confirmations ADD COLUMN kind TEXT NOT NULL DEFAULT 'SESSION' CHECK(kind IN ('SESSION','LEGACY'))");
      }
      const invalidTasks = this.db.prepare(`
        SELECT t.id,t.thread_binding_id FROM tasks t
        WHERE t.thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=t.thread_binding_id AND b.session_id=t.session_id AND b.codex_thread_id=t.codex_thread_id
        )
      `).all() as Row[];
      for (const task of invalidTasks) {
        this.db.prepare(`
          INSERT INTO audit_events(event_type,actor_id,task_id,detail_json,created_at)
          VALUES('migration.thread_binding_repaired',NULL,?,?,?)
        `).run(text(task, "id"), JSON.stringify({ invalidBindingId: text(task, "thread_binding_id") }), new Date().toISOString());
      }
      this.db.exec(`
        UPDATE tasks SET thread_binding_id=NULL, thread_resolution='NONE'
        WHERE thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=tasks.thread_binding_id AND b.session_id=tasks.session_id AND b.codex_thread_id=tasks.codex_thread_id
        );
      `);
      const invalidSessions = this.db.prepare(`
        SELECT s.id,s.active_thread_binding_id,s.updated_at FROM sessions s
        WHERE s.active_thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=s.active_thread_binding_id AND b.session_id=s.id
            AND b.codex_thread_id=s.codex_thread_id AND b.state='CURRENT'
        )
      `).all() as Row[];
      for (const session of invalidSessions) {
        this.db.prepare(`
          INSERT INTO audit_events(event_type,actor_id,task_id,detail_json,created_at)
          VALUES('migration.session_thread_binding_repaired',NULL,NULL,?,?)
        `).run(JSON.stringify({ sessionId: text(session, "id"), invalidBindingId: text(session, "active_thread_binding_id") }), new Date().toISOString());
        this.db.prepare(`
          UPDATE sessions SET active_thread_binding_id=NULL,codex_thread_id=NULL,updated_at=? WHERE id=?
        `).run(nextIsoTimestamp(text(session, "updated_at")), text(session, "id"));
      }
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_sessions_valid_thread_binding_insert
        BEFORE INSERT ON sessions
        WHEN NEW.active_thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=NEW.active_thread_binding_id AND b.session_id=NEW.id
            AND b.codex_thread_id=NEW.codex_thread_id AND b.state='CURRENT'
        )
        BEGIN SELECT RAISE(ABORT,'invalid session thread binding'); END;

        CREATE TRIGGER IF NOT EXISTS trg_sessions_valid_thread_binding_update
        BEFORE UPDATE OF active_thread_binding_id,codex_thread_id ON sessions
        WHEN NEW.active_thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=NEW.active_thread_binding_id AND b.session_id=NEW.id
            AND b.codex_thread_id=NEW.codex_thread_id AND b.state='CURRENT'
        )
        BEGIN SELECT RAISE(ABORT,'invalid session thread binding'); END;

        CREATE TRIGGER IF NOT EXISTS trg_tasks_valid_thread_binding_insert
        BEFORE INSERT ON tasks
        WHEN NEW.thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=NEW.thread_binding_id AND b.session_id=NEW.session_id
            AND b.codex_thread_id=NEW.codex_thread_id
        )
        BEGIN SELECT RAISE(ABORT,'invalid task thread binding'); END;

        CREATE TRIGGER IF NOT EXISTS trg_tasks_valid_thread_binding_update
        BEFORE UPDATE OF thread_binding_id,codex_thread_id,session_id ON tasks
        WHEN NEW.thread_binding_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM session_thread_bindings b
          WHERE b.id=NEW.thread_binding_id AND b.session_id=NEW.session_id
            AND b.codex_thread_id=NEW.codex_thread_id
        )
        BEGIN SELECT RAISE(ABORT,'invalid task thread binding'); END;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(13, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=14").get()) this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS input_batches (
          id TEXT PRIMARY KEY,
          scope_key_hash TEXT NOT NULL,
          installation_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          channel_key TEXT NOT NULL,
          project_alias TEXT NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          status TEXT NOT NULL CHECK(status IN (
            'OPEN','WAITING_MEDIA','SEALED','DISPATCHED',
            'STORED','FAILED','CANCELLED','INTERRUPTED'
          )),
          revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
          intent_kind TEXT NOT NULL CHECK(intent_kind IN ('EXECUTION','ATTACHMENT_ONLY')),
          mode TEXT CHECK(mode IS NULL OR mode IN ('analyze','edit')),
          prompt_text TEXT,
          seal_reason TEXT CHECK(seal_reason IS NULL OR seal_reason IN (
            'QUIET_TIMEOUT','HARD_TIMEOUT','EXPLICIT_RUN',
            'EXPLICIT_EDIT','MANUAL_SEND','CAPACITY'
          )),
          terminal_reason TEXT CHECK(terminal_reason IS NULL OR terminal_reason IN (
            'ATTACHMENT_REJECTED','PARTIAL_ATTACHMENT_FAILURE','MEDIA_TIMEOUT',
            'PROMPT_TOO_LARGE','QUEUE_CAPACITY','POLICY_CHANGED',
            'SERVICE_STOPPED','RECOVERY_INTERRUPTED'
          )),
          first_received_at TEXT NOT NULL,
          last_received_at TEXT NOT NULL,
          quiet_deadline_at TEXT NOT NULL,
          hard_deadline_at TEXT NOT NULL,
          media_deadline_at TEXT,
          quiet_window_ms INTEGER NOT NULL CHECK(quiet_window_ms BETWEEN 1000 AND 10000),
          hard_window_ms INTEGER NOT NULL CHECK(hard_window_ms BETWEEN 5000 AND 60000),
          media_wait_ms INTEGER NOT NULL CHECK(media_wait_ms BETWEEN 1000 AND 120000),
          max_items INTEGER NOT NULL CHECK(max_items BETWEEN 2 AND 50),
          config_revision INTEGER NOT NULL CHECK(config_revision >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          sealed_at TEXT,
          terminal_at TEXT,
          CHECK(quiet_window_ms < hard_window_ms)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS input_batch_items (
          id TEXT PRIMARY KEY,
          batch_id TEXT NOT NULL REFERENCES input_batches(id),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 1),
          inbound_unique_key TEXT NOT NULL REFERENCES inbound_messages(unique_key),
          part_index INTEGER NOT NULL CHECK(part_index >= 0),
          kind TEXT NOT NULL CHECK(kind IN ('TEXT','ATTACHMENT')),
          text_content TEXT,
          text_digest TEXT,
          receipt_id TEXT REFERENCES attachment_receipts(id),
          received_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          CHECK(
            (kind='TEXT' AND receipt_id IS NULL AND (text_content IS NOT NULL OR text_digest IS NOT NULL)) OR
            (kind='ATTACHMENT' AND text_content IS NULL AND receipt_id IS NOT NULL)
          ),
          UNIQUE(batch_id, ordinal),
          UNIQUE(inbound_unique_key, part_index)
        ) STRICT;
      `);
      const taskColumnsV14 = this.db.prepare("PRAGMA table_info(tasks)").all() as Row[];
      if (!taskColumnsV14.some((row) => text(row, "name") === "input_batch_id")) {
        this.db.exec("ALTER TABLE tasks ADD COLUMN input_batch_id TEXT REFERENCES input_batches(id)");
      }
      const inboundColumnsV14 = this.db.prepare("PRAGMA table_info(inbound_messages)").all() as Row[];
      if (!inboundColumnsV14.some((row) => text(row, "name") === "input_batch_id")) {
        this.db.exec("ALTER TABLE inbound_messages ADD COLUMN input_batch_id TEXT REFERENCES input_batches(id)");
      }
      if (!inboundColumnsV14.some((row) => text(row, "name") === "processed_at")) {
        this.db.exec("ALTER TABLE inbound_messages ADD COLUMN processed_at TEXT");
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_input_batches_one_open_per_scope
          ON input_batches(scope_key_hash) WHERE status='OPEN';
        CREATE INDEX IF NOT EXISTS idx_input_batches_intake_deadline
          ON input_batches(status, hard_deadline_at) WHERE status='OPEN';
        CREATE INDEX IF NOT EXISTS idx_input_batches_media_deadline
          ON input_batches(status, media_deadline_at) WHERE status='WAITING_MEDIA';
        CREATE INDEX IF NOT EXISTS idx_input_batches_session_history
          ON input_batches(session_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_input_batch_items_batch
          ON input_batch_items(batch_id, ordinal);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_one_per_input_batch
          ON tasks(input_batch_id) WHERE input_batch_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_inbound_messages_input_batch
          ON inbound_messages(input_batch_id) WHERE input_batch_id IS NOT NULL;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(14, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=15").get()) this.transaction(() => {
      const snapshotColumns = this.db.prepare("PRAGMA table_info(attachment_input_snapshots)").all() as Row[];
      if (!snapshotColumns.some((row) => text(row, "name") === "input_batch_id")) {
        this.db.exec("ALTER TABLE attachment_input_snapshots ADD COLUMN input_batch_id TEXT REFERENCES input_batches(id)");
      }

      const attachmentRefSchema = this.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='task_attachment_refs'",
      ).get() as Row | undefined;
      if (attachmentRefSchema && !text(attachmentRefSchema, "sql").includes("'BATCH_RECEIPT'")) {
        this.db.exec(`
          CREATE TABLE task_attachment_refs_v15 (
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
            source TEXT NOT NULL CHECK(source IN (
              'NEW','BATCH_RECEIPT','AUTO_SESSION_LIBRARY','EXPLICIT','CONTEXT_REOPEN','LEGACY'
            )),
            injected INTEGER NOT NULL CHECK(injected IN (0,1)),
            referenced_at TEXT NOT NULL,
            PRIMARY KEY(task_id, attachment_id)
          ) STRICT;
          INSERT INTO task_attachment_refs_v15(task_id,attachment_id,source,injected,referenced_at)
            SELECT task_id,attachment_id,source,injected,referenced_at
            FROM task_attachment_refs ORDER BY task_id,attachment_id;
          DROP TABLE task_attachment_refs;
          ALTER TABLE task_attachment_refs_v15 RENAME TO task_attachment_refs;
          CREATE INDEX idx_attachment_refs_attachment
            ON task_attachment_refs(attachment_id, referenced_at);
        `);
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_attachment_snapshots_input_batch
          ON attachment_input_snapshots(input_batch_id) WHERE input_batch_id IS NOT NULL;
      `);
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(15, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=16").get()) this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(outbox)").all() as Row[];
      if (!columns.some((row) => text(row, "name") === "channel_target_json")) {
        this.db.exec("ALTER TABLE outbox ADD COLUMN channel_target_json TEXT");
      }
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(16, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=17").get()) this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS channel_preferences (
          installation_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          channel_key TEXT NOT NULL,
          project_alias TEXT NOT NULL,
          session_alias TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN (
            'LEGACY_MATCH','LEGACY_SINGLE_SCOPE','LEGACY_RECENT_SCOPE',
            'LEGACY_FIRST_SCOPE','SCOPE_RECENT','DEFAULT','EXPLICIT'
          )),
          updated_at TEXT NOT NULL,
          legacy_synced_at TEXT,
          PRIMARY KEY(installation_id,bot_id,sender_id,channel_key)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_channel_preferences_sender ON channel_preferences(sender_id);
      `);
      const legacyPreferences = this.db.prepare(
        "SELECT sender_id,project_alias,session_alias,updated_at FROM user_preferences ORDER BY sender_id",
      ).all() as Row[];
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO channel_preferences(
          installation_id,bot_id,sender_id,channel_key,project_alias,session_alias,source,updated_at,legacy_synced_at
        ) VALUES(?,?,?,?,?,?,?,?,?)
      `);
      let ambiguousSenders = 0;
      for (const legacy of legacyPreferences) {
        const sessions = this.db.prepare(`
          SELECT id,installation_id,bot_id,sender_id,channel_key,project_alias,session_alias,updated_at
          FROM sessions WHERE sender_id=?
          ORDER BY updated_at DESC,installation_id,bot_id,channel_key,id
        `).all(text(legacy, "sender_id")) as Row[];
        const scopes = new Map<string, { newest: Row; matching: boolean }>();
        for (const session of sessions) {
          const key = JSON.stringify([
            text(session, "installation_id"), text(session, "bot_id"),
            text(session, "sender_id"), text(session, "channel_key"),
          ]);
          const match = text(session, "project_alias") === text(legacy, "project_alias")
            && text(session, "session_alias") === text(legacy, "session_alias");
          const existing = scopes.get(key);
          if (!existing) scopes.set(key, { newest: session, matching: match });
          else if (match) existing.matching = true;
        }
        const scopeRows = [...scopes.values()];
        const hasMatch = scopeRows.some((scope) => scope.matching);
        if (!hasMatch && scopeRows.length > 1) ambiguousSenders += 1;
        for (const [index, scope] of scopeRows.entries()) {
          const inheritLegacy = scope.matching || (!hasMatch && (scopeRows.length === 1 || index === 0));
          const selected = inheritLegacy ? legacy : scope.newest;
          const source = scope.matching ? "LEGACY_MATCH"
            : inheritLegacy ? (scopeRows.length === 1 ? "LEGACY_SINGLE_SCOPE" : "LEGACY_RECENT_SCOPE")
            : "SCOPE_RECENT";
          insert.run(
            text(scope.newest, "installation_id"), text(scope.newest, "bot_id"),
            text(scope.newest, "sender_id"), text(scope.newest, "channel_key"),
            text(selected, "project_alias"), text(selected, "session_alias"), source,
            new Date().toISOString(), inheritLegacy ? text(legacy, "updated_at") : null,
          );
        }
      }
      if (ambiguousSenders > 0) this.audit("migration.preference_scope_ambiguous", null, null, { count: ambiguousSenders });
      this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(17, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=18").get()) this.transaction(() => {
      const columns = new Set((this.db.prepare("PRAGMA table_info(sessions)").all() as Row[]).map((row) => text(row, "name")));
      if (!columns.has("lifecycle_state")) this.db.exec(`ALTER TABLE sessions ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK(lifecycle_state IN ('ACTIVE','ARCHIVING','ARCHIVED'))`);
      for (const column of ["archive_requested_at", "archived_at", "archive_operation_id", "archive_error_kind"]) {
        if (!columns.has(column)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${column} TEXT`);
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_archive_state ON sessions(lifecycle_state, archive_requested_at);
        CREATE TABLE IF NOT EXISTS session_archive_confirmations (
          token_hash TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          installation_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          channel_key TEXT NOT NULL,
          preview_digest TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('PENDING','USED','EXPIRED')),
          operation_id TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_archive_confirmations_session ON session_archive_confirmations(session_id,status);
        CREATE TRIGGER IF NOT EXISTS v18_task_insert_fence BEFORE INSERT ON tasks
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_task_reactivate_fence BEFORE UPDATE OF status ON tasks
        WHEN NEW.status IN ('RECEIVED','QUEUED','PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED','NEEDS_RECONCILIATION')
          AND (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_batch_insert_fence BEFORE INSERT ON input_batches
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_batch_active_fence BEFORE UPDATE ON input_batches
        WHEN NEW.status IN ('OPEN','WAITING_MEDIA','SEALED','DISPATCHED')
          AND (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_receipt_insert_fence BEFORE INSERT ON attachment_receipts
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_receipt_active_fence BEFORE UPDATE ON attachment_receipts
        WHEN NEW.status IN ('RECEIVING','VALIDATING','READY')
          AND (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_attachment_insert_fence BEFORE INSERT ON attachments
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_snapshot_insert_fence BEFORE INSERT ON attachment_input_snapshots
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_workspace_insert_fence BEFORE INSERT ON session_workspaces
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_selection_insert_fence BEFORE INSERT ON session_attachment_selections
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_attachment_clear_fence BEFORE INSERT ON attachment_clear_confirmations
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_workspace_cleanup_fence BEFORE INSERT ON workspace_cleanup_confirmations
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_binding_insert_fence BEFORE INSERT ON session_thread_bindings
        WHEN (SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_archived_selection_fence BEFORE UPDATE OF project_alias,session_alias ON channel_preferences
        WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.installation_id=NEW.installation_id
          AND s.bot_id=NEW.bot_id AND s.sender_id=NEW.sender_id AND s.channel_key=NEW.channel_key
          AND s.project_alias=NEW.project_alias AND s.session_alias=NEW.session_alias AND s.lifecycle_state!='ACTIVE')
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
        CREATE TRIGGER IF NOT EXISTS v18_archived_selection_insert_fence BEFORE INSERT ON channel_preferences
        WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.installation_id=NEW.installation_id
          AND s.bot_id=NEW.bot_id AND s.sender_id=NEW.sender_id AND s.channel_key=NEW.channel_key
          AND s.project_alias=NEW.project_alias AND s.session_alias=NEW.session_alias AND s.lifecycle_state!='ACTIVE')
        BEGIN SELECT RAISE(ABORT,'SESSION_NOT_ACTIVE'); END;
      `);
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(18, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=19").get()) this.transaction(() => {
      const invalidPointers = this.db.prepare(`
        SELECT (
          (SELECT COUNT(*) FROM sessions s LEFT JOIN session_thread_bindings b ON b.id=s.active_thread_binding_id
            WHERE s.active_thread_binding_id IS NOT NULL AND (b.id IS NULL OR b.session_id IS NOT s.id OR b.state IS NOT 'CURRENT'))
          + (SELECT COUNT(*) FROM tasks t LEFT JOIN session_thread_bindings b ON b.id=t.thread_binding_id
            WHERE t.thread_binding_id IS NOT NULL AND (b.id IS NULL OR b.session_id IS NOT t.session_id))
        ) AS count
      `).get() as Row;
      if (Number(invalidPointers.count) !== 0) throw new Error("V19 migration stopped: legacy binding pointers are inconsistent");
      if ((this.db.prepare("PRAGMA foreign_key_check").all() as Row[]).length > 0) {
        throw new Error("V19 migration stopped: foreign key check failed");
      }
      this.db.exec(`
        CREATE TABLE agent_instances (
          id TEXT PRIMARY KEY,
          instance_key TEXT NOT NULL UNIQUE,
          agent_kind TEXT NOT NULL,
          adapter_version TEXT NOT NULL,
          protocol_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(id, agent_kind)
        ) STRICT;
        CREATE TABLE agent_conversation_bindings (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          agent_kind TEXT NOT NULL,
          agent_instance_id TEXT,
          instance_origin TEXT NOT NULL CHECK(instance_origin IN ('CONFIGURED','LEGACY_UNRECORDED')),
          external_conversation_id TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK(generation > 0),
          state TEXT NOT NULL CHECK(state IN ('CURRENT','SUPERSEDED','BROKEN','ARCHIVED')),
          subscription_state TEXT NOT NULL CHECK(subscription_state IN ('RELEASED','LOADED','RELEASE_PENDING','UNKNOWN')),
          created_by_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          runtime_digest TEXT NOT NULL DEFAULT '',
          capability_snapshot_json TEXT,
          initial_cwd TEXT NOT NULL DEFAULT '',
          last_cwd TEXT NOT NULL DEFAULT '',
          supersede_reason TEXT,
          created_at TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          released_at TEXT,
          ended_at TEXT,
          FOREIGN KEY(agent_instance_id, agent_kind) REFERENCES agent_instances(id, agent_kind),
          CHECK((instance_origin='CONFIGURED' AND agent_instance_id IS NOT NULL AND capability_snapshot_json IS NOT NULL AND json_valid(capability_snapshot_json))
            OR (instance_origin='LEGACY_UNRECORDED' AND agent_instance_id IS NULL AND capability_snapshot_json IS NULL)),
          UNIQUE(session_id, generation)
        ) STRICT;
        CREATE UNIQUE INDEX idx_agent_binding_current ON agent_conversation_bindings(session_id) WHERE state='CURRENT';
        CREATE UNIQUE INDEX idx_agent_binding_codex_external ON agent_conversation_bindings(external_conversation_id) WHERE agent_kind='codex';
        CREATE UNIQUE INDEX idx_agent_binding_instance_external ON agent_conversation_bindings(agent_instance_id, external_conversation_id)
          WHERE agent_instance_id IS NOT NULL;
        CREATE INDEX idx_agent_binding_subscription ON agent_conversation_bindings(subscription_state, last_used_at);
        INSERT INTO agent_conversation_bindings(
          id,session_id,agent_kind,agent_instance_id,instance_origin,external_conversation_id,generation,
          state,subscription_state,created_by_task_id,runtime_digest,capability_snapshot_json,
          initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
        ) SELECT id,session_id,'codex',NULL,'LEGACY_UNRECORDED',codex_thread_id,generation,
          state,subscription_state,created_by_task_id,runtime_digest,NULL,
          initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
          FROM session_thread_bindings;
      `);
      this.assertAgentBindingMirror();
      this.db.exec(`
        CREATE TRIGGER v19_binding_mirror_insert AFTER INSERT ON session_thread_bindings BEGIN
          INSERT INTO agent_conversation_bindings(
            id,session_id,agent_kind,agent_instance_id,instance_origin,external_conversation_id,generation,
            state,subscription_state,created_by_task_id,runtime_digest,capability_snapshot_json,
            initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
          ) VALUES(NEW.id,NEW.session_id,'codex',NULL,'LEGACY_UNRECORDED',NEW.codex_thread_id,NEW.generation,
            NEW.state,NEW.subscription_state,NEW.created_by_task_id,NEW.runtime_digest,NULL,
            NEW.initial_cwd,NEW.last_cwd,NEW.supersede_reason,NEW.created_at,NEW.last_used_at,NEW.released_at,NEW.ended_at);
        END;
        CREATE TRIGGER v19_binding_mirror_update AFTER UPDATE ON session_thread_bindings BEGIN
          UPDATE agent_conversation_bindings SET
            session_id=NEW.session_id, external_conversation_id=NEW.codex_thread_id, generation=NEW.generation,
            state=NEW.state, subscription_state=NEW.subscription_state, created_by_task_id=NEW.created_by_task_id,
            runtime_digest=NEW.runtime_digest, initial_cwd=NEW.initial_cwd, last_cwd=NEW.last_cwd,
            supersede_reason=NEW.supersede_reason, created_at=NEW.created_at, last_used_at=NEW.last_used_at,
            released_at=NEW.released_at, ended_at=NEW.ended_at
          WHERE id=NEW.id;
          SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'AGENT_BINDING_MIRROR_MISSING') END;
        END;
        CREATE TRIGGER v19_binding_mirror_delete AFTER DELETE ON session_thread_bindings BEGIN
          DELETE FROM agent_conversation_bindings WHERE id=OLD.id;
        END;
      `);
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(19, ?)").run(new Date().toISOString());
      this.assertAgentBindingMirror();
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=20").get()) this.transaction(() => {
      this.db.exec(`
        CREATE TABLE member_turn_usage (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          input_tokens INTEGER NOT NULL CHECK(input_tokens>=0),
          cached_input_tokens INTEGER NOT NULL CHECK(cached_input_tokens BETWEEN 0 AND input_tokens),
          output_tokens INTEGER NOT NULL CHECK(output_tokens>=0),
          total_tokens INTEGER NOT NULL CHECK(total_tokens=input_tokens+output_tokens),
          has_measured_usage INTEGER NOT NULL CHECK(has_measured_usage IN (0,1)),
          is_partial INTEGER NOT NULL CHECK(is_partial IN (0,1) AND (has_measured_usage=1 OR is_partial=1)),
          observed_at TEXT NOT NULL,
          checkpoint_json TEXT CHECK(checkpoint_json IS NULL OR json_valid(checkpoint_json)),
          PRIMARY KEY(thread_id, turn_id)
        ) STRICT;
        CREATE INDEX idx_member_turn_usage_task ON member_turn_usage(task_id);
      `);
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(20, ?)").run(new Date().toISOString());
    });
    if (!this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=21").get()) this.transaction(() => {
      // Some compatibility fixtures rebuild an older table in place. Adding
      // missing fields is safe on an interrupted or already upgraded copy.
      for (const [table, definition] of [
        ["tasks", "input_revision INTEGER NOT NULL DEFAULT 0 CHECK(input_revision>=0)"],
        ["tasks", "execution_ms INTEGER NOT NULL DEFAULT 0 CHECK(execution_ms>=0)"],
        ["artifacts", "input_revision INTEGER NOT NULL DEFAULT 0 CHECK(input_revision>=0)"],
        ["artifacts", "verified_bytes INTEGER NOT NULL DEFAULT 0 CHECK(verified_bytes IN (0,1))"],
        ["delivery_attempts", "input_revision INTEGER NOT NULL DEFAULT 0 CHECK(input_revision>=0)"],
        ["delivery_attempts", "reason_code TEXT"],
        ["outbox", "input_revision INTEGER NOT NULL DEFAULT 0 CHECK(input_revision>=0)"],
      ] as const) {
        const name = definition.split(" ")[0];
        if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === name)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
        }
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS member_replies (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL CHECK(revision>=0),
          input_key TEXT NOT NULL UNIQUE,
          user_text TEXT NOT NULL, supplement TEXT NOT NULL, received_ms INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('PENDING','APPLIED','VERIFY','SUPERSEDED')),
          question TEXT, asked_ms INTEGER, expires_ms INTEGER, consumed_ms INTEGER,
          closed_ms INTEGER, content_digest TEXT, cli_version TEXT,
          material_count INTEGER NOT NULL DEFAULT 0 CHECK(material_count>=0),
          PRIMARY KEY(task_id, revision)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS member_work_budget (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, used INTEGER NOT NULL CHECK(used>=0),
          PRIMARY KEY(task_id,kind)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS member_choices (
          session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          sender_id TEXT NOT NULL, kind TEXT NOT NULL,
          choices TEXT NOT NULL CHECK(json_valid(choices)), created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS file_transfer_events (
          attempt_id TEXT NOT NULL REFERENCES delivery_attempts(id) ON DELETE CASCADE,
          stage TEXT NOT NULL CHECK(stage IN ('init','chunk','finish','message')),
          chunk_index INTEGER, elapsed_ms INTEGER NOT NULL, wait_ms INTEGER NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('started','confirmed','failed')), at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_file_transfer_events_attempt ON file_transfer_events(attempt_id);
        CREATE INDEX IF NOT EXISTS idx_delivery_revision ON delivery_attempts(task_id,input_revision,artifact_id);
        CREATE TRIGGER IF NOT EXISTS v21_question_fence BEFORE UPDATE OF status ON tasks
          WHEN NEW.status='WAITING_INPUT' AND ((SELECT lifecycle_state FROM sessions WHERE id=NEW.session_id)!='ACTIVE'
            OR NOT EXISTS (SELECT 1 FROM member_replies WHERE task_id=NEW.id AND revision=NEW.input_revision
              AND question IS NOT NULL AND consumed_ms IS NULL))
          BEGIN SELECT RAISE(ABORT,'QUESTION_NOT_PENDING'); END;
      `);
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(21, ?)").run(new Date().toISOString());
    });
    this.assertAgentBindingMirror();
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    const depth = this.transactionDepth;
    const savepoint = `bridge_transaction_${depth}`;
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.transactionDepth = depth + 1;
    try {
      const value = fn();
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`);
      this.transactionDepth = depth;
      return value;
    } catch (error) {
      try {
        if (depth === 0) this.db.exec("ROLLBACK");
        else this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      } finally {
        this.transactionDepth = depth;
      }
      throw error;
    }
  }

  inboundSender(uniqueKey: string): string | undefined {
    return (this.db.prepare("SELECT sender_id FROM inbound_messages WHERE unique_key=?")
      .get(uniqueKey) as { sender_id: string } | undefined)?.sender_id;
  }

  // 2.9.1 checked only the generic key for member traffic. A rollback must see
  // it as claimed. Keep it out of message counts, batch items and task history.
  reserveInboundCompatibilityKey(key: string, senderId: string): void {
    if (!this.transactionDepth) throw new Error("Inbound compatibility key requires an atomic claim");
    this.db.prepare(`
      INSERT INTO inbound_messages(unique_key, sender_id, message_id, message_type, received_at, status)
      VALUES(?, ?, '', 'wecom-compat', ?, 'DEDUP_ONLY')
    `).run(key, senderId, new Date().toISOString());
  }

  claimInbound(uniqueKey: string, senderId: string, messageId: string, messageType: string, compatibilityKey?: string): boolean {
    if (compatibilityKey) return this.transaction(() => {
      if (this.inboundSender(compatibilityKey) !== undefined
        || !this.claimInbound(uniqueKey, senderId, messageId, messageType)) return false;
      this.reserveInboundCompatibilityKey(compatibilityKey, senderId);
      return true;
    });
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO inbound_messages(unique_key, sender_id, message_id, message_type, received_at, status)
      VALUES(?, ?, ?, ?, ?, 'RECEIVED')
    `).run(uniqueKey, senderId, messageId, messageType, new Date().toISOString());
    return result.changes === 1;
  }

  setInboundStatus(uniqueKey: string, status: string): void {
    this.db.prepare("UPDATE inbound_messages SET status = ? WHERE unique_key = ?").run(status, uniqueKey);
  }

  getPreference(senderId: string): { projectAlias: string; sessionAlias: string } | null {
    const row = this.db.prepare("SELECT project_alias, session_alias FROM user_preferences WHERE sender_id = ?").get(senderId) as Row | undefined;
    return row ? { projectAlias: text(row, "project_alias"), sessionAlias: text(row, "session_alias") } : null;
  }

  getChannelPreference(scope: ChannelPreferenceScope): ChannelPreference | null {
    const row = this.db.prepare(`
      SELECT project_alias,session_alias FROM channel_preferences
      WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?
    `).get(scope.installationId, scope.botId, scope.senderId, scope.channelKey) as Row | undefined;
    return row ? { projectAlias: text(row, "project_alias"), sessionAlias: text(row, "session_alias") } : null;
  }

  getChannelPreferenceSource(scope: ChannelPreferenceScope): string | null {
    const row = this.db.prepare(`
      SELECT source FROM channel_preferences
      WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?
    `).get(scope.installationId, scope.botId, scope.senderId, scope.channelKey) as Row | undefined;
    return row ? text(row, "source") : null;
  }

  hasPreferenceRollbackConflict(senderId: string): boolean {
    const legacy = this.db.prepare(
      "SELECT project_alias,session_alias,updated_at FROM user_preferences WHERE sender_id=?",
    ).get(senderId) as Row | undefined;
    if (!legacy) return false;
    const lastSync = this.db.prepare(`
      SELECT project_alias,session_alias,legacy_synced_at FROM channel_preferences
      WHERE sender_id=? AND legacy_synced_at IS NOT NULL
      ORDER BY legacy_synced_at DESC,installation_id,bot_id,channel_key LIMIT 1
    `).get(senderId) as Row | undefined;
    if (!lastSync) {
      const count = this.db.prepare("SELECT count(*) AS n FROM channel_preferences WHERE sender_id=?")
        .get(senderId) as Row;
      return Number(count.n) > 0;
    }
    return text(legacy, "updated_at") > text(lastSync, "legacy_synced_at")
      || text(legacy, "project_alias") !== text(lastSync, "project_alias")
      || text(legacy, "session_alias") !== text(lastSync, "session_alias");
  }

  resolveChannelPreference(scope: ChannelPreferenceScope, defaultProjectAlias: string): ChannelPreference {
    return this.transaction(() => {
      if (this.hasPreferenceRollbackConflict(scope.senderId)) throw new PreferenceRollbackConflictError();
      const legacy = this.db.prepare(
        "SELECT project_alias,session_alias,updated_at FROM user_preferences WHERE sender_id=?",
      ).get(scope.senderId) as Row | undefined;
      const saved = this.getChannelPreference(scope);
      if (saved) return saved;
      const count = this.db.prepare(
        "SELECT count(*) AS n FROM channel_preferences WHERE sender_id=?",
      ).get(scope.senderId) as Row;
      const useLegacy = legacy && Number(count.n) === 0;
      const preference = useLegacy
        ? { projectAlias: text(legacy, "project_alias"), sessionAlias: text(legacy, "session_alias") }
        : { projectAlias: defaultProjectAlias, sessionAlias: "default" };
      const timestamp = nextIsoTimestamp(legacy ? text(legacy, "updated_at") : null);
      this.writeChannelPreference(scope, preference, useLegacy ? "LEGACY_FIRST_SCOPE" : "DEFAULT", timestamp);
      this.db.prepare(`
        INSERT INTO user_preferences(sender_id,project_alias,session_alias,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(sender_id) DO UPDATE SET
          project_alias=excluded.project_alias,session_alias=excluded.session_alias,updated_at=excluded.updated_at
      `).run(scope.senderId, preference.projectAlias, preference.sessionAlias, timestamp);
      return preference;
    });
  }

  setChannelPreference(scope: ChannelPreferenceScope, projectAlias: string, sessionAlias: string): void {
    this.transaction(() => {
      const selected = this.db.prepare(`SELECT lifecycle_state FROM sessions
        WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?
          AND project_alias=? AND session_alias=?`).get(
        scope.installationId, scope.botId, scope.senderId, scope.channelKey, projectAlias, sessionAlias,
      ) as Row | undefined;
      if (selected && text(selected, "lifecycle_state") !== "ACTIVE") {
        throw new Error("会话正在归档或已归档，不能选择；请新建会话。");
      }
      const previous = this.db.prepare(
        "SELECT updated_at FROM user_preferences WHERE sender_id=?",
      ).get(scope.senderId) as Row | undefined;
      const timestamp = nextIsoTimestamp(previous ? text(previous, "updated_at") : null);
      this.writeChannelPreference(scope, { projectAlias, sessionAlias }, "EXPLICIT", timestamp);
      this.db.prepare(`
        INSERT INTO user_preferences(sender_id,project_alias,session_alias,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(sender_id) DO UPDATE SET
          project_alias=excluded.project_alias,session_alias=excluded.session_alias,updated_at=excluded.updated_at
      `).run(scope.senderId, projectAlias, sessionAlias, timestamp);
    });
  }

  private writeChannelPreference(
    scope: ChannelPreferenceScope,
    preference: ChannelPreference,
    source: string,
    legacySyncedAt: string | null,
  ): void {
    this.db.prepare(`
      INSERT INTO channel_preferences(
        installation_id,bot_id,sender_id,channel_key,project_alias,session_alias,source,updated_at,legacy_synced_at
      ) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(installation_id,bot_id,sender_id,channel_key) DO UPDATE SET
        project_alias=excluded.project_alias,session_alias=excluded.session_alias,
        source=excluded.source,updated_at=excluded.updated_at,legacy_synced_at=excluded.legacy_synced_at
    `).run(
      scope.installationId, scope.botId, scope.senderId, scope.channelKey,
      preference.projectAlias, preference.sessionAlias, source,
      legacySyncedAt ?? new Date().toISOString(), legacySyncedAt,
    );
  }

  setPreference(senderId: string, projectAlias: string, sessionAlias: string): void {
    this.db.prepare(`
      INSERT INTO user_preferences(sender_id, project_alias, session_alias, updated_at)
      VALUES(?, ?, ?, ?)
      ON CONFLICT(sender_id) DO UPDATE SET project_alias=excluded.project_alias, session_alias=excluded.session_alias, updated_at=excluded.updated_at
    `).run(senderId, projectAlias, sessionAlias, new Date().toISOString());
  }

  createSession(record: SessionRecord): void {
    this.db.prepare(`
      INSERT INTO sessions(
        id,session_key,installation_id,bot_id,sender_id,channel_key,project_alias,session_alias,codex_thread_id,
        active_thread_binding_id,active_workspace_id,pending_workspace_note,
        selected_skill,selected_skill_plugin_id,selected_model,selected_reasoning_effort,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      record.id, record.sessionKey, record.installationId, record.botId, record.senderId, record.channelKey,
      record.projectAlias, record.sessionAlias, record.codexThreadId,
      record.activeThreadBindingId ?? null, record.activeWorkspaceId ?? null, record.pendingWorkspaceNote ?? null,
      record.selectedSkill, record.selectedSkillPluginId, record.selectedModel, record.selectedReasoningEffort,
      record.createdAt, record.updatedAt,
    );
  }

  getSessionByKey(sessionKey: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE session_key = ?").get(sessionKey) as Row | undefined;
    return row ? sessionFromRow(row) : null;
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? sessionFromRow(row) : null;
  }

  listSessions(senderId: string, limit = 20): SessionRecord[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE sender_id = ? ORDER BY updated_at DESC LIMIT ?").all(senderId, limit) as Row[]).map(sessionFromRow);
  }

  // Return one row per conversation, giving priority to its current grant.
  // The caller must not show old prompts, waiting items or files across grants.
  memberSessions(scope: ChannelPreferenceScope, activeScope: string, limit = 20): SessionRecord[] {
    return (this.db.prepare(`SELECT * FROM (SELECT *, row_number() OVER
      (PARTITION BY session_alias ORDER BY (project_alias=?) DESC, updated_at DESC, id) AS preferred
      FROM sessions WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?
        AND project_alias GLOB 'assistant-*' AND session_alias GLOB 'member-*' AND lifecycle_state='ACTIVE'
        AND active_workspace_id IS NULL)
      WHERE preferred=1 ORDER BY updated_at DESC,id LIMIT ?`).all(activeScope,
        scope.installationId, scope.botId, scope.senderId, scope.channelKey, limit) as Row[]).map(sessionFromRow);
  }

  listScopedSessions(scope: ChannelPreferenceScope, limit = 20, projectAlias?: string): SessionRecord[] {
    return (this.db.prepare(`SELECT * FROM sessions
      WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?
        AND (? IS NULL OR project_alias=?)
      ORDER BY updated_at DESC,id ASC LIMIT ?`).all(
      scope.installationId, scope.botId, scope.senderId, scope.channelKey,
      projectAlias ?? null, projectAlias ?? null, limit,
    ) as Row[]).map(sessionFromRow);
  }

  latestActiveSession(scope: ChannelPreferenceScope, projectAlias: string, excludeId?: string): SessionRecord | null {
    const row = this.db.prepare(`SELECT * FROM sessions
      WHERE installation_id=? AND bot_id=? AND sender_id=? AND channel_key=? AND project_alias=?
        AND lifecycle_state='ACTIVE' AND (? IS NULL OR id<>?)
      ORDER BY updated_at DESC,id ASC LIMIT 1`).get(
      scope.installationId, scope.botId, scope.senderId, scope.channelKey,
      projectAlias, excludeId ?? null, excludeId ?? null,
    ) as Row | undefined;
    return row ? sessionFromRow(row) : null;
  }

  assertSessionActive(sessionId: string): SessionRecord {
    const session = this.getSession(sessionId);
    if (!session || session.lifecycleState !== "ACTIVE") {
      throw new Error("会话正在归档或已归档，不能接收新任务、输入或附件；请切换或新建会话。");
    }
    return session;
  }

  listRecentSessions(limit = 50, installationId?: string): SessionRecord[] {
    return (this.db.prepare(`
      SELECT s.* FROM sessions s
      WHERE (? IS NULL OR s.installation_id = ?) AND s.session_alias NOT GLOB 'member-*'
      ORDER BY COALESCE(
        (SELECT MAX(t.updated_at) FROM tasks t WHERE t.session_id=s.id),
        s.updated_at
      ) DESC, s.rowid DESC
      LIMIT ?
    `).all(installationId ?? null, installationId ?? null, limit) as Row[]).map(sessionFromRow);
  }

  sessionTaskSummary(sessionId: string): {
    total: number;
    queued: number;
    active: number;
    needsAttention: number;
    latest: TaskRecord | null;
  } {
    const counts = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='QUEUED' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED') THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status IN ('WAITING_INPUT','WAITING_APPROVAL','NEEDS_RECONCILIATION','FAILED') THEN 1 ELSE 0 END) AS needs_attention
      FROM tasks WHERE session_id=?
    `).get(sessionId) as Row;
    const latest = this.db.prepare(`
      SELECT * FROM tasks WHERE session_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(sessionId) as Row | undefined;
    return {
      total: Number(counts.total ?? 0),
      queued: Number(counts.queued ?? 0),
      active: Number(counts.active ?? 0),
      needsAttention: Number(counts.needs_attention ?? 0),
      latest: latest ? taskFromRow(latest) : null,
    };
  }

  sessionAttachmentSummary(sessionId: string, now = new Date().toISOString()): {
    available: number;
    selected: number;
    referenced: number;
    receiving: number;
    failedReceipts: number;
    expiredFiles: number;
  } {
    const row = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM attachments a
          WHERE a.session_id=? AND a.status='AVAILABLE' AND a.expires_at>?) AS available,
        (SELECT COUNT(*) FROM session_attachment_selections s
          JOIN attachments a ON a.id=s.attachment_id
          WHERE s.session_id=? AND a.status='AVAILABLE' AND a.expires_at>?) AS selected,
        (SELECT COUNT(*) FROM (
          SELECT r.attachment_id AS attachment_id
          FROM task_attachment_refs r JOIN tasks t ON t.id=r.task_id
          WHERE t.session_id=?
          UNION
          SELECT a.id AS attachment_id FROM attachments a
          WHERE a.session_id=? AND a.task_id IS NOT NULL
        )) AS referenced,
        (SELECT COUNT(*) FROM attachment_receipts r
          WHERE r.session_id=? AND r.status IN ('RECEIVING','VALIDATING') AND r.expires_at>?) AS receiving,
        (SELECT COUNT(*) FROM attachment_receipts r
          WHERE r.session_id=? AND (
            r.status IN ('REJECTED','EXPIRED')
            OR (r.status NOT IN ('CLAIMED','CLEARED') AND r.expires_at<=?)
          )) AS failed_receipts,
        (SELECT COUNT(*) FROM attachments a
          WHERE a.session_id=? AND (a.status='EXPIRED' OR (a.status='AVAILABLE' AND a.expires_at<=?))) AS expired_files
    `).get(
      sessionId, now,
      sessionId, now,
      sessionId, sessionId,
      sessionId, now,
      sessionId, now,
      sessionId, now,
    ) as Row;
    return {
      available: Number(row.available ?? 0),
      selected: Number(row.selected ?? 0),
      referenced: Number(row.referenced ?? 0),
      receiving: Number(row.receiving ?? 0),
      failedReceipts: Number(row.failed_receipts ?? 0),
      expiredFiles: Number(row.expired_files ?? 0),
    };
  }

  setSessionSkill(id: string, skill: string | null, pluginId: string | null = null): void {
    const existing = this.getSession(id);
    this.db.prepare("UPDATE sessions SET selected_skill = ?, selected_skill_plugin_id = ?, updated_at = ? WHERE id = ?")
      .run(skill, skill === null ? null : pluginId, nextIsoTimestamp(existing?.updatedAt ?? null), id);
  }

  bindingMirrorReport(): { oldCount: number; mirrorCount: number; differenceCount: number; pointerMismatchCount: number } {
    const oldCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM session_thread_bindings").get() as Row).n);
    const mirrorCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM agent_conversation_bindings").get() as Row).n);
    const differenceCount = Number((this.db.prepare(`
      SELECT COUNT(*) AS n FROM session_thread_bindings b
      LEFT JOIN agent_conversation_bindings g ON g.id=b.id
      WHERE g.id IS NULL OR g.agent_kind IS NOT 'codex'
        OR g.session_id IS NOT b.session_id OR g.external_conversation_id IS NOT b.codex_thread_id
        OR g.generation IS NOT b.generation OR g.state IS NOT b.state
        OR g.subscription_state IS NOT b.subscription_state OR g.created_by_task_id IS NOT b.created_by_task_id
        OR g.runtime_digest IS NOT b.runtime_digest OR g.initial_cwd IS NOT b.initial_cwd
        OR g.last_cwd IS NOT b.last_cwd OR g.supersede_reason IS NOT b.supersede_reason
        OR g.created_at IS NOT b.created_at OR g.last_used_at IS NOT b.last_used_at
        OR g.released_at IS NOT b.released_at OR g.ended_at IS NOT b.ended_at
    `).get() as Row).n) + Number((this.db.prepare(`
      SELECT COUNT(*) AS n FROM agent_conversation_bindings g
      LEFT JOIN session_thread_bindings b ON b.id=g.id WHERE b.id IS NULL
    `).get() as Row).n);
    const pointerMismatchCount = Number((this.db.prepare(`
      SELECT (
        (SELECT COUNT(*) FROM sessions s LEFT JOIN agent_conversation_bindings g ON g.id=s.active_thread_binding_id
          WHERE s.active_thread_binding_id IS NOT NULL AND (g.id IS NULL OR g.session_id IS NOT s.id OR g.state IS NOT 'CURRENT'))
        + (SELECT COUNT(*) FROM tasks t LEFT JOIN agent_conversation_bindings g ON g.id=t.thread_binding_id
          WHERE t.thread_binding_id IS NOT NULL AND (g.id IS NULL OR g.session_id IS NOT t.session_id))
      ) AS n
    `).get() as Row).n);
    return { oldCount, mirrorCount, differenceCount, pointerMismatchCount };
  }

  private hasAgentBindingSchema(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=19").get());
  }

  assertAgentBindingMirror(): void {
    const report = this.bindingMirrorReport();
    if (report.oldCount !== report.mirrorCount || report.differenceCount !== 0 || report.pointerMismatchCount !== 0) {
      throw new Error(`Agent Binding shadow diverged: counts ${report.oldCount}/${report.mirrorCount}, differences ${report.differenceCount}, pointers ${report.pointerMismatchCount}`);
    }
  }

  ensureAgentInstance(agentKind: string, adapterVersion: string, protocolVersion: string): string {
    if (agentKind !== "codex") throw new Error("当前版本只允许登记 Codex Agent 实例");
    return this.transaction(() => {
      const key = `${agentKind}:local-default`;
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO agent_instances(id,instance_key,agent_kind,adapter_version,protocol_version,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(instance_key) DO UPDATE SET
          adapter_version=excluded.adapter_version,protocol_version=excluded.protocol_version,updated_at=excluded.updated_at
      `).run(`A-${opaqueId()}`, key, agentKind, adapterVersion, protocolVersion, now, now);
      const row = this.db.prepare("SELECT id FROM agent_instances WHERE instance_key=? AND agent_kind=?").get(key, agentKind) as Row | undefined;
      if (!row) throw new Error("Agent instance registration failed");
      const instances = this.db.prepare("SELECT COUNT(*) AS n FROM agent_instances WHERE agent_kind=?").get(agentKind) as Row;
      if (Number(instances.n) !== 1) throw new Error("当前 Agent 实例归属不唯一，已停止恢复历史 Binding");
      return text(row, "id");
    });
  }

  getAgentConversationBinding(id: string): AgentConversationBinding | null {
    if (!this.hasAgentBindingSchema()) {
      const legacy = this.db.prepare("SELECT * FROM session_thread_bindings WHERE id=?").get(id) as Row | undefined;
      return legacy ? agentBindingFromLegacyRow(legacy) : null;
    }
    this.assertAgentBindingMirror();
    const row = this.db.prepare("SELECT * FROM agent_conversation_bindings WHERE id=?").get(id) as Row | undefined;
    return row ? agentBindingFromRow(row) : null;
  }

  currentAgentConversationBinding(sessionId: string): AgentConversationBinding | null {
    if (!this.hasAgentBindingSchema()) {
      const row = this.db.prepare(`
        SELECT b.* FROM sessions s JOIN session_thread_bindings b ON b.id=s.active_thread_binding_id
        WHERE s.id=? AND b.session_id=s.id AND b.state='CURRENT'
      `).get(sessionId) as Row | undefined;
      if (row) return agentBindingFromLegacyRow(row);
      const fallback = this.db.prepare(`
        SELECT * FROM session_thread_bindings WHERE session_id=? AND state='CURRENT'
        ORDER BY generation DESC LIMIT 1
      `).get(sessionId) as Row | undefined;
      return fallback ? agentBindingFromLegacyRow(fallback) : null;
    }
    this.assertAgentBindingMirror();
    const row = this.db.prepare(`
      SELECT g.* FROM sessions s JOIN agent_conversation_bindings g ON g.id=s.active_thread_binding_id
      WHERE s.id=? AND g.session_id=s.id AND g.state='CURRENT'
    `).get(sessionId) as Row | undefined;
    if (row) return agentBindingFromRow(row);
    const fallback = this.db.prepare(`
      SELECT * FROM agent_conversation_bindings WHERE session_id=? AND state='CURRENT'
      ORDER BY generation DESC LIMIT 1
    `).get(sessionId) as Row | undefined;
    return fallback ? agentBindingFromRow(fallback) : null;
  }

  listAgentConversationBindings(sessionId: string, limit = 20): AgentConversationBinding[] {
    if (!this.hasAgentBindingSchema()) {
      return (this.db.prepare(`SELECT * FROM session_thread_bindings WHERE session_id=? ORDER BY generation DESC LIMIT ?`)
        .all(sessionId, limit) as Row[]).map(agentBindingFromLegacyRow);
    }
    this.assertAgentBindingMirror();
    return (this.db.prepare(`
      SELECT * FROM agent_conversation_bindings WHERE session_id=? ORDER BY generation DESC LIMIT ?
    `).all(sessionId, limit) as Row[]).map(agentBindingFromRow);
  }

  currentThreadBinding(sessionId: string): SessionThreadBinding | null {
    const binding = this.currentAgentConversationBinding(sessionId);
    return binding ? legacyBindingFromAgent(binding) : null;
  }

  getThreadBinding(id: string): SessionThreadBinding | null {
    const binding = this.getAgentConversationBinding(id);
    return binding ? legacyBindingFromAgent(binding) : null;
  }

  listThreadBindings(sessionId: string, limit = 20): SessionThreadBinding[] {
    return this.listAgentConversationBindings(sessionId, limit).map(legacyBindingFromAgent);
  }

  nextThreadGeneration(sessionId: string): number {
    this.assertAgentBindingMirror();
    const row = this.db.prepare("SELECT COALESCE(MAX(generation),0)+1 AS generation FROM agent_conversation_bindings WHERE session_id=?")
      .get(sessionId) as Row;
    return Number(row.generation);
  }

  createThreadBinding(
    record: SessionThreadBinding,
    supersedeReason = "replacement",
    configured?: { agentKind: string; agentInstanceId: string; capabilities: AgentCapabilities },
  ): SessionThreadBinding {
    return this.transaction(() => {
      const session = this.getSession(record.sessionId);
      if (!session) throw new Error(`Session ${record.sessionId} not found`);
      const duplicate = this.db.prepare("SELECT * FROM session_thread_bindings WHERE codex_thread_id=?")
        .get(record.codexThreadId) as Row | undefined;
      if (duplicate) {
        const existing = threadBindingFromRow(duplicate);
        if (existing.sessionId !== record.sessionId) throw new Error("Codex Thread 已绑定到另一个 Bridge 会话。");
        this.db.prepare(`
          UPDATE session_thread_bindings
          SET state='CURRENT', subscription_state=?, runtime_digest=?, last_cwd=?, last_used_at=?,
              released_at=?, ended_at=NULL, supersede_reason=NULL
          WHERE id=?
        `).run(
          record.subscriptionState, record.runtimeDigest, record.lastCwd, record.lastUsedAt,
          record.releasedAt, existing.id,
        );
        this.db.prepare(`
          UPDATE sessions SET active_thread_binding_id=?, codex_thread_id=?, updated_at=? WHERE id=?
        `).run(existing.id, existing.codexThreadId, nextIsoTimestamp(session.updatedAt), session.id);
        return this.getThreadBinding(existing.id)!;
      }
      const current = this.currentThreadBinding(record.sessionId);
      if (current) {
        this.db.prepare(`
          UPDATE session_thread_bindings
          SET state='SUPERSEDED', subscription_state=CASE WHEN subscription_state='LOADED' THEN 'RELEASE_PENDING' ELSE subscription_state END,
              supersede_reason=?, ended_at=?
          WHERE id=? AND state='CURRENT'
        `).run(supersedeReason, record.createdAt, current.id);
      }
      this.db.prepare(`
        INSERT INTO session_thread_bindings(
          id,session_id,generation,codex_thread_id,state,subscription_state,created_by_task_id,
          runtime_digest,initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        record.id, record.sessionId, record.generation, record.codexThreadId, record.state,
        record.subscriptionState, record.createdByTaskId, record.runtimeDigest, record.initialCwd,
        record.lastCwd, record.supersedeReason, record.createdAt, record.lastUsedAt,
        record.releasedAt, record.endedAt,
      );
      if (configured) {
        if (configured.agentKind !== "codex" || configured.capabilities.kind !== configured.agentKind
          || configured.capabilities.schemaVersion !== 1 || !configured.capabilities.adapterVersion
          || !configured.capabilities.protocolVersion) throw new Error("Invalid Agent capability snapshot");
        const updated = this.db.prepare(`
          UPDATE agent_conversation_bindings SET agent_instance_id=?, instance_origin='CONFIGURED', capability_snapshot_json=?
          WHERE id=? AND instance_origin='LEGACY_UNRECORDED'
        `).run(configured.agentInstanceId, JSON.stringify(configured.capabilities), record.id);
        if (Number(updated.changes) !== 1) throw new Error("Agent Binding metadata write failed");
      }
      this.db.prepare(`
        UPDATE sessions SET active_thread_binding_id=?, codex_thread_id=?, updated_at=? WHERE id=?
      `).run(record.id, record.codexThreadId, nextIsoTimestamp(session.updatedAt), record.sessionId);
      return this.getThreadBinding(record.id)!;
    });
  }

  bindTaskThread(
    taskId: string,
    bindingId: string,
    resolution: Exclude<NonNullable<TaskRecord["threadResolution"]>, "NONE">,
    cwd: string,
    runtimeDigest: string,
  ): TaskRecord {
    return this.transaction(() => {
      const binding = this.getThreadBinding(bindingId);
      if (!binding || binding.state !== "CURRENT") throw new Error("Bridge 会话的 Codex Thread 绑定已变更。");
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE tasks SET thread_binding_id=?, codex_thread_id=?, thread_resolution=?, execution_cwd=?,
          runtime_policy_digest=?, updated_at=? WHERE id=?
      `).run(binding.id, binding.codexThreadId, resolution, cwd, runtimeDigest, now, taskId);
      this.db.prepare(`
        UPDATE session_thread_bindings
        SET subscription_state='LOADED', runtime_digest=?, last_cwd=?, last_used_at=?, released_at=NULL
        WHERE id=?
      `).run(runtimeDigest, cwd, now, binding.id);
      const session = this.getSession(binding.sessionId);
      this.db.prepare(`
        UPDATE sessions SET active_thread_binding_id=?, codex_thread_id=?, updated_at=? WHERE id=?
      `).run(binding.id, binding.codexThreadId, nextIsoTimestamp(session?.updatedAt ?? null), binding.sessionId);
      const task = this.getTask(taskId);
      if (!task) throw new Error(`Task ${taskId} not found`);
      return task;
    });
  }

  recordTaskThreadAttempt(taskId: string, bindingId: string, cwd: string, runtimeDigest: string): TaskRecord {
    const binding = this.getThreadBinding(bindingId);
    if (!binding || binding.state !== "CURRENT") throw new Error("Bridge 会话的 Codex Thread 绑定已变更。");
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE tasks SET thread_binding_id=?, codex_thread_id=?, execution_cwd=?, runtime_policy_digest=?, updated_at=?
      WHERE id=? AND session_id=?
    `).run(binding.id, binding.codexThreadId, cwd, runtimeDigest, now, taskId, binding.sessionId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    return task;
  }

  setThreadBindingSubscription(id: string, state: SessionThreadBinding["subscriptionState"]): SessionThreadBinding {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE session_thread_bindings
      SET subscription_state=?, released_at=CASE WHEN ?='RELEASED' THEN ? ELSE NULL END, last_used_at=?
      WHERE id=?
    `).run(state, state, now, now, id);
    const binding = this.getThreadBinding(id);
    if (!binding) throw new Error(`Thread binding ${id} not found`);
    return binding;
  }

  endThreadBinding(id: string, state: Extract<SessionThreadBinding["state"], "SUPERSEDED" | "BROKEN" | "ARCHIVED">, reason: string): SessionThreadBinding {
    return this.transaction(() => {
      const existing = this.getThreadBinding(id);
      if (!existing) throw new Error(`Thread binding ${id} not found`);
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE session_thread_bindings
        SET state=?, supersede_reason=?, ended_at=?,
          subscription_state=CASE WHEN subscription_state='LOADED' THEN 'RELEASE_PENDING' ELSE subscription_state END
        WHERE id=?
      `).run(state, reason, now, id);
      const session = this.getSession(existing.sessionId);
      this.db.prepare(`
        UPDATE sessions SET active_thread_binding_id=NULL, codex_thread_id=NULL, updated_at=?
        WHERE id=? AND active_thread_binding_id=?
      `).run(nextIsoTimestamp(session?.updatedAt ?? null), existing.sessionId, id);
      return this.getThreadBinding(id)!;
    });
  }

  reconcileThreadSubscriptionsAfterRestart(): number {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE session_thread_bindings SET subscription_state='RELEASED', released_at=?
      WHERE subscription_state IN ('LOADED','RELEASE_PENDING','UNKNOWN')
        AND session_id NOT IN (SELECT id FROM sessions WHERE lifecycle_state='ARCHIVING')
    `).run(now);
    return Number(result.changes);
  }

  activeWorkspace(sessionId: string): SessionWorkspace | null {
    const row = this.db.prepare(`
      SELECT w.* FROM sessions s JOIN session_workspaces w ON w.id=s.active_workspace_id
      WHERE s.id=? AND w.session_id=s.id AND w.scope='SESSION'
        AND w.state IN ('CREATING','ACTIVE','REVIEWABLE','NEEDS_REVIEW','CLEANING')
    `).get(sessionId) as Row | undefined;
    if (row) return workspaceFromRow(row);
    const fallback = this.db.prepare(`
      SELECT * FROM session_workspaces WHERE session_id=? AND scope='SESSION'
        AND state IN ('CREATING','ACTIVE','REVIEWABLE','NEEDS_REVIEW','CLEANING')
      ORDER BY created_at DESC LIMIT 1
    `).get(sessionId) as Row | undefined;
    return fallback ? workspaceFromRow(fallback) : null;
  }

  getSessionWorkspace(id: string): SessionWorkspace | null {
    const row = this.db.prepare("SELECT * FROM session_workspaces WHERE id=?").get(id) as Row | undefined;
    return row ? workspaceFromRow(row) : null;
  }

  listSessionWorkspaces(sessionId: string, limit = 20): SessionWorkspace[] {
    return (this.db.prepare(`
      SELECT * FROM session_workspaces WHERE session_id=? ORDER BY created_at DESC LIMIT ?
    `).all(sessionId, limit) as Row[]).map(workspaceFromRow);
  }

  createTask(record: TaskRecord, attachmentSnapshotId?: string): void {
    this.transaction(() => {
      this.assertSessionActive(record.sessionId);
      // Validate the frozen list and bind references atomically. Attachments stay
      // session-owned and reusable; a task never takes exclusive file ownership.
      const attachments = attachmentSnapshotId ? this.snapshotAttachments(attachmentSnapshotId, record.senderId, record.sessionId) : [];
      const receiptAttachmentIds = new Set<string>();
      let snapshotInputBatchId: string | null = null;
      if (attachmentSnapshotId) {
        const snapshot = this.db.prepare("SELECT receipt_ids,input_batch_id FROM attachment_input_snapshots WHERE id=? AND status='WAITING'")
          .get(attachmentSnapshotId) as Row | undefined;
        snapshotInputBatchId = snapshot ? nullableText(snapshot, "input_batch_id") : null;
        if (snapshotInputBatchId !== null && record.inputBatchId !== snapshotInputBatchId) {
          throw new Error("Input Batch attachment snapshot does not match the Task");
        }
        for (const receiptId of snapshot ? JSON.parse(text(snapshot, "receipt_ids")) as string[] : []) {
          const receipt = this.getAttachmentReceipt(receiptId);
          if (receipt?.attachmentId) receiptAttachmentIds.add(receipt.attachmentId);
        }
      }
      this.db.prepare(`
        INSERT INTO tasks(
          id,input_batch_id,session_id,sender_id,project_alias,prompt,mode,status,phase,codex_thread_id,codex_turn_id,
          thread_binding_id,workspace_id,execution_cwd,runtime_policy_digest,extension_runtime_digest,thread_resolution,
          model,reasoning_effort,config_revision,policy_digest,message_mode,message_template_version,message_route,message_profile_json,
          worktree_path,worktree_base_commit,result_text,error_text,delivery_status,created_at,updated_at,started_at,finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        record.id, record.inputBatchId ?? null, record.sessionId, record.senderId, record.projectAlias, record.prompt, record.mode, record.status,
        record.phase, record.codexThreadId, record.codexTurnId,
        record.threadBindingId ?? null, record.workspaceId ?? null, record.executionCwd ?? null,
        record.runtimePolicyDigest ?? record.policyDigest, record.extensionRuntimeDigest ?? "", record.threadResolution ?? "NONE",
        record.model, record.reasoningEffort,
        record.configRevision, record.policyDigest,
        record.messageSnapshot?.mode ?? "classic",
        record.messageSnapshot?.templateVersion ?? "classic-v3",
        record.messageSnapshot?.route ?? "classic",
        JSON.stringify(record.messageSnapshot?.profile ?? {}),
        record.worktreePath, record.worktreeBaseCommit, record.resultText, record.errorText, record.deliveryStatus,
        record.createdAt, record.updatedAt, record.startedAt, record.finishedAt,
      );
      this.addTaskEvent(record.id, record.status, record.phase);
      for (const attachment of attachments) {
        const selected = this.db.prepare(`
          SELECT source FROM session_attachment_selections
          WHERE session_id=? AND attachment_id=?
        `).get(record.sessionId, attachment.id) as Row | undefined;
        const previouslyInjected = !!this.db.prepare(`
          SELECT 1 FROM task_attachment_refs WHERE attachment_id=? AND injected=1 LIMIT 1
        `).get(attachment.id);
        if (!selected && previouslyInjected && !receiptAttachmentIds.has(attachment.id)) {
          throw new Error("本条任务未提交：附件已由其他任务快照使用。请重新提交任务；历史附件可用 /attachments use <附件编号> 再次选择。");
        }
        const source: TaskAttachmentSource = snapshotInputBatchId !== null && receiptAttachmentIds.has(attachment.id)
          ? "BATCH_RECEIPT"
          : selected
            ? text(selected, "source") as TaskAttachmentSource
            : snapshotInputBatchId !== null
              ? "AUTO_SESSION_LIBRARY"
              : previouslyInjected ? "CONTEXT_REOPEN" : "NEW";
        this.db.prepare(`
          INSERT INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at)
          VALUES(?,?,?,1,?)
        `).run(record.id, attachment.id, source, new Date().toISOString());
        this.db.prepare("DELETE FROM session_attachment_selections WHERE session_id=? AND attachment_id=?")
          .run(record.sessionId, attachment.id);
      }
      if (attachmentSnapshotId) {
        this.db.prepare("UPDATE attachment_input_snapshots SET status='CLAIMED', task_id=? WHERE id=? AND status='WAITING'").run(record.id, attachmentSnapshotId);
        this.db.prepare(`
          UPDATE attachment_receipts SET status='CLAIMED'
          WHERE status='READY' AND id IN (
            SELECT value FROM json_each((SELECT receipt_ids FROM attachment_input_snapshots WHERE id=?))
          )
        `).run(attachmentSnapshotId);
      }
    });
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? taskFromRow(row) : null;
  }

  latestTaskForSessionThread(sessionId: string, threadId: string, excludingTaskId: string): TaskRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM tasks
      WHERE session_id = ? AND codex_thread_id = ? AND codex_turn_id IS NOT NULL AND id <> ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(sessionId, threadId, excludingTaskId) as Row | undefined;
    return row ? taskFromRow(row) : null;
  }

  recordMemberTurnUsage(taskId: string, threadId: string, turnId: string, usage: {
    observedAt: string; measured: AgentTokenUsage | null; isPartial: boolean; checkpoint: AgentTokenUsage | null;
  }): void {
    this.db.prepare(`
      INSERT INTO member_turn_usage(task_id,thread_id,turn_id,input_tokens,cached_input_tokens,output_tokens,total_tokens,
        has_measured_usage,is_partial,observed_at,checkpoint_json)
      SELECT t.id,t.codex_thread_id,t.codex_turn_id,?,?,?,?,?,?,?,?
      FROM tasks t JOIN sessions s ON s.id=t.session_id AND s.sender_id=t.sender_id
      WHERE t.id=? AND t.codex_thread_id=? AND t.codex_turn_id=? AND s.session_alias GLOB 'member-*'
      ON CONFLICT(thread_id,turn_id) DO NOTHING
    `).run(usage.measured?.inputTokens ?? 0, usage.measured?.cachedInputTokens ?? 0, usage.measured?.outputTokens ?? 0,
      usage.measured?.totalTokens ?? 0, Number(usage.measured !== null), Number(usage.isPartial), usage.observedAt,
      usage.checkpoint ? JSON.stringify(usage.checkpoint) : null, taskId, threadId, turnId);
  }

  memberTurnUsageCheckpoint(taskId: string, threadId: string, turnId: string): AgentTokenUsage | null {
    const row = this.db.prepare(`SELECT checkpoint_json FROM member_turn_usage WHERE task_id=? AND thread_id=? AND turn_id=?`)
      .get(taskId, threadId, turnId) as Row | undefined;
    const checkpoint = row && nullableText(row, "checkpoint_json");
    return checkpoint ? JSON.parse(checkpoint) as AgentTokenUsage : null;
  }

  latestTask(senderId: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE sender_id = ? ORDER BY created_at DESC LIMIT 1").get(senderId) as Row | undefined;
    return row ? taskFromRow(row) : null;
  }

  currentTask(senderId: string): TaskRecord | null {
    const active = this.db.prepare(`SELECT * FROM tasks
      WHERE sender_id=? AND status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')
      ORDER BY created_at, rowid LIMIT 1`).get(senderId) as Row | undefined;
    if (active) return taskFromRow(active);
    const queued = this.db.prepare(`SELECT * FROM tasks
      WHERE sender_id=? AND status='QUEUED'
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(senderId) as Row | undefined;
    return queued ? taskFromRow(queued) : this.latestTask(senderId);
  }

  currentScopedTask(scope: ChannelPreferenceScope): TaskRecord | null {
    const source = `FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE s.installation_id=? AND s.bot_id=? AND s.sender_id=? AND s.channel_key=?
        AND t.sender_id=?`;
    const args = [scope.installationId, scope.botId, scope.senderId, scope.channelKey, scope.senderId];
    const active = this.db.prepare(`SELECT t.* ${source}
      AND t.status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')
      ORDER BY t.created_at,t.rowid LIMIT 1`).get(...args) as Row | undefined;
    if (active) return taskFromRow(active);
    const queued = this.db.prepare(`SELECT t.* ${source} AND t.status='QUEUED'
      ORDER BY t.created_at DESC,t.rowid DESC LIMIT 1`).get(...args) as Row | undefined;
    if (queued) return taskFromRow(queued);
    const latest = this.db.prepare(`SELECT t.* ${source}
      ORDER BY t.created_at DESC,t.rowid DESC LIMIT 1`).get(...args) as Row | undefined;
    return latest ? taskFromRow(latest) : null;
  }

  listScopedTasks(scope: ChannelPreferenceScope, limit = 20): TaskRecord[] {
    return (this.db.prepare(`SELECT t.* FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE s.installation_id=? AND s.bot_id=? AND s.sender_id=? AND s.channel_key=?
        AND t.sender_id=? ORDER BY t.created_at DESC,t.rowid DESC LIMIT ?`)
      .all(scope.installationId, scope.botId, scope.senderId, scope.channelKey, scope.senderId, limit) as Row[])
      .map(taskFromRow);
  }

  listTasks(senderId: string, limit = 20): TaskRecord[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE sender_id = ? ORDER BY created_at DESC LIMIT ?").all(senderId, limit) as Row[]).map(taskFromRow);
  }

  queuedCount(lane: "owner" | "member" = "owner", scope?: MemberQueueScope): number {
    const filter = queueFilter(lane, scope);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE t.status='QUEUED' AND ${filter.where}`).get(...filter.args) as Row;
    return Number(row.count);
  }

  nextQueuedTask(lane: "owner" | "member" = "owner", scope?: MemberQueueScope, busySenders: readonly string[] = []): TaskRecord | null {
    const filter = queueFilter(lane, scope);
    const available = busySenders.length ? `AND t.sender_id NOT IN (${busySenders.map(() => "?").join(",")})` : "";
    const row = this.db.prepare(`SELECT t.* FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE t.status='QUEUED' AND ${filter.where} ${available}
      ORDER BY t.created_at,t.rowid LIMIT 1`).get(...filter.args, ...busySenders) as Row | undefined;
    return row ? taskFromRow(row) : null;
  }

  unfinishedMemberTask(scope: ChannelPreferenceScope, projectAlias?: string): TaskRecord | null {
    const row = this.db.prepare(`SELECT t.* FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE s.installation_id=? AND s.bot_id=? AND s.sender_id=? AND t.sender_id=s.sender_id
        AND (? IS NULL OR (s.channel_key=? AND ${scopedMemberTask}))
        AND s.session_alias GLOB 'member-*' AND t.status IN
        ('RECEIVED','QUEUED','PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED','NEEDS_RECONCILIATION')
      ORDER BY t.created_at,t.rowid LIMIT 1`).get(scope.installationId, scope.botId, scope.senderId,
      projectAlias ?? null, scope.channelKey, projectAlias ?? null) as Row | undefined;
    return row ? taskFromRow(row) : null;
  }

  activeTasks(): TaskRecord[] {
    return (this.db.prepare(`SELECT * FROM tasks WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED') ORDER BY created_at`).all() as Row[]).map(taskFromRow);
  }

  taskSchedulingContext(taskId: string): TaskSchedulingContext | null {
    const task = this.db.prepare("SELECT rowid AS task_rowid, status, created_at FROM tasks WHERE id=?").get(taskId) as Row | undefined;
    if (!task) return null;
    const counts = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM tasks WHERE status='QUEUED') AS queued_tasks,
      (SELECT COUNT(*) FROM tasks WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')) AS active_tasks
    `).get() as Row;
    const status = text(task, "status") as TaskStatus;
    const queuedAhead = status === "QUEUED" ? Number((this.db.prepare(`SELECT COUNT(*) AS count FROM tasks
      WHERE status='QUEUED' AND (created_at<? OR (created_at=? AND rowid<?))`)
      .get(text(task, "created_at"), text(task, "created_at"), Number(task.task_rowid)) as Row).count) : 0;
    const blocker = this.db.prepare(`SELECT status FROM tasks
      WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')
      ORDER BY created_at, rowid LIMIT 1`).get() as Row | undefined;
    return {
      activeTasks: Number(counts.active_tasks),
      queuedTasks: Number(counts.queued_tasks),
      queuedAhead,
      queuePosition: status === "QUEUED" ? queuedAhead + 1 : null,
      blockingStatus: blocker ? text(blocker, "status") as TaskStatus : null,
    };
  }

  updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord,
      "status" | "phase" | "codexThreadId" | "codexTurnId" | "threadBindingId" | "workspaceId" |
      "executionCwd" | "runtimePolicyDigest" | "extensionRuntimeDigest" | "threadResolution" |
      "worktreePath" | "worktreeBaseCommit" | "resultText" | "errorText" | "deliveryStatus" |
      "startedAt" | "finishedAt"
    >>,
    detail?: string,
  ): TaskRecord {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) {
      const existing = this.getTask(id);
      if (!existing) throw new Error(`Task ${id} not found`);
      return existing;
    }
    const columns: Record<string, string> = {
      status: "status", phase: "phase", codexThreadId: "codex_thread_id", codexTurnId: "codex_turn_id",
      threadBindingId: "thread_binding_id", workspaceId: "workspace_id", executionCwd: "execution_cwd",
      runtimePolicyDigest: "runtime_policy_digest", extensionRuntimeDigest: "extension_runtime_digest",
      threadResolution: "thread_resolution",
      worktreePath: "worktree_path", worktreeBaseCommit: "worktree_base_commit",
      resultText: "result_text", errorText: "error_text",
      deliveryStatus: "delivery_status", startedAt: "started_at", finishedAt: "finished_at",
    };
    const assignments = entries.map(([key]) => `${columns[key]} = ?`).join(", ");
    const now = new Date().toISOString();
    this.transaction(() => {
      this.db.prepare(`UPDATE tasks SET ${assignments}, updated_at = ? WHERE id = ?`).run(...entries.map(([, value]) => value as SQLInputValue), now, id);
      const current = this.getTask(id);
      if (current && (patch.status || patch.phase)) this.addTaskEvent(id, current.status, current.phase, detail);
    });
    const updated = this.getTask(id);
    if (!updated) throw new Error(`Task ${id} not found`);
    return updated;
  }

  addTaskEvent(taskId: string, status: TaskStatus, phase: string, detail?: string): void {
    this.db.prepare("INSERT INTO task_events(task_id, status, phase, detail, created_at) VALUES(?, ?, ?, ?, ?)").run(taskId, status, phase, detail ?? null, new Date().toISOString());
  }

  // Only an explicit stop failure holds a member slot across restarts. A
  // previous grant or bot change cannot make a still-running child disappear.
  unconfirmedMemberStops(installationId: string): Map<string, number | null> {
    const rows = this.db.prepare(`SELECT t.id FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE t.status='NEEDS_RECONCILIATION' AND t.mode='analyze'
        AND s.session_alias GLOB 'member-*' AND s.installation_id=?`).all(installationId);
    const stops = new Map<string, number | null>();
    for (const row of rows) {
      const id = text(row, "id");
      const detail = this.taskAuditDetail(id, "member.engine.stop_unconfirmed");
      if (detail) stops.set(id, typeof detail.pid === "number" && Number.isSafeInteger(detail.pid) && detail.pid > 0 ? detail.pid : null);
    }
    return stops;
  }

  recoverInterruptedTasks(): number {
    const now = new Date().toISOString();
    return this.transaction(() => {
      // Read-only member turns and one-time questions belonged to the old
      // process. Never replay them. A subsequent resume checks provider state.
      const members = this.db.prepare(`
        UPDATE tasks SET status='FAILED', phase='服务重启中断，未自动重试，请重新提问', updated_at=?, finished_at=?
        WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED','NEEDS_RECONCILIATION')
          AND mode='analyze' AND session_id IN (SELECT id FROM sessions WHERE session_alias GLOB 'member-*')
          AND NOT (status='NEEDS_RECONCILIATION' AND EXISTS (
            SELECT 1 FROM audit_events a WHERE a.task_id=tasks.id AND a.event_type IN ('member.engine.stop_unconfirmed','member.steer.unconfirmed')))
      `).run(now, now);
      const result = this.db.prepare(`
        UPDATE tasks SET status='NEEDS_RECONCILIATION', phase='服务重启后需要核对', updated_at=?, finished_at=?
        WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')
      `).run(now, now);
      this.db.prepare("UPDATE approvals SET status='ORPHANED', resolved_at=? WHERE status='PENDING'").run(now);
      this.db.prepare("UPDATE approval_applications SET status='UNCERTAIN', updated_at=? WHERE status IN ('PENDING','APPLYING')").run(now);
      return Number(result.changes) + Number(members.changes);
    });
  }

  createAttachment(record: AttachmentRecord): void {
    this.assertSessionActive(record.sessionId);
    const status = record.status === "PENDING" || record.status === "CLAIMED" ? "AVAILABLE" : record.status;
    this.db.prepare(`
      INSERT INTO attachments(id, sender_id, session_id, task_id, original_name, safe_path, sha256, size_bytes, mime_type, kind, status, created_at, expires_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.senderId, record.sessionId, record.taskId, record.originalName, record.safePath, record.sha256, record.sizeBytes, record.mimeType, record.kind, status, record.createdAt, record.expiresAt);
  }

  getAttachment(id: string): AttachmentRecord | null {
    const row = this.db.prepare("SELECT * FROM attachments WHERE id=?").get(id) as Row | undefined;
    return row ? attachmentFromRow(row) : null;
  }

  createAttachmentReceipt(record: AttachmentReceipt): void {
    this.assertSessionActive(record.sessionId);
    this.db.prepare(`INSERT INTO attachment_receipts(id,sender_id,session_id,original_name,status,attachment_id,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(record.id, record.senderId, record.sessionId, record.originalName, record.status, record.attachmentId, record.createdAt, record.expiresAt);
  }

  getAttachmentReceipt(id: string): AttachmentReceipt | null {
    const row = this.db.prepare("SELECT * FROM attachment_receipts WHERE id=?").get(id) as Row | undefined;
    return row ? receiptFromRow(row) : null;
  }

  pendingAttachmentReceipts(senderId: string, sessionId: string): AttachmentReceipt[] {
    this.expireAttachments();
    return (this.db.prepare(`SELECT r.* FROM attachment_receipts r LEFT JOIN attachments a ON a.id=r.attachment_id
      WHERE r.sender_id=? AND r.session_id=? AND r.status NOT IN ('CLEARED','CLAIMED')
        AND (r.attachment_id IS NULL OR a.status IN ('AVAILABLE','EXPIRED','REJECTED'))
      ORDER BY r.rowid`).all(senderId, sessionId) as Row[]).map(receiptFromRow);
  }

  transitionAttachmentReceipt(id: string, status: "VALIDATING" | "REJECTED"): boolean {
    return this.db.prepare(`UPDATE attachment_receipts SET status=?
      WHERE id=? AND status IN ('RECEIVING','VALIDATING') AND expires_at>?`).run(status, id, new Date().toISOString()).changes > 0;
  }

  completeAttachmentReceipt(id: string, attachment: AttachmentRecord, insert: boolean, clarificationTaskId?: string): void {
    this.transaction(() => {
      this.assertSessionActive(attachment.sessionId);
      const receipt = this.getAttachmentReceipt(id);
      if (!receipt || !["RECEIVING", "VALIDATING"].includes(receipt.status) || receipt.expiresAt <= new Date().toISOString()
        || receipt.senderId !== attachment.senderId || receipt.sessionId !== attachment.sessionId) {
        throw new Error("附件接收已撤销或过期，未加入暂存区。");
      }
      if (insert) this.createAttachment(attachment);
      if (clarificationTaskId) {
        // Claim in the same transaction. A cancelled question must never leave
        // its late download as fresh input for the sender's next task.
        const task = this.getTask(clarificationTaskId);
        if (!task || !["WAITING_INPUT", "WAITING_APPROVAL", "QUEUED", "PREPARING", "RUNNING"].includes(task.status) || task.mode !== "analyze" || task.senderId !== receipt.senderId
          || task.sessionId !== receipt.sessionId) throw new Error("追问已失效，未追加附件。");
        this.db.prepare(`INSERT INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at)
          VALUES(?,?,'EXPLICIT',1,?) ON CONFLICT(task_id,attachment_id) DO NOTHING`)
          .run(task.id, attachment.id, new Date().toISOString());
      }
      this.db.prepare("UPDATE attachment_receipts SET status=?, attachment_id=?, original_name=? WHERE id=?")
        .run(clarificationTaskId ? "CLAIMED" : "READY", attachment.id, attachment.originalName, id);
    });
  }

  captureAttachmentInput(senderId: string, sessionId: string): AttachmentInputSnapshot {
    // A rejected or expired upload remains visible in the session library for
    // diagnosis and optional cleanup, but it must not poison every later text
    // task. A mixed text + upload request still captures the receipt while it
    // is receiving/validating and therefore fails truthfully if that upload
    // later rejects.
    const receipts = this.pendingAttachmentReceipts(senderId, sessionId)
      .filter((item) => ["RECEIVING", "VALIDATING", "READY"].includes(item.status));
    const snapshot: AttachmentInputSnapshot = {
      id: opaqueId(), senderId, sessionId,
      inputBatchId: null,
      attachmentIds: this.nextTaskAttachments(senderId, sessionId).map((item) => item.id),
      receiptIds: receipts.map((item) => item.id),
    };
    this.db.prepare(`INSERT INTO attachment_input_snapshots(id,sender_id,session_id,attachment_ids,receipt_ids,status,task_id,created_at)
      VALUES(?,?,?,?,?,'WAITING',NULL,?)`).run(snapshot.id, senderId, sessionId, JSON.stringify(snapshot.attachmentIds), JSON.stringify(snapshot.receiptIds), new Date().toISOString());
    return snapshot;
  }

  captureAttachmentInputForBatch(
    inputBatchId: string,
    senderId: string,
    sessionId: string,
    createdAt = new Date().toISOString(),
  ): AttachmentInputSnapshot {
    return this.transaction(() => {
      const batch = this.db.prepare(`
        SELECT id FROM input_batches
        WHERE id=? AND sender_id=? AND session_id=? AND status='SEALED'
      `).get(inputBatchId, senderId, sessionId) as Row | undefined;
      if (!batch) throw new Error("Input Batch is not sealed or does not own this attachment scope");

      const receiptRows = this.db.prepare(`
        SELECT r.*
        FROM input_batch_items i
        JOIN attachment_receipts r ON r.id=i.receipt_id
        WHERE i.batch_id=? AND i.kind='ATTACHMENT'
        ORDER BY i.ordinal
      `).all(inputBatchId) as Row[];
      const receipts = receiptRows.map(receiptFromRow);
      if (new Set(receipts.map((receipt) => receipt.id)).size !== receipts.length) {
        throw new Error("Input Batch contains duplicate attachment receipts");
      }
      for (const receipt of receipts) {
        if (receipt.senderId !== senderId || receipt.sessionId !== sessionId
          || receipt.status !== "READY" || !receipt.attachmentId || receipt.expiresAt <= createdAt) {
          throw new Error("Input Batch attachment receipt is not ready for an atomic Task snapshot");
        }
      }

      const receiptAttachmentIds = new Set(receipts.flatMap((receipt) => receipt.attachmentId ? [receipt.attachmentId] : []));
      // A member's explicit list scopes the library, never files in this very
      // message. Do not silently add unrelated unused files to that list.
      const selected = this.getSession(sessionId)?.sessionAlias.startsWith("member-")
        ? this.db.prepare("SELECT attachment_id FROM session_attachment_selections WHERE session_id=?")
          .all(sessionId).map(row => String(row.attachment_id)) : [];
      const historical = this.nextTaskAttachmentsForBatch(senderId, sessionId, inputBatchId)
        .filter(file => !receiptAttachmentIds.has(file.id) && (!selected.length || selected.includes(file.id)));
      if (selected.some(id => !receiptAttachmentIds.has(id) && !historical.some(file => file.id === id))) {
        throw new Error("所选附件中有文件已失效，请重新选择。");
      }
      const snapshot: AttachmentInputSnapshot = {
        id: opaqueId(),
        senderId,
        sessionId,
        inputBatchId,
        attachmentIds: historical.map((attachment) => attachment.id),
        receiptIds: receipts.map((receipt) => receipt.id),
      };
      this.db.prepare(`
        INSERT INTO attachment_input_snapshots(
          id,sender_id,session_id,attachment_ids,receipt_ids,status,task_id,created_at,input_batch_id
        ) VALUES(?,?,?,?,?,'WAITING',NULL,?,?)
      `).run(
        snapshot.id, senderId, sessionId, JSON.stringify(snapshot.attachmentIds),
        JSON.stringify(snapshot.receiptIds), createdAt, inputBatchId,
      );
      return snapshot;
    });
  }

  snapshotAttachments(id: string, senderId: string, sessionId: string): AttachmentRecord[] {
    const snapshot = this.db.prepare("SELECT * FROM attachment_input_snapshots WHERE id=? AND sender_id=? AND session_id=? AND status='WAITING'").get(id, senderId, sessionId) as Row | undefined;
    if (!snapshot) throw new Error("附件输入清单已失效，请重新提交任务。");
    const ids = new Set<string>();
    const now = new Date().toISOString();
    for (const receiptId of JSON.parse(text(snapshot, "receipt_ids")) as string[]) {
      const receipt = this.getAttachmentReceipt(receiptId);
      if (receipt?.status === "CLAIMED") {
        throw new Error("本条任务未提交：同一输入清单中的附件已由其他任务快照使用。请重新提交任务；历史附件可用 /attachments use <附件编号> 再次选择。");
      }
      if (!receipt || receipt.senderId !== senderId || receipt.sessionId !== sessionId
        || receipt.status !== "READY" || !receipt.attachmentId || receipt.expiresAt <= now) {
        throw new Error("本条任务未提交：本次输入中的附件尚未就绪、失败、过期或已撤销。异常记录会保留供排查，但不会阻塞后续任务；请重新提交，或用 /attachments clear-failed 清理异常记录。");
      }
      ids.add(receipt.attachmentId);
    }
    for (const attachmentId of JSON.parse(text(snapshot, "attachment_ids")) as string[]) ids.add(attachmentId);
    return [...ids].map((attachmentId) => {
      const row = this.db.prepare("SELECT * FROM attachments WHERE id=? AND sender_id=? AND session_id=? AND status='AVAILABLE' AND expires_at>?").get(attachmentId, senderId, sessionId, now) as Row | undefined;
      if (!row) throw new Error("本条任务未提交：清单中的附件已被清理或已过期。请查看 /attachments 后重新提交。");
      return attachmentFromRow(row);
    });
  }

  abortAttachmentInput(id: string): void {
    this.db.prepare("UPDATE attachment_input_snapshots SET status='ABORTED' WHERE id=? AND status='WAITING'").run(id);
  }

  attachmentMissedLatestInput(sessionId: string, receiptIds: string[]): boolean {
    const row = this.db.prepare("SELECT receipt_ids FROM attachment_input_snapshots WHERE session_id=? AND status IN ('WAITING','CLAIMED') ORDER BY rowid DESC LIMIT 1").get(sessionId) as Row | undefined;
    if (!row) return false;
    const captured = new Set<string>(JSON.parse(text(row, "receipt_ids")));
    return receiptIds.some((id) => !captured.has(id));
  }

  createAttachmentClearConfirmation(tokenHash: string, session: SessionRecord, attachmentIds: string[], receiptIds: string[], expiresAt: string): void {
    // Session IDs bind installation, bot, sender, channel and project; a token
    // cannot be used with another current session, even by the same sender.
    this.db.prepare("UPDATE attachment_clear_confirmations SET status='EXPIRED' WHERE session_id=? AND status='PENDING'").run(session.id);
    this.db.prepare(`INSERT INTO attachment_clear_confirmations(token_hash,sender_id,session_id,attachment_ids,receipt_ids,status,created_at,expires_at)
      VALUES(?,?,?,?,?,'PENDING',?,?)`).run(tokenHash, session.senderId, session.id, JSON.stringify(attachmentIds), JSON.stringify(receiptIds), new Date().toISOString(), expiresAt);
  }

  claimAttachmentClear(tokenHash: string, senderId: string, sessionId: string): { files: AttachmentRecord[]; receipts: number } {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM attachment_clear_confirmations WHERE token_hash=? AND sender_id=? AND session_id=? AND status='PENDING' AND expires_at>?")
        .get(tokenHash, senderId, sessionId, new Date().toISOString()) as Row | undefined;
      if (!row) throw new Error("清理确认已过期、已使用或不属于当前会话；没有再次清理。请重新发送 /attachments clear。");
      this.db.prepare("UPDATE attachment_clear_confirmations SET status='USED' WHERE token_hash=?").run(tokenHash);
      const receiptIds = new Set<string>(JSON.parse(text(row, "receipt_ids")));
      const attachmentIds = new Set<string>(JSON.parse(text(row, "attachment_ids")));
      let receipts = 0;
      for (const id of receiptIds) {
        const receipt = this.getAttachmentReceipt(id);
        if (!receipt || receipt.senderId !== senderId || receipt.sessionId !== sessionId || ["CLEARED", "CLAIMED"].includes(receipt.status)) continue;
        if (receipt.attachmentId) {
          const activeReference = this.db.prepare(`
            SELECT 1 FROM attachments a
            WHERE a.id=? AND (
              EXISTS (
                SELECT 1 FROM task_attachment_refs r JOIN tasks t ON t.id=r.task_id
                WHERE r.attachment_id=a.id AND ${protectsTaskInput}
              ) OR EXISTS (
                SELECT 1 FROM tasks t WHERE t.id=a.task_id
                  AND ${protectsTaskInput}
              )
            )
            LIMIT 1
          `).get(receipt.attachmentId);
          if (activeReference) continue;
          attachmentIds.add(receipt.attachmentId);
        }
        this.db.prepare("UPDATE attachment_receipts SET status='CLEARED' WHERE id=?").run(id);
        receipts += 1;
      }
      const files: AttachmentRecord[] = [];
      for (const id of attachmentIds) {
        // A later receipt may deduplicate to a previewed file. Preserve that
        // new reference too, instead of deleting content absent from preview.
        const laterReference = this.db.prepare("SELECT id FROM attachment_receipts WHERE attachment_id=? AND status='READY'").all(id) as Row[];
        if (laterReference.some((receipt) => !receiptIds.has(text(receipt, "id")))) continue;
        const activeReference = this.db.prepare(`
          SELECT 1 FROM attachments a
          WHERE a.id=? AND (
            EXISTS (
              SELECT 1 FROM task_attachment_refs r JOIN tasks t ON t.id=r.task_id
              WHERE r.attachment_id=a.id AND ${protectsTaskInput}
            ) OR EXISTS (
              SELECT 1 FROM tasks t WHERE t.id=a.task_id
                AND ${protectsTaskInput}
            )
          )
          LIMIT 1
        `).get(id);
        if (activeReference) continue;
        const attachment = this.db.prepare("SELECT * FROM attachments WHERE id=? AND sender_id=? AND session_id=? AND status IN ('AVAILABLE','EXPIRED')").get(id, senderId, sessionId) as Row | undefined;
        if (!attachment) continue;
        this.db.prepare("UPDATE attachments SET status='CLEARED' WHERE id=?").run(id);
        this.db.prepare("DELETE FROM session_attachment_selections WHERE attachment_id=?").run(id);
        this.db.prepare("UPDATE attachment_receipts SET status='CLEARED' WHERE attachment_id=? AND status NOT IN ('CLAIMED','CLEARED')").run(id);
        files.push({ ...attachmentFromRow(attachment), status: "CLEARED" });
      }
      return { files, receipts };
    });
  }

  cancelAttachmentClear(tokenHash: string, senderId: string, sessionId: string): void {
    this.db.prepare("UPDATE attachment_clear_confirmations SET status='EXPIRED' WHERE token_hash=? AND sender_id=? AND session_id=? AND status='PENDING'").run(tokenHash, senderId, sessionId);
  }

  recoverInterruptedAttachments(): number {
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE attachment_receipts SET status='REJECTED' WHERE status IN ('RECEIVING','VALIDATING')").run();
      this.db.prepare("UPDATE attachment_input_snapshots SET status='ABORTED' WHERE status='WAITING'").run();
      return Number(result.changes);
    });
  }

  pendingAttachments(senderId: string, sessionId: string): AttachmentRecord[] {
    this.expireAttachments();
    return (this.db.prepare("SELECT * FROM attachments WHERE sender_id=? AND session_id=? AND status='AVAILABLE' AND expires_at>? ORDER BY created_at, rowid").all(senderId, sessionId, new Date().toISOString()) as Row[]).map(attachmentFromRow);
  }

  nextTaskAttachments(senderId: string, sessionId: string): AttachmentRecord[] {
    return this.nextTaskAttachmentCandidates(senderId, sessionId, null);
  }

  nextTaskAttachmentsForBatch(senderId: string, sessionId: string, inputBatchId: string): AttachmentRecord[] {
    return this.nextTaskAttachmentCandidates(senderId, sessionId, inputBatchId);
  }

  private nextTaskAttachmentCandidates(
    senderId: string,
    sessionId: string,
    inputBatchId: string | null,
  ): AttachmentRecord[] {
    this.expireAttachments();
    return (this.db.prepare(`
      SELECT a.* FROM attachments a
      LEFT JOIN session_attachment_selections s
        ON s.session_id=a.session_id AND s.attachment_id=a.id
      WHERE a.sender_id=? AND a.session_id=? AND a.status='AVAILABLE' AND a.expires_at>?
        AND NOT EXISTS (
          SELECT 1
          FROM attachment_receipts owner_receipt
          JOIN input_batch_items owner_item ON owner_item.receipt_id=owner_receipt.id
          JOIN input_batches owner_batch ON owner_batch.id=owner_item.batch_id
          WHERE owner_receipt.attachment_id=a.id
            AND owner_batch.status IN ('OPEN','WAITING_MEDIA','SEALED')
            AND (? IS NULL OR owner_batch.id<>?)
        )
        AND (
          s.attachment_id IS NOT NULL
          OR (
            NOT EXISTS (
              SELECT 1 FROM task_attachment_refs r WHERE r.attachment_id=a.id AND r.injected=1
            )
            AND NOT EXISTS (
              SELECT 1
              FROM attachment_receipts blocked_receipt
              JOIN input_batch_items blocked_item ON blocked_item.receipt_id=blocked_receipt.id
              JOIN input_batches blocked_batch ON blocked_batch.id=blocked_item.batch_id
              WHERE blocked_receipt.attachment_id=a.id
                AND blocked_batch.status IN ('FAILED','CANCELLED','INTERRUPTED')
            )
          )
        )
      ORDER BY COALESCE(s.selected_at, a.created_at), a.rowid
    `).all(
      senderId, sessionId, new Date().toISOString(), inputBatchId, inputBatchId,
    ) as Row[]).map(attachmentFromRow);
  }

  findPendingAttachmentByHash(senderId: string, sessionId: string, digest: string): AttachmentRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM attachments
      WHERE sender_id=? AND session_id=? AND sha256=? AND status='AVAILABLE' AND expires_at>?
      ORDER BY created_at LIMIT 1
    `).get(senderId, sessionId, digest, new Date().toISOString()) as Row | undefined;
    return row ? attachmentFromRow(row) : null;
  }

  taskAttachments(taskId: string): AttachmentRecord[] {
    return (this.db.prepare(`
      SELECT a.* FROM attachments a
      WHERE a.task_id=? OR EXISTS (
        SELECT 1 FROM task_attachment_refs r WHERE r.attachment_id=a.id AND r.task_id=?
      )
      ORDER BY a.created_at, a.rowid
    `).all(taskId, taskId) as Row[]).map(attachmentFromRow);
  }

  selectAttachmentForNextTask(
    senderId: string,
    sessionId: string,
    attachmentId: string,
    source: Extract<TaskAttachmentSource, "EXPLICIT" | "CONTEXT_REOPEN"> = "EXPLICIT",
  ): AttachmentRecord {
    this.expireAttachments();
    const row = this.db.prepare(`
      SELECT * FROM attachments
      WHERE id=? AND sender_id=? AND session_id=? AND status='AVAILABLE' AND expires_at>?
    `).get(attachmentId, senderId, sessionId, new Date().toISOString()) as Row | undefined;
    if (!row) throw new Error("附件不存在、不属于当前会话，或已经过期/清理。");
    this.db.prepare(`
      INSERT INTO session_attachment_selections(session_id,attachment_id,source,selected_at)
      VALUES(?,?,?,?)
      ON CONFLICT(session_id,attachment_id) DO UPDATE SET source=excluded.source, selected_at=excluded.selected_at
    `).run(sessionId, attachmentId, source, new Date().toISOString());
    return attachmentFromRow(row);
  }

  clearAttachmentSelection(senderId: string, sessionId: string) {
    this.db.prepare(`DELETE FROM session_attachment_selections WHERE session_id=? AND EXISTS (
      SELECT 1 FROM sessions WHERE id=? AND sender_id=? AND session_alias GLOB 'member-*')`).run(sessionId, sessionId, senderId);
  }

  selectedAttachments(sessionId: string): AttachmentRecord[] {
    return (this.db.prepare(`
      SELECT a.* FROM attachments a JOIN session_attachment_selections s ON s.attachment_id=a.id
      WHERE s.session_id=? AND a.status='AVAILABLE' AND a.expires_at>?
      ORDER BY s.selected_at, a.created_at
    `).all(sessionId, new Date().toISOString()) as Row[]).map(attachmentFromRow);
  }

  attachmentReferenceCount(attachmentId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM (
        SELECT task_id FROM task_attachment_refs WHERE attachment_id=?
        UNION
        SELECT task_id FROM attachments WHERE id=? AND task_id IS NOT NULL
      )
    `).get(attachmentId, attachmentId) as Row;
    return Number(row.count);
  }

  // Historical receipts and pending work remain readable. The chat service
  // does not create or approve requests, or issue executable card actions.
  getApproval(id: string): ApprovalRecord | null {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return row ? approvalFromRow(row) : null;
  }

  pendingApprovalsForTask(taskId: string): ApprovalRecord[] {
    return (this.db.prepare("SELECT * FROM approvals WHERE task_id=? AND status='PENDING' ORDER BY created_at").all(taskId) as Row[]).map(approvalFromRow);
  }

  pendingApprovalForSender(senderId: string): ApprovalRecord | null {
    const row = this.db.prepare(`SELECT approvals.* FROM approvals
      JOIN tasks ON tasks.id=approvals.task_id
      WHERE approvals.sender_id=? AND approvals.status='PENDING' AND approvals.expires_at>?
        AND tasks.status='WAITING_APPROVAL'
      ORDER BY approvals.created_at DESC, approvals.rowid DESC LIMIT 1`)
      .get(senderId, new Date().toISOString()) as Row | undefined;
    return row ? approvalFromRow(row) : null;
  }

  pendingApprovalForScope(scope: ChannelPreferenceScope): ApprovalRecord | null {
    const row = this.db.prepare(`SELECT a.* FROM approvals a
      JOIN tasks t ON t.id=a.task_id JOIN sessions s ON s.id=t.session_id
      WHERE s.installation_id=? AND s.bot_id=? AND s.sender_id=? AND s.channel_key=?
        AND a.sender_id=? AND a.status='PENDING' AND a.expires_at>?
        AND t.status='WAITING_APPROVAL'
      ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`)
      .get(scope.installationId, scope.botId, scope.senderId, scope.channelKey,
        scope.senderId, new Date().toISOString()) as Row | undefined;
    return row ? approvalFromRow(row) : null;
  }

  approvalApplication(id: string): ApprovalApplicationStatus | null {
    const row = this.db.prepare("SELECT status FROM approval_applications WHERE approval_id=?").get(id) as Row | undefined;
    return row ? text(row, "status") as ApprovalApplicationStatus : null;
  }

  latestApprovalApplication(taskId: string): ApprovalApplicationStatus | null {
    const row = this.db.prepare(`SELECT a.status FROM approval_applications a JOIN approvals p ON p.id=a.approval_id
      WHERE p.task_id=? ORDER BY p.resolved_at DESC, p.rowid DESC LIMIT 1`).get(taskId) as Row | undefined;
    return row ? text(row, "status") as ApprovalApplicationStatus : null;
  }

  getCardInstance(id: string): CardInstanceRecord | null {
    const row = this.db.prepare("SELECT * FROM card_instances WHERE id=?").get(id) as Row | undefined;
    return row ? cardInstanceFromRow(row) : null;
  }

  getCardAction(cardInstanceId: string, actionKey: string): CardActionRecord | null {
    const row = this.db.prepare("SELECT * FROM card_actions WHERE card_instance_id=? AND action_key=?")
      .get(cardInstanceId, actionKey) as Row | undefined;
    return row ? cardActionFromRow(row) : null;
  }

  pendingCardActions(cardInstanceId: string): CardActionRecord[] {
    return (this.db.prepare("SELECT * FROM card_actions WHERE card_instance_id=? AND status='PENDING' AND expires_at>? ORDER BY rowid")
      .all(cardInstanceId, new Date().toISOString()) as Row[]).map(cardActionFromRow);
  }

  expireCardInstances(): number {
    const now = new Date().toISOString();
    return this.transaction(() => {
      const result = this.db.prepare("UPDATE card_instances SET status='EXPIRED', updated_at=? WHERE status='ACTIVE' AND expires_at<=?").run(now, now);
      this.db.prepare("UPDATE card_actions SET status='EXPIRED', resolved_at=? WHERE status='PENDING' AND expires_at<=?").run(now, now);
      return Number(result.changes);
    });
  }

  expireAttachments(): number {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE attachments SET status='EXPIRED'
      WHERE status IN ('AVAILABLE','PENDING') AND expires_at<=?
        AND NOT EXISTS (
          SELECT 1 FROM task_attachment_refs r JOIN tasks t ON t.id=r.task_id
          WHERE r.attachment_id=attachments.id
            AND ${protectsTaskInput}
        )
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.id=attachments.task_id
            AND ${protectsTaskInput}
        )
    `).run(now);
    this.db.prepare(`UPDATE attachment_receipts SET status='EXPIRED'
      WHERE status IN ('RECEIVING','VALIDATING','READY','REJECTED') AND (expires_at<=?
        OR (status='READY' AND (attachment_id IS NULL OR attachment_id IN (SELECT id FROM attachments WHERE status='EXPIRED'))))`).run(now);
    this.db.prepare("UPDATE attachment_clear_confirmations SET status='EXPIRED' WHERE status='PENDING' AND expires_at<=?").run(now);
    return Number(result.changes);
  }

  enqueueOutbox(record: Omit<OutboxRecord, "attempts" | "status" | "lastError">): void {
    const now = new Date().toISOString();
    if (!record.taskId) throw new Error("New Outbox delivery requires a Task owner");
    const task = this.getTask(record.taskId);
    const session = task ? this.getSession(task.sessionId) : null;
    if (!task || !session || task.senderId !== record.senderId || session.senderId !== record.senderId
      || task.projectAlias !== session.projectAlias || session.channelKey !== session.senderId) {
      throw new Error("Outbox target is not bound to its Task and direct Session");
    }
    const channelTargetJson = serializeDurableTarget(durableTarget({
      installationId: session.installationId, channelKind: "wecom", channelAccountId: session.botId,
      conversation: { kind: "direct", id: session.channelKey }, senderIdentityId: session.senderId,
    }));
    this.db.prepare(`
      INSERT INTO outbox(id, task_id, artifact_id, sender_id, kind, payload, status, attempts, next_attempt_at, last_error, created_at, updated_at, intent_id, channel_target_json, input_revision)
      VALUES(?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NULL, ?, ?, ?, ?, ?)
    `).run(record.id, record.taskId, record.artifactId, record.senderId, record.kind, record.payload,
      record.nextAttemptAt, now, now, record.intentId ?? record.id, channelTargetJson, record.inputRevision ?? task.inputRevision ?? 0);
  }

  pendingOutbox(limit = 20, taskId?: string, scope?: { installation: string; bot: string; project: string }): OutboxRecord[] {
    return (this.db.prepare(`
      SELECT * FROM outbox
      WHERE (status='PENDING' OR (status='FAILED' AND attempts<8)) AND next_attempt_at<=?
      AND (? IS NULL OR task_id=?)
      AND (? IS NULL OR EXISTS (
        SELECT 1 FROM tasks t JOIN sessions s ON s.id=t.session_id
        WHERE t.id=outbox.task_id AND s.installation_id=? AND s.bot_id=?
          AND s.session_alias GLOB 'member-*' AND s.project_alias=? AND t.project_alias=s.project_alias
      ))
      ORDER BY created_at, rowid LIMIT ?
    `).all(new Date().toISOString(), taskId ?? null, taskId ?? null, scope?.project ?? null,
      scope?.installation ?? null, scope?.bot ?? null, scope?.project ?? null, limit) as Row[]).map((row) => ({
      id: text(row, "id"), taskId: nullableText(row, "task_id"), artifactId: nullableText(row, "artifact_id"), senderId: text(row, "sender_id"),
      kind: text(row, "kind") as OutboxRecord["kind"], payload: text(row, "payload"),
      status: text(row, "status") as OutboxRecord["status"], attempts: Number(row.attempts),
      nextAttemptAt: text(row, "next_attempt_at"), lastError: nullableText(row, "last_error"),
      intentId: nullableText(row, "intent_id") ?? text(row, "id"),
      channelTargetJson: nullableText(row, "channel_target_json"), inputRevision: Number(row.input_revision ?? 0),
    }));
  }

  unfinishedMemberDeliveries(): TaskRecord[] {
    // Historical attempts lack per-stage evidence. Keep their conservative
    // rule. For a current task, assess each intent independently in recovery.
    return (this.db.prepare(`SELECT t.* FROM tasks t JOIN sessions s ON s.id=t.session_id
      WHERE s.session_alias GLOB 'member-*' AND t.status='SUCCEEDED' AND (
        (t.delivery_status='NOT_STARTED' AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.task_id=t.id)
          AND NOT EXISTS (SELECT 1 FROM delivery_attempts d WHERE d.task_id=t.id
            AND (d.intent_id=t.id||':final' OR d.artifact_id IS NOT NULL) AND d.outcome IN ('REJECTED','SENDING','UNCERTAIN')))
        OR (EXISTS (SELECT 1 FROM member_replies r WHERE r.task_id=t.id AND r.revision=t.input_revision)
          AND (t.delivery_status IN ('NOT_STARTED','PENDING') OR (t.delivery_status='UNCERTAIN'
            AND EXISTS (SELECT 1 FROM artifacts a WHERE a.task_id=t.id AND a.input_revision=t.input_revision
              AND a.delivery_status='NOT_STARTED'))))
      )`).all() as Row[]).map(taskFromRow);
  }

  hasRetryableArtifactDelivery(taskId: string): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM outbox WHERE task_id=? AND kind='file'
      AND (status IN ('PENDING','SENDING') OR (status='FAILED' AND attempts<8)) LIMIT 1
    `).get(taskId);
  }

  outboxDependencyState(outboxId: string, memberTaskId?: string): OutboxDependencyState {
    const row = this.db.prepare("SELECT kind, status, attempts, task_id FROM outbox WHERE id=?").get(outboxId) as Row | undefined;
    if (!row || (memberTaskId ? row.task_id !== memberTaskId : text(row, "kind") !== "markdown")) return "missing";
    const status = text(row, "status");
    if (status === "DELIVERED") return "delivered";
    if (status === "UNCERTAIN") return "uncertain";
    if (status === "FAILED" && Number(row.attempts) >= 8) return "failed";
    return "pending";
  }

  updateOutbox(id: string, status: OutboxRecord["status"], attempts: number, nextAttemptAt: string, lastError?: string): void {
    this.db.prepare("UPDATE outbox SET status=?, attempts=?, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?").run(status, attempts, nextAttemptAt, lastError ?? null, new Date().toISOString(), id);
  }

  claimOutbox(item: OutboxRecord): boolean {
    return this.db.prepare(`UPDATE outbox SET status='SENDING', attempts=attempts+1, updated_at=?
      WHERE id=? AND attempts=? AND (status='PENDING' OR (status='FAILED' AND attempts<8)) AND next_attempt_at<=?`)
      .run(new Date().toISOString(), item.id, item.attempts, new Date().toISOString()).changes === 1;
  }

  beginSend(attempt: SendAttempt): boolean {
    return this.transaction(() => {
      if (attempt.inputRevision !== undefined && attempt.taskId) {
        const task = this.getTask(attempt.taskId);
        if (!task || task.inputRevision !== attempt.inputRevision || task.status === "CANCEL_REQUESTED"
          || (attempt.artifactId && !this.listArtifacts(task.id).some(file => file.id === attempt.artifactId))) return false;
        this.assertSessionActive(task.sessionId);
      }
      if (this.db.prepare("SELECT 1 FROM delivery_attempts WHERE intent_id=? AND outcome IN ('SENDING','ACKED','UNCERTAIN') LIMIT 1").get(attempt.intentId)) return false;
      if (attempt.artifactId && this.db.prepare("SELECT 1 FROM delivery_attempts WHERE artifact_id=? AND outcome='SENDING'").get(attempt.artifactId)) return false;
      const taskMessage = attempt.taskId
        ? this.db.prepare("SELECT message_template_version, message_route FROM tasks WHERE id=?").get(attempt.taskId) as Row | undefined
        : undefined;
      const templateVersion = attempt.templateVersion ?? (taskMessage ? text(taskMessage, "message_template_version") : "classic-v3");
      const messageRoute = attempt.messageRoute ?? (taskMessage ? text(taskMessage, "message_route") as TaskMessageRoute : "classic");
      this.db.prepare(`INSERT INTO delivery_attempts(id,intent_id,task_id,artifact_id,channel_kind,template_version,message_route,outcome,started_at,input_revision)
        VALUES(?,?,?,?,?,?,?,'SENDING',?,?)`).run(
          attempt.id, attempt.intentId, attempt.taskId, attempt.artifactId, attempt.channelKind,
          templateVersion, messageRoute, new Date().toISOString(), attempt.inputRevision ?? 0,
        );
      return true;
    });
  }

  finishSend(id: string, outcome: Exclude<SendOutcome, "SENDING">, durationMs: number, reasonCode?: string): void {
    this.transaction(() => {
      const reason = reasonCode && /^[a-z-]{1,64}$/u.test(reasonCode) ? reasonCode : null;
      const result = this.db.prepare("UPDATE delivery_attempts SET outcome=?,finished_at=?,duration_ms=?,reason_code=? WHERE id=? AND outcome='SENDING'")
        .run(outcome, new Date().toISOString(), durationMs, reason, id);
      if (result.changes === 1 && (outcome === "ACKED" || outcome === "UNCERTAIN")) {
        this.db.prepare("UPDATE artifacts SET delivery_status=? WHERE id=(SELECT artifact_id FROM delivery_attempts WHERE id=?)")
          .run(outcome === "ACKED" ? "DELIVERED" : "UNCERTAIN", id);
      }
    });
  }

  hasSendingDelivery(taskId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM delivery_attempts WHERE task_id=? AND outcome='SENDING' LIMIT 1").get(taskId);
  }

  finalDeliveryAckedOrLegacy(taskId: string): boolean {
    const revision = this.getTask(taskId)?.inputRevision;
    const rows = this.db.prepare("SELECT outcome FROM delivery_attempts WHERE intent_id=?").all(
      revision ? `${taskId}:reply:${revision}:final` : `${taskId}:final`) as Row[];
    const newBatch = this.db.prepare("SELECT 1 FROM outbox WHERE task_id=? AND instr(intent_id, ?)=1 LIMIT 1").get(taskId, `${taskId}:file:`);
    return (rows.length === 0 && !newBatch) || rows.some((row) => row.outcome === "ACKED");
  }

  hasAckedSend(intentId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM delivery_attempts WHERE intent_id=? AND outcome='ACKED' LIMIT 1").get(intentId);
  }

  // Runtime startup only, after acquiring the exclusive runtime lock. A UI
  // opening the database must never classify the live runtime's in-flight IO.
  recoverInterruptedDeliveries(): number {
    return this.transaction(() => {
      // New file transfers persist each boundary before the network write.
      // No evidence, or an unconfirmed message, stays uncertain.
      const interrupted = this.db.prepare(`SELECT d.id,d.task_id,d.input_revision,d.intent_id,d.artifact_id,
          EXISTS(SELECT 1 FROM file_transfer_events e WHERE e.attempt_id=d.id AND stage='message') submitted,
          EXISTS(SELECT 1 FROM file_transfer_events e WHERE e.attempt_id=d.id AND stage='message' AND outcome='confirmed') acked
        FROM delivery_attempts d JOIN member_replies r ON r.task_id=d.task_id AND r.revision=d.input_revision
        WHERE d.outcome='SENDING' AND d.artifact_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM file_transfer_events e WHERE e.attempt_id=d.id AND e.stage='init' AND e.outcome='started')`).all();
      for (const item of interrupted) {
        if (item.submitted && !item.acked) continue;
        const now = new Date().toISOString();
        const acked = !!item.acked;
        this.finishSend(String(item.id), acked ? "ACKED" : "NOT_SENT", 0, acked ? undefined : "upload-interrupted");
        const prior = this.db.prepare(`SELECT count(DISTINCT d.id) n, MIN(e.at_ms) started FROM delivery_attempts d
          JOIN file_transfer_events e ON d.id=e.attempt_id WHERE d.intent_id=? AND e.stage='init' AND e.outcome='started'`)
          .get(String(item.intent_id))!;
        const retryable = !acked && Number(prior.n) < 2 && Number(prior.started) + 300_000 > Date.now()
          && !String(item.intent_id).includes(":manual:");
        const outbox = this.db.prepare(`UPDATE outbox SET status=?,attempts=CASE WHEN ? THEN 8 ELSE attempts END,
            updated_at=?,next_attempt_at=? WHERE intent_id=? AND status='SENDING'`)
          .run(acked ? "DELIVERED" : retryable ? "PENDING" : "FAILED", Number(!acked && !retryable), now, now, String(item.intent_id));
        if (!acked) this.updateArtifactDelivery(String(item.artifact_id), retryable ? outbox.changes ? "PENDING" : "NOT_STARTED" : "FAILED");
        this.db.prepare(`UPDATE tasks SET delivery_status='NOT_STARTED' WHERE id=? AND input_revision=? AND status='SUCCEEDED'`)
          .run(String(item.task_id), Number(item.input_revision));
      }
      // Keep an interrupted progress or question ACK uncertain on its own attempt.
      // It says nothing about a member result that hasn't been sent yet.
      const sending = this.db.prepare(`SELECT d.task_id, d.artifact_id FROM delivery_attempts d WHERE d.outcome='SENDING'
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=d.task_id AND d.input_revision<>t.input_revision)
        AND NOT EXISTS (SELECT 1 FROM tasks t JOIN sessions s ON s.id=t.session_id
          WHERE t.id=d.task_id AND s.session_alias GLOB 'member-*'
            AND d.artifact_id IS NULL AND d.channel_kind IN ('reply-open','reply-stage','reply-heartbeat','reply-handoff','reply-question','reply-close','file-notice','entry-card','completion-card'))
        UNION SELECT task_id, artifact_id FROM outbox o WHERE status='SENDING'
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=o.task_id AND o.input_revision<>t.input_revision)
        UNION SELECT t.id AS task_id, NULL AS artifact_id FROM tasks t WHERE t.delivery_status='PENDING'
          AND NOT EXISTS (SELECT 1 FROM outbox o JOIN sessions s ON s.id=t.session_id
            WHERE o.task_id=t.id AND o.input_revision=t.input_revision AND s.session_alias GLOB 'member-*'
              AND (o.status='PENDING' OR (o.status='FAILED' AND o.attempts<8)))`).all() as Row[];
      for (const row of sending) {
        if (row.task_id) this.db.prepare("UPDATE tasks SET delivery_status='UNCERTAIN' WHERE id=?").run(row.task_id);
        if (row.artifact_id) this.db.prepare("UPDATE artifacts SET delivery_status='UNCERTAIN' WHERE id=?").run(row.artifact_id);
      }
      this.db.prepare("UPDATE delivery_attempts SET outcome='UNCERTAIN',finished_at=? WHERE outcome='SENDING'").run(new Date().toISOString());
      this.db.prepare("UPDATE outbox SET status='UNCERTAIN',last_error='Runtime stopped before delivery was settled',updated_at=? WHERE status='SENDING'").run(new Date().toISOString());
      return sending.length;
    });
  }

  undeliveredOutboxCount(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE task_id=? AND status!='DELIVERED' AND input_revision=(SELECT input_revision FROM tasks WHERE id=outbox.task_id)").get(taskId) as Row;
    return Number(row.count);
  }

  createArtifact(record: ArtifactRecord, verifiedBytes = false): void {
    this.db.prepare(`
      INSERT INTO artifacts(id, task_id, safe_path, sha256, size_bytes, mime_type, delivery_status, created_at, input_revision, verified_bytes)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, (SELECT input_revision FROM tasks WHERE id=?), ?)
    `).run(record.id, record.taskId, record.safePath, record.sha256, record.sizeBytes, record.mimeType, record.deliveryStatus, record.createdAt, record.taskId, Number(verifiedBytes));
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE task_id=? AND input_revision=(SELECT input_revision FROM tasks WHERE id=artifacts.task_id) ORDER BY created_at,rowid").all(taskId) as Row[]).map((row) => ({
      id: text(row, "id"),
      taskId: text(row, "task_id"),
      safePath: text(row, "safe_path"),
      sha256: text(row, "sha256"),
      sizeBytes: Number(row.size_bytes),
      mimeType: text(row, "mime_type"),
      deliveryStatus: text(row, "delivery_status") as DeliveryStatus,
      createdAt: text(row, "created_at"),
    }));
  }

  getArtifact(id: string): ArtifactRecord | null {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id=?").get(id) as Row | undefined;
    return row ? {
      id: text(row, "id"),
      taskId: text(row, "task_id"),
      safePath: text(row, "safe_path"),
      sha256: text(row, "sha256"),
      sizeBytes: Number(row.size_bytes),
      mimeType: text(row, "mime_type"),
      deliveryStatus: text(row, "delivery_status") as DeliveryStatus,
      createdAt: text(row, "created_at"),
    } : null;
  }

  updateArtifactDelivery(id: string, deliveryStatus: DeliveryStatus): void {
    this.db.prepare("UPDATE artifacts SET delivery_status=? WHERE id=?").run(deliveryStatus, id);
  }

  attachmentFilesBefore(cutoff: string): RetainedFileRecord[] {
    return (this.db.prepare(`
      SELECT a.id, a.safe_path
      FROM attachments a
      WHERE a.created_at<? AND a.status IN ('EXPIRED','REJECTED','CLEARED')
        AND NOT EXISTS (
          SELECT 1 FROM task_attachment_refs r JOIN tasks t ON t.id=r.task_id
          WHERE r.attachment_id=a.id
            AND ${protectsTaskInput}
        )
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
          WHERE t.id=a.task_id
            AND ${protectsTaskInput}
        )
    `).all(cutoff) as Row[]).map((row) => ({
      id: text(row, "id"), safePath: text(row, "safe_path"),
    }));
  }

  deleteAttachment(id: string): void {
    this.db.prepare("DELETE FROM attachments WHERE id=?").run(id);
  }

  artifactFilesBefore(cutoff: string): RetainedFileRecord[] {
    // The user can cancel after files have been registered. Delivery of the
    // cancellation or failure notice says nothing about delivery of those files.
    return (this.db.prepare(`
      SELECT a.id, a.safe_path FROM artifacts a
      WHERE a.created_at<? AND (a.delivery_status='DELIVERED' OR EXISTS (
        SELECT 1 FROM tasks t JOIN sessions s ON s.id=t.session_id
        WHERE t.id=a.task_id AND s.session_alias GLOB 'member-*' AND t.finished_at<?
          AND ((t.status IN ('SUCCEEDED','FAILED','CANCELLED') AND t.delivery_status='FAILED'
                AND a.delivery_status IN ('FAILED','NOT_STARTED'))
            OR (t.status IN ('FAILED','CANCELLED') AND t.delivery_status IN ('DELIVERED','NOT_STARTED')
                AND t.mode='analyze' AND t.sender_id=s.sender_id AND s.channel_key=s.sender_id
                AND t.project_alias=s.project_alias AND a.delivery_status='NOT_STARTED'
                AND a.id NOT IN (SELECT artifact_id FROM delivery_attempts WHERE artifact_id IS NOT NULL)
                AND a.id NOT IN (SELECT artifact_id FROM outbox WHERE artifact_id IS NOT NULL)))))
        AND NOT EXISTS (SELECT 1 FROM delivery_attempts d WHERE d.artifact_id=a.id AND d.outcome='SENDING')
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.artifact_id=a.id
          AND (o.status IN ('PENDING','SENDING') OR (o.status='FAILED' AND o.attempts<8)))
    `).all(cutoff, cutoff) as Row[]).map((row) => ({
      id: text(row, "id"), safePath: text(row, "safe_path"),
    }));
  }

  deleteArtifact(id: string): void {
    this.db.prepare("DELETE FROM artifacts WHERE id=?").run(id);
  }

  memberSummary(installationId: string) {
    const row = this.db.prepare(`SELECT COUNT(DISTINCT t.sender_id) users, COUNT(*) total,
      COUNT(CASE WHEN t.status='QUEUED' THEN 1 END) queued,
      COUNT(CASE WHEN t.status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED') THEN 1 END) active
      FROM tasks t JOIN sessions s ON s.id=t.session_id AND s.sender_id=t.sender_id
      WHERE s.installation_id=? AND s.session_alias GLOB 'member-*'`).get(installationId) as Row;
    return { users: Number(row.users), total: Number(row.total), active: Number(row.active), queued: Number(row.queued) };
  }

  runtimeSummary(): { totalTasks: number; queuedTasks: number; activeTasks: number; pendingOutbox: number } {
    const row = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM tasks) AS total_tasks,
        (SELECT COUNT(*) FROM tasks WHERE status='QUEUED') AS queued_tasks,
        (SELECT COUNT(*) FROM tasks WHERE status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')) AS active_tasks,
        (SELECT COUNT(*) FROM outbox WHERE status IN ('PENDING','SENDING') OR (status='FAILED' AND attempts<8)) AS pending_outbox
    `).get() as Row;
    return {
      totalTasks: Number(row.total_tasks),
      queuedTasks: Number(row.queued_tasks),
      activeTasks: Number(row.active_tasks),
      pendingOutbox: Number(row.pending_outbox),
    };
  }

  audit(eventType: string, actorId: string | null, taskId: string | null, detail: unknown): void {
    this.db.prepare("INSERT INTO audit_events(event_type, actor_id, task_id, detail_json, created_at) VALUES(?, ?, ?, ?, ?)").run(eventType, actorId, taskId, JSON.stringify(detail), new Date().toISOString());
  }

  taskAuditDetail(taskId: string, eventType: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT detail_json FROM audit_events WHERE task_id=? AND event_type=? ORDER BY id DESC LIMIT 1")
      .get(taskId, eventType) as Row | undefined;
    return row ? JSON.parse(text(row, "detail_json")) as Record<string, unknown> : null;
  }
}
