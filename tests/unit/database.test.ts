import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BridgeDatabase } from "../../src/storage/database.js";
import { HistoricalDatabase } from "../legacy/storage/database.js";
import type { ApprovalRecord, CardActionRecord, CardInstanceRecord, SessionRecord, TaskMessageProfile, TaskRecord } from "../../src/domain/types.js";
import { SqliteInputBatchStore, type AcceptInboundCommand } from "../../src/input-batches/store.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { sha256 } from "../../src/utils/ids.js";
import { resolveTaskMessageSnapshot } from "../legacy/presentation/message-routing.js";
import { parseDurableTarget } from "../../src/channels/target.js";

function dropV19Fixture(db: BridgeDatabase): void {
  db.db.exec(`
    DROP TABLE IF EXISTS member_turn_usage;
    DELETE FROM schema_migrations WHERE version=20;
    DROP TRIGGER IF EXISTS v19_binding_mirror_insert;
    DROP TRIGGER IF EXISTS v19_binding_mirror_update;
    DROP TRIGGER IF EXISTS v19_binding_mirror_delete;
    DROP TABLE IF EXISTS agent_conversation_bindings;
    DROP TABLE IF EXISTS agent_instances;
    DELETE FROM schema_migrations WHERE version=19;
  `);
}

test("V17 allocates legacy sender selection to matching scopes and preserves other session history", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v17-migration-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    db.db.exec("DELETE FROM channel_preferences; DELETE FROM schema_migrations WHERE version=17");
    const base: SessionRecord = {
      id: "S-SCOPE-ONE", sessionKey: "scope-one", installationId: "installation", botId: "bot",
      senderId: "sender", channelKey: "channel-one", projectAlias: "project-a", sessionAlias: "default",
      codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null,
      selectedReasoningEffort: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    };
    db.createSession(base);
    db.createSession({ ...base, id: "S-SCOPE-TWO", sessionKey: "scope-two", channelKey: "channel-two",
      projectAlias: "project-b", updatedAt: "2026-09-02T00:00:00.000Z" });
    db.setPreference("sender", "project-a", "default");

    db.initialize();
    const firstScope = { installationId: "installation", botId: "bot", senderId: "sender", channelKey: "channel-one" };
    const secondScope = { ...firstScope, channelKey: "channel-two" };
    assert.deepEqual(db.getChannelPreference(firstScope), { projectAlias: "project-a", sessionAlias: "default" });
    assert.deepEqual(db.getChannelPreference(secondScope), { projectAlias: "project-b", sessionAlias: "default" });
    assert.deepEqual(db.getPreference("sender"), { projectAlias: "project-a", sessionAlias: "default" });
    db.initialize();
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM channel_preferences").get()!.n, 2);

    db.setChannelPreference(secondScope, "project-c", "session-c");
    assert.deepEqual(db.getChannelPreference(firstScope), { projectAlias: "project-a", sessionAlias: "default" });
    assert.deepEqual(db.getPreference("sender"), { projectAlias: "project-c", sessionAlias: "session-c" });
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V17 resolves no-history legacy once and stops on an untracked legacy rollback write", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v17-first-scope-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    db.setPreference("sender", "disabled-project", "default");
    const first = { installationId: "installation", botId: "bot", senderId: "sender", channelKey: "channel-one" };
    const second = { ...first, channelKey: "channel-two" };
    assert.deepEqual(db.resolveChannelPreference(first, "project-default"), {
      projectAlias: "disabled-project", sessionAlias: "default",
    });
    assert.deepEqual(db.resolveChannelPreference(second, "project-default"), {
      projectAlias: "project-default", sessionAlias: "default",
    });
    assert.deepEqual(db.getChannelPreference(first), { projectAlias: "disabled-project", sessionAlias: "default" });
    db.db.prepare("UPDATE user_preferences SET project_alias=?, updated_at=? WHERE sender_id=?")
      .run("rollback-change", "2099-01-01T00:00:00.000Z", "sender");
    assert.throws(() => db.resolveChannelPreference(first, "project-default"), /旧版本运行期间发生变化/u);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V17 allocates ambiguous legacy selection to the newest scope and records only a count", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v17-ambiguous-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    db.db.exec("DELETE FROM channel_preferences; DELETE FROM schema_migrations WHERE version=17");
    const base: SessionRecord = {
      id: "S-OLDER", sessionKey: "older", installationId: "installation", botId: "bot",
      senderId: "private-sender", channelKey: "older-channel", projectAlias: "older-project", sessionAlias: "default",
      codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null,
      selectedReasoningEffort: null, createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    };
    db.createSession(base);
    db.createSession({ ...base, id: "S-NEWER", sessionKey: "newer", channelKey: "newer-channel",
      projectAlias: "newer-project", updatedAt: "2026-09-02T00:00:00.000Z" });
    db.setPreference("private-sender", "legacy-only-project", "default");
    db.initialize();
    assert.deepEqual(db.getChannelPreference({ installationId: "installation", botId: "bot",
      senderId: "private-sender", channelKey: "newer-channel" }), {
      projectAlias: "legacy-only-project", sessionAlias: "default",
    });
    assert.deepEqual(db.getChannelPreference({ installationId: "installation", botId: "bot",
      senderId: "private-sender", channelKey: "older-channel" }), {
      projectAlias: "older-project", sessionAlias: "default",
    });
    const audit = db.db.prepare("SELECT actor_id,detail_json FROM audit_events WHERE event_type=?")
      .get("migration.preference_scope_ambiguous") as { actor_id: string | null; detail_json: string };
    assert.equal(audit.actor_id, null);
    assert.deepEqual(JSON.parse(audit.detail_json), { count: 1 });
    assert.doesNotMatch(audit.detail_json, /private-sender|older-channel|newer-channel/u);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
import { testConfig } from "../legacy/config.js";

test("database enforces inbound idempotency and task transitions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-db-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    assert.equal(db.claimInbound("one", "u", "m", "text"), true);
    assert.equal(db.claimInbound("one", "u", "m", "text"), false);
    const timestamp = new Date().toISOString();
    const session: SessionRecord = {
      id: "S-1", sessionKey: "key", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
      selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
    };
    db.createSession(session);
    db.setSessionThread(session.id, "thread-without-skill");
    db.setSessionSkill(session.id, "safe-skill");
    assert.equal(db.getSession(session.id)?.selectedSkill, "safe-skill");
    assert.equal(db.getSession(session.id)?.codexThreadId, "thread-without-skill");
    db.setSessionModelSelection(session.id, "gpt-test", "high");
    assert.equal(db.getSession(session.id)?.selectedModel, "gpt-test");
    assert.equal(db.getSession(session.id)?.selectedReasoningEffort, "high");
    const task: TaskRecord = {
      id: "T-1", sessionId: session.id, senderId: "u", projectAlias: "p", prompt: "test", mode: "analyze",
      status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null,
      model: null, reasoningEffort: null, configRevision: 7, policyDigest: "policy-seven", worktreePath: null, worktreeBaseCommit: null,
      resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: timestamp, updatedAt: timestamp,
      startedAt: null, finishedAt: null,
    };
    db.createTask(task);
    assert.equal(db.nextQueuedTask()?.id, task.id);
    assert.equal(db.getTask(task.id)?.configRevision, 7);
    assert.equal(db.getTask(task.id)?.policyDigest, "policy-seven");
    assert.equal(db.updateTask(task.id, { status: "RUNNING", phase: "running" }).status, "RUNNING");
    assert.equal(db.activeTasks().length, 1);
    const later = new Date(new Date(timestamp).getTime() + 1_000).toISOString();
    const queued: TaskRecord = {
      ...task, id: "T-2", prompt: "later", status: "QUEUED", phase: "queued", createdAt: later, updatedAt: later,
    };
    db.createTask(queued);
    assert.equal(db.currentTask("u")?.id, task.id);
    assert.deepEqual(db.taskSchedulingContext(queued.id), {
      activeTasks: 1,
      queuedTasks: 1,
      queuedAhead: 0,
      queuePosition: 1,
      blockingStatus: "RUNNING",
    });
    db.updateTask(task.id, { status: "SUCCEEDED", phase: "done", finishedAt: later });
    assert.equal(db.currentTask("u")?.id, queued.id);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("member queue and active-task checks isolate the current assistant scope", t => {
  const db = new BridgeDatabase(":memory:");
  t.after(() => db.close());
  db.initialize();
  const now = "2026-12-12T00:00:00.000Z";
  const scope = { installationId: "i", botId: "b", senderId: "u", channelKey: "u", projectAlias: "assistant-new" };
  function enqueue(id: string, sessionFields: Partial<SessionRecord> = {}, taskFields: Partial<TaskRecord> = {}) {
    const session: SessionRecord = {
      ...scope, id: "S-" + id, sessionKey: id, sessionAlias: "member-" + id, codexThreadId: null,
      selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
      createdAt: now, updatedAt: now, ...sessionFields,
    };
    db.createSession(session);
    db.createTask({
      id, sessionId: session.id, senderId: session.senderId, projectAlias: session.projectAlias,
      prompt: "test", mode: "analyze", status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null,
      model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test", worktreePath: null, worktreeBaseCommit: null,
      resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: now, updatedAt: now,
      startedAt: null, finishedAt: null, ...taskFields,
    });
  }
  enqueue("legacy", { projectAlias: "SRM" });
  enqueue("prior", { projectAlias: "assistant-old" }, { status: "NEEDS_RECONCILIATION" });
  enqueue("installation", { installationId: "other" });
  enqueue("bot", { botId: "other" });
  enqueue("channel", { channelKey: "other" });
  enqueue("mismatch", {}, { projectAlias: "assistant-old" });
  enqueue("workspace", { activeWorkspaceId: "workspace" });
  enqueue("personal", { sessionAlias: "default" });
  assert.equal(db.unfinishedMemberTask(scope)?.id, "legacy");
  assert.equal(db.nextQueuedTask("member")?.id, "legacy");
  assert.equal(db.queuedCount("member"), 6);
  assert.equal(db.nextQueuedTask()?.id, "personal");
  assert.equal(db.queuedCount("member", scope), 0);
  assert.equal(db.nextQueuedTask("member", scope), null);
  enqueue("colleague", { senderId: "other", channelKey: "other" });
  assert.equal(db.unfinishedMemberTask(scope, scope.projectAlias), null);
  enqueue("current");
  assert.equal(db.unfinishedMemberTask(scope, scope.projectAlias)?.id, "current");
  assert.equal(db.unfinishedMemberTask({ ...scope, channelKey: "other" }, scope.projectAlias), null);
  assert.equal(db.queuedCount("member", scope), 2);
  assert.equal(db.nextQueuedTask("member", scope)?.id, "colleague");
});

test("database freezes message profile per task and persists combined capability evidence", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-message-snapshot-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const now = "2026-09-12T00:00:00.000Z";
    const session: SessionRecord = {
      id: "S-MESSAGE", sessionKey: "message", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
      selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
    };
    db.createSession(session);
    const config = testConfig(process.cwd(), directory);
    config.messageDesign.mode = "designer-v1";
    const profile = resolveTaskMessageSnapshot(config).profile!;
    const task: TaskRecord = {
      id: "T-MESSAGE", sessionId: session.id, senderId: "u", projectAlias: "p", prompt: "snapshot", mode: "analyze",
      status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 5, policyDigest: "message-snapshot", messageSnapshot: {
        mode: "designer-v1", templateVersion: "designer-v1", route: "combined-stream-card",
        profile: { stream: { ...profile.stream }, result: { ...profile.result }, cards: { ...profile.cards } },
      },
      worktreePath: null, worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED",
      createdAt: now, updatedAt: now, startedAt: null, finishedAt: null,
    };
    db.createTask(task);
    profile.stream.maxActivityItems = 1;
    profile.cards.showProject = false;

    const stored = db.getTask(task.id);
    assert.equal(stored?.messageSnapshot?.mode, "designer-v1");
    assert.equal(stored?.messageSnapshot?.templateVersion, "designer-v1");
    assert.equal(stored?.messageSnapshot?.route, "combined-stream-card");
    assert.equal(stored?.messageSnapshot?.profile?.stream.maxActivityItems, 5);
    assert.equal(stored?.messageSnapshot?.profile?.cards.showProject, true);

    const {
      promptPlacement: _promptPlacement,
      titleMaxChars: _titleMaxChars,
      descriptionMaxChars: _descriptionMaxChars,
      promptOverflow: _promptOverflow,
      ...legacyCards
    } = task.messageSnapshot!.profile!.cards;
    db.createTask({
      ...task,
      id: "T-MESSAGE-LEGACY",
      messageSnapshot: {
        ...task.messageSnapshot!,
        profile: { ...task.messageSnapshot!.profile!, cards: legacyCards as TaskMessageProfile["cards"] },
      },
    });
    const legacy = db.getTask("T-MESSAGE-LEGACY");
    assert.equal(legacy?.messageSnapshot?.profile?.cards.promptPlacement, "title");
    assert.equal(legacy?.messageSnapshot?.profile?.cards.titleMaxChars, 24);
    assert.equal(legacy?.messageSnapshot?.profile?.cards.promptOverflow, "ellipsis");

    db.createTask({ ...task, id: "T-MESSAGE-V6" });
    const {
      heartbeatMs: _heartbeatMs,
      maxLifetimeMs: _maxLifetimeMs,
      ...v6Stream
    } = task.messageSnapshot!.profile!.stream;
    db.db.prepare("UPDATE tasks SET message_profile_json = ? WHERE id = ?").run(
      JSON.stringify({ stream: v6Stream, cards: task.messageSnapshot!.profile!.cards }),
      "T-MESSAGE-V6",
    );
    const v6Snapshot = db.getTask("T-MESSAGE-V6")?.messageSnapshot?.profile;
    assert.equal(v6Snapshot?.stream.heartbeatMs, 30_000);
    assert.equal(v6Snapshot?.stream.maxLifetimeMs, 280_000);
    assert.equal(v6Snapshot?.result.routingMode, "legacy");

    const { messageSnapshot: _messageSnapshot, ...taskWithoutMessageSnapshot } = task;
    db.createTask({ ...taskWithoutMessageSnapshot, id: "T-MESSAGE-EMPTY" });
    assert.equal(db.getTask("T-MESSAGE-EMPTY")?.messageSnapshot?.profile, null);

    const capability = {
      capability: "combined-stream-card" as const,
      status: "VERIFIED" as const,
      source: "native-visual-probe" as const,
      observedAt: now,
      expiresAt: "2026-10-12T00:00:00.000Z",
      updatedAt: now,
    };
    db.recordMessageCapability(capability);
    assert.deepEqual(db.getMessageCapability("combined-stream-card"), capability);
    db.recordMessageCapability({ ...capability, status: "UNSUPPORTED", updatedAt: "2026-09-13T00:00:00.000Z" });
    assert.equal(db.getMessageCapability("combined-stream-card")?.status, "UNSUPPORTED");

    const taskColumns = db.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    assert.ok(["message_mode", "message_template_version", "message_route", "message_profile_json"].every(
      (column) => taskColumns.some((entry) => entry.name === column),
    ));
    const deliveryColumns = db.db.prepare("PRAGMA table_info(delivery_attempts)").all() as Array<{ name: string }>;
    assert.ok(deliveryColumns.some((entry) => entry.name === "message_route"));
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("approval token is single-use", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-approval-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const timestamp = new Date().toISOString();
    db.createSession({
      id: "S-1", sessionKey: "key", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
      selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
    });
    db.createTask({
      id: "T-1", sessionId: "S-1", senderId: "u", projectAlias: "p", prompt: "test", mode: "edit", status: "WAITING_APPROVAL",
      phase: "waiting", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 1, policyDigest: "test-policy",
      worktreePath: null, worktreeBaseCommit: null, resultText: null, errorText: null,
      deliveryStatus: "NOT_STARTED", createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: null,
    });
    const record: ApprovalRecord = {
      id: "A-1", taskId: "T-1", senderId: "u", serverRequestId: "r", requestType: "command", summary: "x",
      summaryHash: sha256("x"), tokenHash: sha256("A-1:123456"), status: "PENDING", createdAt: timestamp,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), resolvedAt: null,
    };
    db.createApproval(record);
    assert.equal(db.pendingApprovalForSender("u")?.id, record.id);
    assert.equal(db.resolveApproval("A-1", "u", sha256("A-1:000000"), "APPROVED"), false);
    assert.equal(db.resolveApproval("A-1", "u", sha256("A-1:123456"), "APPROVED"), true);
    assert.equal(db.resolveApproval("A-1", "u", sha256("A-1:123456"), "APPROVED"), false);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("database upgrades the V1 outbox schema in place", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-migration-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.db.exec(`
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY, task_id TEXT, sender_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
        last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
    `);
    db.initialize();
    const columns = db.db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "artifact_id"));
    const taskColumns = db.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    assert.ok(taskColumns.some((column) => column.name === "config_revision"));
    assert.ok(taskColumns.some((column) => column.name === "policy_digest"));
    const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    assert.ok(tables.some((table) => table.name === "card_instances"));
    assert.ok(tables.some((table) => table.name === "card_actions"));
    const migrations = db.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>;
    assert.deepEqual(migrations.map((row) => row.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retained worktree limits count only auto-manageable V12 legacy workspace records", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-legacy-worktree-count-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const timestamp = new Date().toISOString();
    db.createSession({
      id: "S-LEGACY", sessionKey: "legacy", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
      selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
    });
    db.createTask({
      id: "T-LEGACY", sessionId: "S-LEGACY", senderId: "u", projectAlias: "p", prompt: "fixture", mode: "edit",
      status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 1, policyDigest: "fixture", worktreePath: "/managed/W-LEGACY", worktreeBaseCommit: "base",
      resultText: "done", errorText: null, deliveryStatus: "DELIVERED", createdAt: timestamp, updatedAt: timestamp,
      startedAt: timestamp, finishedAt: timestamp,
    });
    db.db.prepare(`
      INSERT INTO session_workspaces(
        id,session_id,project_alias,path,base_commit,state,scope,creator_task_id,last_task_id,last_patch_artifact_id,
        dirty_state,source_dirty_at_create,created_at,updated_at,closed_at,cleanup_reason
      ) VALUES('W-LEGACY','S-LEGACY','p','/managed/W-LEGACY','base','REVIEWABLE','LEGACY_TASK',
        'T-LEGACY','T-LEGACY',NULL,'UNKNOWN',0,?,?,NULL,NULL)
    `).run(timestamp, timestamp);
    db.db.prepare("UPDATE tasks SET workspace_id='W-LEGACY', execution_cwd='/managed/W-LEGACY' WHERE id='T-LEGACY'").run();

    assert.equal(db.retainedWorktreeCount(), 1);

    db.db.prepare("UPDATE session_workspaces SET state='NEEDS_REVIEW' WHERE id='W-LEGACY'").run();
    assert.equal(db.retainedWorktreeCount(), 0);

    db.db.prepare("UPDATE session_workspaces SET state='CLEANED', closed_at=? WHERE id='W-LEGACY'").run(timestamp);
    assert.equal(db.retainedWorktreeCount(), 0);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V12 migration deterministically detaches a duplicate Codex thread instead of writing dangling bindings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v12-thread-conflict-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const timestamp = "2026-09-13T00:00:00.000Z";
    for (const suffix of ["1", "2"]) {
      db.createSession({
        id: `S${suffix}`, sessionKey: `key-${suffix}`, installationId: "i", botId: "b", senderId: `u${suffix}`,
        channelKey: `u${suffix}`, projectAlias: "p", sessionAlias: "default", codexThreadId: "shared-thread",
        selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
        createdAt: timestamp, updatedAt: timestamp,
      });
      db.createTask({
        id: `T${suffix}`, sessionId: `S${suffix}`, senderId: `u${suffix}`, projectAlias: "p", prompt: "legacy",
        mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: "shared-thread", codexTurnId: `turn-${suffix}`,
        model: null, reasoningEffort: null, configRevision: 1, policyDigest: "legacy", worktreePath: null,
        worktreeBaseCommit: null, resultText: "done", errorText: null, deliveryStatus: "DELIVERED",
        createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
      });
    }
    dropV19Fixture(db);
    db.db.exec(`
      DROP TRIGGER IF EXISTS trg_sessions_valid_thread_binding_insert;
      DROP TRIGGER IF EXISTS trg_sessions_valid_thread_binding_update;
      DROP TRIGGER IF EXISTS trg_tasks_valid_thread_binding_insert;
      DROP TRIGGER IF EXISTS trg_tasks_valid_thread_binding_update;
      DROP TABLE workspace_cleanup_confirmations;
      DROP TABLE session_attachment_selections;
      DROP TABLE task_attachment_refs;
      DROP TABLE session_workspaces;
      DROP TABLE session_thread_bindings;
      ALTER TABLE sessions DROP COLUMN active_thread_binding_id;
      ALTER TABLE sessions DROP COLUMN active_workspace_id;
      ALTER TABLE sessions DROP COLUMN pending_workspace_note;
      ALTER TABLE tasks DROP COLUMN thread_binding_id;
      ALTER TABLE tasks DROP COLUMN workspace_id;
      ALTER TABLE tasks DROP COLUMN execution_cwd;
      ALTER TABLE tasks DROP COLUMN runtime_policy_digest;
      ALTER TABLE tasks DROP COLUMN extension_runtime_digest;
      ALTER TABLE tasks DROP COLUMN thread_resolution;
      DELETE FROM schema_migrations WHERE version>=12;
    `);

    db.initialize();

    const bindings = db.db.prepare("SELECT id,session_id,codex_thread_id FROM session_thread_bindings ORDER BY session_id")
      .all().map((row) => ({ ...row }));
    assert.deepEqual(bindings, [{ id: "B-S1-1", session_id: "S1", codex_thread_id: "shared-thread" }]);
    assert.equal(db.getSession("S1")?.activeThreadBindingId, "B-S1-1");
    assert.equal(db.getSession("S2")?.activeThreadBindingId, null);
    assert.equal(db.getSession("S2")?.codexThreadId, null);
    assert.equal(db.getTask("T2")?.threadBindingId, null);
    assert.equal(db.getTask("T2")?.threadResolution, "NONE");
    assert.equal(db.db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type='migration.thread_binding_conflict'").get()?.count, 1);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V13 repairs existing dangling thread pointers and prevents new invalid references", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v13-thread-repair-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const timestamp = new Date().toISOString();
    db.createSession({
      id: "S-DANGLING", sessionKey: "dangling", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: "ghost-thread", selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
    });
    db.createTask({
      id: "T-DANGLING", sessionId: "S-DANGLING", senderId: "u", projectAlias: "p", prompt: "legacy",
      mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: "ghost-thread", codexTurnId: "ghost-turn",
      threadBindingId: null, threadResolution: "NONE", model: null, reasoningEffort: null, configRevision: 1,
      policyDigest: "legacy", worktreePath: null, worktreeBaseCommit: null, resultText: "done", errorText: null,
      deliveryStatus: "DELIVERED", createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
    });
    db.db.exec(`
      DROP TRIGGER trg_sessions_valid_thread_binding_insert;
      DROP TRIGGER trg_sessions_valid_thread_binding_update;
      DROP TRIGGER trg_tasks_valid_thread_binding_insert;
      DROP TRIGGER trg_tasks_valid_thread_binding_update;
      DELETE FROM schema_migrations WHERE version=13;
      UPDATE sessions SET active_thread_binding_id='B-GHOST' WHERE id='S-DANGLING';
      UPDATE tasks SET thread_binding_id='B-GHOST',thread_resolution='RESUMED' WHERE id='T-DANGLING';
    `);

    db.initialize();

    assert.equal(db.getSession("S-DANGLING")?.activeThreadBindingId, null);
    assert.equal(db.getSession("S-DANGLING")?.codexThreadId, null);
    assert.equal(db.getTask("T-DANGLING")?.threadBindingId, null);
    assert.equal(db.getTask("T-DANGLING")?.threadResolution, "NONE");
    assert.throws(() => db.db.exec("UPDATE sessions SET active_thread_binding_id='B-GHOST',codex_thread_id='ghost-thread' WHERE id='S-DANGLING'"), /invalid session thread binding/u);
    assert.throws(() => db.db.exec("UPDATE tasks SET thread_binding_id='B-GHOST' WHERE id='T-DANGLING'"), /invalid task thread binding/u);
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V7 action migration preserves old keys and claims and is safe to run twice", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-action-migration-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const schema = db.db.prepare("SELECT sql FROM sqlite_master WHERE name='card_actions'").get() as { sql: string };
    // Recreate the exact pre-V7 CHECK in this isolated fixture, not production.
    db.db.exec("DROP TABLE card_actions");
    db.db.exec(schema.sql.replace("'status','artifacts','cancel'", "'status','cancel'"));
    db.db.exec("DELETE FROM schema_migrations WHERE version=7");
    const now = new Date().toISOString();
    const instance: CardInstanceRecord = {
      id: "C-OLD", botId: "bot", senderId: "user", channelKey: "user", sessionId: null, taskId: null,
      kind: "task-control", status: "ACTIVE", expectedSessionUpdatedAt: null, createdAt: now, updatedAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const record: CardActionRecord = {
      id: "A-OLD", cardInstanceId: instance.id, actionKey: "K_OLD", senderId: "user", taskId: null, kind: "status",
      targetId: null, status: "PENDING", createdAt: now, expiresAt: instance.expiresAt, resolvedAt: null, lastError: null,
    };
    const history: CardActionRecord = { ...record, id: "A-HISTORY", actionKey: "K_HISTORY", status: "FAILED", resolvedAt: now, lastError: "fixture failure" };
    db.createCardInstance(instance, [record, history]);
    db.initialize();
    db.initialize();
    assert.deepEqual(db.getCardAction(instance.id, record.actionKey), record);
    assert.deepEqual(db.getCardAction(instance.id, history.actionKey), history);
    assert.equal(db.claimCardAction(instance.id, record.actionKey, "intruder", "bot", "user").ok, false);
    assert.equal(db.claimCardAction(instance.id, record.actionKey, "user", "bot", "user").ok, true);
    assert.equal(db.claimCardAction(instance.id, record.actionKey, "user", "bot", "user").ok, false);
    db.createCardInstance({ ...instance, id: "C-NEW" }, [{ ...record, id: "A-NEW", cardInstanceId: "C-NEW", actionKey: "K_NEW", kind: "artifacts" }]);
    assert.equal(db.getCardAction("C-NEW", "K_NEW")?.kind, "artifacts");
    assert.throws(() => db.db.exec("UPDATE card_actions SET kind='arbitrary-shell' WHERE id='A-NEW'"), /CHECK/u);
    assert.throws(() => db.db.exec("UPDATE card_actions SET card_instance_id='C-MISSING' WHERE id='A-NEW'"), /FOREIGN KEY/u);
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=7").get()?.n, 1);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V13 upgrades deployed cleanup confirmations without losing pending records", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v13-cleanup-kind-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const timestamp = new Date().toISOString();
    db.createSession({
      id: "S-V12-CLEANUP", sessionKey: "cleanup", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
    });
    db.db.exec(`
      DROP TABLE workspace_cleanup_confirmations;
      CREATE TABLE workspace_cleanup_confirmations (
        token_hash TEXT PRIMARY KEY,
        sender_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        workspace_ids TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','USED','EXPIRED')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      DELETE FROM schema_migrations WHERE version=13;
    `);
    db.db.prepare(`
      INSERT INTO workspace_cleanup_confirmations(
        token_hash,sender_id,session_id,workspace_ids,status,created_at,expires_at
      ) VALUES('legacy-token','u','S-V12-CLEANUP','[]','PENDING',?,?)
    `).run(timestamp, new Date(Date.now() + 120_000).toISOString());

    db.initialize();

    const columns = db.db.prepare("PRAGMA table_info(workspace_cleanup_confirmations)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "kind"));
    assert.deepEqual(
      db.db.prepare("SELECT token_hash,kind,status FROM workspace_cleanup_confirmations").all().map((row) => ({ ...row })),
      [{ token_hash: "legacy-token", kind: "SESSION", status: "PENDING" }],
    );
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const version of [7, 8]) {
  test(`populated V${version} upgrade preserves decisions, attachments and delivery history without replay`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), `bridge-v${version}-history-`));
    const db = new HistoricalDatabase(path.join(directory, "fixture.sqlite"));
    try {
      db.initialize();
      dropV19Fixture(db);
      // Downgrade empty fixture schemas only. No real state is opened.
      const schema = (name: string) => (db.db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name) as { sql: string }).sql;
      const parent = schema("card_instances").replace(",'attachment-management'", "");
      const child = schema("card_actions").replace(",'attachment-list','attachment-clear-preview','attachment-clear-confirm'", "");
      db.db.exec("DROP TABLE card_actions; DROP TABLE card_instances;");
      db.db.exec(parent); db.db.exec(child);
      db.db.exec("DROP TABLE attachment_clear_confirmations; DROP TABLE attachment_input_snapshots; DROP TABLE attachment_receipts;");
      if (version === 7) db.db.exec("DROP TABLE approval_applications; DROP TABLE delivery_attempts; ALTER TABLE outbox DROP COLUMN intent_id;");
      db.db.prepare("DELETE FROM schema_migrations WHERE version>?").run(version);
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      db.createSession({ id: "S-OLD", sessionKey: "old", installationId: "i", botId: "b", senderId: "u", channelKey: "u", projectAlias: "p", sessionAlias: "default",
        codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now });
      db.createTask({ id: "T-OLD", sessionId: "S-OLD", senderId: "u", projectAlias: "p", prompt: "offline fixture", mode: "analyze", status: "WAITING_APPROVAL", phase: "old",
        codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null, configRevision: 1, policyDigest: "fixture", worktreePath: null, worktreeBaseCommit: null,
        resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: now, updatedAt: now, startedAt: now, finishedAt: null });
      for (const status of ["PENDING", "APPROVED", "DENIED"] as const) {
        db.createApproval({ id: `A-${status}`, taskId: "T-OLD", senderId: "u", serverRequestId: status, requestType: "command", summary: "offline", summaryHash: sha256("offline"),
          tokenHash: "fixture-hash", status, createdAt: now, expiresAt, resolvedAt: status === "PENDING" ? null : now });
      }
      db.createAttachment({ id: "F-OLD", senderId: "u", sessionId: "S-OLD", taskId: null, originalName: "fixture.txt", safePath: path.join(directory, "fixture.txt"),
        sha256: "fixture", sizeBytes: 0, mimeType: "text/plain", kind: "text", status: "PENDING", createdAt: now, expiresAt });
      db.db.prepare(`INSERT INTO outbox(id,task_id,artifact_id,sender_id,kind,payload,status,attempts,next_attempt_at,last_error,created_at,updated_at)
        VALUES('O-OLD','T-OLD',NULL,'u','markdown','offline','PENDING',2,?,'retained',?,?)`).run(now, now, now);
      if (version === 8) {
        db.db.prepare("INSERT INTO approval_applications VALUES('A-APPROVED','APPLYING',?)").run(now);
        db.db.prepare(`INSERT INTO delivery_attempts(id,intent_id,task_id,channel_kind,outcome,started_at)
          VALUES('D-OLD','I-OLD','T-OLD','stream','SENDING',?)`).run(now);
        db.db.exec("UPDATE outbox SET intent_id='I-OLD',status='SENDING'");
      }
      const tables = ["sessions", "tasks", "approvals", "attachments", ...(version === 8 ? ["approval_applications", "delivery_attempts"] : [])];
      const before = tables.map((name) => db.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
      const outboxBefore = db.db.prepare("SELECT * FROM outbox").get();
      db.initialize(); db.initialize();
      assert.deepEqual(tables.map((name) => db.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()), before);
      assert.deepEqual({ ...db.db.prepare("SELECT * FROM outbox").get() }, { ...outboxBefore, ...(version === 7 ? { intent_id: null } : {}) });
      assert.equal(db.approvalApplication("A-APPROVED"), version === 7 ? null : "APPLYING");
      for (const name of ["attachment_receipts", "attachment_input_snapshots", "attachment_clear_confirmations", ...(version === 7 ? ["approval_applications", "delivery_attempts"] : [])]) {
        assert.equal(db.db.prepare(`SELECT count(*) AS n FROM ${name}`).get()?.n, 0);
      }
      assert.deepEqual(db.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => row.version), [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21]);
      assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test("V10 rebuild preserves both V9 card tables, ordering, FK history and constraints even with an existing marker", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v10-migration-"));
  const db = new HistoricalDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const schema = (name: string) => (db.db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name) as { sql: string }).sql;
    const parent = schema("card_instances").replace(",'attachment-management'", "");
    const child = schema("card_actions").replace(",'attachment-list','attachment-clear-preview','attachment-clear-confirm'", "");
    // Isolated empty fixture only: model exact V9 CHECKs, retaining the V10
    // marker to prove actual schemas (not only version metadata) are checked.
    db.db.exec("DROP TABLE card_actions; DROP TABLE card_instances;");
    db.db.exec(parent); db.db.exec(child);
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const session: SessionRecord = { id: "S-V9", sessionKey: "v9", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null,
      selectedReasoningEffort: null, createdAt: now, updatedAt: now };
    db.createSession(session);
    const task: TaskRecord = { id: "T-V9", sessionId: session.id, senderId: "u", projectAlias: "p", prompt: "fixture", mode: "analyze", status: "QUEUED", phase: "fixture",
      codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null, configRevision: 1, policyDigest: "fixture", worktreePath: null,
      worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: now, updatedAt: now, startedAt: null, finishedAt: null };
    db.createTask(task);
    const instance: CardInstanceRecord = { id: "C-V9", botId: "b", senderId: "u", channelKey: "u", sessionId: session.id, taskId: task.id,
      kind: "task-control", status: "ACTIVE", expectedSessionUpdatedAt: now, createdAt: now, updatedAt: now, expiresAt };
    const action: CardActionRecord = { id: "A-V9", cardInstanceId: instance.id, actionKey: "K_V9", senderId: "u", taskId: task.id,
      kind: "status", targetId: task.id, status: "PENDING", createdAt: now, expiresAt, resolvedAt: null, lastError: null };
    db.createCardInstance(instance, [action, { ...action, id: "A-HISTORY", actionKey: "K_HISTORY", kind: "artifacts", status: "FAILED", resolvedAt: now, lastError: "kept verbatim" }]);
    db.createCardInstance({ ...instance, id: "C-NULL", sessionId: null, taskId: null, status: "CONSUMED" }, [{ ...action, id: "A-NULL", cardInstanceId: "C-NULL", actionKey: "K_NULL", taskId: null, status: "SUCCEEDED", targetId: null }]);
    db.createAttachmentReceipt({ id: "F-V9", senderId: "u", sessionId: session.id, originalName: "fixture", status: "REJECTED", attachmentId: null, createdAt: now, expiresAt });
    db.createAttachmentClearConfirmation("token-hash", session, [], ["F-V9"], expiresAt);
    const before = ["card_instances", "card_actions", "attachment_clear_confirmations", "attachment_receipts"].map((table) => db.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    db.initialize(); db.initialize();
    const after = ["card_instances", "card_actions", "attachment_clear_confirmations", "attachment_receipts"].map((table) => db.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    assert.deepEqual(after, before);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=10").get()?.n, 1);
    const kinds = ["attachment-list", "attachment-clear-preview", "attachment-clear-confirm"] as const;
    db.createCardInstance({ ...instance, id: "C-ATTACH", taskId: null, kind: "attachment-management" }, kinds.map((kind, n) => ({ ...action, id: `A-ATTACH-${n}`, cardInstanceId: "C-ATTACH", actionKey: `K_ATTACH_${n}`, taskId: null, kind })));
    assert.deepEqual(db.pendingCardActions("C-ATTACH").map((item) => item.kind), kinds);
    assert.throws(() => db.db.exec("UPDATE card_instances SET kind='anything' WHERE id='C-ATTACH'"), /CHECK/u);
    assert.throws(() => db.db.exec("UPDATE card_actions SET kind='delete-anything' WHERE id='A-V9'"), /CHECK/u);
    assert.throws(() => db.db.exec("UPDATE card_instances SET session_id='missing' WHERE id='C-ATTACH'"), /FOREIGN KEY/u);
    assert.throws(() => db.db.exec("UPDATE card_instances SET task_id='missing' WHERE id='C-V9'"), /FOREIGN KEY/u);
    assert.throws(() => db.db.exec("UPDATE card_actions SET task_id='missing' WHERE id='A-V9'"), /FOREIGN KEY/u);
    assert.throws(() => db.db.exec("UPDATE card_actions SET card_instance_id='missing' WHERE id='A-V9'"), /FOREIGN KEY/u);
    assert.throws(() => db.db.exec("UPDATE card_actions SET action_key='K_V9' WHERE id='A-HISTORY'"), /UNIQUE/u);
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("V14 migration is additive, idempotent and preserves V13 task data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v14-migration-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const now = "2026-09-26T01:00:00.000Z";
    db.createSession({
      id: "S-V13", sessionKey: "v13", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
    });
    db.createTask({
      id: "T-V13", sessionId: "S-V13", senderId: "u", projectAlias: "p", prompt: "historical prompt",
      mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
      model: null, reasoningEffort: null, configRevision: 13, policyDigest: "v13-policy",
      worktreePath: null, worktreeBaseCommit: null, resultText: "historical result", errorText: null,
      deliveryStatus: "DELIVERED", createdAt: now, updatedAt: now, startedAt: now, finishedAt: now,
    });

    // Recreate the exact additive surface expected before V14 while retaining
    // representative historical rows. This fixture never touches user data.
    db.db.exec(`
      DROP INDEX idx_tasks_one_per_input_batch;
      DROP INDEX idx_inbound_messages_input_batch;
      ALTER TABLE tasks DROP COLUMN input_batch_id;
      ALTER TABLE inbound_messages DROP COLUMN input_batch_id;
      ALTER TABLE inbound_messages DROP COLUMN processed_at;
      DROP TABLE input_batch_items;
      DROP TABLE input_batches;
      DELETE FROM schema_migrations WHERE version=14;
    `);
    const before = db.db.prepare(`
      SELECT id,session_id,sender_id,project_alias,prompt,mode,status,phase,config_revision,policy_digest,
             result_text,delivery_status,created_at,updated_at
      FROM tasks WHERE id='T-V13'
    `).get();

    db.initialize();
    db.initialize();

    assert.deepEqual(db.db.prepare(`
      SELECT id,session_id,sender_id,project_alias,prompt,mode,status,phase,config_revision,policy_digest,
             result_text,delivery_status,created_at,updated_at
      FROM tasks WHERE id='T-V13'
    `).get(), before);
    assert.equal(db.getTask("T-V13")?.inputBatchId, null);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=14").get()?.n, 1);
    assert.deepEqual(
      (db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'input_batch%'").all() as Array<{ name: string }>)
        .map((row) => row.name).sort(),
      ["input_batch_items", "input_batches"],
    );
    const taskColumns = db.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const inboundColumns = db.db.prepare("PRAGMA table_info(inbound_messages)").all() as Array<{ name: string }>;
    assert.ok(taskColumns.some((column) => column.name === "input_batch_id"));
    assert.ok(inboundColumns.some((column) => column.name === "input_batch_id"));
    assert.ok(inboundColumns.some((column) => column.name === "processed_at"));
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V15 migration preserves attachment refs and adds Batch snapshot provenance", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v15-migration-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const now = "2026-09-26T01:30:00.000Z";
    const expiresAt = "2026-10-26T01:30:00.000Z";
    db.createSession({
      id: "S-V15", sessionKey: "v15", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
      projectAlias: "p", sessionAlias: "default", codexThreadId: null, selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
    });
    db.createTask({
      id: "T-V15", sessionId: "S-V15", senderId: "u", projectAlias: "p", prompt: "historical",
      mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
      model: null, reasoningEffort: null, configRevision: 14, policyDigest: "v14-policy",
      worktreePath: null, worktreeBaseCommit: null, resultText: "done", errorText: null,
      deliveryStatus: "DELIVERED", createdAt: now, updatedAt: now, startedAt: now, finishedAt: now,
    });
    for (const id of ["A-V15-OLD", "A-V15-NEW"]) {
      db.createAttachment({
        id, senderId: "u", sessionId: "S-V15", taskId: null, originalName: `${id}.txt`,
        safePath: `/tmp/${id}.txt`, sha256: `sha-${id}`, sizeBytes: 1, mimeType: "text/plain", kind: "text",
        status: "AVAILABLE", createdAt: now, expiresAt,
      });
    }
    db.db.prepare(`
      INSERT INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at)
      VALUES('T-V15','A-V15-OLD','LEGACY',1,?)
    `).run(now);

    // Recreate the deployed V14 shape while retaining a historical reference.
    db.db.exec(`
      DROP INDEX idx_attachment_snapshots_input_batch;
      ALTER TABLE attachment_input_snapshots DROP COLUMN input_batch_id;
      CREATE TABLE task_attachment_refs_v14 (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK(source IN ('NEW','EXPLICIT','CONTEXT_REOPEN','LEGACY')),
        injected INTEGER NOT NULL CHECK(injected IN (0,1)),
        referenced_at TEXT NOT NULL,
        PRIMARY KEY(task_id, attachment_id)
      ) STRICT;
      INSERT INTO task_attachment_refs_v14 SELECT * FROM task_attachment_refs;
      DROP TABLE task_attachment_refs;
      ALTER TABLE task_attachment_refs_v14 RENAME TO task_attachment_refs;
      CREATE INDEX idx_attachment_refs_attachment ON task_attachment_refs(attachment_id, referenced_at);
      DELETE FROM schema_migrations WHERE version=15;
    `);

    db.initialize();
    db.initialize();

    const historicalReference = db.db.prepare(`
      SELECT task_id,attachment_id,source,injected,referenced_at
      FROM task_attachment_refs WHERE attachment_id='A-V15-OLD'
    `).get() as Record<string, unknown>;
    assert.deepEqual({ ...historicalReference }, {
      task_id: "T-V15", attachment_id: "A-V15-OLD", source: "LEGACY", injected: 1, referenced_at: now,
    });
    const snapshotColumns = db.db.prepare("PRAGMA table_info(attachment_input_snapshots)").all() as Array<{ name: string }>;
    assert.ok(snapshotColumns.some((column) => column.name === "input_batch_id"));
    db.db.prepare(`
      INSERT INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at)
      VALUES('T-V15','A-V15-NEW','BATCH_RECEIPT',1,?)
    `).run(now);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=15").get()?.n, 1);
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("V16 adds an optional target without changing V15 rows and dual-writes new deliveries", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-v16-migration-"));
  const db = new BridgeDatabase(path.join(directory, "test.sqlite"));
  try {
    db.initialize();
    const now = "2026-09-28T00:00:00.000Z";
    db.createSession({
      id: "S-V16", sessionKey: "v16", installationId: "installation", botId: "bot",
      senderId: "user", channelKey: "user", projectAlias: "p", sessionAlias: "default",
      codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
      selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
    });
    db.createTask({
      id: "T-V16", sessionId: "S-V16", senderId: "user", projectAlias: "p",
      prompt: "historical", mode: "analyze", status: "SUCCEEDED", phase: "done",
      codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 1, policyDigest: "fixture", worktreePath: null, worktreeBaseCommit: null,
      resultText: "done", errorText: null, deliveryStatus: "PENDING", createdAt: now,
      updatedAt: now, startedAt: now, finishedAt: now,
    });
    // Recreate the deployed V15 Outbox shape with one pending historical row.
    db.db.exec("ALTER TABLE outbox DROP COLUMN channel_target_json; DELETE FROM schema_migrations WHERE version=16");
    db.db.prepare(`INSERT INTO outbox(id,task_id,artifact_id,sender_id,kind,payload,status,attempts,
      next_attempt_at,last_error,created_at,updated_at,intent_id)
      VALUES('O-OLD','T-V16',NULL,'user','markdown','old payload','PENDING',0,?,NULL,?,?,'I-OLD')`)
      .run(now, now, now);
    const oldColumns = "id,task_id,artifact_id,sender_id,kind,payload,status,attempts,next_attempt_at,last_error,created_at,updated_at,intent_id";
    const before = db.db.prepare(`SELECT ${oldColumns} FROM outbox WHERE id='O-OLD'`).get();
    const beforeHash = sha256(JSON.stringify(before));

    db.initialize();
    db.initialize();
    assert.equal(sha256(JSON.stringify(db.db.prepare(`SELECT ${oldColumns} FROM outbox WHERE id='O-OLD'`).get())), beforeHash);
    assert.equal(db.db.prepare("SELECT channel_target_json FROM outbox WHERE id='O-OLD'").get()?.channel_target_json, null);
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE version=16").get()?.n, 1);
    assert.ok((db.db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>)
      .some((column) => column.name === "channel_target_json"));

    db.enqueueOutbox({ id: "O-NEW", taskId: "T-V16", artifactId: null, senderId: "user",
      kind: "markdown", payload: "new payload", nextAttemptAt: now });
    const newRow = db.db.prepare("SELECT task_id,sender_id,channel_target_json FROM outbox WHERE id='O-NEW'").get() as {
      task_id: string; sender_id: string; channel_target_json: string;
    };
    assert.equal(newRow.task_id, "T-V16");
    assert.equal(newRow.sender_id, "user");
    assert.deepEqual(parseDurableTarget(newRow.channel_target_json).identity, {
      installationId: "installation", channelKind: "wecom", channelAccountId: "bot",
      conversation: { kind: "direct", id: "user" }, senderIdentityId: "user",
    });
    assert.throws(() => db.enqueueOutbox({ id: "O-NO-TASK", taskId: null, artifactId: null,
      senderId: "user", kind: "markdown", payload: "unsafe", nextAttemptAt: now }), /Task owner/);
    assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Input Batch Store atomically accepts, seals once, dispatches once and scrubs text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-store-"));
  const filePath = path.join(directory, "test.sqlite");
  const firstDb = new BridgeDatabase(filePath);
  const secondDb = new BridgeDatabase(filePath);
  try {
    firstDb.initialize();
    secondDb.initialize();
    const firstStore = new SqliteInputBatchStore(firstDb);
    const secondStore = new SqliteInputBatchStore(secondDb);
    const baseMs = Date.parse("2026-09-26T02:00:00.000Z");
    const at = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();
    const config: InputBatchConfigSnapshot = {
      quietWindowMs: 5_000,
      hardWindowMs: 20_000,
      mediaWaitMs: 30_000,
      maxItems: 20,
      configRevision: 14,
    };
    const scope: InputBatchScope = {
      installationId: "installation",
      channelAccountId: "bot",
      conversationScopeId: "conversation",
      senderIdentityId: "sender",
      projectAlias: "project",
      bridgeSessionId: "S-BATCH",
    };
    firstDb.createSession({
      id: scope.bridgeSessionId, sessionKey: "batch-session", installationId: scope.installationId,
      botId: scope.channelAccountId, senderId: scope.senderIdentityId, channelKey: scope.conversationScopeId,
      projectAlias: scope.projectAlias, sessionAlias: "default", codexThreadId: null, selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
      createdAt: at(0), updatedAt: at(0),
    });
    const command = (
      batchId: string,
      uniqueKey: string,
      itemId: string,
      textContent: string,
      acceptedAt: string,
    ): AcceptInboundCommand => ({
      batch: { id: batchId, scope, scopeKeyHash: "scope-hash", intentKind: "EXECUTION", mode: "analyze", configSnapshot: config },
      inbound: { uniqueKey, senderId: scope.senderIdentityId, messageId: uniqueKey, messageType: "text", receivedAt: acceptedAt },
      items: [{ id: itemId, partIndex: 0, kind: "TEXT", textContent, receivedAt: acceptedAt }],
      acceptedAt,
    });

    const first = firstStore.acceptInbound(command("B-1", "M-1", "I-1", "  first  ", at(0)));
    assert.equal(first.kind, "ACCEPTED");
    if (first.kind !== "ACCEPTED") throw new Error("fixture accept failed");
    assert.equal(first.created, true);
    assert.equal(first.aggregate.batch.revision, 1);
    assert.equal(first.aggregate.items[0]?.ordinal, 1);

    const second = firstStore.acceptInbound(command("B-UNUSED", "M-2", "I-2", "second", at(4_000)));
    assert.equal(second.kind, "ACCEPTED");
    if (second.kind !== "ACCEPTED") throw new Error("fixture append failed");
    assert.equal(second.created, false);
    assert.equal(second.aggregate.batch.id, "B-1");
    assert.equal(second.aggregate.batch.revision, 2);
    assert.deepEqual(second.aggregate.items.map((item) => item.ordinal), [1, 2]);
    assert.equal(firstStore.acceptInbound(command("B-RETRY", "M-2", "I-RETRY", "ignored", at(4_000))).kind, "DUPLICATE");
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM input_batch_items").get()?.n, 2);

    const sealCommand = {
      batchId: "B-1",
      expectedRevision: 2,
      reason: "MANUAL_SEND" as const,
      targetStatus: "SEALED" as const,
      promptText: "first\n\nsecond",
      mode: "analyze" as const,
      mediaDeadlineAt: null,
      sealedAt: at(4_500),
    };
    const sealed = firstStore.trySeal(sealCommand);
    assert.equal(sealed.kind, "SEALED");
    assert.equal(secondStore.trySeal(sealCommand).kind, "CONFLICT");
    if (sealed.kind !== "SEALED") throw new Error("fixture seal failed");
    assert.equal(sealed.aggregate.batch.revision, 3);

    const task: TaskRecord = {
      id: "T-BATCH", sessionId: scope.bridgeSessionId, senderId: scope.senderIdentityId,
      projectAlias: scope.projectAlias, prompt: sealCommand.promptText, mode: "analyze", status: "QUEUED",
      phase: "queued", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: config.configRevision, policyDigest: "batch-policy", worktreePath: null, worktreeBaseCommit: null,
      resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: at(5_000), updatedAt: at(5_000),
      startedAt: null, finishedAt: null,
    };
    const admission = {
      maxQueuedTasks: 5,
      maxAttachmentsPerTask: 5,
      maxTotalAttachmentBytes: 2_000_000,
      maxRetainedWorktrees: 10,
    };
    firstDb.createTask({ ...task, id: "T-COLLISION", prompt: "unrelated historical task" });
    assert.throws(
      () => firstStore.dispatch({
        batchId: "B-1", expectedRevision: 3, task: { ...task, id: "T-COLLISION" }, dispatchedAt: at(4_750), admission,
      }),
      /UNIQUE/u,
    );
    const afterFailedDispatch = firstStore.getById("B-1");
    assert.equal(afterFailedDispatch?.batch.status, "SEALED");
    assert.equal(afterFailedDispatch?.batch.promptText, sealCommand.promptText);
    assert.deepEqual(afterFailedDispatch?.items.map((item) => item.textContent), ["  first  ", "second"]);
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM tasks WHERE input_batch_id='B-1'").get()?.n, 0);

    const queueRejected = firstStore.dispatch({
      batchId: "B-1",
      expectedRevision: 3,
      task: { ...task, id: "T-QUEUE-REJECTED" },
      dispatchedAt: at(4_900),
      admission: { ...admission, maxQueuedTasks: 1 },
    });
    assert.equal(queueRejected.kind, "REJECTED");
    if (queueRejected.kind !== "REJECTED") throw new Error("fixture queue rejection failed");
    assert.equal(queueRejected.reason, "QUEUE_CAPACITY");
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM attachment_input_snapshots WHERE input_batch_id='B-1'").get()?.n, 0);
    assert.equal(firstStore.getById("B-1")?.batch.status, "SEALED");

    const dispatched = firstStore.dispatch({ batchId: "B-1", expectedRevision: 3, task, dispatchedAt: at(5_000), admission });
    assert.equal(dispatched.kind, "DISPATCHED");
    if (dispatched.kind !== "DISPATCHED") throw new Error("fixture dispatch failed");
    assert.equal(dispatched.task.inputBatchId, "B-1");
    assert.equal(dispatched.aggregate.batch.status, "DISPATCHED");
    assert.equal(dispatched.aggregate.batch.promptText, null);
    assert.deepEqual(dispatched.aggregate.items.map((item) => item.textContent), [null, null]);

    const replay = secondStore.dispatch({ batchId: "B-1", expectedRevision: 3, task: { ...task, id: "T-REPLAY" }, dispatchedAt: at(6_000), admission });
    assert.equal(replay.kind, "EXISTING");
    if (replay.kind !== "EXISTING") throw new Error("fixture replay failed");
    assert.equal(replay.task.id, task.id);
    assert.throws(() => secondDb.createTask({ ...task, id: "T-DUPLICATE", inputBatchId: "B-1" }), /UNIQUE/u);
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM tasks WHERE input_batch_id='B-1'").get()?.n, 1);

    const cancellable = firstStore.acceptInbound(command("B-CANCEL", "M-3", "I-3", "private draft", at(7_000)));
    assert.equal(cancellable.kind, "ACCEPTED");
    if (cancellable.kind !== "ACCEPTED") throw new Error("fixture cancel batch accept failed");
    const cancelled = firstStore.finalize({
      batchId: "B-CANCEL", expectedRevision: 1, targetStatus: "CANCELLED", terminalReason: null, terminalAt: at(7_500),
    });
    assert.equal(cancelled.kind, "FINALIZED");
    if (cancelled.kind !== "FINALIZED") throw new Error("fixture cancel batch finalize failed");
    assert.equal(cancelled.aggregate.batch.promptText, null);
    assert.equal(cancelled.aggregate.items[0]?.textContent, null);
    assert.equal(firstStore.finalize({
      batchId: "B-CANCEL", expectedRevision: 1, targetStatus: "CANCELLED", terminalReason: null, terminalAt: at(8_000),
    }).kind, "CONFLICT");

    const receipt = {
      id: "R-BATCH", senderId: scope.senderIdentityId, sessionId: scope.bridgeSessionId,
      originalName: "image.png", status: "RECEIVING" as const, attachmentId: null,
      createdAt: at(9_000), expiresAt: at(69_000),
    };
    const attachmentOnly: AcceptInboundCommand = {
      batch: {
        id: "B-ATTACHMENT", scope, scopeKeyHash: "scope-hash", intentKind: "ATTACHMENT_ONLY", mode: null,
        configSnapshot: config,
      },
      inbound: {
        uniqueKey: "M-4", senderId: scope.senderIdentityId, messageId: "M-4", messageType: "image", receivedAt: at(9_000),
      },
      items: [{ id: "I-4", partIndex: 0, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: at(9_000) }],
      receipts: [receipt],
      acceptedAt: at(9_000),
    };
    assert.equal(firstStore.acceptInbound(attachmentOnly).kind, "ACCEPTED");
    assert.equal(firstDb.getAttachmentReceipt(receipt.id)?.status, "RECEIVING");
    assert.throws(() => firstStore.acceptInbound({
      ...attachmentOnly,
      inbound: { ...attachmentOnly.inbound, uniqueKey: "M-5", messageId: "M-5", receivedAt: at(10_000) },
      items: [{ id: "I-5", partIndex: 0, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: at(10_000) }],
      acceptedAt: at(10_000),
    }), /UNIQUE/u);
    assert.equal(firstStore.getById("B-ATTACHMENT")?.batch.revision, 1);
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM inbound_messages WHERE unique_key='M-5'").get()?.n, 0);
    assert.equal(firstDb.db.prepare("SELECT count(*) AS n FROM input_batch_items WHERE batch_id='B-ATTACHMENT'").get()?.n, 1);
    assert.deepEqual(firstDb.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    secondDb.close();
    firstDb.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("service storage excludes old project, approval and card operations while retaining historical receipts", () => {
  const db = new BridgeDatabase(":memory:");
  try {
    db.initialize();
    for (const method of ["createApproval", "resolveApproval", "createCardInstance", "claimCardAction", "recordMessageCapability",
      "setSessionThread", "setSessionModelSelection", "setSessionReasoningEffort", "bindTaskWorkspace", "claimWorkspaceCleanup", "createPreflightRetry"]) assert.ok(!(method in db), method);
    assert.deepEqual(db.runtimeSummary(), { totalTasks: 0, queuedTasks: 0, activeTasks: 0, pendingOutbox: 0 });
    assert.equal(db.getApproval("absent"), null);
    assert.deepEqual(db.pendingCardActions("absent"), []);
    assert.deepEqual(db.listSessionWorkspaces("absent"), []);
  } finally { db.close(); }
});
