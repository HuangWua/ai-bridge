import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assistantScope } from "../../src/domain/assistant.js";
import { OutboxWorker } from "../../src/delivery/outbox.js";
import type { SessionRecord, TaskRecord } from "../../src/domain/types.js";
import type { ArtifactRecord } from "../../src/storage/database.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { createLogger } from "../../src/utils/logger.js";
import { captureLogger, FakeWeCom, testConfig, waitFor } from "../helpers.js";
import { trackedSend } from "../../src/delivery/tracker.js";
import { sha256 } from "../../src/utils/ids.js";
import { DeliveryFailure } from "../../src/adapters/wecom/types.js";
import { parseDurableTarget, serializeDurableTarget } from "../../src/channels/target.js";

const sharedScope = assistantScope(testConfig("/fixture", "/fixture/state"));

async function createTaskWithArtifact(database: BridgeDatabase, state: string, taskId: string): Promise<{
  task: TaskRecord;
  artifact: ArtifactRecord;
  filePath: string;
}> {
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: `S-${taskId}`, sessionKey: `key-${taskId}`, installationId: "test-installation", botId: "b", senderId: "u", channelKey: "u",
    projectAlias: sharedScope, sessionAlias: "member-default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  const task: TaskRecord = {
    id: taskId, sessionId: session.id, senderId: "u", projectAlias: sharedScope, prompt: "test", mode: "analyze",
    status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
    resultText: "done", errorText: null, deliveryStatus: "FAILED", createdAt: timestamp, updatedAt: timestamp,
    startedAt: timestamp, finishedAt: timestamp,
  };
  const filePath = path.join(state, "tasks", taskId, "output", "result.md");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "result");
  const artifact: ArtifactRecord = {
    id: `R-${taskId}`, taskId, safePath: filePath, sha256: sha256("result"), sizeBytes: 6,
    mimeType: "text/markdown", deliveryStatus: "PENDING", createdAt: timestamp,
  };
  database.createSession(session);
  database.createTask(task);
  database.createArtifact(artifact);
  return { task, artifact, filePath };
}

test("two workers claim a durable SENDING row once, and ACK stores a payload-free attempt", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-send-claim-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  db.initialize();
  const other = new BridgeDatabase(db.filePath);
  other.initialize();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  class GatedWeCom extends FakeWeCom {
    calls = 0;
    override async sendProactiveFile(): Promise<void> { this.calls++; await gate; }
  }
  const wecom = new GatedWeCom();
  const { logger, records } = captureLogger();
  let first: Promise<void> | undefined;
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(db, config.stateDir, "T-CLAIM");
    db.enqueueOutbox({ id: "O-CLAIM", taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file", payload: JSON.stringify({ path: filePath, filename: "result.md" }), nextAttemptAt: new Date().toISOString() });
    first = new OutboxWorker(config, db, wecom, logger, "b").flush();
    await waitFor(() => wecom.calls === 1);
    assert.equal((other.db.prepare("SELECT status FROM outbox").get() as { status: string }).status, "SENDING");
    assert.equal(other.hasSendingDelivery(task.id), true);
    // Opening/initializing another handle does not run startup recovery.
    await new OutboxWorker(config, other, wecom, logger, "b").flush();
    assert.equal(wecom.calls, 1);
    release(); await first;
    const attempt = other.db.prepare("SELECT * FROM delivery_attempts").get()!;
    assert.equal(attempt.outcome, "ACKED");
    assert.equal(attempt.template_version, "classic-v3");
    assert.equal(typeof attempt.duration_ms, "number");
    assert.equal(Object.hasOwn(attempt, "payload"), false);
    assert.equal(other.getTask(task.id)?.deliveryStatus, "DELIVERED");
    assert.equal(records.filter((entry) => entry.event === "outbox.delivery.started").length, 1);
    const completed = records.filter((entry) => entry.event === "outbox.delivery.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.taskId, task.id);
    assert.equal(completed[0]!.artifactId, artifact.id);
    assert.equal(completed[0]!.outcome, "succeeded");
    assert.ok(Number(completed[0]!.durationMs) >= 0);
    assert.doesNotMatch(JSON.stringify(records), /result\.md|"payload"|"senderId"|"filename"/u);
  } finally { release(); await first; other.close(); db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("restart converts unfinished sends and recorded approvals to uncertainty without replay", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-send-restart-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  let db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  db.initialize();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(db, config.stateDir, "T-RESTART");
    const intent = { intentId: "logical-file", taskId: task.id, artifactId: artifact.id, channelKind: "proactive-file" };
    db.enqueueOutbox({ id: "O-RESTART", ...intent, senderId: "u", kind: "file", payload: JSON.stringify({ path: filePath, filename: "result.md" }), nextAttemptAt: new Date().toISOString() });
    assert.equal(db.claimOutbox(db.pendingOutbox()[0]!), true);
    assert.equal(db.beginSend({ ...intent, id: "send-before-crash" }), true);
    for (const id of ["A-PENDING", "A-APPLYING"]) {
      db.createApproval({ id, taskId: task.id, senderId: "u", serverRequestId: id, requestType: "command", summary: "safe", summaryHash: sha256("safe"), tokenHash: "hash", status: "PENDING", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), resolvedAt: null });
      assert.equal(db.resolveApproval(id, "u", "hash", "APPROVED"), true);
    }
    assert.equal(db.claimApprovalApplication("A-APPLYING"), true);
    db.close();
    db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
    db.initialize();
    db.recoverInterruptedTasks();
    assert.equal(db.recoverInterruptedDeliveries(), 1);
    assert.equal(db.recoverInterruptedDeliveries(), 0);
    assert.equal(db.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
    assert.equal(db.listArtifacts(task.id)[0]?.deliveryStatus, "UNCERTAIN");
    for (const id of ["A-PENDING", "A-APPLYING"]) {
      assert.equal(db.getApproval(id)?.status, "APPROVED");
      assert.equal(db.approvalApplication(id), "UNCERTAIN");
      assert.equal(db.claimApprovalApplication(id), false);
    }
    const wecom = new FakeWeCom();
    await new OutboxWorker(config, db, wecom, createLogger("silent"), "b").flush();
    await assert.rejects(trackedSend(db, intent, () => wecom.sendProactiveFile("u", filePath, "result.md")), /replay prevented/);
    assert.equal(wecom.proactiveFiles.length, 0);
    // A new explicit user request is a new logical intent, not automatic replay.
    await trackedSend(db, { ...intent, intentId: "explicit-request" }, () => wecom.sendProactiveFile("u", filePath, "result.md"));
    assert.equal(wecom.proactiveFiles.length, 1);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("restart resumes a never-attempted file without claiming a missing final-text ACK", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-file-pending-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  let db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  db.initialize();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(db, config.stateDir, "T-PENDING");
    db.updateTask(task.id, { deliveryStatus: "PENDING" });
    // The final text was submitted and its ACK was lost. The separate file
    // had no send attempt before the crash.
    assert.equal(db.beginSend({ id: "text-before-crash", intentId: task.id + ":final", taskId: task.id,
      artifactId: null, channelKind: "reply-text" }), true);
    db.enqueueOutbox({ id: "O-PENDING", intentId: `${task.id}:file:${artifact.id}`, taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file", payload: JSON.stringify({ path: filePath, filename: "result.md" }), nextAttemptAt: new Date().toISOString() });
    db.close();
    db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite")); db.initialize();
    db.recoverInterruptedTasks(); db.recoverInterruptedDeliveries();
    const wecom = new FakeWeCom();
    const worker = new OutboxWorker(config, db, wecom, createLogger("silent"), "b");
    await worker.flush(); await worker.flush();
    assert.equal(wecom.proactiveFiles.length, 1);
    assert.equal(db.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
    assert.equal(db.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
    assert.equal(db.finalDeliveryAckedOrLegacy(task.id), false);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("outbox rejects a revoked recipient and a cross-task file without network IO", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-owner-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.proactiveSend = true;
  const db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  db.initialize();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(db, config.stateDir, "T-OWNER");
    const wecom = new FakeWeCom();
    const worker = new OutboxWorker(config, db, wecom, createLogger("silent"), "b");
    const base = { taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file" as const, nextAttemptAt: new Date().toISOString() };
    db.enqueueOutbox({ ...base, id: "revoked", payload: JSON.stringify({ path: filePath, filename: "result.md" }) });
    await worker.flush();
    assert.equal(wecom.proactiveFiles.length, 0);
    assert.equal(db.pendingOutbox()[0]?.attempts, 0);
    db.db.prepare("UPDATE sessions SET lifecycle_state='ARCHIVED' WHERE id=?").run(task.sessionId);
    config.members.enabled = true;
    await worker.flush();
    db.db.prepare("UPDATE sessions SET lifecycle_state='ACTIVE' WHERE id=?").run(task.sessionId);
    db.enqueueOutbox({ ...base, id: "cross-task", payload: JSON.stringify({ path: path.join(config.stateDir, "tasks", "other", "output", "result.md"), filename: "result.md" }) });
    await worker.flush();
    assert.equal(wecom.proactiveFiles.length, 0);
    assert.deepEqual(db.db.prepare("SELECT status,attempts FROM outbox").all().map((row) => [row.status, row.attempts]), [["FAILED", 8], ["FAILED", 8]]);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("missing, malformed and mismatched ownership snapshots never authorize sends, unrelated historical rows stay untouched", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-v16-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const db = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  db.initialize();
  try {
    const { task } = await createTaskWithArtifact(db, config.stateDir, "T-V16-OUTBOX");
    const due = new Date().toISOString();
    const base = { taskId: task.id, artifactId: null, senderId: "u", kind: "markdown" as const, nextAttemptAt: due };
    db.enqueueOutbox({ ...base, id: "O-LEGACY", payload: "legacy" });
    db.enqueueOutbox({ ...base, id: "O-CORRUPT", payload: "corrupt" });
    db.enqueueOutbox({ ...base, id: "O-FOREIGN", payload: "foreign" });
    db.db.prepare("UPDATE outbox SET channel_target_json=NULL WHERE id='O-LEGACY'").run();
    db.db.prepare("UPDATE outbox SET channel_target_json='not-json' WHERE id='O-CORRUPT'").run();
    const storedTarget = db.db.prepare("SELECT channel_target_json FROM outbox WHERE id='O-FOREIGN'").get() as {
      channel_target_json: string;
    };
    const target = parseDurableTarget(storedTarget.channel_target_json);
    db.db.prepare("UPDATE outbox SET channel_target_json=? WHERE id='O-FOREIGN'")
      .run(serializeDurableTarget({ ...target, identity: { ...target.identity, channelAccountId: "other-bot" } }));
    // V15 allowed rows without a Task. The new writer rejects them, but the reader must still fail closed.
    db.db.prepare(`INSERT INTO outbox(id,task_id,artifact_id,sender_id,kind,payload,status,attempts,
      next_attempt_at,last_error,created_at,updated_at,intent_id,channel_target_json)
      VALUES('O-ORPHAN',NULL,NULL,'u','markdown','orphan','PENDING',0,?,NULL,?,?,'I-ORPHAN',NULL)`)
      .run(due, due, due);
    const wecom = new FakeWeCom();
    await new OutboxWorker(config, db, wecom, createLogger("silent"), "b").flush();
    assert.deepEqual(wecom.proactive.map((item) => item.content), []);
    const states = db.db.prepare("SELECT id,status FROM outbox ORDER BY id").all() as Array<{ id: string; status: string }>;
    assert.deepEqual(states.map((row) => [row.id, row.status]), [
      ["O-CORRUPT", "FAILED"], ["O-FOREIGN", "FAILED"], ["O-LEGACY", "FAILED"], ["O-ORPHAN", "PENDING"],
    ]);
    const attempts = db.db.prepare("SELECT intent_id FROM delivery_attempts ORDER BY intent_id").all() as Array<{
      intent_id: string;
    }>;
    assert.deepEqual(attempts.map((row) => row.intent_id), []);
    assert.deepEqual(db.pendingOutbox().map(o => o.id), ["O-ORPHAN"]);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("outbox delivery updates both task and artifact delivery state", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-"));
  const state = path.join(directory, "state");
  const filePath = path.join(state, "tasks", "T-1", "output", "说明.txt");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "patch");
  const config = testConfig(directory, state);
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-1", sessionKey: "key", installationId: "test-installation", botId: "b", senderId: "u", channelKey: "u",
    projectAlias: sharedScope, sessionAlias: "member-default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  const task: TaskRecord = {
    id: "T-1", sessionId: session.id, senderId: "u", projectAlias: sharedScope, prompt: "test", mode: "analyze",
    status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
    resultText: "done", errorText: null, deliveryStatus: "FAILED", createdAt: timestamp, updatedAt: timestamp,
    startedAt: timestamp, finishedAt: timestamp,
  };
  const artifact: ArtifactRecord = {
    id: "R-1", taskId: task.id, safePath: filePath, sha256: sha256("patch"), sizeBytes: 5,
    mimeType: "text/plain", deliveryStatus: "NOT_STARTED", createdAt: timestamp,
  };
  const wecom = new FakeWeCom();
  try {
    database.createSession(session);
    database.createTask(task);
    database.createArtifact(artifact);
    database.enqueueOutbox({
      id: "O-1", taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file",
      payload: JSON.stringify({ path: filePath, filename: "说明.txt" }), nextAttemptAt: timestamp,
    });
    await new OutboxWorker(config, database, wecom, createLogger("silent"), "b").flush();
    assert.equal(database.getTask(task.id)?.deliveryStatus, "DELIVERED");
    assert.equal(database.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
    assert.deepEqual(wecom.proactiveFiles.map((item) => item.filename), ["说明.txt"]);
    database.deleteArtifact(artifact.id);
    const outbox = database.db.prepare("SELECT artifact_id FROM outbox WHERE id='O-1'").get() as { artifact_id: string | null };
    assert.equal(outbox.artifact_id, null);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("outbox stops after an ambiguous acknowledgement instead of duplicating the message", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-ambiguous-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  class AmbiguousWeCom extends FakeWeCom {
    attempts = 0;
    override async sendProactive(): Promise<void> {
      this.attempts += 1;
      throw new DeliveryFailure("ACK timed out", "uncertain");
    }
  }
  const wecom = new AmbiguousWeCom();
  const { logger, records } = captureLogger();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(database, state, "T-AMBIGUOUS");
    database.enqueueOutbox({
      id: "O-AMBIGUOUS",
      taskId: task.id,
      artifactId: null,
      senderId: "u",
      kind: "markdown",
      payload: "possibly delivered",
      nextAttemptAt: new Date().toISOString(),
    });
    database.enqueueOutbox({
      id: "O-AMBIGUOUS-FILE",
      taskId: task.id,
      artifactId: artifact.id,
      senderId: "u",
      kind: "file",
      payload: JSON.stringify({ path: filePath, filename: "result.md", dependsOnOutboxId: "O-AMBIGUOUS" }),
      nextAttemptAt: new Date().toISOString(),
    });
    const worker = new OutboxWorker(config, database, wecom, logger, "b");
    await worker.flush();
    await worker.flush();
    const rows = database.db.prepare("SELECT id, status, attempts FROM outbox ORDER BY rowid").all() as Array<{ id: string; status: string; attempts: number }>;
    assert.deepEqual(rows.map((row) => [row.id, row.status]), [
      ["O-AMBIGUOUS", "UNCERTAIN"],
      ["O-AMBIGUOUS-FILE", "UNCERTAIN"],
    ]);
    assert.equal(rows[0]?.attempts, 1);
    assert.equal(wecom.attempts, 1);
    assert.equal(wecom.proactiveFiles.length, 0);
    assert.equal(database.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
    assert.equal(database.listArtifacts(task.id)[0]?.deliveryStatus, "UNCERTAIN");
    const failed = records.filter((entry) => entry.event === "outbox.delivery.failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.taskId, task.id);
    assert.equal(failed[0]!.failureKind, "uncertain");
    assert.equal(failed[0]!.retryable, false);
    assert.equal(failed[0]!.outcome, undefined);
    assert.equal(records.filter((entry) => entry.event === "outbox.delivery.completed").length, 0);
    assert.ok(records.some((entry) => entry.event === "outbox.delivery.blocked" && entry.artifactId === artifact.id));
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("outbox holds files behind retryable explanatory text and releases them only after text succeeds", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-order-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  class RetryOnceWeCom extends FakeWeCom {
    textAttempts = 0;
    override async sendProactive(senderId: string, content: string): Promise<void> {
      this.textAttempts += 1;
      if (this.textAttempts === 1) throw new DeliveryFailure("not written", "not-sent");
      await super.sendProactive(senderId, content);
    }
  }
  const wecom = new RetryOnceWeCom();
  const { logger, records } = captureLogger();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(database, state, "T-ORDER");
    const due = new Date().toISOString();
    database.enqueueOutbox({
      id: "O-ORDER-TEXT", taskId: task.id, artifactId: null, senderId: "u", kind: "markdown",
      payload: "result follows", nextAttemptAt: due,
    });
    database.enqueueOutbox({
      id: "O-ORDER-FILE", taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file",
      payload: JSON.stringify({ path: filePath, filename: "result.md", dependsOnOutboxId: "O-ORDER-TEXT" }), nextAttemptAt: due,
    });
    const worker = new OutboxWorker(config, database, wecom, logger, "b");
    await worker.flush();
    assert.equal(wecom.textAttempts, 1);
    assert.equal(wecom.proactiveFiles.length, 0);

    database.db.prepare("UPDATE outbox SET next_attempt_at=? WHERE id=?").run(new Date().toISOString(), "O-ORDER-TEXT");
    await worker.flush();
    assert.equal(wecom.textAttempts, 2);
    assert.equal(wecom.proactiveFiles.length, 1);
    assert.equal(database.getTask(task.id)?.deliveryStatus, "DELIVERED");
    assert.equal(database.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
    const failed = records.find((entry) => entry.event === "outbox.delivery.failed")!;
    assert.equal(failed.taskId, task.id);
    assert.equal(failed.retryable, true);
    assert.equal(failed.attempts, 1);
    assert.ok(Number.isFinite(Date.parse(String(failed.nextAttemptAt))));
    const completed = records.filter((entry) => entry.event === "outbox.delivery.completed");
    assert.deepEqual(completed.map((entry) => [entry.outboxId, entry.attempts]), [["O-ORDER-TEXT", 2], ["O-ORDER-FILE", 1]]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a later independent artifact redelivery is not blocked by an older terminal text record", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-independent-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  class AmbiguousTextWeCom extends FakeWeCom {
    override async sendProactive(): Promise<void> {
      throw new DeliveryFailure("ACK timed out", "uncertain");
    }
  }
  const wecom = new AmbiguousTextWeCom();
  try {
    const { task, artifact, filePath } = await createTaskWithArtifact(database, state, "T-INDEPENDENT");
    database.enqueueOutbox({
      id: "O-OLD-TEXT", taskId: task.id, artifactId: null, senderId: "u", kind: "markdown",
      payload: "old result", nextAttemptAt: new Date().toISOString(),
    });
    const worker = new OutboxWorker(config, database, wecom, createLogger("silent"), "b");
    await worker.flush();
    assert.equal(database.getTask(task.id)?.deliveryStatus, "UNCERTAIN");

    database.enqueueOutbox({
      id: "O-LATER-FILE", taskId: task.id, artifactId: artifact.id, senderId: "u", kind: "file",
      payload: JSON.stringify({ path: filePath, filename: "result.md" }), nextAttemptAt: new Date().toISOString(),
    });
    await worker.flush();

    assert.deepEqual(wecom.proactiveFiles.map((item) => item.filename), ["result.md"]);
    assert.equal(database.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
    assert.equal(database.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("outbox never retries an explicit rejection or an unclassified acknowledgement failure", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-outbox-terminal-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  class TerminalWeCom extends FakeWeCom {
    readonly attempts = new Map<string, number>();
    override async sendProactive(_senderId: string, content: string): Promise<void> {
      this.attempts.set(content, (this.attempts.get(content) ?? 0) + 1);
      if (content === "rejected") throw new DeliveryFailure("invalid recipient", "rejected");
      throw new Error("connection ended without a classified acknowledgement");
    }
  }
  const wecom = new TerminalWeCom();
  const { logger, records } = captureLogger();
  try {
    const due = new Date().toISOString();
    const { task } = await createTaskWithArtifact(database, state, "T-TERMINAL");
    database.enqueueOutbox({ id: "O-REJECTED", taskId: task.id, artifactId: null, senderId: "u", kind: "markdown", payload: "rejected", nextAttemptAt: due });
    database.enqueueOutbox({ id: "O-UNKNOWN", taskId: task.id, artifactId: null, senderId: "u", kind: "markdown", payload: "unknown", nextAttemptAt: due });
    const worker = new OutboxWorker(config, database, wecom, logger, "b");
    await worker.flush();
    await worker.flush();
    const rows = database.db.prepare("SELECT id, status, attempts FROM outbox ORDER BY rowid").all() as Array<{ id: string; status: string; attempts: number }>;
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { id: "O-REJECTED", status: "FAILED", attempts: 8 },
      { id: "O-UNKNOWN", status: "UNCERTAIN", attempts: 1 },
    ]);
    assert.equal(wecom.attempts.get("rejected"), 1);
    assert.equal(wecom.attempts.get("unknown"), 1);
    assert.equal(database.runtimeSummary().pendingOutbox, 0);
    const failed = records.filter((entry) => entry.event === "outbox.delivery.failed");
    assert.deepEqual(failed.map((entry) => [entry.outboxId, entry.failureKind, entry.retryable, entry.outcome]), [
      ["O-REJECTED", "rejected", false, "failed"], ["O-UNKNOWN", "uncertain", false, undefined],
    ]);
    assert.ok(!records.some((entry) => entry.event === "outbox.delivery.completed"));
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
