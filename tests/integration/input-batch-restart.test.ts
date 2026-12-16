import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AttachmentReceipt, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import {
  SqliteInputBatchStore,
  type AcceptInboundCommand,
  type DispatchInputBatchCommand,
} from "../../src/input-batches/store.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";

const BASE_MS = Date.parse("2026-09-26T04:00:00.000Z");
const at = (offsetMs: number): string => new Date(BASE_MS + offsetMs).toISOString();
const BATCH_CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 15,
};
const ADMISSION: DispatchInputBatchCommand["admission"] = {
  maxQueuedTasks: 20,
  maxAttachmentsPerTask: 5,
  maxTotalAttachmentBytes: 2_000_000,

};

function createScope(database: BridgeDatabase, id: string): InputBatchScope {
  const scope: InputBatchScope = {
    installationId: "installation",
    channelAccountId: "bot",
    conversationScopeId: `conversation-${id}`,
    senderIdentityId: "sender",
    projectAlias: "project",
    bridgeSessionId: `S-${id}`,
  };
  const session: SessionRecord = {
    id: scope.bridgeSessionId,
    sessionKey: `session-${id}`,
    installationId: scope.installationId,
    botId: scope.channelAccountId,
    senderId: scope.senderIdentityId,
    channelKey: scope.conversationScopeId,
    projectAlias: scope.projectAlias,
    sessionAlias: "default",
    codexThreadId: null,
    selectedSkill: null,
    selectedSkillPluginId: null,
    selectedModel: null,
    selectedReasoningEffort: null,
    createdAt: at(0),
    updatedAt: at(0),
  };
  database.createSession(session);
  return scope;
}

function textCommand(scope: InputBatchScope, id: string, offsetMs: number): AcceptInboundCommand {
  const acceptedAt = at(offsetMs);
  return {
    batch: {
      id: `B-${id}`,
      scope,
      scopeKeyHash: `scope-${id}`,
      intentKind: "EXECUTION",
      mode: "analyze",
      configSnapshot: BATCH_CONFIG,
    },
    inbound: {
      uniqueKey: `M-${id}`,
      senderId: scope.senderIdentityId,
      messageId: `M-${id}`,
      messageType: "text",
      receivedAt: acceptedAt,
    },
    items: [{
      id: `I-${id}`,
      partIndex: 0,
      kind: "TEXT",
      textContent: `private-${id}`,
      receivedAt: acceptedAt,
    }],
    acceptedAt,
  };
}

function taskFor(scope: InputBatchScope, batchId: string, id: string, prompt: string, offsetMs: number): TaskRecord {
  const createdAt = at(offsetMs);
  return {
    id: `T-${id}`,
    inputBatchId: batchId,
    sessionId: scope.bridgeSessionId,
    senderId: scope.senderIdentityId,
    projectAlias: scope.projectAlias,
    prompt,
    mode: "analyze",
    status: "QUEUED",
    phase: "等待单智能体执行",
    codexThreadId: null,
    codexTurnId: null,
    model: null,
    reasoningEffort: null,
    configRevision: BATCH_CONFIG.configRevision,
    policyDigest: `policy-${id}`,
    worktreePath: null,
    worktreeBaseCommit: null,
    resultText: null,
    errorText: null,
    deliveryStatus: "NOT_STARTED",
    createdAt,
    updatedAt: createdAt,
    startedAt: null,
    finishedAt: null,
  };
}

function acceptText(
  database: BridgeDatabase,
  store: SqliteInputBatchStore,
  id: string,
  offsetMs: number,
): { scope: InputBatchScope; command: AcceptInboundCommand } {
  const scope = createScope(database, id);
  const command = textCommand(scope, id, offsetMs);
  assert.equal(store.acceptInbound(command).kind, "ACCEPTED");
  return { scope, command };
}

function sealText(store: SqliteInputBatchStore, command: AcceptInboundCommand, offsetMs: number): void {
  const result = store.trySeal({
    batchId: command.batch.id,
    expectedRevision: 1,
    reason: "MANUAL_SEND",
    targetStatus: "SEALED",
    promptText: (command.items[0] as Extract<AcceptInboundCommand["items"][number], { kind: "TEXT" }>).textContent,
    mode: "analyze",
    mediaDeadlineAt: null,
    sealedAt: at(offsetMs),
  });
  assert.equal(result.kind, "SEALED");
}

test("restart recovery is fail-closed, idempotent and treats an existing Task as authority", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-restart-"));
  const databasePath = path.join(directory, "bridge.sqlite");
  let database = new BridgeDatabase(databasePath);
  try {
    database.initialize();
    let store = new SqliteInputBatchStore(database);

    acceptText(database, store, "OPEN", 0);

    const waitingScope = createScope(database, "WAITING");
    const receipt: AttachmentReceipt = {
      id: "R-WAITING",
      senderId: waitingScope.senderIdentityId,
      sessionId: waitingScope.bridgeSessionId,
      originalName: "waiting.png",
      status: "RECEIVING",
      attachmentId: null,
      createdAt: at(1_000),
      expiresAt: "2030-01-01T00:00:00.000Z",
    };
    const waiting: AcceptInboundCommand = {
      batch: {
        id: "B-WAITING",
        scope: waitingScope,
        scopeKeyHash: "scope-WAITING",
        intentKind: "EXECUTION",
        mode: "analyze",
        configSnapshot: BATCH_CONFIG,
      },
      inbound: {
        uniqueKey: "M-WAITING",
        senderId: waitingScope.senderIdentityId,
        messageId: "M-WAITING",
        messageType: "mixed",
        receivedAt: at(1_000),
      },
      items: [
        { id: "I-WAITING-TEXT", partIndex: 0, kind: "TEXT", textContent: "private-WAITING", receivedAt: at(1_000) },
        { id: "I-WAITING-FILE", partIndex: 1, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: at(1_000) },
      ],
      receipts: [receipt],
      acceptedAt: at(1_000),
    };
    assert.equal(store.acceptInbound(waiting).kind, "ACCEPTED");
    assert.equal(store.trySeal({
      batchId: waiting.batch.id,
      expectedRevision: 1,
      reason: "QUIET_TIMEOUT",
      targetStatus: "WAITING_MEDIA",
      promptText: "private-WAITING",
      mode: "analyze",
      mediaDeadlineAt: at(32_000),
      sealedAt: at(2_000),
    }).kind, "SEALED");

    const sealed = acceptText(database, store, "SEALED", 3_000);
    sealText(store, sealed.command, 3_500);

    const sealedWithTask = acceptText(database, store, "SEALED-TASK", 4_000);
    sealText(store, sealedWithTask.command, 4_500);
    database.createTask(taskFor(
      sealedWithTask.scope,
      sealedWithTask.command.batch.id,
      "SEALED-TASK",
      "private-SEALED-TASK",
      4_600,
    ));

    const dispatched = acceptText(database, store, "DISPATCHED", 5_000);
    sealText(store, dispatched.command, 5_500);
    assert.equal(store.dispatch({
      batchId: dispatched.command.batch.id,
      expectedRevision: 2,
      task: taskFor(dispatched.scope, dispatched.command.batch.id, "DISPATCHED", "private-DISPATCHED", 5_600),
      dispatchedAt: at(5_600),
      admission: ADMISSION,
    }).kind, "DISPATCHED");

    const broken = acceptText(database, store, "BROKEN", 6_000);
    sealText(store, broken.command, 6_500);
    database.db.prepare(`
      UPDATE input_batches
      SET status='DISPATCHED',revision=revision+1,terminal_at=?,updated_at=?
      WHERE id=?
    `).run(at(6_600), at(6_600), broken.command.batch.id);

    assert.equal(database.db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 2);
    database.close();

    database = new BridgeDatabase(databasePath);
    database.initialize();
    database.recoverInterruptedTasks();
    database.recoverInterruptedDeliveries();
    assert.equal(database.recoverInterruptedAttachments(), 1);
    store = new SqliteInputBatchStore(database);

    assert.deepEqual(store.recoverOnStartup(at(10_000)), {
      examined: 5,
      interrupted: 3,
      repairedDispatched: 1,
      failedInconsistent: 1,
    });
    assert.deepEqual(store.recoverOnStartup(at(11_000)), {
      examined: 0,
      interrupted: 0,
      repairedDispatched: 0,
      failedInconsistent: 0,
    });

    for (const id of ["B-OPEN", "B-WAITING", "B-SEALED"]) {
      const aggregate = store.getById(id);
      assert.equal(aggregate?.batch.status, "INTERRUPTED");
      assert.equal(aggregate?.batch.terminalReason, "RECOVERY_INTERRUPTED");
      assert.ok(aggregate?.items.filter((item) => item.kind === "TEXT").every((item) => item.textContent === null));
    }
    assert.equal(database.getAttachmentReceipt(receipt.id)?.status, "REJECTED");
    assert.equal(store.getById("B-SEALED-TASK")?.batch.status, "DISPATCHED");
    assert.equal(store.getById("B-SEALED-TASK")?.taskId, "T-SEALED-TASK");
    assert.equal(store.getById("B-DISPATCHED")?.batch.status, "DISPATCHED");
    assert.equal(store.getById("B-BROKEN")?.batch.status, "FAILED");
    assert.equal(store.getById("B-BROKEN")?.batch.terminalReason, "RECOVERY_INTERRUPTED");
    assert.equal(database.db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 2);
    assert.equal(database.db.prepare("SELECT count(*) AS n FROM audit_events WHERE event_type='input_batch.reconciled'").get()?.n, 5);
    assert.deepEqual(database.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("graceful shutdown interrupts unfinished Batches without creating a Task", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-shutdown-"));
  const database = new BridgeDatabase(path.join(directory, "bridge.sqlite"));
  try {
    database.initialize();
    const store = new SqliteInputBatchStore(database);
    acceptText(database, store, "STOP", 0);

    assert.deepEqual(store.interruptForShutdown(at(1_000)), {
      examined: 1,
      interrupted: 1,
      repairedDispatched: 0,
      failedInconsistent: 0,
    });
    assert.deepEqual(store.interruptForShutdown(at(2_000)), {
      examined: 0,
      interrupted: 0,
      repairedDispatched: 0,
      failedInconsistent: 0,
    });
    const aggregate = store.getById("B-STOP");
    assert.equal(aggregate?.batch.status, "INTERRUPTED");
    assert.equal(aggregate?.batch.terminalReason, "SERVICE_STOPPED");
    assert.equal(aggregate?.items[0]?.textContent, null);
    assert.equal(database.db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 0);
    assert.deepEqual(database.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
