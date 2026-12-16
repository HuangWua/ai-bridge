// All writes target synthetic databases. Use the current build for migration and recovery.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";
import { BridgeDatabase } from "../dist/storage/database.js";
import { deployedWeComEventKey, genericEventKey } from "../dist/channels/projection.js";
import { inputBatchScopeKeyHash } from "../dist/input-batches/scope.js";
import { SqliteInputBatchStore } from "../dist/input-batches/store.js";

const at = "2020-01-01T00:00:00.000Z";
const usage = { inputTokens: 12, cachedInputTokens: 2, outputTokens: 3, totalTokens: 15 };
const senderId = "fixture-user";

function addHistory(db, id, projectAlias) {
  const sessionId = "S-" + id, threadId = "thread-" + id, taskId = "T-" + id;
  db.createSession({
    id: sessionId, sessionKey: id, installationId: "fixture", botId: "bot", senderId, channelKey: senderId,
    projectAlias, sessionAlias: "member-" + id, codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: at, updatedAt: at,
  });
  db.createTask({
    id: taskId, sessionId, senderId, projectAlias, prompt: "synthetic", mode: "analyze", status: "SUCCEEDED", phase: "done",
    codexThreadId: threadId, codexTurnId: "turn-1", model: null, reasoningEffort: null, configRevision: 1, policyDigest: id,
    worktreePath: null, worktreeBaseCommit: null, resultText: id, errorText: null, deliveryStatus: "PENDING",
    createdAt: at, updatedAt: at, startedAt: at, finishedAt: at,
  });
  db.createThreadBinding({
    id: "B-" + id, sessionId, generation: 1, codexThreadId: threadId, state: "CURRENT", subscriptionState: "RELEASED",
    createdByTaskId: taskId, runtimeDigest: id, initialCwd: "/fixture", lastCwd: "/fixture", supersedeReason: null,
    createdAt: at, lastUsedAt: at, releasedAt: at, endedAt: null,
  });
  db.recordMemberTurnUsage(taskId, threadId, "turn-1", { observedAt: at, measured: usage, isPartial: false, checkpoint: usage });
  db.enqueueOutbox({ id: "O-" + id, taskId, artifactId: null, senderId, kind: "markdown", payload: id, nextAttemptAt: at });
}

function verifyHistory(db, ids) {
  assert.deepEqual(db.pendingOutbox().map(row => [row.id, row.attempts]), ids.map(id => ["O-" + id, 0]));
  for (const id of ids) {
    assert.equal(db.getTask("T-" + id).resultText, id);
    assert.equal(db.currentThreadBinding("S-" + id).codexThreadId, "thread-" + id);
    assert.deepEqual(db.memberTurnUsageCheckpoint("T-" + id, "thread-" + id, "turn-1"), usage);
  }
  assert.deepEqual(db.bindingMirrorReport(), {
    oldCount: ids.length, mirrorCount: ids.length, differenceCount: 0, pointerMismatchCount: 0,
  });
  assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.db.prepare("PRAGMA quick_check").get().quick_check, "ok");
}

test("数据库升级、消息去重与中断恢复", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-storage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  await t.test("带记录的 V20 升级保留绑定、用量和待发消息，只投递当前共享范围", () => {
    const file = path.join(directory, "fixture.sqlite");
    const scope = { installation: "fixture", bot: "bot", project: "assistant" };
    const fixture = new BridgeDatabase(file);
    try {
      fixture.initialize();
      addHistory(fixture, "other", "SRM");
      addHistory(fixture, "assistant", scope.project);
      // Recreate the pre-migration schema in this temporary database only.
      fixture.db.exec(`
        DROP TRIGGER v21_question_fence;
        DROP TABLE file_transfer_events;
        DROP TABLE member_choices;
        DROP TABLE member_work_budget;
        DROP TABLE member_replies;
        DROP INDEX idx_delivery_revision;
        ALTER TABLE tasks DROP COLUMN input_revision;
        ALTER TABLE tasks DROP COLUMN execution_ms;
        ALTER TABLE artifacts DROP COLUMN input_revision;
        ALTER TABLE artifacts DROP COLUMN verified_bytes;
        ALTER TABLE delivery_attempts DROP COLUMN input_revision;
        ALTER TABLE delivery_attempts DROP COLUMN reason_code;
        ALTER TABLE outbox DROP COLUMN input_revision;
        DELETE FROM schema_migrations WHERE version=21;
      `);
      assert.equal(fixture.db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get().v, 20);
    } finally { fixture.close(); }
    for (let i = 0; i < 2; i++) {
      const db = new BridgeDatabase(file);
      try {
        db.initialize();
        assert.equal(db.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE version=21").get().n, 1);
        verifyHistory(db, ["other", "assistant"]);
        assert.equal(db.getTask("T-assistant").inputRevision, 0);
        assert.deepEqual(db.pendingOutbox(20, undefined, scope).map(row => row.id), ["O-assistant"]);
      } finally { db.close(); }
    }
  });

  await t.test("两种企微去重键在重启和事务回滚后仍生效", () => {
    const file = path.join(directory, "inbound.sqlite");
    const identity = { installationId: "fixture", channelKind: "wecom", channelAccountId: "bot",
      senderIdentityId: senderId, conversation: { kind: "direct", id: senderId } };
    const scope = { installationId: "fixture", channelAccountId: "bot", senderIdentityId: senderId,
      conversationScopeId: senderId, projectAlias: "SRM", bridgeSessionId: "S-inbound" };
    const keys = id => {
      const event = { kind: "message", identity, providerMessageId: id };
      return [deployedWeComEventKey(event), genericEventKey(event)];
    };
    for (const phase of [0, 1, 2]) {
      const db = new BridgeDatabase(file);
      try {
        db.initialize();
        const store = new SqliteInputBatchStore(db);
        const collect = (messageId, uniqueKey, compatibilityKey) => store.acceptInbound({
          batch: { id: "batch-" + messageId, scope, scopeKeyHash: inputBatchScopeKeyHash(scope), intentKind: "EXECUTION",
            mode: "analyze", configSnapshot: { quietWindowMs: 5000, hardWindowMs: 20000, mediaWaitMs: 30000, maxItems: 20, configRevision: 1 } },
          inbound: { uniqueKey, compatibilityKey, senderId, messageId, messageType: "text", receivedAt: at },
          items: [{ id: "item-" + messageId, partIndex: 0, kind: "TEXT", textContent: "test", receivedAt: at }], acceptedAt: at,
        });
        if (phase === 0) {
          addHistory(db, "inbound", "SRM");
          assert.equal(db.claimInbound("fixture|bot|owner", senderId, "owner", "text"), true);
          assert.equal(db.claimInbound("7:fixture5:wecom3:bot7:message6:member", senderId, "member", "text"), true);
        } else if (phase === 1) {
          for (const id of ["owner", "member"]) {
            const [normal, compat] = keys(id);
            assert.equal(collect(id, normal, compat).kind, "DUPLICATE");
            assert.equal(db.claimInbound(normal, senderId, id, "text", compat), false);
          }
          const [normal, compat] = keys("command");
          assert.equal(db.claimInbound(normal, senderId, "command", "text", compat), true);
          assert.throws(() => db.transaction(() => {
            assert.equal(collect("query", ...keys("query")).kind, "ACCEPTED");
            throw new Error("mock rollback");
          }), /mock rollback/);
          for (const key of keys("query")) assert.equal(store.findInboundClaim(key), null);
          assert.equal(collect("query", ...keys("query")).kind, "ACCEPTED");
        } else {
          for (const id of ["command", "query"]) for (const key of keys(id)) {
            assert.equal(db.claimInbound(key, senderId, id, "text"), false);
            assert.equal(collect(id, key).kind, "DUPLICATE");
          }
          assert.equal(store.getById("batch-query").eventCount, 1);
          assert.equal(db.db.prepare("SELECT count(*) n FROM inbound_messages WHERE message_type='text'").get().n, 4);
          assert.deepEqual(db.db.prepare("PRAGMA foreign_key_check").all(), []);
        }
      } finally { db.close(); }
    }
  });

  await t.test("重启不会重新执行中断输入、过期附件或遗留审批", async () => {
    // Simulate an interrupted shutdown separately. Pending work blocks a planned upgrade.
    const file = path.join(directory, "interrupted.sqlite");
    const sender = "legacy-owner", taskId = "T-owner", sessionId = "S-owner";
    const scope = { installationId: "fixture", channelAccountId: "bot", senderIdentityId: sender,
      conversationScopeId: sender, projectAlias: "SRM", bridgeSessionId: sessionId };
    const { HistoricalDatabase } = await tsImport("../tests/legacy/storage/database.ts", import.meta.url);
    const legacy = new HistoricalDatabase(file);
    try {
      legacy.initialize();
      addHistory(legacy, "legacy", "SRM");
      legacy.createSession({ ...legacy.getSession("S-legacy"), id: sessionId, sessionKey: "owner", senderId: sender,
        channelKey: sender, sessionAlias: "default", codexThreadId: null, activeThreadBindingId: null });
      legacy.createTask({ ...legacy.getTask("T-legacy"), id: taskId, senderId: sender, sessionId, mode: "edit",
        status: "WAITING_APPROVAL", deliveryStatus: "NOT_STARTED", resultText: null, finishedAt: null, codexThreadId: null, codexTurnId: null });
      legacy.createApproval({ id: "approval", taskId, senderId: sender, serverRequestId: "fixture", requestType: "command",
        summary: "fixture", summaryHash: "hash", tokenHash: "fixture", status: "PENDING", createdAt: at, expiresAt: at, resolvedAt: null });
      legacy.createCardInstance({ id: "card", botId: "bot", senderId: sender, channelKey: sender, sessionId, taskId,
        kind: "approval", status: "ACTIVE", expectedSessionUpdatedAt: null, createdAt: at, updatedAt: at, expiresAt: at },
      [{ id: "action", cardInstanceId: "card", actionKey: "key", senderId: sender, taskId, kind: "approve",
        targetId: "approval", status: "PENDING", createdAt: at, expiresAt: at, resolvedAt: null, lastError: null }]);
      legacy.createAttachment({ id: "file", senderId: sender, sessionId, taskId: null, originalName: "fixture.txt",
        safePath: path.join(directory, "fixture.txt"), sha256: "fixture", sizeBytes: 0, mimeType: "text/plain",
        kind: "text", status: "AVAILABLE", createdAt: at, expiresAt: at });
      const input = new SqliteInputBatchStore(legacy).acceptInbound({
        batch: { id: "batch", scope, scopeKeyHash: inputBatchScopeKeyHash(scope), intentKind: "EXECUTION", mode: "analyze",
          configSnapshot: { quietWindowMs: 5000, hardWindowMs: 20000, mediaWaitMs: 30000, maxItems: 20, configRevision: 1 } },
        inbound: { uniqueKey: "event", senderId: sender, messageId: "event", messageType: "text", receivedAt: at },
        items: [{ id: "item", partIndex: 0, kind: "TEXT", textContent: "synthetic draft", receivedAt: at }], acceptedAt: at,
      });
      assert.equal(input.kind, "ACCEPTED");
    } finally { legacy.close(); }

    for (let i = 0; i < 2; i++) {
      const db = new BridgeDatabase(file);
      try {
        db.initialize();
        db.recoverInterruptedTasks();
        const store = new SqliteInputBatchStore(db);
        store.recoverOnStartup(new Date().toISOString());
        const interrupted = store.getById("batch");
        assert.equal(interrupted.batch.status, "INTERRUPTED");
        assert.equal(interrupted.items[0].textContent, null);
        assert.equal(db.getTask(taskId).status, "NEEDS_RECONCILIATION");
        assert.equal(db.getApproval("approval").status, "ORPHANED");
        assert.equal(db.getCardAction("card", "key").kind, "approve");
        assert.equal(db.pendingCardActions("card").length, 0);
        assert.deepEqual(db.pendingAttachments(sender, sessionId), []);
        assert.equal(db.getAttachment("file").status, "EXPIRED");
        assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 2);
        verifyHistory(db, ["legacy"]);
      } finally { db.close(); }
    }
  });
});
