import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  AttachmentReceipt,
  AttachmentRecord,
  SessionRecord,
  TaskAttachmentSource,
  TaskRecord,
} from "../../src/domain/types.js";
import { SqliteInputBatchStore, type AcceptInboundCommand } from "../../src/input-batches/store.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";

const CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 14,
};
const NEVER_EXPIRES_DURING_TEST = "2099-12-31T23:59:59.999Z";

interface Fixture {
  readonly directory: string;
  readonly database: BridgeDatabase;
  readonly store: SqliteInputBatchStore;
  readonly scope: InputBatchScope;
  readonly scopeKeyHash: string;
  readonly at: (offsetMs: number) => string;
}

async function fixture(suffix: string): Promise<Fixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-attachment-routing-"));
  const database = new BridgeDatabase(path.join(directory, "test.sqlite"));
  database.initialize();
  const baseMs = Date.now();
  const at = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();
  const scope: InputBatchScope = {
    installationId: "installation",
    channelAccountId: "bot",
    conversationScopeId: `conversation-${suffix}`,
    senderIdentityId: `sender-${suffix}`,
    projectAlias: "project",
    bridgeSessionId: `S-${suffix}`,
  };
  const session: SessionRecord = {
    id: scope.bridgeSessionId,
    sessionKey: `session-${suffix}`,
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
  return { directory, database, store: new SqliteInputBatchStore(database), scope, scopeKeyHash: `scope-${suffix}`, at };
}

async function cleanup(value: Fixture): Promise<void> {
  value.database.close();
  await rm(value.directory, { recursive: true, force: true });
}

function createAttachment(value: Fixture, id: string, offsetMs = 0): AttachmentRecord {
  const attachment: AttachmentRecord = {
    id,
    senderId: value.scope.senderIdentityId,
    sessionId: value.scope.bridgeSessionId,
    taskId: null,
    originalName: `${id}.txt`,
    safePath: `/tmp/${id}.txt`,
    sha256: `sha-${id}`,
    sizeBytes: 4,
    mimeType: "text/plain",
    kind: "text",
    status: "AVAILABLE",
    createdAt: value.at(offsetMs),
    expiresAt: NEVER_EXPIRES_DURING_TEST,
  };
  value.database.createAttachment(attachment);
  return attachment;
}

function receipt(
  value: Fixture,
  id: string,
  offsetMs: number,
  attachmentId: string | null,
  status: AttachmentReceipt["status"] = attachmentId ? "READY" : "RECEIVING",
): AttachmentReceipt {
  return {
    id,
    senderId: value.scope.senderIdentityId,
    sessionId: value.scope.bridgeSessionId,
    originalName: `${id}.txt`,
    status,
    attachmentId,
    createdAt: value.at(offsetMs),
    expiresAt: NEVER_EXPIRES_DURING_TEST,
  };
}

function inboundCommand(
  value: Fixture,
  batchId: string,
  messageId: string,
  acceptedOffsetMs: number,
  prompt: string | null,
  receipts: readonly AttachmentReceipt[],
): AcceptInboundCommand {
  const acceptedAt = value.at(acceptedOffsetMs);
  const items: AcceptInboundCommand["items"] = [
    ...(prompt === null ? [] : [{
      id: `I-${batchId}-TEXT`,
      partIndex: 0,
      kind: "TEXT" as const,
      textContent: prompt,
      receivedAt: acceptedAt,
    }]),
    ...receipts.map((item, index) => ({
      id: `I-${batchId}-${index}`,
      partIndex: index + (prompt === null ? 0 : 1),
      kind: "ATTACHMENT" as const,
      receiptId: item.id,
      receivedAt: acceptedAt,
    })),
  ];
  return {
    batch: {
      id: batchId,
      scope: value.scope,
      scopeKeyHash: value.scopeKeyHash,
      intentKind: prompt === null ? "ATTACHMENT_ONLY" : "EXECUTION",
      mode: prompt === null ? null : "analyze",
      configSnapshot: CONFIG,
    },
    inbound: {
      uniqueKey: messageId,
      senderId: value.scope.senderIdentityId,
      messageId,
      messageType: prompt === null ? "file" : "mixed",
      receivedAt: acceptedAt,
    },
    items,
    receipts,
    acceptedAt,
  };
}

function task(value: Fixture, id: string, prompt: string, offsetMs: number): TaskRecord {
  const createdAt = value.at(offsetMs);
  return {
    id,
    sessionId: value.scope.bridgeSessionId,
    senderId: value.scope.senderIdentityId,
    projectAlias: value.scope.projectAlias,
    prompt,
    mode: "analyze",
    status: "QUEUED",
    phase: "queued",
    codexThreadId: null,
    codexTurnId: null,
    model: null,
    reasoningEffort: null,
    configRevision: CONFIG.configRevision,
    policyDigest: "input-batch-attachment-routing",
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

test("a Batch snapshot uses exact Receipt ownership, excludes another active Batch and records provenance", async () => {
  const value = await fixture("provenance");
  try {
    createAttachment(value, "A-AUTO", 0);
    createAttachment(value, "A-EXPLICIT", 1);
    createAttachment(value, "A-CURRENT", 2);
    createAttachment(value, "A-OTHER", 3);
    value.database.selectAttachmentForNextTask(
      value.scope.senderIdentityId,
      value.scope.bridgeSessionId,
      "A-EXPLICIT",
    );

    const currentReceipt = receipt(value, "R-CURRENT", 10, "A-CURRENT");
    assert.equal(value.store.acceptInbound(
      inboundCommand(value, "B-CURRENT", "M-CURRENT", 10, "inspect current input", [currentReceipt]),
    ).kind, "ACCEPTED");
    const sealed = value.store.trySeal({
      batchId: "B-CURRENT",
      expectedRevision: 1,
      reason: "MANUAL_SEND",
      targetStatus: "SEALED",
      promptText: "inspect current input",
      mode: "analyze",
      mediaDeadlineAt: null,
      sealedAt: value.at(20),
    });
    assert.equal(sealed.kind, "SEALED");

    // A second active Batch owns one unrelated file and a second Receipt for
    // the same physical file. The current Batch's exact Receipt must still win
    // without leaking the unrelated file into its Task.
    const sharedOtherReceipt = receipt(value, "R-OTHER-SHARED", 30, "A-CURRENT");
    const unrelatedOtherReceipt = receipt(value, "R-OTHER-ONLY", 31, "A-OTHER");
    assert.equal(value.store.acceptInbound(inboundCommand(
      value,
      "B-OTHER",
      "M-OTHER",
      30,
      null,
      [sharedOtherReceipt, unrelatedOtherReceipt],
    )).kind, "ACCEPTED");

    const dispatched = value.store.dispatch({
      batchId: "B-CURRENT",
      expectedRevision: 2,
      task: task(value, "T-CURRENT", "inspect current input", 40),
      dispatchedAt: value.at(40),
      admission: {
        maxQueuedTasks: 5,
        maxAttachmentsPerTask: 5,
        maxTotalAttachmentBytes: 2_000_000,

      },
    });
    assert.equal(dispatched.kind, "DISPATCHED");

    const referenceRows = value.database.db.prepare(`
      SELECT attachment_id,source FROM task_attachment_refs
      WHERE task_id='T-CURRENT' ORDER BY attachment_id
    `).all() as Array<{ attachment_id: string; source: TaskAttachmentSource }>;
    assert.deepEqual(referenceRows.map((row) => [row.attachment_id, row.source]), [
      ["A-AUTO", "AUTO_SESSION_LIBRARY"],
      ["A-CURRENT", "BATCH_RECEIPT"],
      ["A-EXPLICIT", "EXPLICIT"],
    ]);
    assert.deepEqual(value.database.taskAttachments("T-CURRENT").map((item) => item.id).sort(), [
      "A-AUTO", "A-CURRENT", "A-EXPLICIT",
    ]);
    assert.equal(value.database.getAttachmentReceipt(currentReceipt.id)?.status, "CLAIMED");
    assert.equal(value.database.getAttachmentReceipt(sharedOtherReceipt.id)?.status, "READY");
    assert.equal(value.database.getAttachmentReceipt(unrelatedOtherReceipt.id)?.status, "READY");

    const snapshot = value.database.db.prepare(`
      SELECT input_batch_id,attachment_ids,receipt_ids,status,task_id
      FROM attachment_input_snapshots WHERE task_id='T-CURRENT'
    `).get() as Record<string, unknown>;
    assert.equal(snapshot.input_batch_id, "B-CURRENT");
    assert.deepEqual(JSON.parse(String(snapshot.receipt_ids)), [currentReceipt.id]);
    assert.deepEqual(JSON.parse(String(snapshot.attachment_ids)).sort(), ["A-AUTO", "A-EXPLICIT"]);
    assert.equal(snapshot.status, "CLAIMED");
    assert.equal(snapshot.task_id, "T-CURRENT");
  } finally {
    await cleanup(value);
  }
});

test("a successful file from a failed execution Batch needs explicit user opt-in before reuse", async () => {
  const value = await fixture("failed-suppression");
  try {
    createAttachment(value, "A-SURVIVOR");
    const ready = receipt(value, "R-SURVIVOR", 10, "A-SURVIVOR");
    const rejected = receipt(value, "R-REJECTED", 11, null);
    assert.equal(value.store.acceptInbound(inboundCommand(
      value,
      "B-FAILED",
      "M-FAILED",
      10,
      "inspect both files",
      [ready, rejected],
    )).kind, "ACCEPTED");
    assert.equal(value.store.trySeal({
      batchId: "B-FAILED",
      expectedRevision: 1,
      reason: "MANUAL_SEND",
      targetStatus: "WAITING_MEDIA",
      promptText: "inspect both files",
      mode: "analyze",
      mediaDeadlineAt: value.at(30_000),
      sealedAt: value.at(20),
    }).kind, "SEALED");
    assert.equal(value.database.transitionAttachmentReceipt(rejected.id, "REJECTED"), true);
    assert.equal(value.store.finalize({
      batchId: "B-FAILED",
      expectedRevision: 2,
      targetStatus: "FAILED",
      terminalReason: "ATTACHMENT_REJECTED",
      terminalAt: value.at(30),
    }).kind, "FINALIZED");

    assert.deepEqual(value.database.nextTaskAttachments(
      value.scope.senderIdentityId,
      value.scope.bridgeSessionId,
    ).map((item) => item.id), []);
    value.database.selectAttachmentForNextTask(
      value.scope.senderIdentityId,
      value.scope.bridgeSessionId,
      "A-SURVIVOR",
    );
    assert.deepEqual(value.database.nextTaskAttachments(
      value.scope.senderIdentityId,
      value.scope.bridgeSessionId,
    ).map((item) => item.id), ["A-SURVIVOR"]);
  } finally {
    await cleanup(value);
  }
});

test("a successful attachment-only Batch stores its files in the automatic session library", async () => {
  const value = await fixture("stored-library");
  try {
    createAttachment(value, "A-STORED");
    const ready = receipt(value, "R-STORED", 10, "A-STORED");
    assert.equal(value.store.acceptInbound(inboundCommand(
      value,
      "B-STORED",
      "M-STORED",
      10,
      null,
      [ready],
    )).kind, "ACCEPTED");
    assert.equal(value.store.trySeal({
      batchId: "B-STORED",
      expectedRevision: 1,
      reason: "MANUAL_SEND",
      targetStatus: "SEALED",
      promptText: null,
      mode: null,
      mediaDeadlineAt: null,
      sealedAt: value.at(20),
    }).kind, "SEALED");
    assert.equal(value.store.finalize({
      batchId: "B-STORED",
      expectedRevision: 2,
      targetStatus: "STORED",
      terminalReason: null,
      terminalAt: value.at(30),
    }).kind, "FINALIZED");

    assert.deepEqual(value.database.nextTaskAttachments(
      value.scope.senderIdentityId,
      value.scope.bridgeSessionId,
    ).map((item) => item.id), ["A-STORED"]);
  } finally {
    await cleanup(value);
  }
});
