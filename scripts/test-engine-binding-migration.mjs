import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const { BridgeDatabase } = await tsImport("../src/storage/database.ts", import.meta.url);
const { SessionService } = await tsImport("../src/domain/sessions.ts", import.meta.url);
const { assistantScope } = await tsImport("../src/domain/assistant.ts", import.meta.url);
const { testConfig } = await tsImport("../tests/helpers.ts", import.meta.url);
const config = { ...testConfig("/fixture", "/fixture/state"), installationId: "fixture" };
const scope = assistantScope(config);
const user = { installationId: "fixture", botId: "bot", chatType: "single", senderId: "alice", channelKey: "alice" };
const unrecorded = { ...user, senderId: "legacy", channelKey: "legacy" };
const at = "2026-01-01T00:00:00.000Z";
const external = "shared-external-id";

function withDatabase(file, run) {
  const db = new BridgeDatabase(file);
  try { return run(db); } finally { db.close(); }
}

function member(db, envelope, select) {
  return new SessionService(config, db).member(envelope, scope, select);
}

// Only the experiment uses the generic table as binding authority. The
// session_thread_bindings table must never contain a different engine's ID.
function resolve(db, kind, instance, id = external, envelope = user, project = scope) {
  return db.db.prepare(`
    SELECT s.id FROM agent_conversation_bindings b JOIN sessions s ON s.id=b.session_id
    WHERE b.agent_kind=? AND b.agent_instance_id=? AND b.external_conversation_id=? AND b.state='CURRENT'
      AND s.installation_id=? AND s.bot_id=? AND s.sender_id=? AND s.channel_key=?
      AND s.project_alias=? AND s.lifecycle_state='ACTIVE' AND s.session_alias GLOB 'member-*'
  `).get(kind, instance, id, envelope.installationId, envelope.botId, envelope.senderId, envelope.channelKey, project)?.id;
}

function selectOrOpen(db, kind, instance, id = external, envelope = user) {
  return db.transaction(() => {
    const resume = resolve(db, kind, instance, id, envelope);
    if (resume) return member(db, envelope, { resume }).id;
    const session = member(db, envelope, "new");
    db.db.prepare(`
      INSERT INTO agent_conversation_bindings(id,session_id,agent_kind,agent_instance_id,instance_origin,
        external_conversation_id,generation,state,subscription_state,capability_snapshot_json,created_at,last_used_at)
      VALUES(?,?,?,?,'CONFIGURED',?,1,'CURRENT','RELEASED',?,?,?)
    `).run("binding-" + session.id, session.id, kind, instance, id, JSON.stringify({ kind, source: "test-fixture" }), at, at);
    return session.id;
  });
}

test("会话归属、引擎隔离与备份恢复", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-bindings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseline = path.join(dir, "baseline.sqlite");
  const candidate = path.join(dir, "trial.sqlite");
  const { sessionId, instance, binding } = withDatabase(baseline, db => {
    db.initialize();
    const instance = db.ensureAgentInstance("codex", "fixture", "test");
    const sessionId = member(db, user).id;
    const binding = db.createThreadBinding({
      id: "old", sessionId, generation: 1, codexThreadId: external, state: "CURRENT", subscriptionState: "RELEASED",
      createdByTaskId: null, runtimeDigest: "fixture", initialCwd: "/fixture", lastCwd: "/fixture",
      supersedeReason: null, createdAt: at, lastUsedAt: at, releasedAt: at, endedAt: null,
    }, "created", { agentKind: "codex", agentInstanceId: instance, capabilities: {
      schemaVersion: 1, kind: "codex", adapterVersion: "fixture", protocolVersion: "test", source: "test-fixture",
    } });
    db.createThreadBinding({ ...binding, id: "legacy", sessionId: member(db, unrecorded).id, codexThreadId: "unrecorded" });
    return { sessionId, instance, binding };
  });
  await copyFile(baseline, candidate);

  await t.test("重开数据库复用原会话并拒绝不支持的引擎", () => {
    withDatabase(candidate, db => {
      db.initialize();
      assert.equal(member(db, user).id, sessionId);
      assert.equal(db.currentAgentConversationBinding(sessionId).agentInstanceId, instance);
      assert.equal(db.createThreadBinding({ ...binding, id: "retry", generation: 2 }).id, binding.id);
      assert.equal(db.nextThreadGeneration(sessionId), 2);
      const legacy = db.currentAgentConversationBinding(member(db, unrecorded).id);
      assert.equal(legacy.instanceOrigin, "LEGACY_UNRECORDED");
      assert.equal(legacy.agentInstanceId, null);
      assert.equal(resolve(db, "codex", instance, "unrecorded", unrecorded), undefined);
      assert.throws(() => db.ensureAgentInstance("mock", "fixture", "test"), /只允许登记 Codex/u);
      db.assertAgentBindingMirror();
    });
  });

  await t.test("same external ID across engines and instances, no cross-owner resume", () => {
    withDatabase(candidate, db => {
      db.initialize();
      for (const name of ["mock-a", "mock-b"]) {
        db.db.prepare("INSERT INTO agent_instances VALUES(?,?,'mock','fixture','test',?,?)").run(name, name, at, at);
      }
      const a = selectOrOpen(db, "mock", "mock-a");
      const b = selectOrOpen(db, "mock", "mock-b");
      assert.equal(new Set([sessionId, a, b]).size, 3);
      assert.equal(selectOrOpen(db, "mock", "mock-b"), b);
      assert.equal(db.listSessions("alice").length, 3);
      assert.equal(resolve(db, "codex", instance), sessionId);
      assert.equal(resolve(db, "mock", "mock-a"), a);
      assert.equal(resolve(db, "mock", "mock-b"), b);
      assert.equal(resolve(db, "codex", "mock-a"), undefined);
      assert.equal(resolve(db, "mock", "mock-a", "missing"), undefined);
      assert.equal(resolve(db, "mock", "mock-a", external, user, "other-scope"), undefined);
      const bob = { ...user, senderId: "bob", channelKey: "bob" };
      for (const other of [bob, { ...user, botId: "other" }, { ...user, installationId: "other" }]) {
        assert.equal(resolve(db, "mock", "mock-a", external, other), undefined);
      }
      assert.throws(() => selectOrOpen(db, "mock", "mock-a", external, bob), /UNIQUE constraint failed/u);
      assert.throws(() => selectOrOpen(db, "codex", "mock-a", "other"), /FOREIGN KEY constraint failed/u);
      assert.equal(db.listSessions("bob").length, 0);
      assert.equal(member(db, user).id, b);
      assert.equal(db.getSession(a).codexThreadId, null);
      assert.equal(db.db.prepare("SELECT COUNT(*) n FROM session_thread_bindings").get().n, 2);
      assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(db.db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    });
  });

  await t.test("会话绑定不一致时拒绝续接，未改动的备份可恢复", () => {
    withDatabase(candidate, db => {
      assert.throws(() => db.initialize(), /Agent Binding shadow diverged/u);
      assert.throws(() => db.currentAgentConversationBinding(sessionId), /Agent Binding shadow diverged/u);
      assert.equal(resolve(db, "codex", instance), sessionId);
      assert.ok(resolve(db, "mock", "mock-b"));
    });
    withDatabase(baseline, db => {
      db.initialize();
      assert.equal(db.currentThreadBinding(sessionId).id, binding.id);
      assert.equal(db.currentAgentConversationBinding(sessionId).externalConversationId, external);
      db.assertAgentBindingMirror();
    });
  });
});
