import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundAttachment, InboundEnvelope } from "../../src/domain/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { captureLogger, FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(download: (url: string) => Promise<string> = async (url) => url) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-flow-"));
  const project = path.join(directory, "project");
  await mkdir(project);
  const config = testConfig(project, path.join(directory, "state"));
  config.projects.test!.allowWrite = false;
  const db = new BridgeDatabase(path.join(config.stateDir, "test.sqlite"));
  db.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, db, projects);
  const wecom = new FakeWeCom();
  const codex = new HistoricalCodex();
  const { logger, records } = captureLogger();
  const attachments = new AttachmentService(config, db, { async download(url) {
    return { buffer: Buffer.from(await download(url)), filename: "notes.txt", contentType: "text/plain" };
  } }, logger);
  const tasks = new TaskOrchestrator(config, db, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, db), logger);
  const controller = new BridgeController(config, "bot", db, projects, sessions, attachments, tasks, wecom, logger);
  let counter = 0;
  const message = (text: string | null, files: string[] = []): InboundEnvelope => ({
    installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1", chatType: "single",
    messageId: `m-${++counter}`, requestId: `r-${counter}`, text,
    attachments: files.map((name): InboundAttachment => ({ type: "file", originalName: `${name}.txt`, url: `https://files.invalid/${name}`, aesKey: "fake-key" })), rawReplyContext: {},
  });
  const seed = message("/help");
  const session = sessions.current(seed);
  const emit = (text: string | null, files: string[] = []) => { const envelope = message(text, files); wecom.emit("inbound", envelope); return envelope; };
  const count = () => Number(db.db.prepare("SELECT count(*) AS n FROM tasks").get()?.n ?? 0);
  const reply = (envelope: InboundEnvelope) => wecom.replies.find((item) => item.envelope.messageId === envelope.messageId)?.content;
  tasks.start(); controller.start();
  return { records, db, config, wecom, codex, attachments, controller, sessions, session, emit, message, count, reply, async close() {
    controller.stop();
    const rows = db.db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
    await Promise.all(rows.map((row) => attachments.awaitIdle(row.id)));
    await tasks.stop();
    db.close();
    await rm(directory, { recursive: true, force: true });
  } };
}

test("file then text waits for registered input; a later file stays out and receives a truthful late notice", async () => {
  const first = deferred();
  const later = deferred();
  const f = await fixture(async (url) => { await (url.endsWith("/first") ? first.promise : later.promise); return url.endsWith("/first") ? "FIRST-CONTENT" : "LATE-CONTENT"; });
  try {
    f.emit(null, ["first"]);
    assert.equal(f.db.pendingAttachmentReceipts("user-1", f.session.id)[0]?.status, "RECEIVING");
    f.emit("inspect the file");
    assert.equal(f.count(), 0);
    const extra = f.emit(null, ["later"]);
    const listing = f.emit("/attachments");
    await waitFor(() => Boolean(f.reply(listing)));
    assert.match(f.reply(listing)!, /接收中/u);
    first.resolve();
    await waitFor(() => f.codex.turnOptions.length === 1);
    assert.match(JSON.stringify(f.codex.turnOptions[0]!.inputs), /FIRST-CONTENT/u);
    assert.doesNotMatch(JSON.stringify(f.codex.turnOptions[0]!.inputs), /LATE-CONTENT/u);
    const task = f.db.latestTask("user-1")!;
    assert.equal(f.db.taskAttachments(task.id).length, 1);
    later.resolve();
    await waitFor(() => Boolean(f.reply(extra)));
    assert.match(f.reply(extra)!, /未加入此前提交的任务输入清单/u);
    assert.equal(f.db.pendingAttachments("user-1", f.session.id).length, 2);
    assert.deepEqual(
      f.db.nextTaskAttachments("user-1", f.session.id).map((item) => item.originalName),
      ["later.txt"],
    );
    const claimed = f.records.filter((entry) => entry.event === "attachment.input.claimed");
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]!.taskId, task.id);
    assert.equal(claimed[0]!.attachmentId, f.db.taskAttachments(task.id)[0]!.id);
    const linked = f.records.find((entry) => entry.event === "wecom.inbound.task_linked" && entry.taskId === task.id)!;
    const ready = f.records.find((entry) => entry.event === "attachment.ingest.ready" && entry.attachmentId === claimed[0]!.attachmentId)!;
    assert.ok(f.records.some((entry) => entry.event === "wecom.inbound.attachment_linked" && entry.receiptId === ready.receiptId && entry.messageRef));
    assert.ok(linked);
    assert.equal(linked.snapshotId, claimed[0]!.snapshotId);
    assert.ok(f.records.some((entry) => entry.event === "wecom.inbound.received" && entry.messageRef === linked.messageRef));
    assert.ok(f.records.some((entry) => entry.event === "wecom.inbound.completed" && entry.messageRef === linked.messageRef && entry.inboundStatus === "PROCESSED"));
    assert.doesNotMatch(JSON.stringify(f.records.filter((entry) => /^(attachment\.|wecom\.inbound)/u.test(String(entry.event)))), /FIRST-CONTENT|LATE-CONTENT|inspect the file|first\.txt|https:|fake-key/u);
  } finally { first.resolve(); later.resolve(); await f.close(); }
});

test("text first takes an empty snapshot even if an attachment arrives in the same event loop", async () => {
  const f = await fixture(async () => "NOT-IN-THIS-TASK");
  try {
    f.emit("inspect only the project");
    const file = f.emit(null, ["after"]);
    await waitFor(() => f.codex.turnOptions.length === 1 && Boolean(f.reply(file)));
    const task = f.db.latestTask("user-1")!;
    assert.equal(f.db.taskAttachments(task.id).length, 0);
    assert.doesNotMatch(JSON.stringify(f.codex.turnOptions[0]!.inputs), /NOT-IN-THIS-TASK/u);
    assert.equal(f.db.pendingAttachments("user-1", f.session.id).length, 1);
  } finally { await f.close(); }
});

test("a mixed callback registers its entire group and never runs with a failed file omitted", async () => {
  const gate = deferred();
  const f = await fixture(async (url) => {
    if (url.endsWith("/bad")) throw new Error("offline failure");
    await gate.promise;
    return "GOOD-CONTENT";
  });
  try {
    const mixed = f.emit("inspect both", ["good", "bad"]);
    assert.equal(f.db.pendingAttachmentReceipts("user-1", f.session.id).length, 2);
    gate.resolve();
    await waitFor(() => Boolean(f.reply(mixed)));
    assert.equal(f.count(), 0);
    assert.match(f.reply(mixed)!, /本条任务未提交/u);
    const list = f.emit("/attachments");
    await waitFor(() => Boolean(f.reply(list)));
    assert.match(f.reply(list)!, /会话附件（1）/u);
    assert.match(f.reply(list)!, /接收失败/u);
    const retry = f.emit("try again");
    await waitFor(() => f.codex.turnOptions.length === 1);
    assert.equal(f.count(), 1, "a historical failed receipt must not poison a later task");
    const task = f.db.latestTask("user-1")!;
    assert.equal(f.db.taskAttachments(task.id).length, 1);
    assert.match(JSON.stringify(f.codex.turnOptions[0]!.inputs), /GOOD-CONTENT/u);
    const preview = f.emit("/attachments clear-failed");
    await waitFor(() => Boolean(f.reply(preview)));
    const token = f.reply(preview)!.match(/\/attachments clear ([a-f0-9-]{36})/u)![1]!;
    const confirm = f.emit(`/attachments clear ${token}`);
    await waitFor(() => Boolean(f.reply(confirm)));
    const good = f.db.pendingAttachments("user-1", f.session.id)[0]!;
    await access(good.safePath);
  } finally { gate.resolve(); await f.close(); }
});

test("two simultaneous submissions do not silently submit the second without the shared file", async () => {
  const gate = deferred();
  const f = await fixture(async () => { await gate.promise; return "ONE-FILE"; });
  try {
    f.emit(null, ["first"]);
    f.emit("first request");
    const second = f.emit("second request");
    gate.resolve();
    await waitFor(() => f.count() === 1 && Boolean(f.reply(second)));
    assert.match(f.reply(second)!, /其他任务快照使用/u);
    assert.equal(f.db.taskAttachments(f.db.latestTask("user-1")!.id).length, 1);
    const claimed = f.records.filter((entry) => entry.event === "attachment.input.claimed");
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]!.taskId, f.db.latestTask("user-1")!.id);
  } finally { gate.resolve(); await f.close(); }
});

test("a session switch during download does not move the frozen input to the new session", async () => {
  const gate = deferred();
  const f = await fixture(async () => { await gate.promise; return "OLD-SESSION-FILE"; });
  try {
    f.emit(null, ["old"]);
    f.emit("old session request");
    const change = f.emit("/new");
    await waitFor(() => Boolean(f.reply(change)));
    const current = f.sessions.current(f.message("/attachments"));
    assert.notEqual(current.id, f.session.id);
    gate.resolve();
    await waitFor(() => f.codex.turnOptions.length === 1);
    const task = f.db.latestTask("user-1")!;
    assert.equal(task.sessionId, f.session.id);
    assert.equal(f.db.taskAttachments(task.id).length, 1);
    assert.equal(f.db.pendingAttachments("user-1", current.id).length, 0);
  } finally { gate.resolve(); await f.close(); }
});

test("clear capability cannot be used in another channel, bot, sender or current session", async () => {
  const f = await fixture();
  try {
    const file = f.emit(null, ["ready"]);
    await waitFor(() => Boolean(f.reply(file)));
    const preview = f.emit("/attachments clear");
    await waitFor(() => Boolean(f.reply(preview)));
    const token = f.reply(preview)!.match(/\/attachments clear ([a-f0-9-]{36})/u)![1]!;
    const cmd = `/attachments clear ${token}`;
    for (const fields of [{ botId: "wrong" }, { senderId: "intruder" }, { channelKey: "other-channel" }, { installationId: "other-installation" }]) {
      const invalid = { ...f.message(cmd), ...fields };
      f.wecom.emit("inbound", invalid);
    }
    const change = f.emit("/new");
    await waitFor(() => Boolean(f.reply(change)));
    const confirm = f.emit(cmd);
    await waitFor(() => Boolean(f.reply(confirm)));
    assert.match(f.reply(confirm)!, /不属于当前会话/u);
    assert.equal(f.db.pendingAttachments("user-1", f.session.id).length, 1);
  } finally { await f.close(); }
});

test("stopping during a download prevents submission and leaves restart recovery evidence", async () => {
  const gate = deferred();
  const entered = deferred();
  const f = await fixture(async () => { entered.resolve(); await gate.promise; return "unused"; });
  try {
    f.emit("inspect", ["slow"]);
    await entered.promise;
    f.controller.stop();
    gate.resolve();
    await f.attachments.awaitIdle(f.session.id);
    assert.equal(f.count(), 0);
    assert.equal(f.wecom.replies.length, 0);
    assert.equal(f.db.recoverInterruptedAttachments(), 1);
    await waitFor(() => f.records.some((entry) => entry.event === "wecom.inbound.completed" && entry.inboundStatus === "STOPPED"));
    assert.ok(f.records.some((entry) => entry.event === "attachment.ingest.failed" && entry.outcome === "cancelled"));
    assert.ok(!f.records.some((entry) => entry.event === "attachment.ingest.ready" || entry.event === "attachment.input.claimed"));
  } finally { gate.resolve(); await f.close(); }
});

test("a minimum-budget clear preview includes its exact five targets and copyable confirmation, not a hidden tail", async () => {
  const f = await fixture();
  try {
    f.config.messageDesign.stream.contentBudgetBytes = 4096;
    f.config.limits.maxAttachmentsPerTask = 10;
    for (let index = 0; index < 6; index += 1) {
      await f.attachments.ingest("user-1", f.session, { type: "file", url: `https://files.invalid/${index}`, aesKey: "fake", originalName: `${"很长的文件名称".repeat(20)}-${index}.txt` });
    }
    const preview = f.emit("/attachments clear");
    await waitFor(() => Boolean(f.reply(preview)));
    const text = f.reply(preview)!;
    assert.match(text, /上列 5 条/u);
    assert.match(text, /另 1 条未纳入/u);
    const token = text.match(/\/attachments clear ([a-f0-9-]{36})/u)![1]!;
    assert.equal(Buffer.byteLength(text) <= 4096, true);
    const confirm = f.emit(`/attachments clear ${token}`);
    await waitFor(() => Boolean(f.reply(confirm)));
    assert.equal(f.db.pendingAttachments("user-1", f.session.id).length, 1);
  } finally { await f.close(); }
});
