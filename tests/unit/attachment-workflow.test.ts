import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentService } from "../../src/attachments/service.js";
import type { SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { sha256 } from "../../src/utils/ids.js";
import { RetentionService } from "../../src/retention/service.js";
import { createLogger } from "../../src/utils/logger.js";
import { testConfig } from "../helpers.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(download?: (url: string) => Promise<{ buffer: Buffer; filename: string; contentType: string }>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-workflow-"));
  const config = testConfig(directory, path.join(directory, "state"));
  const db = new BridgeDatabase(path.join(config.stateDir, "test.sqlite"));
  db.initialize();
  const now = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-1", sessionKey: "test", installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1",
    projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
  };
  db.createSession(session);
  const service = new AttachmentService(config, db, { download: download ?? (async (url) => ({ buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" })) });
  const register = (name: string) => service.register(session.senderId, session, { type: "file", url: `https://files.invalid/${name}?sign=private-signature`, aesKey: "private-aes", originalName: `${name}.txt` });
  const capture = () => db.captureAttachmentInput(session.senderId, session.id);
  const pending = () => db.pendingAttachments(session.senderId, session.id);
  const task = (id: string): TaskRecord => ({
    id, sessionId: session.id, senderId: session.senderId, projectAlias: "test", prompt: "inspect", mode: "analyze", status: "QUEUED", phase: "queued",
    codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test",
    worktreePath: null, worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: now,
    updatedAt: now, startedAt: null, finishedAt: null,
  });
  return { directory, config, db, service, session, register, capture, pending, task, async close() {
    await service.awaitIdle(session.id);
    service.stop();
    db.close();
    await rm(directory, { recursive: true, force: true });
  } };
}

test("registration precedes I/O; a frozen snapshot waits for its own receipt, not a later download", async () => {
  const firstGate = deferred();
  const laterGate = deferred();
  let calls = 0;
  const f = await fixture(async (url) => {
    calls += 1;
    await (url.includes("first") ? firstGate.promise : laterGate.promise);
    return { buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" };
  });
  try {
    const first = f.register("first");
    assert.equal(calls, 0);
    assert.equal(f.db.getAttachmentReceipt(first.receipt.id)?.status, "RECEIVING");
    const snapshot = f.capture();
    const waiting = f.service.awaitSnapshot(snapshot, 500);
    const later = f.register("later");
    firstGate.resolve();
    const files = await waiting;
    assert.equal(files.length, 1);
    assert.equal(files[0]?.id, first.receipt.id);
    f.db.createTask(f.task("T-1"), snapshot.id);
    assert.equal(f.db.getAttachmentReceipt(later.receipt.id)?.status, "RECEIVING");
    laterGate.resolve();
    const extra = await later.completion;
    assert.deepEqual(f.db.taskAttachments("T-1").map((item) => item.id), [files[0]!.id]);
    assert.deepEqual(f.pending().map((item) => item.id), [files[0]!.id, extra.id]);
    assert.deepEqual(f.db.nextTaskAttachments(f.session.senderId, f.session.id).map((item) => item.id), [extra.id]);
    assert.equal(f.db.attachmentMissedLatestInput(f.session.id, [later.receipt.id]), true);
    assert.equal(f.db.attachmentMissedLatestInput(f.session.id, [first.receipt.id]), false);
  } finally { firstGate.resolve(); laterGate.resolve(); await f.close(); }
});

test("prepared registration performs no download until its Receipt transaction commits", async () => {
  let calls = 0;
  const f = await fixture(async (url) => {
    calls += 1;
    return { buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" };
  });
  try {
    const orphan = f.service.prepareRegistration(f.session.senderId, f.session, {
      type: "file", url: "https://files.invalid/orphan", aesKey: "private-aes", originalName: "orphan.txt",
    });
    assert.equal(calls, 0);
    assert.equal(f.db.getAttachmentReceipt(orphan.receipt.id), null);
    assert.throws(() => f.service.startRegistration(orphan), /must be committed/u);
    assert.equal(calls, 0);

    const prepared = f.service.prepareRegistration(f.session.senderId, f.session, {
      type: "file", url: "https://files.invalid/committed", aesKey: "private-aes", originalName: "committed.txt",
    });
    f.db.transaction(() => f.db.createAttachmentReceipt(prepared.receipt));
    const callbacks: Array<{ batchId: string; receiptId: string }> = [];
    const started = f.service.startRegistration(prepared, {
      batchId: "B-COMMITTED",
      onSettled(event) { callbacks.push(event); },
    });
    const file = await started.completion;
    assert.equal(calls, 1);
    assert.equal(file.id, prepared.receipt.id);
    assert.deepEqual(callbacks, [{ batchId: "B-COMMITTED", receiptId: prepared.receipt.id }]);
    assert.throws(() => f.service.startRegistration(prepared), /already started/u);
  } finally { await f.close(); }
});

test("no receiving input means no grace period and a later file cannot enter that task", async () => {
  const f = await fixture();
  try {
    const snapshot = f.capture();
    const later = await f.register("later").completion;
    assert.deepEqual(await f.service.awaitSnapshot(snapshot), []);
    f.db.createTask(f.task("T-EMPTY"), snapshot.id);
    assert.equal(f.db.taskAttachments("T-EMPTY").length, 0);
    assert.equal(f.pending()[0]?.id, later.id);
  } finally { await f.close(); }
});

test("bounded input wait aborts only the submission; download can still become ready", async () => {
  const gate = deferred();
  const f = await fixture(async () => { await gate.promise; return { buffer: Buffer.from("hello"), filename: "notes.txt", contentType: "text/plain" }; });
  try {
    const registration = f.register("slow");
    const snapshot = f.capture();
    await assert.rejects(f.service.awaitSnapshot(snapshot, 10), /本条任务未提交.*等待已结束/u);
    assert.equal(f.db.db.prepare("SELECT status FROM attachment_input_snapshots WHERE id=?").get(snapshot.id)?.status, "ABORTED");
    gate.resolve();
    await registration.completion;
    assert.equal(f.pending().length, 1);
    assert.equal((await f.service.awaitSnapshot(f.capture())).length, 1);
  } finally { gate.resolve(); await f.close(); }
});

test("failed receipts remain diagnosable without poisoning later tasks; ready files survive", async () => {
  const f = await fixture(async (url) => {
    if (url.includes("bad")) throw new Error("download error with private-aes");
    return { buffer: Buffer.from("good"), filename: "good.txt", contentType: "text/plain" };
  });
  try {
    const good = await f.register("good").completion;
    const bad = f.register("bad");
    await assert.rejects(bad.completion);
    const input = f.capture();
    assert.deepEqual((await f.service.awaitSnapshot(input)).map((item) => item.id), [good.id]);
    f.db.createTask(f.task("T-GOOD"), input.id);
    const preview = f.service.previewClear(f.session, true);
    assert.equal(preview.names.length, 1);
    assert.match(preview.names[0]!, /bad/u);
    assert.equal(f.db.getAttachmentReceipt(bad.receipt.id)?.status, "REJECTED");
    const result = await f.service.confirmClear(f.session, preview.token);
    assert.equal(result.receipts, 1);
    assert.equal(result.files, 0);
    await access(good.safePath);
    assert.deepEqual(await f.service.awaitSnapshot(f.capture()), []);
    f.db.selectAttachmentForNextTask(f.session.senderId, f.session.id, good.id);
    assert.deepEqual((await f.service.awaitSnapshot(f.capture())).map((item) => item.id), [good.id]);
  } finally { await f.close(); }
});

test("clear preview freezes targets, survives completion before confirmation, and is one-use", async () => {
  const gate = deferred();
  const f = await fixture(async (url) => { if (url.includes("first")) await gate.promise; return { buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" }; });
  try {
    const first = f.register("first");
    const preview = f.service.previewClear(f.session);
    assert.equal(f.db.getAttachmentReceipt(first.receipt.id)?.status, "RECEIVING");
    gate.resolve();
    const a = await first.completion;
    const b = await f.register("second").completion;
    await access(a.safePath);
    assert.equal((await f.service.confirmClear(f.session, preview.token)).files, 1);
    await assert.rejects(access(a.safePath));
    await access(b.safePath);
    await assert.rejects(f.service.confirmClear(f.session, preview.token), /已使用/u);
    assert.deepEqual(f.pending().map((item) => item.id), [b.id]);
  } finally { gate.resolve(); await f.close(); }
});

test("revoking a receiving receipt prevents late completion from resurrecting its file", async () => {
  const gate = deferred();
  const entered = deferred();
  const f = await fixture(async () => { entered.resolve(); await gate.promise; return { buffer: Buffer.from("hello"), filename: "notes.txt", contentType: "text/plain" }; });
  try {
    const registered = f.register("slow");
    await entered.promise;
    const snapshot = f.capture();
    const preview = f.service.previewClear(f.session);
    await f.service.confirmClear(f.session, preview.token);
    gate.resolve();
    await assert.rejects(registered.completion, /撤销/u);
    await assert.rejects(f.service.awaitSnapshot(snapshot), /撤销/u);
    assert.equal(f.db.getAttachmentReceipt(registered.receipt.id)?.status, "CLEARED");
    assert.equal(f.pending().length, 0);
    assert.deepEqual(await readdir(path.join(f.config.stateDir, "attachments")).catch(() => []), []);
  } finally { gate.resolve(); await f.close(); }
});

test("task claiming wins over clear, and a competing snapshot cannot partially create a task", async () => {
  const f = await fixture();
  try {
    const file = await f.register("first").completion;
    const a = f.capture();
    const b = f.capture();
    const preview = f.service.previewClear(f.session);
    f.db.createTask(f.task("T-FIRST"), a.id);
    assert.throws(() => f.db.createTask(f.task("T-SECOND"), b.id), /其他任务快照使用/u);
    assert.equal(f.db.getTask("T-SECOND"), null);
    assert.equal((await f.service.confirmClear(f.session, preview.token)).files, 0);
    await access(file.safePath);
    assert.equal(f.db.taskAttachments("T-FIRST").length, 1);
  } finally { await f.close(); }
});

test("a later deduplicated receipt preserves content absent from the clear preview", async () => {
  const f = await fixture(async () => ({ buffer: Buffer.from("same"), filename: "notes.txt", contentType: "text/plain" }));
  try {
    const first = await f.register("first").completion;
    const preview = f.service.previewClear(f.session);
    assert.equal((await f.register("second").completion).id, first.id);
    const result = await f.service.confirmClear(f.session, preview.token);
    assert.equal(result.files, 0);
    await access(first.safePath);
    assert.equal(f.pending().length, 1);
    assert.equal((await f.service.awaitSnapshot(f.capture())).length, 1);
  } finally { await f.close(); }
});

test("confirmations are identity/session-bound, expire, and are superseded by new previews", async () => {
  const f = await fixture();
  try {
    const file = await f.register("first").completion;
    const preview = f.service.previewClear(f.session);
    await assert.rejects(f.service.confirmClear({ ...f.session, id: "S-OTHER" }, preview.token));
    await assert.rejects(f.service.confirmClear({ ...f.session, senderId: "intruder" }, preview.token));
    f.db.db.prepare("UPDATE attachment_clear_confirmations SET expires_at=? WHERE token_hash=?").run("2000-01-01", sha256(preview.token));
    await assert.rejects(f.service.confirmClear(f.session, preview.token));
    const older = f.service.previewClear(f.session);
    const newer = f.service.previewClear(f.session);
    await assert.rejects(f.service.confirmClear(f.session, older.token));
    await access(file.safePath);
    assert.equal((await f.service.confirmClear(f.session, newer.token)).files, 1);
  } finally { await f.close(); }
});

test("restart reconciliation rejects incomplete receipts, preserves ready files and contains no download credentials", async () => {
  const f = await fixture();
  try {
    const good = await f.register("good").completion;
    const receiving = { id: "F-INTERRUPTED", senderId: f.session.senderId, sessionId: f.session.id, originalName: "notes.txt", status: "RECEIVING" as const,
      attachmentId: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    f.db.createAttachmentReceipt(receiving);
    const input = f.capture();
    f.db.initialize();
    assert.equal(f.db.getAttachmentReceipt(receiving.id)?.status, "RECEIVING", "schema migration alone must not reconcile live work");
    assert.equal(f.db.recoverInterruptedAttachments(), 1);
    assert.equal(f.db.recoverInterruptedAttachments(), 0);
    assert.equal(f.db.getAttachmentReceipt(receiving.id)?.status, "REJECTED");
    assert.throws(() => f.db.snapshotAttachments(input.id, f.session.senderId, f.session.id), /失效/u);
    assert.equal(f.pending()[0]?.id, good.id);
    const dump = JSON.stringify(f.db.db.prepare("SELECT * FROM attachment_receipts").all());
    assert.doesNotMatch(dump, /private-signature|private-aes|https:\/\//u);
  } finally { await f.close(); }
});

test("expired receipts remain visible for diagnosis without poisoning later tasks", async () => {
  const f = await fixture();
  try {
    const file = await f.register("old").completion;
    f.db.db.prepare("UPDATE attachments SET expires_at='2000-01-01' WHERE id=?").run(file.id);
    assert.equal(f.db.pendingAttachmentReceipts(f.session.senderId, f.session.id)[0]?.status, "EXPIRED");
    assert.deepEqual(await f.service.awaitSnapshot(f.capture()), []);
    const preview = f.service.previewClear(f.session, true);
    assert.equal((await f.service.confirmClear(f.session, preview.token)).files, 1);
    assert.deepEqual(await f.service.awaitSnapshot(f.capture()), []);
  } finally { await f.close(); }
});

test("non-regular attachment paths are withdrawn without unlinking a symlink target", async () => {
  const f = await fixture();
  try {
    const file = await f.register("file").completion;
    const target = path.join(f.directory, "unrelated.txt");
    await writeFile(target, "keep");
    await unlink(file.safePath);
    await symlink(target, file.safePath);
    const preview = f.service.previewClear(f.session);
    const result = await f.service.confirmClear(f.session, preview.token);
    assert.equal(result.removalFailures, 1);
    assert.equal(f.pending().length, 0);
    await access(target);
  } finally { await f.close(); }
});

test("retention does not resurrect a claimed receipt after its historical file is removed", async () => {
  const f = await fixture();
  try {
    const file = await f.register("consumed").completion;
    const input = f.capture();
    f.db.createTask({ ...f.task("T-DONE"), status: "SUCCEEDED", finishedAt: new Date().toISOString() }, input.id);
    f.db.db.prepare("UPDATE attachments SET created_at='2000-01-01', expires_at='2000-01-02' WHERE id=?").run(file.id);
    await new RetentionService(f.config, f.db, createLogger("silent")).run();
    assert.equal(f.db.getAttachment(file.id), null);
    assert.equal(f.db.getAttachmentReceipt(file.id)?.status, "CLAIMED");
    assert.deepEqual(f.db.pendingAttachmentReceipts(f.session.senderId, f.session.id), []);
    assert.deepEqual(await f.service.awaitSnapshot(f.capture()), []);
  } finally { await f.close(); }
});

test("shutdown guards the downloader completion even after SQLite has been closed", async () => {
  const gate = deferred();
  const entered = deferred();
  const f = await fixture(async () => { entered.resolve(); await gate.promise; return { buffer: Buffer.from("unused"), filename: "notes.txt", contentType: "text/plain" }; });
  const file = f.register("slow");
  try {
    await entered.promise;
    f.service.stop();
    f.db.close();
    gate.resolve();
    await assert.rejects(file.completion, /服务正在停止/u);
    await f.service.awaitIdle(f.session.id);
  } finally {
    gate.resolve();
    await f.service.awaitIdle(f.session.id);
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("reopening SQLite preserves ready metadata, hashed confirmation and the exact input snapshot", async () => {
  const f = await fixture();
  const file = await f.register("ready").completion;
  const snapshot = f.capture();
  const preview = f.service.previewClear(f.session);
  f.service.stop();
  f.db.close();
  const reopened = new BridgeDatabase(path.join(f.config.stateDir, "test.sqlite"));
  const service = new AttachmentService(f.config, reopened);
  try {
    reopened.initialize();
    assert.equal(reopened.snapshotAttachments(snapshot.id, f.session.senderId, f.session.id)[0]?.id, file.id);
    const confirmations = JSON.stringify(reopened.db.prepare("SELECT * FROM attachment_clear_confirmations").all());
    assert.doesNotMatch(confirmations, new RegExp(preview.token));
    assert.match(confirmations, new RegExp(sha256(preview.token)));
    assert.equal((await service.confirmClear(f.session, preview.token)).files, 1);
  } finally {
    reopened.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
