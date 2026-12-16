import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BridgeDatabase } from "../../src/storage/database.js";
import type { SessionThreadBinding } from "../../src/domain/types.js";
import type { AgentCapabilities } from "../../src/agents/types.js";

const at = "2026-09-28T00:00:00.000Z";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-v19-"));
  const database = new BridgeDatabase(path.join(directory, "fixture.sqlite"));
  database.initialize();
  database.createSession({
    id: "S-T4", sessionKey: "topic-4", installationId: "fixture", botId: "fixture", senderId: "fixture",
    channelKey: "fixture", projectAlias: "fixture", sessionAlias: "default", codexThreadId: null,
    selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
    createdAt: at, updatedAt: at,
  });
  database.createTask({
    id: "T-T4", sessionId: "S-T4", senderId: "fixture", projectAlias: "fixture", prompt: "offline fixture",
    mode: "analyze", status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "fixture", worktreePath: null,
    worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED",
    createdAt: at, updatedAt: at, startedAt: null, finishedAt: null,
  });
  return { database, directory };
}

function binding(id: string, generation: number, conversationId: string): SessionThreadBinding {
  return {
    id, sessionId: "S-T4", generation, codexThreadId: conversationId, state: "CURRENT",
    subscriptionState: "LOADED", createdByTaskId: "T-T4", runtimeDigest: `digest-${generation}`,
    initialCwd: "/fixture", lastCwd: "/fixture", supersedeReason: null, createdAt: at, lastUsedAt: at,
    releasedAt: null, endedAt: null,
  };
}

const capabilities: AgentCapabilities = {
  schemaVersion: 1, kind: "codex", adapterVersion: "fixture-adapter", protocolVersion: "fixture-protocol", source: "test-fixture",
  features: { conversation: "supported", approvals: "supported" },
};

function downgradeEmptyV19(database: BridgeDatabase): void {
  database.db.exec(`
    DROP TABLE member_turn_usage;
    DELETE FROM schema_migrations WHERE version>=20;
    DROP TRIGGER v19_binding_mirror_insert;
    DROP TRIGGER v19_binding_mirror_update;
    DROP TRIGGER v19_binding_mirror_delete;
    DROP TABLE agent_conversation_bindings;
    DROP TABLE agent_instances;
    DELETE FROM schema_migrations WHERE version=19;
  `);
}

function insertLegacy(database: BridgeDatabase, record: SessionThreadBinding): void {
  database.db.prepare(`
    INSERT INTO session_thread_bindings(
      id,session_id,generation,codex_thread_id,state,subscription_state,created_by_task_id,
      runtime_digest,initial_cwd,last_cwd,supersede_reason,created_at,last_used_at,released_at,ended_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(record.id, record.sessionId, record.generation, record.codexThreadId, record.state,
    record.subscriptionState, record.createdByTaskId, record.runtimeDigest, record.initialCwd,
    record.lastCwd, record.supersedeReason, record.createdAt, record.lastUsedAt, record.releasedAt, record.endedAt);
  database.db.prepare("UPDATE sessions SET active_thread_binding_id=?,codex_thread_id=? WHERE id=?")
    .run(record.id, record.codexThreadId, record.sessionId);
}

test("V19 backfills exact legacy Binding history and keeps unknown instance provenance", async () => {
  const { database, directory } = await fixture();
  try {
    downgradeEmptyV19(database);
    insertLegacy(database, binding("B-LEGACY", 1, "thread-legacy"));
    database.db.prepare(`UPDATE session_thread_bindings SET state='ARCHIVED',subscription_state='RELEASED',
      supersede_reason='archive',released_at=?,ended_at=? WHERE id='B-LEGACY'`).run(at, at);
    database.db.prepare("UPDATE sessions SET active_thread_binding_id=NULL,codex_thread_id=NULL WHERE id='S-T4'").run();
    database.initialize();
    database.initialize();
    const row = database.getAgentConversationBinding("B-LEGACY")!;
    assert.equal(row.agentKind, "codex");
    assert.equal(row.agentInstanceId, null);
    assert.equal(row.instanceOrigin, "LEGACY_UNRECORDED");
    assert.equal(row.capabilitySnapshotJson, null);
    assert.equal(row.externalConversationId, "thread-legacy");
    assert.equal(row.state, "ARCHIVED");
    assert.equal(row.subscriptionState, "RELEASED");
    assert.equal(row.supersedeReason, "archive");
    assert.equal(row.releasedAt, at);
    assert.equal(row.endedAt, at);
    assert.deepEqual(database.bindingMirrorReport(), { oldCount: 1, mirrorCount: 1, differenceCount: 0, pointerMismatchCount: 0 });
    assert.deepEqual(database.db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(database.db.prepare("PRAGMA quick_check").get()!.quick_check, "ok");
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("read-only preflight projects populated V18 Bindings without migrating the database", async () => {
  const { database, directory } = await fixture();
  let readOnly: BridgeDatabase | null = null;
  try {
    downgradeEmptyV19(database);
    insertLegacy(database, binding("B-V18", 1, "thread-v18"));
    readOnly = new BridgeDatabase(database.filePath, { readOnly: true });
    const current = readOnly.currentAgentConversationBinding("S-T4")!;
    assert.equal(current.externalConversationId, "thread-v18");
    assert.equal(current.instanceOrigin, "LEGACY_UNRECORDED");
    assert.equal(readOnly.listAgentConversationBindings("S-T4").length, 1);
    assert.equal(database.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()!.v, 18);
  } finally { readOnly?.close(); database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("V19 mirrors old writes and preserves configured metadata through updates and restart", async () => {
  const { database, directory } = await fixture();
  try {
    const instanceId = database.ensureAgentInstance("codex", "fixture-bridge", "fixture-protocol");
    assert.equal(database.ensureAgentInstance("codex", "fixture-bridge", "fixture-protocol"), instanceId);
    database.createThreadBinding(binding("B-NEW", 1, "thread-new"), "created", {
      agentKind: "codex", agentInstanceId: instanceId, capabilities,
    });
    database.setThreadBindingSubscription("B-NEW", "RELEASED");
    database.db.prepare("UPDATE session_thread_bindings SET last_cwd=?,runtime_digest=?,last_used_at=? WHERE id=?")
      .run("/fixture/next", "digest-next", "2026-09-28T01:00:00.000Z", "B-NEW");
    const configured = database.getAgentConversationBinding("B-NEW")!;
    assert.equal(configured.agentInstanceId, instanceId);
    assert.equal(configured.instanceOrigin, "CONFIGURED");
    assert.deepEqual(JSON.parse(configured.capabilitySnapshotJson!), capabilities);
    assert.equal(configured.lastCwd, "/fixture/next");
    assert.equal(configured.runtimeDigest, "digest-next");
    database.createThreadBinding(binding("B-SECOND", 2, "thread-second"));
    assert.equal(database.getAgentConversationBinding("B-NEW")?.state, "SUPERSEDED");
    assert.equal(database.getAgentConversationBinding("B-SECOND")?.instanceOrigin, "LEGACY_UNRECORDED");
    database.endThreadBinding("B-SECOND", "BROKEN", "fixture-missing");
    database.reconcileThreadSubscriptionsAfterRestart();
    database.initialize();
    assert.deepEqual(database.bindingMirrorReport(), { oldCount: 2, mirrorCount: 2, differenceCount: 0, pointerMismatchCount: 0 });
    assert.equal(database.getAgentConversationBinding("B-NEW")?.agentInstanceId, instanceId);
    assert.equal(database.getAgentConversationBinding("B-SECOND")?.supersedeReason, "fixture-missing");
    database.db.prepare("UPDATE sessions SET lifecycle_state='ARCHIVED' WHERE id='S-T4'").run();
    assert.throws(() => insertLegacy(database, binding("B-BLOCKED", 3, "thread-blocked")), /SESSION_NOT_ACTIVE/u);
    assert.equal(database.bindingMirrorReport().oldCount, 2);
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("V19 refuses ambiguous configured Agent instances before legacy Binding recovery", async () => {
  const { database, directory } = await fixture();
  try {
    database.ensureAgentInstance("codex", "fixture-bridge", "fixture-protocol");
    database.db.prepare(`
      INSERT INTO agent_instances(id,instance_key,agent_kind,adapter_version,protocol_version,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)
    `).run("A-OTHER", "codex:unexpected", "codex", "fixture", "fixture", at, at);
    assert.throws(() => database.ensureAgentInstance("codex", "fixture-bridge", "fixture-protocol"), /实例归属不唯一/u);
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("V19 detects shadow divergence before serving Binding reads", async () => {
  const { database, directory } = await fixture();
  try {
    database.createThreadBinding(binding("B-ONE", 1, "thread-one"));
    database.db.prepare("UPDATE agent_conversation_bindings SET last_cwd='/tampered' WHERE id='B-ONE'").run();
    assert.equal(database.bindingMirrorReport().differenceCount, 1);
    assert.throws(() => database.getThreadBinding("B-ONE"), /shadow diverged/u);
    assert.throws(() => database.initialize(), /shadow diverged/u);
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});

test("V19 pointer preflight fails transactionally on an inconsistent legacy source", async () => {
  const { database, directory } = await fixture();
  try {
    downgradeEmptyV19(database);
    database.db.exec("DROP TRIGGER IF EXISTS trg_sessions_valid_thread_binding_update");
    database.db.prepare("UPDATE sessions SET active_thread_binding_id='B-MISSING' WHERE id='S-T4'").run();
    assert.throws(() => database.initialize(), /legacy binding pointers are inconsistent/u);
    assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=19").get()!.n, 0);
    assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='agent_conversation_bindings'").get()!.n, 0);
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});
