import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AttachmentReceipt, AttachmentRecord, SessionRecord } from "../../src/domain/types.js";
import {
  InputBatchCoordinator,
  InputBatchCoordinatorStoppedError,
  type InputBatchDispatcher,
} from "../../src/input-batches/coordinator.js";
import {
  SqliteInputBatchStore,
  type AcceptInboundCommand,
  type InputBatchItemDraft,
} from "../../src/input-batches/store.js";
import type { InputBatchAggregate, InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { SqliteInputBatchMediaGate } from "../../src/input-batches/attachment-media.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { FakeInputBatchClock } from "../fakes/input-batch-clock.js";

const BASE_MS = Date.parse("2026-09-26T04:00:00.000Z");
const CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 14,
};

class RecordingDispatcher implements InputBatchDispatcher {
  readonly calls: InputBatchAggregate[] = [];
  readonly blockers = new Map<string, Promise<void>>();

  async dispatch(aggregate: InputBatchAggregate) {
    this.calls.push(aggregate);
    await this.blockers.get(aggregate.batch.id);
    return { kind: "DISPATCHED" as const, taskId: `T-${aggregate.batch.id}` };
  }
}

interface Fixture {
  readonly directory: string;
  readonly database: BridgeDatabase;
  readonly store: SqliteInputBatchStore;
  readonly clock: FakeInputBatchClock;
  readonly dispatcher: RecordingDispatcher;
  readonly coordinator: InputBatchCoordinator;
}

async function fixture(maxPromptChars = 20_000): Promise<Fixture> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-coordinator-"));
  const database = new BridgeDatabase(path.join(directory, "test.sqlite"));
  database.initialize();
  const store = new SqliteInputBatchStore(database);
  const clock = new FakeInputBatchClock(BASE_MS);
  const dispatcher = new RecordingDispatcher();
  const coordinator = new InputBatchCoordinator(store, {
    maxPromptChars,
    clock,
    dispatcher,
    mediaGate: new SqliteInputBatchMediaGate(database, () => clock.now()),
  });
  return { directory, database, store, clock, dispatcher, coordinator };
}

async function cleanup(value: Fixture): Promise<void> {
  await value.coordinator.stop();
  value.database.close();
  await rm(value.directory, { recursive: true, force: true });
}

function createScope(database: BridgeDatabase, suffix: string): { scope: InputBatchScope; scopeKeyHash: string } {
  const scope: InputBatchScope = {
    installationId: "installation",
    channelAccountId: "bot",
    conversationScopeId: `conversation-${suffix}`,
    senderIdentityId: `sender-${suffix}`,
    projectAlias: "project",
    bridgeSessionId: `S-${suffix}`,
  };
  const now = new Date(BASE_MS).toISOString();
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
    createdAt: now,
    updatedAt: now,
  };
  database.createSession(session);
  return { scope, scopeKeyHash: `scope-${suffix}` };
}

function textCommand(
  target: { scope: InputBatchScope; scopeKeyHash: string },
  batchId: string,
  messageId: string,
  text: string,
  acceptedAt: string,
  config: InputBatchConfigSnapshot = CONFIG,
): AcceptInboundCommand {
  return command(target, batchId, messageId, [{
    id: `I-${messageId}`,
    partIndex: 0,
    kind: "TEXT",
    textContent: text,
    receivedAt: acceptedAt,
  }], acceptedAt, config);
}

function command(
  target: { scope: InputBatchScope; scopeKeyHash: string },
  batchId: string,
  messageId: string,
  items: readonly InputBatchItemDraft[],
  acceptedAt: string,
  config: InputBatchConfigSnapshot = CONFIG,
  receipts?: readonly AttachmentReceipt[],
): AcceptInboundCommand {
  const hasText = items.some((item) => item.kind === "TEXT");
  return {
    batch: {
      id: batchId,
      scope: target.scope,
      scopeKeyHash: target.scopeKeyHash,
      intentKind: hasText ? "EXECUTION" : "ATTACHMENT_ONLY",
      mode: hasText ? "analyze" : null,
      configSnapshot: config,
    },
    inbound: {
      uniqueKey: messageId,
      senderId: target.scope.senderIdentityId,
      messageId,
      messageType: hasText ? "text" : "image",
      receivedAt: acceptedAt,
    },
    items,
    ...(receipts ? { receipts } : {}),
    acceptedAt,
  };
}

function now(clock: FakeInputBatchClock): string {
  return clock.now().toISOString();
}

function receiptFor(target: { scope: InputBatchScope }, id: string, createdAt: string): AttachmentReceipt {
  return {
    id,
    senderId: target.scope.senderIdentityId,
    sessionId: target.scope.bridgeSessionId,
    originalName: `${id}.txt`,
    status: "RECEIVING",
    attachmentId: null,
    createdAt,
    // BridgeDatabase's attachment persistence guards intentionally use wall
    // time, while these coordinator tests use a deterministic fake clock.
    // Keep the fixture valid in both time domains so the test exercises Batch
    // media transitions rather than unrelated receipt-retention expiry.
    expiresAt: "2099-12-31T23:59:59.999Z",
  };
}

function completeReceipt(database: BridgeDatabase, receipt: AttachmentReceipt, suffix = receipt.id): AttachmentRecord {
  const attachment: AttachmentRecord = {
    id: `A-${suffix}`,
    senderId: receipt.senderId,
    sessionId: receipt.sessionId,
    taskId: null,
    originalName: `${suffix}.txt`,
    safePath: `/tmp/${suffix}.txt`,
    sha256: `sha-${suffix}`,
    sizeBytes: 4,
    mimeType: "text/plain",
    kind: "text",
    status: "PENDING",
    createdAt: receipt.createdAt,
    expiresAt: receipt.expiresAt,
  };
  database.completeAttachmentReceipt(receipt.id, attachment, true);
  return attachment;
}

async function settleCallbacks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("Coordinator replaces an OPEN timer after append and seals only at the persisted deadline", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "timer");
    await value.coordinator.accept({ command: textCommand(target, "B-TIMER", "M-TIMER-1", "first", now(value.clock)) });
    assert.equal(value.clock.pendingTimerCount(), 1);

    value.clock.advanceBy(4_000);
    await value.coordinator.accept({ command: textCommand(target, "B-UNUSED", "M-TIMER-2", "second", now(value.clock)) });
    assert.equal(value.clock.pendingTimerCount(), 1);

    value.clock.advanceBy(1_000);
    await settleCallbacks();
    assert.equal(value.dispatcher.calls.length, 0);
    assert.equal(value.store.getById("B-TIMER")?.batch.status, "OPEN");

    value.clock.advanceBy(4_000);
    await settleCallbacks();
    assert.deepEqual(value.dispatcher.calls.map((item) => item.batch.id), ["B-TIMER"]);
    assert.equal(value.store.getById("B-TIMER")?.batch.status, "SEALED");
    assert.equal(value.store.getById("B-TIMER")?.batch.promptText, "first\n\nsecond");
    assert.equal(value.clock.pendingTimerCount(), 0);
  } finally {
    await cleanup(value);
  }
});

test("timer and manual seal racing in one scope perform one CAS and one dispatch", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "race");
    await value.coordinator.accept({ command: textCommand(target, "B-RACE", "M-RACE", "run once", now(value.clock)) });

    value.clock.advanceBy(5_000);
    const manual = value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    await settleCallbacks();
    const manualResult = await manual;

    assert.equal(value.dispatcher.calls.length, 1);
    assert.equal(value.store.getById("B-RACE")?.batch.revision, 2);
    assert.equal(manualResult.kind, "UNCHANGED");
    assert.equal(value.clock.pendingTimerCount(), 0);
  } finally {
    await cleanup(value);
  }
});

test("different scopes remain independent while one dispatch is blocked", async () => {
  const value = await fixture();
  try {
    const first = createScope(value.database, "parallel-a");
    const second = createScope(value.database, "parallel-b");
    await value.coordinator.accept({ command: textCommand(first, "B-PARALLEL-A", "M-PARALLEL-A", "A", now(value.clock)) });
    await value.coordinator.accept({ command: textCommand(second, "B-PARALLEL-B", "M-PARALLEL-B", "B", now(value.clock)) });

    let releaseFirst!: () => void;
    value.dispatcher.blockers.set("B-PARALLEL-A", new Promise<void>((resolve) => { releaseFirst = resolve; }));
    const firstSeal = value.coordinator.forceSeal(first.scope, first.scopeKeyHash, "MANUAL_SEND");
    await settleCallbacks();
    assert.deepEqual(value.dispatcher.calls.map((item) => item.batch.id), ["B-PARALLEL-A"]);

    const secondSeal = value.coordinator.forceSeal(second.scope, second.scopeKeyHash, "MANUAL_SEND");
    await settleCallbacks();
    assert.deepEqual(value.dispatcher.calls.map((item) => item.batch.id), ["B-PARALLEL-A", "B-PARALLEL-B"]);
    assert.equal((await secondSeal).kind, "SEALED");

    releaseFirst();
    assert.equal((await firstSeal).kind, "SEALED");
  } finally {
    await cleanup(value);
  }
});

test("attachment-only input waits for the hard deadline, then fails closed on media timeout", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media");
    const acceptedAt = now(value.clock);
    const receipt: AttachmentReceipt = {
      id: "R-MEDIA",
      senderId: target.scope.senderIdentityId,
      sessionId: target.scope.bridgeSessionId,
      originalName: "image.png",
      status: "RECEIVING",
      attachmentId: null,
      createdAt: acceptedAt,
      expiresAt: new Date(BASE_MS + 120_000).toISOString(),
    };
    await value.coordinator.accept({
      command: command(target, "B-MEDIA", "M-MEDIA", [{
        id: "I-MEDIA",
        partIndex: 0,
        kind: "ATTACHMENT",
        receiptId: receipt.id,
        receivedAt: acceptedAt,
      }], acceptedAt, CONFIG, [receipt]),
    });

    value.clock.advanceBy(5_000);
    await settleCallbacks();
    assert.equal(value.store.getById("B-MEDIA")?.batch.status, "OPEN");
    assert.equal(value.clock.pendingTimerCount(), 1);

    value.clock.advanceBy(15_000);
    await settleCallbacks();
    assert.equal(value.store.getById("B-MEDIA")?.batch.status, "WAITING_MEDIA");
    assert.equal(value.clock.pendingTimerCount(), 1);

    value.clock.advanceBy(30_000);
    await settleCallbacks();
    const failed = value.store.getById("B-MEDIA");
    assert.equal(failed?.batch.status, "FAILED");
    assert.equal(failed?.batch.terminalReason, "MEDIA_TIMEOUT");
    assert.equal(value.clock.pendingTimerCount(), 0);
  } finally {
    await cleanup(value);
  }
});

test("an executable Batch dispatches once after its exact Receipts become READY out of order", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-ready");
    const acceptedAt = now(value.clock);
    const first = receiptFor(target, "R-MEDIA-READY-1", acceptedAt);
    const second = receiptFor(target, "R-MEDIA-READY-2", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-READY", "M-MEDIA-READY", [
        { id: "I-MEDIA-TEXT", partIndex: 0, kind: "TEXT", textContent: "inspect both", receivedAt: acceptedAt },
        { id: "I-MEDIA-FIRST", partIndex: 1, kind: "ATTACHMENT", receiptId: first.id, receivedAt: acceptedAt },
        { id: "I-MEDIA-SECOND", partIndex: 2, kind: "ATTACHMENT", receiptId: second.id, receivedAt: acceptedAt },
      ], acceptedAt, CONFIG, [first, second]),
    });
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    assert.equal(value.store.getById("B-MEDIA-READY")?.batch.status, "WAITING_MEDIA");

    completeReceipt(value.database, second);
    await value.coordinator.mediaSettled("B-MEDIA-READY", second.id);
    assert.equal(value.store.getById("B-MEDIA-READY")?.batch.status, "WAITING_MEDIA");
    assert.equal(value.dispatcher.calls.length, 0);

    completeReceipt(value.database, first);
    await value.coordinator.mediaSettled("B-MEDIA-READY", first.id);
    await value.coordinator.mediaSettled("B-MEDIA-READY", second.id);
    assert.equal(value.store.getById("B-MEDIA-READY")?.batch.status, "SEALED");
    assert.deepEqual(value.dispatcher.calls.map((item) => item.batch.id), ["B-MEDIA-READY"]);
    assert.deepEqual(value.dispatcher.calls[0]?.items.map((item) => item.id), [
      "I-MEDIA-TEXT", "I-MEDIA-FIRST", "I-MEDIA-SECOND",
    ]);
    assert.equal(value.clock.pendingTimerCount(), 0);
  } finally {
    await cleanup(value);
  }
});

test("an executable Batch fails instead of silently dropping a rejected Receipt", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-rejected");
    const acceptedAt = now(value.clock);
    const receipt = receiptFor(target, "R-MEDIA-REJECTED", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-REJECTED", "M-MEDIA-REJECTED", [
        { id: "I-REJECTED-TEXT", partIndex: 0, kind: "TEXT", textContent: "inspect", receivedAt: acceptedAt },
        { id: "I-REJECTED-FILE", partIndex: 1, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: acceptedAt },
      ], acceptedAt, CONFIG, [receipt]),
    });
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    assert.equal(value.database.transitionAttachmentReceipt(receipt.id, "REJECTED"), true);
    await value.coordinator.mediaSettled("B-MEDIA-REJECTED", receipt.id);

    const failed = value.store.getById("B-MEDIA-REJECTED");
    assert.equal(failed?.batch.status, "FAILED");
    assert.equal(failed?.batch.terminalReason, "ATTACHMENT_REJECTED");
    assert.equal(value.dispatcher.calls.length, 0);
  } finally {
    await cleanup(value);
  }
});

test("attachment-only partial success is STORED with a public partial-failure reason", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-partial");
    const acceptedAt = now(value.clock);
    const ready = receiptFor(target, "R-MEDIA-PARTIAL-READY", acceptedAt);
    const rejected = receiptFor(target, "R-MEDIA-PARTIAL-REJECTED", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-PARTIAL", "M-MEDIA-PARTIAL", [
        { id: "I-PARTIAL-READY", partIndex: 0, kind: "ATTACHMENT", receiptId: ready.id, receivedAt: acceptedAt },
        { id: "I-PARTIAL-REJECTED", partIndex: 1, kind: "ATTACHMENT", receiptId: rejected.id, receivedAt: acceptedAt },
      ], acceptedAt, CONFIG, [ready, rejected]),
    });
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    completeReceipt(value.database, ready);
    assert.equal(value.database.transitionAttachmentReceipt(rejected.id, "REJECTED"), true);
    await value.coordinator.mediaSettled("B-MEDIA-PARTIAL", rejected.id);

    const stored = value.store.getById("B-MEDIA-PARTIAL");
    assert.equal(stored?.batch.status, "STORED");
    assert.equal(stored?.batch.terminalReason, "PARTIAL_ATTACHMENT_FAILURE");
    assert.equal(value.dispatcher.calls.length, 0);
  } finally {
    await cleanup(value);
  }
});

test("attachment-only media timeout stores completed files as a partial success", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-partial-timeout");
    const acceptedAt = now(value.clock);
    const ready = receiptFor(target, "R-MEDIA-TIMEOUT-READY", acceptedAt);
    const pending = receiptFor(target, "R-MEDIA-TIMEOUT-PENDING", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-PARTIAL-TIMEOUT", "M-MEDIA-PARTIAL-TIMEOUT", [
        { id: "I-TIMEOUT-READY", partIndex: 0, kind: "ATTACHMENT", receiptId: ready.id, receivedAt: acceptedAt },
        { id: "I-TIMEOUT-PENDING", partIndex: 1, kind: "ATTACHMENT", receiptId: pending.id, receivedAt: acceptedAt },
      ], acceptedAt, CONFIG, [ready, pending]),
    });
    completeReceipt(value.database, ready);
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    assert.equal(value.store.getById("B-MEDIA-PARTIAL-TIMEOUT")?.batch.status, "WAITING_MEDIA");

    value.clock.advanceBy(CONFIG.mediaWaitMs);
    await settleCallbacks();

    const stored = value.store.getById("B-MEDIA-PARTIAL-TIMEOUT");
    assert.equal(stored?.batch.status, "STORED");
    assert.equal(stored?.batch.terminalReason, "PARTIAL_ATTACHMENT_FAILURE");
    assert.deepEqual(value.database.nextTaskAttachments(
      target.scope.senderIdentityId,
      target.scope.bridgeSessionId,
    ).map((item) => item.id), [`A-${ready.id}`]);
    assert.equal(value.dispatcher.calls.length, 0);
  } finally {
    await cleanup(value);
  }
});

test("attachment-only READY media is stored without dispatch and remains immune to duplicate callbacks", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-stored");
    const acceptedAt = now(value.clock);
    const receipt = receiptFor(target, "R-MEDIA-STORED", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-STORED", "M-MEDIA-STORED", [{
        id: "I-MEDIA-STORED", partIndex: 0, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: acceptedAt,
      }], acceptedAt, CONFIG, [receipt]),
    });
    completeReceipt(value.database, receipt);
    await value.coordinator.mediaSettled("B-MEDIA-STORED", receipt.id);
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    await value.coordinator.mediaSettled("B-MEDIA-STORED", receipt.id);

    assert.equal(value.store.getById("B-MEDIA-STORED")?.batch.status, "STORED");
    assert.equal(value.store.getById("B-MEDIA-STORED")?.batch.terminalReason, null);
    assert.equal(value.dispatcher.calls.length, 0);
  } finally {
    await cleanup(value);
  }
});

test("late READY media is retained without resurrecting a Batch that timed out", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "media-late");
    const acceptedAt = now(value.clock);
    const receipt = receiptFor(target, "R-MEDIA-LATE", acceptedAt);
    await value.coordinator.accept({
      command: command(target, "B-MEDIA-LATE", "M-MEDIA-LATE", [
        { id: "I-LATE-TEXT", partIndex: 0, kind: "TEXT", textContent: "inspect", receivedAt: acceptedAt },
        { id: "I-LATE-FILE", partIndex: 1, kind: "ATTACHMENT", receiptId: receipt.id, receivedAt: acceptedAt },
      ], acceptedAt, CONFIG, [receipt]),
    });
    await value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    value.clock.advanceBy(CONFIG.mediaWaitMs);
    await settleCallbacks();
    assert.equal(value.store.getById("B-MEDIA-LATE")?.batch.status, "FAILED");

    const attachment = completeReceipt(value.database, receipt);
    await value.coordinator.mediaSettled("B-MEDIA-LATE", receipt.id);
    assert.equal(value.store.getById("B-MEDIA-LATE")?.batch.status, "FAILED");
    assert.equal(value.database.getAttachment(attachment.id)?.status, "AVAILABLE");
    assert.equal(value.dispatcher.calls.length, 0);
  } finally {
    await cleanup(value);
  }
});

test("capacity counts inbound events, preserves multipart callbacks and rolls atomically", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "capacity");
    const config = { ...CONFIG, maxItems: 2 };
    const firstAt = now(value.clock);
    const firstItems: InputBatchItemDraft[] = [0, 1, 2].map((partIndex) => ({
      id: `I-CAPACITY-${partIndex}`,
      partIndex,
      kind: "TEXT" as const,
      textContent: `part-${partIndex}`,
      receivedAt: firstAt,
    }));
    const first = await value.coordinator.accept({
      command: command(target, "B-CAPACITY", "M-CAPACITY-1", firstItems, firstAt, config),
    });
    assert.equal(first.kind, "ACCEPTED");
    assert.equal(value.store.getById("B-CAPACITY")?.eventCount, 1);
    assert.equal(value.store.getById("B-CAPACITY")?.items.length, 3);

    value.clock.advanceBy(1_000);
    await value.coordinator.accept({
      command: textCommand(target, "B-UNUSED", "M-CAPACITY-2", "second event", now(value.clock), config),
    });
    assert.equal(value.store.getById("B-CAPACITY")?.eventCount, 2);

    value.clock.advanceBy(1_000);
    const rolled = await value.coordinator.accept({
      command: textCommand(target, "B-CAPACITY-NEXT", "M-CAPACITY-3", "third event", now(value.clock), config),
    });
    assert.equal(rolled.kind, "ACCEPTED");
    if (rolled.kind !== "ACCEPTED") throw new Error("capacity rollover fixture failed");
    assert.equal(rolled.rolledBatchId, "B-CAPACITY");
    assert.equal(rolled.aggregate.batch.id, "B-CAPACITY-NEXT");
    assert.equal(value.store.getById("B-CAPACITY")?.batch.sealReason, "CAPACITY");
    assert.deepEqual(value.dispatcher.calls.map((item) => item.batch.id), ["B-CAPACITY"]);
    assert.equal(value.clock.pendingTimerCount(), 1);
  } finally {
    await cleanup(value);
  }
});

test("prompt capacity rolls the current Batch without splitting the incoming callback", async () => {
  const value = await fixture(10);
  try {
    const target = createScope(value.database, "prompt-capacity");
    await value.coordinator.accept({
      command: textCommand(target, "B-PROMPT-CAPACITY", "M-PROMPT-CAPACITY-1", "12345678", now(value.clock)),
    });
    value.clock.advanceBy(1_000);
    const rolled = await value.coordinator.accept({
      command: textCommand(target, "B-PROMPT-CAPACITY-NEXT", "M-PROMPT-CAPACITY-2", "1234", now(value.clock)),
    });

    assert.equal(rolled.kind, "ACCEPTED");
    if (rolled.kind !== "ACCEPTED") throw new Error("prompt rollover fixture failed");
    assert.equal(rolled.rolledBatchId, "B-PROMPT-CAPACITY");
    assert.equal(value.store.getById("B-PROMPT-CAPACITY")?.batch.sealReason, "CAPACITY");
    assert.equal(value.store.getById("B-PROMPT-CAPACITY-NEXT")?.items[0]?.textContent, "1234");
  } finally {
    await cleanup(value);
  }
});

test("inbound idempotency wins before retry payload validation", async () => {
  const value = await fixture(5);
  try {
    const target = createScope(value.database, "duplicate");
    await value.coordinator.accept({
      command: textCommand(target, "B-DUPLICATE", "M-DUPLICATE", "12345", now(value.clock)),
    });
    const duplicate = await value.coordinator.accept({
      command: textCommand(target, "B-DUPLICATE-RETRY", "M-DUPLICATE", "payload is now too long", now(value.clock)),
    });
    assert.deepEqual(duplicate, {
      kind: "DUPLICATE",
      inboundUniqueKey: "M-DUPLICATE",
      batchId: "B-DUPLICATE",
    });
    assert.equal(value.store.getById("B-DUPLICATE")?.eventCount, 1);
  } finally {
    await cleanup(value);
  }
});

test("status and cancel are scoped, scrub input and remove the timer", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "cancel");
    await value.coordinator.accept({ command: textCommand(target, "B-CANCEL", "M-CANCEL", "private text", now(value.clock)) });
    assert.equal((await value.coordinator.status(target.scope, target.scopeKeyHash))?.batch.id, "B-CANCEL");

    const cancelled = await value.coordinator.cancel(target.scope, target.scopeKeyHash);
    assert.equal(cancelled.kind, "CANCELLED");
    assert.equal(value.store.getById("B-CANCEL")?.items[0]?.textContent, null);
    assert.equal(value.clock.pendingTimerCount(), 0);
    assert.equal(await value.coordinator.status(target.scope, target.scopeKeyHash), null);
    assert.equal((await value.coordinator.cancel(target.scope, target.scopeKeyHash)).kind, "NO_ACTIVE");
  } finally {
    await cleanup(value);
  }
});

test("stop cancels every timer, waits for work and rejects new mutations", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "stop");
    await value.coordinator.accept({ command: textCommand(target, "B-STOP", "M-STOP", "pending", now(value.clock)) });
    assert.equal(value.clock.pendingTimerCount(), 1);

    await value.coordinator.stop();
    assert.equal(value.clock.pendingTimerCount(), 0);
    await assert.rejects(
      value.coordinator.accept({ command: textCommand(target, "B-STOP-2", "M-STOP-2", "rejected", now(value.clock)) }),
      InputBatchCoordinatorStoppedError,
    );
    await assert.rejects(
      value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND"),
      InputBatchCoordinatorStoppedError,
    );
    assert.equal(value.store.getById("B-STOP")?.batch.status, "OPEN");
  } finally {
    await cleanup(value);
  }
});

test("concurrent stop callers await the same in-flight scope operation", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "stop-idempotent");
    await value.coordinator.accept({
      command: textCommand(target, "B-STOP-IDEMPOTENT", "M-STOP-IDEMPOTENT", "pending", now(value.clock)),
    });
    let releaseDispatch!: () => void;
    value.dispatcher.blockers.set("B-STOP-IDEMPOTENT", new Promise<void>((resolve) => { releaseDispatch = resolve; }));
    const seal = value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND");
    await settleCallbacks();

    let secondStopped = false;
    const firstStop = value.coordinator.stop();
    const secondStop = value.coordinator.stop().then(() => { secondStopped = true; });
    await settleCallbacks();
    assert.equal(secondStopped, false);

    releaseDispatch();
    await Promise.all([seal, firstStop, secondStop]);
    assert.equal(secondStopped, true);
  } finally {
    await cleanup(value);
  }
});

test("a rejected operation does not poison the same scope serial tail", async () => {
  const value = await fixture();
  try {
    const target = createScope(value.database, "rejection");
    await value.coordinator.accept({ command: textCommand(target, "B-REJECTION", "M-REJECTION", "one", now(value.clock)) });
    value.dispatcher.blockers.set("B-REJECTION", Promise.reject(new Error("dispatcher unavailable")));
    await assert.rejects(
      value.coordinator.forceSeal(target.scope, target.scopeKeyHash, "MANUAL_SEND"),
      /dispatcher unavailable/u,
    );
    assert.equal((await value.coordinator.status(target.scope, target.scopeKeyHash))?.batch.status, "SEALED");
  } finally {
    await cleanup(value);
  }
});
