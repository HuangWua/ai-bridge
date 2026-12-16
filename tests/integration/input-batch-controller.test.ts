import { HistoricalCodex } from "../legacy/agent.js";
import { MaintenanceAdmissionGate } from "../../src/runtime/maintenance.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Logger } from "pino";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundEnvelope } from "../../src/domain/types.js";
import { SqliteInputBatchMediaGate } from "../../src/input-batches/attachment-media.js";
import { InputBatchCoordinator, type InputBatchDispatcher } from "../../src/input-batches/coordinator.js";
import { InputBatchReplyBindings } from "../legacy/input-batches/dispatcher.js";
import { inputBatchScopeKeyHash } from "../../src/input-batches/scope.js";
import { SqliteInputBatchStore } from "../../src/input-batches/store.js";
import type { InputBatchAggregate, InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeInputBatchClock } from "../fakes/input-batch-clock.js";
import { captureLogger, FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

const BATCH_CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 1,
};

class RecordingDispatcher implements InputBatchDispatcher {
  readonly calls: InputBatchAggregate[] = [];

  constructor(private readonly bindings: InputBatchReplyBindings) {}

  async dispatch(aggregate: InputBatchAggregate) {
    assert.equal(this.bindings.has(aggregate.batch.id), true, "Controller must bind the final reply channel before dispatch");
    this.calls.push(aggregate);
    return { kind: "DISPATCHED" as const, taskId: `T-${aggregate.batch.id}` };
  }
}

function inbound(id: string, text: string | null, attachments: InboundEnvelope["attachments"] = []): InboundEnvelope {
  return {
    installationId: "test-installation",
    botId: "bot",
    messageId: id,
    requestId: `request-${id}`,
    senderId: "user-1",
    chatType: "single",
    channelKey: "user-1",
    text,
    attachments,
    rawReplyContext: {},
  };
}

function deliveredText(wecom: FakeWeCom): string[] {
  return [
    ...wecom.replies.map((reply) => reply.content),
    ...wecom.channels.flatMap((channel) => [
      ...channel.updates.map((update) => update.content),
      ...channel.fallbacks.map((fallback) => fallback.content),
    ]),
  ];
}

async function fixture(logger: Logger = createLogger("silent"), gate?: MaintenanceAdmissionGate) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-controller-"));
  const projectRoot = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(projectRoot);
  const config = testConfig(projectRoot, stateDir);
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const attachments = new AttachmentService(config, database, {
    async download() {
      return { buffer: Buffer.from("safe attachment"), filename: "notes.txt", contentType: "text/plain" };
    },
  });
  const orchestrator = new TaskOrchestrator(
    config,
    database,
    projects,
    codex,
    wecom,
    new AttachmentExtractor(config),
    new WorktreeManager(config),
    new ArtifactService(config, database),
    createLogger("silent"),
  );
  const store = new SqliteInputBatchStore(database);
  const clock = new FakeInputBatchClock(Date.UTC(2026, 8, 26, 0, 0, 0));
  const replyBindings = new InputBatchReplyBindings();
  const dispatcher = new RecordingDispatcher(replyBindings);
  const coordinator = new InputBatchCoordinator(store, {
    ...(gate ? {admissionGate:gate} : {}),
    maxPromptChars: config.limits.maxPromptChars,
    clock,
    mediaGate: new SqliteInputBatchMediaGate(database),
    dispatcher,
  });
  const controller = new BridgeController(
    config,
    "bot",
    database,
    projects,
    sessions,
    attachments,
    orchestrator,
    wecom,
    logger,
    undefined,
    { coordinator, clock, configSnapshot: BATCH_CONFIG, replyBindings },
    undefined, gate,
  );
  orchestrator.start();
  controller.start();

  const close = async (): Promise<void> => {
    controller.stop();
    await coordinator.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { database, store, clock, dispatcher, wecom, attachments, coordinator, controller, close };
}

function currentScope(database: BridgeDatabase): { scope: InputBatchScope; scopeKeyHash: string } {
  const session = database.listSessions("user-1")[0];
  if (!session) throw new Error("test session was not created");
  const scope: InputBatchScope = {
    installationId: session.installationId,
    channelAccountId: session.botId,
    conversationScopeId: session.channelKey,
    senderIdentityId: session.senderId,
    projectAlias: session.projectAlias,
    bridgeSessionId: session.id,
  };
  return { scope, scopeKeyHash: inputBatchScopeKeyHash(scope) };
}

test("controller aggregates natural-language turns while direct queries and invalid commands stay outside the batch", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("batch-1", "先检查模块边界"));
    value.wecom.emit("inbound", inbound("batch-2", "再列出主要风险"));
    await waitFor(() => {
      if (value.database.listSessions("user-1").length === 0) return false;
      const { scope, scopeKeyHash } = currentScope(value.database);
      return value.store.getCurrentByScope(scope, scopeKeyHash)?.eventCount === 2;
    });
    const target = currentScope(value.database);
    const open = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!;
    assert.equal(open.batch.status, "OPEN");
    assert.equal(open.items.filter((item) => item.kind === "TEXT").length, 2);

    value.clock.advanceBy(1_000);
    await waitFor(() => deliveredText(value.wecom).some((content) => content.includes("等待补充")));
    assert.equal(deliveredText(value.wecom).filter((content) => content.includes("等待补充")).length, 1);

    value.wecom.emit("inbound", inbound("batch-help", "/help"));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("Codex 助手")));
    value.wecom.emit("inbound", inbound("batch-invalid", "/not-a-command"));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("未知指令")));
    const afterDirect = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!;
    assert.equal(afterDirect.eventCount, 2);
    assert.equal(afterDirect.items.length, 2);

    const sessionCount = value.database.listSessions("user-1").length;
    value.wecom.emit("inbound", inbound("batch-new", "/new"));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("仍有待提交输入")));
    assert.equal(value.database.listSessions("user-1").length, sessionCount);

    value.wecom.emit("inbound", inbound("batch-status", "/input status"));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("待提交输入") && reply.content.includes("消息")));
    const statusReply = [...value.wecom.replies].reverse().find((reply) => reply.content.includes("待提交输入") && reply.content.includes("消息"))!.content;
    assert.doesNotMatch(statusReply, /先检查模块边界|再列出主要风险/u);

    value.clock.advanceBy(4_000);
    await waitFor(() => value.dispatcher.calls.length === 1);
    assert.equal(value.dispatcher.calls[0]!.batch.promptText, "先检查模块边界\n\n再列出主要风险");
    assert.equal(value.database.listTasks("user-1", 5).length, 0, "atomic Task creation belongs to T1.7");
  } finally {
    await value.close();
  }
});

test("scope-local input controls and approvals bypass the aggregation window", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("cancel-input-1", "这批不要提交"));
    await waitFor(() => value.database.listSessions("user-1").length === 1);
    let target = currentScope(value.database);
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    const firstId = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!.batch.id;
    value.wecom.emit("inbound", inbound("cancel-input-command", "/input cancel"));
    await waitFor(() => value.store.getById(firstId)?.batch.status === "CANCELLED");
    assert.equal(value.dispatcher.calls.length, 0);

    value.wecom.emit("inbound", inbound("cancel-both-1", "也取消这一批"));
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    const secondId = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!.batch.id;
    value.wecom.emit("inbound", inbound("cancel-both-command", "/cancel"));
    await waitFor(() => value.store.getById(secondId)?.batch.status === "CANCELLED");
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("待提交输入已取消")));

    value.wecom.emit("inbound", inbound("approval-open", "保留这批输入"));
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    const approvalBatch = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!;
    const replyCount = value.wecom.replies.length;
    value.wecom.emit("inbound", inbound("approval-direct", "/approve A-MISSING 123456"));
    await waitFor(() => value.wecom.replies.length > replyCount);
    assert.equal(value.store.getById(approvalBatch.batch.id)?.eventCount, 1);
    assert.equal(value.store.getById(approvalBatch.batch.id)?.batch.status, "OPEN");

    value.wecom.emit("inbound", inbound("approval-cleanup", "/input cancel"));
    await waitFor(() => value.store.getById(approvalBatch.batch.id)?.batch.status === "CANCELLED");
    target = currentScope(value.database);
    value.wecom.emit("inbound", inbound("manual-send", "现在提交"));
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    value.wecom.emit("inbound", inbound("manual-send-command", "/input send"));
    await waitFor(() => value.dispatcher.calls.length === 1);
    assert.equal(value.dispatcher.calls[0]!.batch.sealReason, "MANUAL_SEND");
  } finally {
    await value.close();
  }
});

test("input status explains the latest interrupted batch until the user starts a new batch", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("interrupted-input", "这段输入会被重启中断"));
    await waitFor(() => value.database.listSessions("user-1").length === 1);
    const target = currentScope(value.database);
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    const interruptedId = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!.batch.id;
    value.store.interruptForShutdown(value.clock.now().toISOString());
    assert.equal(value.store.getById(interruptedId)?.batch.status, "INTERRUPTED");

    value.wecom.emit("inbound", inbound("interrupted-status", "/input status"));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("上次输入已中断")));
    const reply = [...value.wecom.replies].reverse().find((entry) => entry.content.includes("上次输入已中断"))!.content;
    assert.match(reply, /没有创建 Agent 任务/u);
    assert.match(reply, /附件仍保留/u);
    assert.doesNotMatch(reply, /这段输入会被重启中断/u);

    value.wecom.emit("inbound", inbound("after-interruption", "这是重新发送的输入"));
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    value.wecom.emit("inbound", inbound("after-interruption-status", "/input status"));
    await waitFor(() => value.wecom.replies.some((entry) => entry.content.includes("待提交输入") && entry.content.includes("消息")));
    const latestReply = value.wecom.replies.at(-1)!.content;
    assert.match(latestReply, /待提交输入/u);
    assert.doesNotMatch(latestReply, /上次输入已中断/u);
  } finally {
    await value.close();
  }
});

test("a direct query with media saves the attachment without adding it to an Input Batch", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("direct-media", "/help", [{
      type: "file",
      url: "https://wework.qpic.cn/example",
      aesKey: "not-used-by-test-downloader",
      originalName: "notes.txt",
    }]));
    await waitFor(() => value.wecom.replies.some((reply) => reply.content.includes("Codex 助手")));
    await waitFor(() => deliveredText(value.wecom).some((content) => content.includes("没有提交给 Agent")));
    const session = value.database.listSessions("user-1")[0]!;
    assert.equal(value.database.pendingAttachments("user-1", session.id).length, 1);
    const target = currentScope(value.database);
    assert.equal(value.store.getCurrentByScope(target.scope, target.scopeKeyHash), null);
  } finally {
    await value.close();
  }
});

test("attachment start and settlement failures are both logged without an unhandled rejection", async () => {
  const { logger, records } = captureLogger();
  const value = await fixture(logger);
  Object.assign(value.attachments, { startRegistration() { throw new Error("fixture-start-failed"); } });
  Object.assign(value.coordinator, { mediaSettled() { return Promise.reject(new Error("fixture-settle-failed")); } });
  try {
    value.wecom.emit("inbound", inbound("settle-failure", null, [{
      type: "file", url: "https://wework.qpic.cn/private-media", aesKey: "private-media-key", originalName: "notes.txt",
    }]));
    await waitFor(() => records.some((record) => record.event === "input_batch.media_settled_failed"));
    const start = records.find((record) => record.event === "input_batch.attachment_start_failed")!;
    const settled = records.find((record) => record.event === "input_batch.media_settled_failed")!;
    assert.equal(start.outcome, "failed");
    assert.equal(settled.outcome, "failed");
    assert.match(settled.batchRef as string, /^[a-f0-9]{24}$/u);
    assert.match(settled.receiptRef as string, /^[a-f0-9]{24}$/u);
    assert.match((settled.error as { fingerprint: string }).fingerprint, /^sha256:[a-f0-9]{64}$/u);
    assert.doesNotMatch(JSON.stringify(records), /private-media|private-media-key/u);
  } finally {
    await value.close();
  }
});

test("explicit execution seals immediately and preserves the final execution mode", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("explicit-prefix", "先补充背景"));
    await waitFor(() => value.database.listSessions("user-1").length === 1);
    const target = currentScope(value.database);
    await waitFor(() => value.store.getCurrentByScope(target.scope, target.scopeKeyHash)?.batch.status === "OPEN");
    value.wecom.emit("inbound", inbound("explicit-edit", "/edit 再执行修改"));
    await waitFor(() => value.dispatcher.calls.length === 1);
    assert.equal(value.dispatcher.calls[0]!.batch.promptText, "先补充背景\n\n再执行修改");
    assert.equal(value.dispatcher.calls[0]!.batch.mode, "edit");
    assert.equal(value.dispatcher.calls[0]!.batch.sealReason, "EXPLICIT_EDIT");
  } finally {
    await value.close();
  }
});

test("attachment-only input is stored at the hard deadline and receives a terminal explanation", async () => {
  const value = await fixture();
  try {
    value.wecom.emit("inbound", inbound("attachment-only", null, [{
      type: "file",
      url: "https://wework.qpic.cn/attachment-only",
      aesKey: "not-used-by-test-downloader",
      originalName: "context.txt",
    }]));
    await waitFor(() => value.database.listSessions("user-1").length === 1);
    const target = currentScope(value.database);
    await waitFor(() => {
      const current = value.store.getCurrentByScope(target.scope, target.scopeKeyHash);
      return current?.batch.status === "OPEN" && value.database.pendingAttachments("user-1", target.scope.bridgeSessionId).length === 1;
    });
    const batchId = value.store.getCurrentByScope(target.scope, target.scopeKeyHash)!.batch.id;
    value.clock.advanceBy(20_000);
    await waitFor(() => value.store.getById(batchId)?.batch.status === "STORED");
    await waitFor(() => deliveredText(value.wecom).some((content) => content.includes("附件已保存") && content.includes("没有启动 Agent 任务")));
    assert.equal(value.dispatcher.calls.length, 0);
    assert.equal(value.database.pendingAttachments("user-1", target.scope.bridgeSessionId).length, 1);
  } finally {
    await value.close();
  }
});


test("maintenance rejects a batch before dedupe/session/task writes, then receives that same message after reopening", async()=>{
  const gate=new MaintenanceAdmissionGate(); const f=await fixture(createLogger("silent"),gate);
  try {
    gate.close(); f.wecom.emit("inbound",inbound("maintenance-race","do not claim this input"));
    await waitFor(()=>deliveredText(f.wecom).some((text)=>text.includes("输入未接收")));
    assert.equal((f.database.db.prepare("SELECT count(*) n FROM inbound_messages").get() as {n:number}).n,0);
    assert.equal(f.database.listSessions("user-1").length,0); assert.equal(f.dispatcher.calls.length,0);
    gate.reopen(); f.wecom.emit("inbound",inbound("maintenance-race","receive after maintenance"));
    await waitFor(()=>f.database.listSessions("user-1").length===1);
    const target=currentScope(f.database); await waitFor(()=>f.store.getCurrentByScope(target.scope,target.scopeKeyHash)?.eventCount===1);
  } finally {await f.close();}
});

test("reversible batch pause retains deadlines and dispatches exactly once after resume", async()=>{
  const gate=new MaintenanceAdmissionGate(); const f=await fixture(createLogger("silent"),gate);
  try {
    f.wecom.emit("inbound",inbound("timer-maintenance","single synthetic task"));
    await waitFor(()=>f.database.listSessions("user-1").length===1); const target=currentScope(f.database);
    await waitFor(()=>f.store.getCurrentByScope(target.scope,target.scopeKeyHash)?.eventCount===1);
    gate.close(); await f.coordinator.pause(); await gate.drain();
    await f.clock.advanceBy(6_000); assert.equal(f.dispatcher.calls.length,0);
    gate.reopen(); f.coordinator.resume(); await f.clock.advanceBy(1);
    await waitFor(()=>f.dispatcher.calls.length===1); await f.clock.advanceBy(30_000); assert.equal(f.dispatcher.calls.length,1);
  } finally {await f.close();}
});
