import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { inspectInputBatches } from "../../src/input-batches/diagnostics.js";
import { SqliteInputBatchStore, type AcceptInboundCommand } from "../../src/input-batches/store.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";

const NOW_MS = Date.parse("2026-09-26T08:00:00.000Z");
const iso = (offsetMs: number): string => new Date(NOW_MS + offsetMs).toISOString();
const CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 21,
};

function scope(database: BridgeDatabase, suffix: string): InputBatchScope {
  const value: InputBatchScope = {
    installationId: "installation-secret",
    channelAccountId: "bot-secret",
    conversationScopeId: `conversation-${suffix}`,
    senderIdentityId: `sender-${suffix}`,
    projectAlias: "project",
    bridgeSessionId: `S-${suffix}`,
  };
  const session: SessionRecord = {
    id: value.bridgeSessionId,
    sessionKey: `session-${suffix}`,
    installationId: value.installationId,
    botId: value.channelAccountId,
    senderId: value.senderIdentityId,
    channelKey: value.conversationScopeId,
    projectAlias: value.projectAlias,
    sessionAlias: "default",
    codexThreadId: null,
    selectedSkill: null,
    selectedSkillPluginId: null,
    selectedModel: null,
    selectedReasoningEffort: null,
    createdAt: iso(-120_000),
    updatedAt: iso(-120_000),
  };
  database.createSession(session);
  return value;
}

function accept(
  database: BridgeDatabase,
  store: SqliteInputBatchStore,
  suffix: string,
  acceptedAt: string,
): AcceptInboundCommand {
  const target = scope(database, suffix);
  const command: AcceptInboundCommand = {
    batch: {
      id: `B-${suffix}`,
      scope: target,
      scopeKeyHash: `scope-${suffix}`,
      intentKind: "EXECUTION",
      mode: "analyze",
      configSnapshot: CONFIG,
    },
    inbound: {
      uniqueKey: `M-${suffix}`,
      senderId: target.senderIdentityId,
      messageId: `M-${suffix}`,
      messageType: "text",
      receivedAt: acceptedAt,
    },
    items: [{
      id: `I-${suffix}`,
      partIndex: 0,
      kind: "TEXT",
      textContent: `private-message-${suffix}`,
      receivedAt: acceptedAt,
    }],
    acceptedAt,
  };
  assert.equal(store.acceptInbound(command).kind, "ACCEPTED");
  return command;
}

function seal(store: SqliteInputBatchStore, command: AcceptInboundCommand, at: string): void {
  const result = store.trySeal({
    batchId: command.batch.id,
    expectedRevision: 1,
    reason: "MANUAL_SEND",
    targetStatus: "SEALED",
    promptText: (command.items[0] as { textContent: string }).textContent,
    mode: "analyze",
    mediaDeadlineAt: null,
    sealedAt: at,
  });
  assert.equal(result.kind, "SEALED");
}

function task(command: AcceptInboundCommand, suffix: string): TaskRecord {
  return {
    id: `T-${suffix}`,
    inputBatchId: command.batch.id,
    sessionId: command.batch.scope.bridgeSessionId,
    senderId: command.batch.scope.senderIdentityId,
    projectAlias: command.batch.scope.projectAlias,
    prompt: (command.items[0] as { textContent: string }).textContent,
    mode: "analyze",
    status: "QUEUED",
    phase: "waiting",
    codexThreadId: null,
    codexTurnId: null,
    model: null,
    reasoningEffort: null,
    configRevision: CONFIG.configRevision,
    policyDigest: `policy-${suffix}`,
    worktreePath: null,
    worktreeBaseCommit: null,
    resultText: null,
    errorText: null,
    deliveryStatus: "NOT_STARTED",
    createdAt: iso(-10_000),
    updatedAt: iso(-10_000),
    startedAt: null,
    finishedAt: null,
  };
}

test("Input Batch diagnostics aggregate health and expose no content or raw identity", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-diagnostics-"));
  const database = new BridgeDatabase(path.join(directory, "bridge.sqlite"));
  try {
    database.initialize();
    const store = new SqliteInputBatchStore(database);

    accept(database, store, "OPEN", iso(-60_000));

    const waiting = accept(database, store, "WAIT", iso(-60_000));
    database.db.prepare(`
      UPDATE input_batches
      SET status='WAITING_MEDIA',revision=2,sealed_at=?,media_deadline_at=?,updated_at=?
      WHERE id=?
    `).run(iso(-55_000), iso(-25_000), iso(-55_000), waiting.batch.id);

    const sealed = accept(database, store, "SEALED", iso(-60_000));
    seal(store, sealed, iso(-55_000));

    const dispatched = accept(database, store, "DISPATCHED", iso(-60_000));
    seal(store, dispatched, iso(-55_000));
    database.db.prepare(`
      UPDATE input_batches
      SET status='DISPATCHED',revision=3,prompt_text=NULL,terminal_at=?,updated_at=?
      WHERE id=?
    `).run(iso(-50_000), iso(-50_000), dispatched.batch.id);

    const failed = accept(database, store, "FAILED", iso(-10_000));
    database.db.prepare(`
      UPDATE input_batches
      SET status='FAILED',revision=2,prompt_text=NULL,terminal_reason='POLICY_CHANGED',terminal_at=?,updated_at=?
      WHERE id=?
    `).run(iso(-9_000), iso(-9_000), failed.batch.id);

    const interrupted = accept(database, store, "INTERRUPTED", iso(-10_000));
    database.db.prepare(`
      UPDATE input_batches
      SET status='INTERRUPTED',revision=2,prompt_text=NULL,terminal_reason='SERVICE_STOPPED',terminal_at=?,updated_at=?
      WHERE id=?
    `).run(iso(-8_000), iso(-8_000), interrupted.batch.id);

    const duplicate = accept(database, store, "DUPLICATE", iso(-60_000));
    seal(store, duplicate, iso(-55_000));
    database.db.exec("DROP INDEX idx_tasks_one_per_input_batch");
    database.createTask(task(duplicate, "DUPLICATE-1"));
    database.createTask(task(duplicate, "DUPLICATE-2"));

    accept(database, store, "MULTI-A", iso(-1_000));
    const multiB = accept(database, store, "MULTI-B", iso(-1_000));
    database.db.prepare(`
      UPDATE input_batch_items
      SET inbound_unique_key='M-MULTI-A',part_index=1
      WHERE batch_id=?
    `).run(multiB.batch.id);

    const snapshot = inspectInputBatches(database, "installation-secret", {
      now: new Date(NOW_MS),
      limit: 100,
    });

    assert.equal(snapshot.healthy, false);
    assert.equal(snapshot.summary.open, 3);
    assert.equal(snapshot.summary.waitingMedia, 1);
    assert.equal(snapshot.summary.sealed, 2);
    assert.equal(snapshot.summary.failedLast24Hours, 1);
    assert.equal(snapshot.summary.interruptedLast24Hours, 1);
    assert.equal(snapshot.issueCounts.OPEN_OVERDUE, 1);
    assert.equal(snapshot.issueCounts.MEDIA_OVERDUE, 1);
    assert.equal(snapshot.issueCounts.SEALED_STALE, 2);
    assert.equal(snapshot.issueCounts.TASK_LINK_MISSING, 1);
    assert.equal(snapshot.issueCounts.TASK_LINK_DUPLICATE, 1);
    assert.equal(snapshot.issueCounts.TASK_STATUS_MISMATCH, 1);
    assert.equal(snapshot.issueCounts.INBOUND_MULTI_BATCH, 2);
    assert.ok(snapshot.entries.every((entry) => /^[a-f0-9]{24}$/u.test(entry.batchRef)));
    assert.ok(snapshot.entries.every((entry) => /^[a-f0-9]{24}$/u.test(entry.scopeRef)));

    const serialized = JSON.stringify(snapshot);
    assert.doesNotMatch(serialized, /private-message|bot-secret|sender-|conversation-|scope-|B-(?:OPEN|WAIT|SEALED|DISPATCHED)/u);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
