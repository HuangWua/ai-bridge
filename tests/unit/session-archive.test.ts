import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionArchiveService } from "../legacy/context/session-archive-service.js";
import { ThreadBindingService } from "../../src/context/thread-binding-service.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundEnvelope, SessionThreadBinding, TaskRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { SqliteInputBatchStore } from "../../src/input-batches/store.js";
import { inputBatchScopeKeyHash } from "../../src/input-batches/scope.js";
import { captureLogger, FakeCodex } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-session-archive-"));
  const root = path.join(directory, "project");
  await mkdir(root);
  const config = testConfig(root, path.join(directory, "state"));
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const codex = new FakeCodex();
  const archive = new SessionArchiveService(config, database, projects, codex, captureLogger().logger);
  const envelope: InboundEnvelope = {
    installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "channel-1",
    messageId: "m-1", requestId: "r-1", chatType: "single", text: "", attachments: [], rawReplyContext: {},
  };
  const session = sessions.current(envelope);
  return { directory, config, database, projects, sessions, codex, archive, envelope, session };
}

function task(sessionId: string): TaskRecord {
  const now = new Date().toISOString();
  return {
    id: "T-ARCHIVE", sessionId, senderId: "user-1", projectAlias: "test", prompt: "fixture",
    mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test", worktreePath: null,
    worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "DELIVERED",
    createdAt: now, updatedAt: now, startedAt: now, finishedAt: now,
  };
}

test("archive preview binds exact scope and one-use digest; completion preserves history and creates a scoped fallback", async () => {
  const env = await fixture();
  try {
    const otherScope = { ...env.envelope, botId: "other-bot" };
    assert.throws(() => env.archive.preview(otherScope, env.session.id), /不属于/u);
    const first = env.archive.preview(env.envelope, env.session.id);
    assert.ok(first.token);
    env.database.createTask(task(env.session.id));
    await assert.rejects(env.archive.confirm(env.envelope, env.session.id, first.token), /预览后发生变化/u);
    const preview = env.archive.preview(env.envelope, env.session.id);
    assert.ok(preview.token);
    const result = await env.archive.confirm(env.envelope, env.session.id, preview.token);
    assert.equal(result.state, "ARCHIVED");
    assert.equal(env.database.getSession(env.session.id)?.lifecycleState, "ARCHIVED");
    assert.equal(env.database.getTask("T-ARCHIVE")?.status, "SUCCEEDED");
    assert.equal(env.sessions.current(env.envelope).lifecycleState, "ACTIVE");
    assert.notEqual(env.sessions.current(env.envelope).id, env.session.id);
    assert.throws(() => env.sessions.resume(env.envelope, env.session.id), /不能恢复/u);
    const repeated = await env.archive.confirm(env.envelope, env.session.id, preview.token);
    assert.equal(repeated.state, "ARCHIVED");
    assert.equal(env.database.listScopedSessions({
      installationId: env.config.installationId, botId: "bot", senderId: "user-1", channelKey: "channel-1",
    }).length, 2);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an active external writer leaves ARCHIVING fenced; recovery releases only after the provider is idle", async () => {
  const env = await fixture();
  try {
    const now = new Date().toISOString();
    const binding: SessionThreadBinding = {
      id: "B-ARCHIVE", sessionId: env.session.id, generation: 1, codexThreadId: "thread-archive",
      state: "CURRENT", subscriptionState: "LOADED", createdByTaskId: null, runtimeDigest: "test",
      initialCwd: env.config.projects.test!.root, lastCwd: env.config.projects.test!.root,
      supersedeReason: null, createdAt: now, lastUsedAt: now, releasedAt: null, endedAt: null,
    };
    env.database.createThreadBinding(binding, "test");
    env.codex.threadStatuses.set(binding.codexThreadId, "active");
    const preview = env.archive.preview(env.envelope, env.session.id);
    const pending = await env.archive.confirm(env.envelope, env.session.id, preview.token!);
    assert.equal(pending.state, "ARCHIVING");
    assert.equal(pending.errorKind, "THREAD_ACTIVE");
    assert.throws(() => env.sessions.current(env.envelope), /正在归档/u);
    assert.throws(() => env.database.createTask(task(env.session.id)), /正在归档/u);
    assert.equal(env.database.reconcileThreadSubscriptionsAfterRestart(), 0);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.subscriptionState, "LOADED");
    env.codex.threadStatuses.set(binding.codexThreadId, "idle");
    const recovered = await env.archive.recoverPending();
    assert.deepEqual(recovered, { examined: 1, archived: 1, pending: 0 });
    assert.deepEqual(env.codex.releasedThreads, [binding.codexThreadId]);
    assert.deepEqual(env.codex.archivedThreads, []);
    assert.equal(env.database.getThreadBinding(binding.id)?.state, "ARCHIVED");
    assert.equal(env.database.getSession(env.session.id)?.activeThreadBindingId, null);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("archive refuses pending work and V18 SQL triggers stop an old writer after completion", async () => {
  const env = await fixture();
  try {
    const pending = { ...task(env.session.id), status: "WAITING_APPROVAL" as const };
    env.database.createTask(pending);
    assert.deepEqual(env.archive.preview(env.envelope, env.session.id).blockers, ["任务尚未静止"]);
    env.database.updateTask(pending.id, { status: "SUCCEEDED" });
    const preview = env.archive.preview(env.envelope, env.session.id);
    await env.archive.confirm(env.envelope, env.session.id, preview.token!);
    assert.throws(() => env.database.db.prepare("UPDATE tasks SET status='QUEUED' WHERE id=?").run(pending.id), /SESSION_NOT_ACTIVE/u);
    assert.throws(() => env.database.db.prepare("UPDATE tasks SET status='NEEDS_RECONCILIATION' WHERE id=?").run(pending.id), /SESSION_NOT_ACTIVE/u);
    assert.throws(() => env.database.db.prepare(`INSERT INTO attachment_receipts(
      id,sender_id,session_id,original_name,status,attachment_id,created_at,expires_at)
      VALUES('F-OLD','user-1',?,'old.txt','RECEIVING',NULL,'2026-01-01','2027-01-01')`).run(env.session.id), /SESSION_NOT_ACTIVE/u);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("archive token expiry and scope mismatch cannot consume the confirmation", async () => {
  const env = await fixture();
  try {
    const preview = env.archive.preview(env.envelope, env.session.id);
    await assert.rejects(env.archive.confirm({ ...env.envelope, channelKey: "other-channel" }, env.session.id, preview.token!), /不属于/u);
    env.database.db.prepare("UPDATE session_archive_confirmations SET expires_at='2000-01-01T00:00:00.000Z' WHERE session_id=?")
      .run(env.session.id);
    await assert.rejects(env.archive.confirm(env.envelope, env.session.id, preview.token!), /已过期/u);
    assert.equal(env.database.getSession(env.session.id)?.lifecycleState, "ACTIVE");
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an unknown unsubscribe result and completion SQL fault keep the fence until recovery", async () => {
  const env = await fixture();
  try {
    const now = new Date().toISOString();
    const binding: SessionThreadBinding = {
      id: "B-FAULT", sessionId: env.session.id, generation: 1, codexThreadId: "thread-fault",
      state: "CURRENT", subscriptionState: "LOADED", createdByTaskId: null, runtimeDigest: "test",
      initialCwd: env.config.projects.test!.root, lastCwd: env.config.projects.test!.root,
      supersedeReason: null, createdAt: now, lastUsedAt: now, releasedAt: null, endedAt: null,
    };
    env.database.createThreadBinding(binding, "test");
    env.codex.threadStatuses.set(binding.codexThreadId, "idle");
    const originalRelease = env.codex.releaseThread.bind(env.codex);
    env.codex.releaseThread = async (threadId) => {
      await originalRelease(threadId);
      throw new Error("simulated lost unsubscribe acknowledgement");
    };
    const preview = env.archive.preview(env.envelope, env.session.id);
    const pending = await env.archive.confirm(env.envelope, env.session.id, preview.token!);
    assert.equal(pending.errorKind, "THREAD_RELEASE_UNCONFIRMED");
    assert.equal(env.database.getThreadBinding(binding.id)?.subscriptionState, "LOADED");
    assert.equal(env.database.getSession(env.session.id)?.lifecycleState, "ARCHIVING");

    env.database.db.exec(`CREATE TRIGGER fail_archive_finish BEFORE UPDATE OF lifecycle_state ON sessions
      WHEN NEW.lifecycle_state='ARCHIVED' BEGIN SELECT RAISE(ABORT,'simulated finish fault'); END`);
    const fault = await env.archive.recoverPending();
    assert.deepEqual(fault, { examined: 1, archived: 0, pending: 1 });
    assert.equal(env.database.getThreadBinding(binding.id)?.subscriptionState, "RELEASED");
    assert.equal(env.database.getThreadBinding(binding.id)?.state, "CURRENT");
    assert.equal(env.database.getSession(env.session.id)?.lifecycleState, "ARCHIVING");
    env.database.db.exec("DROP TRIGGER fail_archive_finish");
    const recovered = await env.archive.recoverPending();
    assert.deepEqual(recovered, { examined: 1, archived: 1, pending: 0 });
    assert.equal(env.database.getThreadBinding(binding.id)?.state, "ARCHIVED");
    assert.equal(env.codex.releasedThreads.length, 1, "unknown ACK must not cause a second unsubscribe after notLoaded");
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("local abort requires the matching operation and restores ACTIVE without rewriting the Thread history", async () => {
  const env = await fixture();
  try {
    const now = new Date().toISOString();
    env.database.createThreadBinding({
      id: "B-ABORT", sessionId: env.session.id, generation: 1, codexThreadId: "thread-abort",
      state: "CURRENT", subscriptionState: "LOADED", createdByTaskId: null, runtimeDigest: "test",
      initialCwd: env.config.projects.test!.root, lastCwd: env.config.projects.test!.root,
      supersedeReason: null, createdAt: now, lastUsedAt: now, releasedAt: null, endedAt: null,
    }, "test");
    env.codex.threadStatuses.set("thread-abort", "systemError");
    const preview = env.archive.preview(env.envelope, env.session.id);
    const pending = await env.archive.confirm(env.envelope, env.session.id, preview.token!);
    assert.equal(pending.state, "ARCHIVING");
    assert.throws(() => env.archive.repository.abort(env.session.id, "AR-wrong"), /不匹配/u);
    const restored = env.archive.repository.abort(env.session.id, pending.operationId);
    assert.equal(restored.lifecycleState, "ACTIVE");
    assert.equal(env.sessions.current(env.envelope).id, env.session.id);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.subscriptionState, "LOADED");
    assert.equal(env.database.currentThreadBinding(env.session.id)?.state, "CURRENT");
    await assert.rejects(env.archive.confirm(env.envelope, env.session.id, preview.token!), /已使用/u);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("open batches, receiving media, and retryable delivery block archive at their durable owners", async () => {
  const env = await fixture();
  try {
    env.database.createTask({ ...task(env.session.id), id: "T-RECONCILE", status: "NEEDS_RECONCILIATION" });
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /任务尚未静止/u);
    env.database.updateTask("T-RECONCILE", { status: "FAILED" });
    const waitingSnapshot = env.database.captureAttachmentInput("user-1", env.session.id);
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /附件输入快照/u);
    env.database.abortAttachmentInput(waitingSnapshot.id);

    const store = new SqliteInputBatchStore(env.database);
    const scope = {
      installationId: env.config.installationId, channelAccountId: "bot",
      senderIdentityId: "user-1", conversationScopeId: "channel-1",
      projectAlias: "test", bridgeSessionId: env.session.id,
    };
    const acceptedAt = new Date().toISOString();
    const command = {
      batch: {
        id: "IB-ARCHIVE", scope, scopeKeyHash: inputBatchScopeKeyHash(scope),
        intentKind: "EXECUTION" as const, mode: "analyze" as const,
        configSnapshot: { quietWindowMs: 5_000, hardWindowMs: 20_000, mediaWaitMs: 30_000, maxItems: 20, configRevision: 1 },
      },
      inbound: { uniqueKey: "M-ARCHIVE", senderId: "user-1", messageId: "M-ARCHIVE", messageType: "text", receivedAt: acceptedAt },
      items: [{ id: "IBI-ARCHIVE", partIndex: 0, kind: "TEXT" as const, textContent: "fixture", receivedAt: acceptedAt }],
      acceptedAt,
    };
    assert.equal(store.acceptInbound(command).kind, "ACCEPTED");
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /输入批次/u);
    env.database.db.prepare("UPDATE input_batches SET status='INTERRUPTED' WHERE id='IB-ARCHIVE'").run();

    env.database.createAttachmentReceipt({
      id: "F-RECEIVING", senderId: "user-1", sessionId: env.session.id, originalName: "fixture.txt",
      status: "RECEIVING", attachmentId: null, createdAt: acceptedAt, expiresAt: "2099-01-01T00:00:00.000Z",
    });
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /附件仍在接收/u);
    env.database.transitionAttachmentReceipt("F-RECEIVING", "REJECTED");

    env.database.createTask(task(env.session.id));
    env.database.db.prepare(`INSERT INTO outbox(id,task_id,sender_id,kind,payload,status,attempts,
      next_attempt_at,created_at,updated_at) VALUES('O-ARCHIVE','T-ARCHIVE','user-1','markdown','fixture',
      'PENDING',0,?,?,?)`).run(acceptedAt, acceptedAt, acceptedAt);
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /消息发送/u);
    env.database.db.prepare("UPDATE outbox SET status='DELIVERED' WHERE id='O-ARCHIVE'").run();

    env.database.db.prepare(`INSERT INTO delivery_attempts(id,intent_id,task_id,channel_kind,outcome,started_at)
      VALUES('D-ARCHIVE','archive-attempt','T-ARCHIVE','reply-final','UNCERTAIN',?)`).run(acceptedAt);
    assert.match(env.archive.preview(env.envelope, env.session.id).blockers.join("、"), /发送尝试/u);
    env.database.db.prepare("UPDATE delivery_attempts SET outcome='NOT_SENT' WHERE id='D-ARCHIVE'").run();

    const preview = env.archive.preview(env.envelope, env.session.id);
    assert.ok(preview.token);
    assert.equal((await env.archive.confirm(env.envelope, env.session.id, preview.token)).state, "ARCHIVED");
    assert.throws(() => store.acceptInbound({ ...command, batch: { ...command.batch, id: "IB-OLD" },
      inbound: { ...command.inbound, uniqueKey: "M-OLD", messageId: "M-OLD" } }), /正在归档或已归档/u);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("archiving the selected Session chooses the newest ACTIVE peer without changing another channel", async () => {
  const env = await fixture();
  try {
    const older = env.session;
    const selected = env.sessions.newSession(env.envelope);
    const otherChannel = { ...env.envelope, channelKey: "channel-2" };
    const other = env.sessions.current(otherChannel);
    const preview = env.archive.preview(env.envelope, selected.id);
    const result = await env.archive.confirm(env.envelope, selected.id, preview.token!);
    assert.equal(result.state, "ARCHIVED");
    assert.equal(env.sessions.current(env.envelope).id, older.id);
    assert.equal(env.sessions.current(otherChannel).id, other.id);
    assert.equal(env.database.getSession(selected.id)?.lifecycleState, "ARCHIVED");
    assert.equal(env.database.listScopedSessions({
      installationId: env.config.installationId, botId: "bot", senderId: "user-1", channelKey: "channel-1",
    }).length, 2, "an existing ACTIVE peer avoids a duplicate fallback Session");
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("V18 migration rolls back all columns and marker on a mid-migration SQL fault", async () => {
  const env = await fixture();
  try {
    const triggers = env.database.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'v18_%'")
      .all() as Array<{ name: string }>;
    for (const trigger of triggers) env.database.db.exec(`DROP TRIGGER ${trigger.name}`);
    env.database.db.exec("DROP TRIGGER v21_question_fence; DELETE FROM schema_migrations WHERE version=21");
    env.database.db.exec("DROP INDEX idx_archive_confirmations_session; DROP TABLE session_archive_confirmations; DROP INDEX idx_sessions_archive_state");
    for (const column of ["archive_error_kind", "archive_operation_id", "archived_at", "archive_requested_at", "lifecycle_state"]) {
      env.database.db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    }
    env.database.db.exec(`DELETE FROM schema_migrations WHERE version=18;
      CREATE VIEW session_archive_confirmations AS SELECT 'collision' AS token_hash`);
    assert.throws(() => env.database.initialize(), /view|already exists/u);
    const columns = env.database.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === "lifecycle_state"), false);
    assert.equal(env.database.db.prepare("SELECT 1 FROM schema_migrations WHERE version=18").get(), undefined);
    env.database.db.exec("DROP VIEW session_archive_confirmations");
    env.database.initialize();
    env.database.initialize();
    assert.equal(env.database.getSession(env.session.id)?.lifecycleState, "ACTIVE");
    assert.equal(env.database.db.prepare("SELECT count(*) n FROM schema_migrations WHERE version=18").get()?.n, 1);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("restart's local RELEASED hint never bypasses an active external writer on resume", async () => {
  const env = await fixture();
  try {
    const now = new Date().toISOString();
    env.database.createTask(task(env.session.id));
    env.database.createThreadBinding({
      id: "B-ACTIVE-RESTART", sessionId: env.session.id, generation: 1,
      codexThreadId: "thread-active-restart", state: "CURRENT", subscriptionState: "LOADED",
      createdByTaskId: "T-ARCHIVE", runtimeDigest: "test", initialCwd: env.config.projects.test!.root,
      lastCwd: env.config.projects.test!.root, supersedeReason: null,
      createdAt: now, lastUsedAt: now, releasedAt: null, endedAt: null,
    }, "test");
    env.codex.threadStatuses.set("thread-active-restart", "active");
    assert.equal(env.database.reconcileThreadSubscriptionsAfterRestart(), 1);
    const bindings = new ThreadBindingService(env.database, env.codex, captureLogger().logger);
    let started = false;
    await assert.rejects(bindings.acquire(
      env.database.getTask("T-ARCHIVE")!, env.database.getSession(env.session.id)!, env.config.projects.test!.root,
      "test", { start: async () => { started = true; return "new-thread"; }, resume: async () => "thread-active-restart" },
    ), /活动执行者/u);
    assert.equal(started, false);
    assert.equal(env.database.listThreadBindings(env.session.id).length, 1);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});
