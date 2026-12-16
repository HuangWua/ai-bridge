import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { pino } from "pino";
import type { ServerNotification } from "../../src/generated/codex/ServerNotification.js";
import type { ServerRequest } from "../../src/generated/codex/ServerRequest.js";
import type { SkillMetadata } from "../../src/generated/codex/v2/SkillMetadata.js";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import type { SessionRecord } from "../../src/domain/types.js";
import { InteractionService } from "../legacy/interactions/service.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { DeliveryFailure } from "../../src/adapters/wecom/types.js";
import { CodexResponseFailure, CodexRpcError } from "../../src/adapters/codex/types.js";
import { FakeCodex, FakeReplyChannel, FakeWeCom, TEST_MODELS, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";
import { InputBatchCoordinator } from "../../src/input-batches/coordinator.js";
import { InputBatchReplyBindings, InputBatchTaskDispatcher } from "../legacy/input-batches/dispatcher.js";
import { SqliteInputBatchStore, type AcceptInboundCommand } from "../../src/input-batches/store.js";
import { inputBatchScopeKeyHash } from "../../src/input-batches/scope.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { FakeInputBatchClock } from "../fakes/input-batch-clock.js";

const execFileAsync = promisify(execFile);

for (const status of ["blocked", "needs_confirmation", "completed"] as const) test(`workflow ${status} is displayed truthfully and drafts are saved outside project`, async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const sourceRoot = env.projects.get("test").root;
  const skillPath = path.join(sourceRoot, ".agents/skills/data-repair/SKILL.md");
  await mkdir(path.dirname(skillPath), { recursive: true });
  await writeFile(skillPath, "# Offline data repair workflow\nPrepare a draft only.");
  const skills: SkillMetadata[] = [{ name: "data-repair", path: skillPath, description: "workflow", scope: "repo", enabled: true, pluginId: null }];
  const output = JSON.stringify({ status, summary: "只读证据已整理", nextAction: status === "completed" ? "" : "核对业务条件后继续",
    artifacts: [{ filename: "action.sql", content: "-- DRAFT ONLY\nSELECT 1;" }] });
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, output), skills);
  const wecom = new FakeWeCom(), channel = new FakeReplyChannel();
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "使用/data-repair 准备草稿", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    const done = env.database.getTask(task.id)!;
    assert.equal(done.status, "SUCCEEDED");
    assert.equal(done.phase, status === "blocked" ? "流程受阻" : status === "needs_confirmation" ? "流程等待确认" : "流程回复已完成，请核对结果");
    assert.ok(codex.historicalOptions[0]?.outputSchema);
    assert.deepEqual(codex.turnOptions[0]?.writableRoots, []);
    assert.equal(codex.turnOptions[0]?.cwd, sourceRoot);
    assert.ok(codex.turnOptions[0]?.inputs.some((input) => input.type === "skill" && input.path === skillPath));
    assert.equal(env.database.getSession(env.session.id)?.selectedSkill, null, "task-local selection must not alter session preference");
    assert.ok(wecom.proactiveFiles.some((file) => file.filename === "action.sql"));
    await assert.rejects(access(path.join(env.project, "action.sql")));
    assert.equal(env.database.taskAuditDetail(task.id, "task.workflow.outcome")?.status, status);
    const final = channel.updates.find((item) => item.finish)?.content ?? "";
    assert.doesNotMatch(final, /"artifacts"|"nextAction"/);
    if (status !== "completed") { assert.match(final, /流程受阻|流程等待确认/); assert.doesNotMatch(final, /✅/); }
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("invalid structured workflow is never eligible for preflight retry after its turn started", async () => {
  const env = await fixture();
  const skillPath = path.join(env.project, "SKILL.md");
  await writeFile(skillPath, "# fixture");
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, "not JSON"),
    [{ name: "fixture", path: skillPath, description: "fixture", scope: "repo", enabled: true, pluginId: null }]);
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "使用 /fixture 测试", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    assert.equal(env.database.taskAuditDetail(task.id, "task.preflight.blocked"), null);
    assert.ok(env.database.taskAuditDetail(task.id, "task.turn.start_intent"));
    await assert.rejects(orchestrator.retryPreflight(env.database.getSession(env.session.id)!, task.id, false, new FakeReplyChannel()), /明确尚未启动模型/);
    assert.equal(codex.turnOptions.length, 1);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

// Advance only the writer backoff. Delivery, turn notifications and cancellation stay asynchronous.
function simulateWriterWait(t: TestContext) {
  const now = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => now() + elapsed);
  t.mock.method(timers, "setTimeout", async (ms: number) => { elapsed += ms; });
  return () => elapsed;
}

for (const fresh of [false, true]) test(`preflight retry ${fresh ? "new context" : "same context"} is scoped, durable and does not repeat the origin`, async t => {
  const env = await fixture(), codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.session, "first reply", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.deliveryStatus === "DELIVERED");
    const old = env.database.currentThreadBinding(env.session.id)!;
    simulateWriterWait(t);
    codex.threadStatuses.set(old.codexThreadId, "active");
    const blocked = await orchestrator.submit(env.database.getSession(env.session.id)!, "original frozen request", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(blocked.id)?.deliveryStatus === "DELIVERED", env.config.codex.turnTimeoutMs + 5_000);
    assert.equal(env.database.getTask(blocked.id)?.status, "FAILED");
    assert.equal(codex.turnOptions.length, 1);
    assert.equal(env.database.taskAuditDetail(blocked.id, "task.preflight.blocked")?.code, "ACTIVE_WRITER_BEFORE_TURN");
    assert.equal(env.database.taskAuditDetail(blocked.id, "task.turn.start_intent"), null);
    assert.match(env.database.getTask(blocked.id)?.resultText ?? "", /\/retry T-/);
    await assert.rejects(orchestrator.retryPreflight({ ...env.session, id: "another-session" }, blocked.id, fresh, new FakeReplyChannel()), /当前会话/);
    if (!fresh) codex.threadStatuses.set(old.codexThreadId, "notLoaded");
    const retry = await orchestrator.retryPreflight(env.database.getSession(env.session.id)!, blocked.id, fresh, new FakeReplyChannel());
    await waitFor(() => env.database.getTask(retry.id)?.deliveryStatus === "DELIVERED");
    assert.equal(retry.prompt, blocked.prompt);
    assert.equal(codex.turnOptions.length, 2);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.generation, fresh ? 2 : 1);
    assert.equal(codex.archivedThreads.length, 0);
    if (fresh) assert.equal(codex.threadStatuses.get(old.codexThreadId), "active", "must leave other client's writer untouched");
    await assert.rejects(orchestrator.retryPreflight(env.database.getSession(env.session.id)!, blocked.id, fresh, new FakeReplyChannel()), /已创建恢复任务|上下文已改变/);
    assert.equal(codex.turnOptions.length, 2);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("uncertain Agent turn-start ACK keeps the task for reconciliation without replay", async () => {
  const env = await fixture();
  class LostAckCodex extends HistoricalCodex {
    starts = 0;
    override async startTurn(_options: Parameters<FakeCodex["startTurn"]>[0]): Promise<{ turnId: string }> {
      this.starts += 1;
      throw new Error("Codex request timed out: turn/start");
    }
  }
  const codex = new LostAckCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "offline uncertain ACK", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "NEEDS_RECONCILIATION");
    assert.equal(codex.starts, 1);
    assert.equal(env.database.currentAgentConversationBinding(env.session.id)?.generation, 1);
    assert.match(env.database.getTask(task.id)?.resultText ?? "", /不会自动重试/u);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("malformed Agent event fails the task closed without publishing partial content", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({ method: "turn/started", params: {
      threadId: options.threadId,
      turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null,
        startedAt: null, completedAt: null, durationMs: null },
    } } as ServerNotification);
    adapter.emit("notification", { method: "item/completed", params: {
      threadId: options.threadId, turnId, item: { type: "agentMessage", id: "bad", text: 9, phase: "final_answer" },
    } } as unknown as ServerNotification);
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "offline malformed event", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    assert.match(env.database.getTask(task.id)?.errorText ?? "", /协议事件无效/u);
    assert.doesNotMatch(env.database.getTask(task.id)?.resultText ?? "", /9/u);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

function timingLogCapture() {
  const events: Record<string, unknown>[] = [];
  const logger = pino({ level: "info", base: null }, {
    write(line: string) { events.push(JSON.parse(line)); },
  });
  return { logger, events };
}

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-orchestrator-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  await execFileAsync("git", ["init", "-q", project]);
  await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
  await execFileAsync("git", ["-C", project, "config", "user.name", "Bridge Test"]);
  await writeFile(path.join(project, "README.md"), "source\n");
  await execFileAsync("git", ["-C", project, "add", "README.md"]);
  await execFileAsync("git", ["-C", project, "commit", "-qm", "initial"]);
  const config = testConfig(project, state);
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-TEST", sessionKey: "session-key", installationId: config.installationId, botId: "bot", senderId: "user-1",
    channelKey: "user-1", projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null,
    createdAt: timestamp, updatedAt: timestamp,
  };
  database.createSession(session);
  return { directory, project, state, config, database, session, projects: await ProjectRegistry.create(config) };
}

const INPUT_BATCH_CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 1,
};

function inputBatchCommand(
  session: SessionRecord,
  batchId: string,
  prompt: string,
  acceptedAt: string,
  mode: "analyze" | "edit" = "analyze",
): AcceptInboundCommand {
  const scope: InputBatchScope = {
    installationId: session.installationId,
    channelAccountId: session.botId,
    conversationScopeId: session.channelKey,
    senderIdentityId: session.senderId,
    projectAlias: session.projectAlias,
    bridgeSessionId: session.id,
  };
  return {
    batch: {
      id: batchId,
      scope,
      scopeKeyHash: inputBatchScopeKeyHash(scope),
      intentKind: "EXECUTION",
      mode,
      configSnapshot: INPUT_BATCH_CONFIG,
    },
    inbound: {
      uniqueKey: `input-${batchId}`,
      senderId: session.senderId,
      messageId: `message-${batchId}`,
      messageType: "text",
      receivedAt: acceptedAt,
    },
    items: [{
      id: `item-${batchId}`,
      partIndex: 0,
      kind: "TEXT",
      textContent: prompt,
      receivedAt: acceptedAt,
    }],
    acceptedAt,
  };
}

function completed(adapter: FakeCodex, threadId: string, turnId: string, text = "修改已完成"): void {
  adapter.emitNotification({
    method: "item/completed",
    params: {
      threadId, turnId, completedAtMs: Date.now(),
      item: { type: "agentMessage", id: "final", text, phase: "final_answer", moderation: null, memoryCitation: null, delivery: null, questions: null },
    },
  } as ServerNotification);
  adapter.emitNotification({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null } },
  } as ServerNotification);
}

test("preparation timing distinguishes new, resumed, and failed resume without silent replacement", async () => {
  const env = await fixture();
  class TimingCodex extends HistoricalCodex {
    failResume = false;
    readonly correlatedIds: Array<string | undefined> = [];
    override async startThread(options: Parameters<FakeCodex["startThread"]>[0]): Promise<string> {
      this.correlatedIds.push(options.diagnosticTaskId);
      return super.startThread(options);
    }
    override async resumeThread(threadId: string, options: Parameters<FakeCodex["resumeThread"]>[1]): Promise<string> {
      this.correlatedIds.push(options.diagnosticTaskId);
      if (this.failResume) throw new Error("offline resume failure");
      return super.resumeThread(threadId, options);
    }
  }
  const codex = new TimingCodex();
  const { logger, events } = timingLogCapture();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), logger,
  );
  orchestrator.start();
  try {
    const taskIds: string[] = [];
    for (const failResume of [false, false]) {
      codex.failResume = failResume;
      const task = await orchestrator.submit(env.database.getSession(env.session.id)!, "private-timing-prompt", "analyze", new FakeReplyChannel());
      taskIds.push(task.id);
      await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
      assert.equal(env.database.getTask(task.id)?.status, "SUCCEEDED");
    }
    codex.failResume = true;
    const failed = await orchestrator.submit(env.database.getSession(env.session.id)!, "private-timing-prompt", "analyze", new FakeReplyChannel());
    taskIds.push(failed.id);
    await waitFor(() => env.database.getTask(failed.id)?.status === "FAILED");
    const expected = [
      ["thread-start:succeeded"],
      ["thread-resume:succeeded"],
      ["thread-resume:failed"],
    ];
    for (const [index, taskId] of taskIds.entries()) {
      const submitted = events.find((entry) => entry.taskId === taskId && entry.event === "task.submitted");
      assert.equal(submitted?.messageMode, "classic");
      assert.equal(submitted?.messageRoute, "classic");
      assert.equal(submitted?.messageTemplateVersion, "classic-v3");
      const stages = events.filter((entry) => entry.taskId === taskId && String(entry.event).startsWith("task.preparation.stage."));
      const ended = stages.filter((entry) => entry.outcome !== "started");
      assert.deepEqual(ended.map((entry) => `${entry.phase}:${entry.outcome}`), [
        "codex-initialize:succeeded", "model-list:succeeded", "workspace-acquire:succeeded", "skills-discovery:succeeded", "input-preparation:succeeded",
        ...expected[index]!, ...(index < 2 ? ["turn-start:succeeded"] : []),
      ]);
      assert.equal(stages.length, ended.length * 2);
      assert.equal(new Set(ended.map((entry) => entry.stageId)).size, ended.length);
      for (const entry of ended) {
        assert.ok(Number(entry.durationMs) >= 0);
        assert.equal(entry.configRevision, env.config.revision);
        assert.ok(stages.some((started) => started.stageId === entry.stageId && started.outcome === "started"));
      }
      assert.doesNotMatch(JSON.stringify(stages), /private-timing-prompt|offline resume failure/);
    }
    assert.deepEqual(codex.correlatedIds, taskIds);
    assert.deepEqual(codex.turnOptions.map((options) => options.diagnosticTaskId), taskIds.slice(0, 2));
    assert.equal(codex.turnOptions[0]?.threadId, codex.turnOptions[1]?.threadId);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.codexThreadId, codex.turnOptions[0]?.threadId);
    assert.equal(env.database.listThreadBindings(env.session.id).length, 1);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("persisted terminal turns are reconciled when completion notifications are missed and full reads lag", async () => {
  const env = await fixture();
  const recoveredText = "通过持久化 Turn 恢复最终结果";
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: {
        threadId: options.threadId,
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null },
      },
    } as ServerNotification);
    adapter.turns.set(turnId, {
      id: turnId,
      clientTurnId: null,
      rootTurnId: null,
      items: [{
        type: "agentMessage", id: "persisted-partial", text: "尚未定稿", phase: "partial_answer",
        moderation: null, memoryCitation: null, delivery: null, questions: null,
      }, {
        type: "agentMessage",
        id: "persisted-final",
        text: recoveredText,
        phase: "final_answer",
        moderation: null, memoryCitation: null,
        delivery: null,
        questions: null,
      }],
      itemsView: "full",
      status: "completed",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    });
    adapter.threadStatuses.set(options.threadId, "idle");
  });
  const readTurn = codex.readTurn.bind(codex);
  codex.readTurn = async (threadId, turnId, itemsView) => {
    const turn = await readTurn(threadId, turnId, itemsView);
    return itemsView === "full" && turn ? { ...turn, status: "inProgress" } : turn;
  };
  const { logger, events } = timingLogCapture();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), logger,
    undefined, undefined, { turnReconciliationIntervalMs: 20 },
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "terminal reconciliation", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    const completedTask = env.database.getTask(task.id);
    assert.equal(completedTask?.status, "SUCCEEDED");
    assert.equal(completedTask?.resultText, recoveredText);
    assert.ok(events.some((entry) => entry.event === "codex.turn.terminal_reconciled"
      && entry.taskId === task.id
      && entry.status === "completed"));
    assert.equal(codex.restarts, 0);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an independently persisted interrupted turn cannot leave a stale active-app-server task running", async () => {
  const env = await fixture();
  let execution = 0;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: {
        threadId: options.threadId,
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null },
      },
    } as ServerNotification);
    execution += 1;
    if (execution > 1) {
      completed(adapter, options.threadId, turnId, "fresh turn after stale-state recovery");
      return;
    }
    adapter.persistedTurns.set(turnId, {
      id: turnId,
      clientTurnId: null,
      rootTurnId: null,
      items: [],
      itemsView: "full",
      status: "interrupted",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    });
    adapter.threadStatuses.set(options.threadId, "idle");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
    undefined, undefined, {
      turnReconciliationIntervalMs: 20,
      turnPersistedReconciliationDelayMs: 20,
      turnPersistedReconciliationIntervalMs: 20,
    },
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "interrupted reconciliation", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    await waitFor(() => codex.restarts === 1);
    assert.equal(env.database.getTask(task.id)?.status, "CANCELLED");
    assert.ok(codex.persistedTurnReads > 0);
    assert.equal(codex.restarts, 1);

    const nextTask = await orchestrator.submit(env.session, "fresh turn after recovery", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(nextTask.id)?.deliveryStatus === "DELIVERED");
    assert.equal(env.database.getTask(nextTask.id)?.status, "SUCCEEDED");
    assert.notEqual(env.database.getTask(nextTask.id)?.codexTurnId, env.database.getTask(task.id)?.codexTurnId);
    assert.equal(codex.restarts, 1);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("independent turn reconciliation never observes a live active thread", async () => {
  const env = await fixture();
  let finish!: () => void;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: {
        threadId: options.threadId,
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null },
      },
    } as ServerNotification);
    adapter.threadStatuses.set(options.threadId, "active");
    adapter.persistedTurns.set(turnId, {
      id: turnId,
      clientTurnId: null,
      rootTurnId: null,
      items: [],
      itemsView: "full",
      status: "interrupted",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    });
    finish = () => {
      adapter.threadStatuses.set(options.threadId, "idle");
      completed(adapter, options.threadId, turnId, "long active turn completed normally");
    };
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
    undefined, undefined, {
      turnReconciliationIntervalMs: 20,
      turnPersistedReconciliationDelayMs: 20,
      turnPersistedReconciliationIntervalMs: 20,
    },
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "long active turn", "analyze", new FakeReplyChannel());
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(env.database.getTask(task.id)?.status, "RUNNING");
    assert.equal(codex.persistedTurnReads, 0);
    assert.equal(codex.restarts, 0);

    finish();
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    assert.equal(env.database.getTask(task.id)?.status, "SUCCEEDED");
    assert.equal(codex.persistedTurnReads, 0);
    assert.equal(codex.restarts, 0);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("first agent activity timing ignores turn acceptance and unrelated threads and records only once", async () => {
  const env = await fixture();
  const { logger, events } = timingLogCapture();
  let emitActivity!: () => void;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: { threadId: options.threadId, turn: { id: turnId } },
    } as ServerNotification);
    completed(adapter, "unrelated-thread", "unrelated-turn", "private-unrelated-content");
    emitActivity = () => {
      adapter.emitNotification({
        method: "item/agentMessage/delta",
        params: { threadId: options.threadId, turnId, itemId: "first", delta: "private-agent-content" },
      } as ServerNotification);
      completed(adapter, options.threadId, turnId, "private-final-content");
    };
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), logger,
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "private-timing-prompt", "analyze", new FakeReplyChannel());
    await waitFor(() => typeof emitActivity === "function");
    assert.ok(events.some((entry) => entry.phase === "turn-start" && entry.outcome === "succeeded"));
    assert.ok(!events.some((entry) => entry.event === "task.first_agent_activity.observed"));
    emitActivity();
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    const milestones = events.filter((entry) => entry.event === "task.first_agent_activity.observed");
    assert.equal(milestones.length, 1);
    assert.equal(milestones[0]?.taskId, task.id);
    assert.equal(milestones[0]?.configRevision, env.config.revision);
    assert.ok(Number(milestones[0]?.durationMs) >= 0);
    assert.doesNotMatch(JSON.stringify(milestones), /private-/);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("streaming exposes only confirmed final-answer phases and reconciles to authoritative completion", async () => {
  const env = await fixture();
  env.config.messageDesign.stream.updateIntervalMs = 500;
  env.config.messageDesign.stream.heartbeatMs = 0;
  const channel = new FakeReplyChannel();
  const codex = new HistoricalCodex(async (adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: { threadId: options.threadId, turn: { id: turnId } },
    } as ServerNotification);

    const partial = {
      type: "agentMessage", id: "partial", text: "", phase: "partial_answer",
      moderation: null, memoryCitation: null, delivery: null, questions: null,
    } as const;
    const ids = { threadId: options.threadId, turnId };
    adapter.emitNotification({ method: "item/started", params: { ...ids, startedAtMs: Date.now(), item: partial } });
    adapter.emitNotification({ method: "item/agentMessage/delta", params: { ...ids, itemId: partial.id, delta: "临时答案增量" } });
    adapter.emitNotification({ method: "item/completed", params: { ...ids, completedAtMs: Date.now(),
      item: { ...partial, text: "临时答案正文" } } });

    // A delta can arrive before its item metadata. It must remain buffered and
    // must not become user-visible when the authoritative phase is commentary.
    adapter.emitNotification({
      method: "item/agentMessage/delta",
      params: { threadId: options.threadId, turnId, itemId: "commentary", delta: "未知阶段草稿" },
    } as ServerNotification);
    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "agentMessage", id: "commentary", text: "", phase: "commentary",
          moderation: null, memoryCitation: null, delivery: null, questions: null,
        },
      },
    } as ServerNotification);
    adapter.emitNotification({
      method: "item/agentMessage/delta",
      params: { threadId: options.threadId, turnId, itemId: "commentary", delta: "内部分析过程" },
    } as ServerNotification);
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage", id: "commentary", text: "权威内部分析", phase: "commentary",
          moderation: null, memoryCitation: null, delivery: null, questions: null,
        },
      },
    } as ServerNotification);

    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "agentMessage", id: "final", text: "", phase: "final_answer",
          moderation: null, memoryCitation: null, delivery: null, questions: null,
        },
      },
    } as ServerNotification);
    adapter.emitNotification({
      method: "item/agentMessage/delta",
      params: { threadId: options.threadId, turnId, itemId: "final", delta: "阶段性最终答案。\n" },
    } as ServerNotification);
    await new Promise((resolve) => setTimeout(resolve, 550));
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage", id: "final", text: "权威最终答案。", phase: "final_answer",
          moderation: null, memoryCitation: null, delivery: null, questions: null,
        },
      },
    } as ServerNotification);
    adapter.emitNotification({
      method: "turn/completed",
      params: {
        threadId: options.threadId,
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null },
      },
    } as ServerNotification);
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "验证最终答案流式隔离", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");

    assert.equal(env.database.getTask(task.id)?.resultText, "权威最终答案。");
    assert.ok(channel.updates.some((update) => update.content.includes("阶段性最终答案")));
    assert.match(channel.updates.find((update) => update.finish)?.content ?? "", /权威最终答案/u);
    assert.doesNotMatch(JSON.stringify(channel.updates), /临时答案增量|临时答案正文|未知阶段草稿|内部分析过程|权威内部分析/u);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("edit task runs in an isolated worktree and delivers a patch", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex(async (adapter, options, turnId) => {
    await writeFile(path.join(options.cwd, "created-by-codex.txt"), "isolated\n");
    completed(adapter, options.threadId, turnId);
  });
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "创建一个测试文件", "edit", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    const finished = env.database.getTask(task.id)!;
    assert.ok(finished.worktreePath);
    assert.deepEqual(codex.turnOptions[0]?.writableRoots, [finished.worktreePath]);
    assert.equal(await readFile(path.join(finished.worktreePath, "created-by-codex.txt"), "utf8"), "isolated\n");
    await assert.rejects(readFile(path.join(env.project, "created-by-codex.txt"), "utf8"));
    const names = env.database.listArtifacts(task.id).map((artifact) => path.basename(artifact.safePath));
    assert.deepEqual(names.sort(), ["changes.patch", "result.md"]);
    assert.ok(channel.updates.some((item) => item.finish && item.content.includes("修改已完成")));
    assert.deepEqual(channel.updates.map((item) => item.finish), [false, true]);
    assert.equal(channel.cards[0]?.tone, "running");
    assert.equal(channel.updates.find((item) => item.finish)?.card, undefined);
    assert.match(channel.cards[0]?.subtitle ?? "", /创建一个测试文件/);
    assert.equal(channel.cards[0]?.fields.find((field) => field.key === "执行")?.value, "隔离修改");
    assert.equal(channel.files.length, 0);
    assert.ok(wecom.proactiveFiles.some((item) => item.filename === "changes.patch"));
    const threadBeforeCleanup = env.database.currentThreadBinding(env.session.id)?.codexThreadId;
    const preview = await orchestrator.previewWorkspaceCleanup(env.database.getSession(env.session.id)!);
    const cleanup = await orchestrator.confirmWorkspaceCleanup(env.database.getSession(env.session.id)!, preview.token);
    assert.deepEqual(cleanup, { examined: 1, removed: 1, reconciled: 0, skipped: [] });
    await assert.rejects(access(finished.worktreePath));
    assert.equal(env.database.activeWorkspace(env.session.id), null);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.codexThreadId, threadBeforeCleanup);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("Skill selection inherits Codex and respects explicit project overrides", async () => {
  const env = await fixture();
  env.config.projects.test!.extensions.skills = [
    { name: "blocked", pluginId: null, enabled: false },
    { name: "upstream-off", pluginId: null, enabled: true },
  ];
  const skills: SkillMetadata[] = ["native", "blocked", "upstream-off"].map((name) => ({
    name, description: name, path: path.join(env.project, ".agents", "skills", name, "SKILL.md"),
    scope: name === "native" ? "system" : "repo", enabled: name !== "upstream-off", pluginId: null,
  }));
  for (const skill of skills) {
    await mkdir(path.dirname(skill.path), { recursive: true });
    await writeFile(skill.path, `# ${skill.name}\nOffline workflow fixture`);
  }
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, JSON.stringify({
    status: "completed", summary: "Skill fixture completed", nextAction: "", artifacts: [],
  })), skills);
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, await ProjectRegistry.create(env.config), codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    assert.deepEqual((await orchestrator.listSkills(env.session)).map((skill) => skill.name), ["native", "upstream-off"]);
    for (const name of ["native", "upstream-off", "blocked"]) {
      env.database.setSessionSkill(env.session.id, name);
      const task = await orchestrator.submit(env.database.getSession(env.session.id)!, "使用所选技能", "analyze", new FakeReplyChannel());
      await waitFor(() => ["SUCCEEDED", "FAILED"].includes(env.database.getTask(task.id)?.status ?? ""));
      assert.equal(env.database.getTask(task.id)?.status, name === "blocked" ? "FAILED" : "SUCCEEDED");
    }
    assert.equal(codex.turnOptions.length, 2);
    assert.ok(codex.turnOptions[0]?.inputs.some((input) => input.type === "skill" && input.name === "native"));
    assert.ok(codex.turnOptions[1]?.inputs.some((input) => input.type === "skill" && input.name === "upstream-off"));
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("task snapshots and forwards the selected model and reasoning effort", async () => {
  const env = await fixture();
  env.config.codex.model = "gpt-test";
  env.config.codex.reasoningEffort = "high";
  const codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证模型配置", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(env.database.getTask(task.id)?.model, "gpt-test");
    assert.equal(env.database.getTask(task.id)?.reasoningEffort, "high");
    assert.equal(env.database.getTask(task.id)?.configRevision, env.config.revision);
    assert.match(env.database.getTask(task.id)?.policyDigest ?? "", /^runtime-v3:[a-f0-9]{64}$/u);
    assert.equal(codex.turnOptions[0]?.model, "gpt-test");
    assert.equal(codex.turnOptions[0]?.reasoningEffort, "high");
    const prompt = codex.turnOptions[0]?.inputs[0];
    assert.equal(prompt?.type, "text");
    if (prompt?.type === "text") {
      assert.match(prompt.text, /Bridge-selected model: gpt-test/);
      assert.match(prompt.text, /Bridge-selected reasoning effort: high/);
    }
    assert.equal(channel.cards[0]?.fields.find((field) => field.key === "配置")?.value, "gpt-test · 深入");
    assert.ok(channel.updates.some((update) => update.content.includes("只读分析") && update.content.includes("gpt-test") && update.content.includes("推理 深入")));
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("主人速度档位应用于原会话的新回合，兼容性按会话实际模型校验", async () => {
  const env = await fixture();
  const base = TEST_MODELS[0]!;
  const codex = new HistoricalCodex(undefined, [], [
    { ...base, serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }] },
    { ...base, id: "standard-only", model: "standard-only", isDefault: false },
  ]);
  env.config.codex.model = base.model;
  const tasks = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(),
    new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  tasks.start();
  try {
    const ask = async (tier?: "default" | "priority", effective = tier) => {
      if (tier === undefined) delete env.config.codex.serviceTier;
      else env.config.codex.serviceTier = tier;
      const session = env.database.getSession(env.session.id)!;
      const task = await tasks.submit(session, "继续原会话", "analyze", new FakeReplyChannel());
      await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
      const done = env.database.getTask(task.id)!;
      assert.equal(done.status, "SUCCEEDED");
      assert.equal(codex.turnOptions.at(-1)?.serviceTierForTurn, effective);
      assert.deepEqual(env.database.taskAuditDetail(task.id, "task.turn.start_intent"),
        effective ? { serviceTierForTurn: effective } : {});
      return done;
    };
    const original = await ask();
    assert.ok(original.codexThreadId && original.threadBindingId);
    const confirmResume = (task: typeof original) => {
      assert.equal(task.threadResolution, "RESUMED");
      assert.equal(task.codexThreadId, original.codexThreadId);
      assert.equal(task.threadBindingId, original.threadBindingId);
      assert.notEqual(task.codexTurnId, original.codexTurnId);
    };
    confirmResume(await ask("priority"));
    confirmResume(await ask("default"));
    confirmResume(await ask());
    env.database.setSessionModelSelection(env.session.id, "standard-only", null);
    confirmResume(await ask("priority", "default"));
    assert.equal(codex.turnOptions.at(-1)?.model, "standard-only");
    assert.equal(codex.startedThreads.length, 1);
  } finally {
    await tasks.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("全局模型调整后保留旧会话和兼容档位，仅对不兼容的混合配置使用模型默认档", async () => {
  const env = await fixture();
  const base = TEST_MODELS[0]!;
  const alternate = { ...base, id: "alternate", model: "alternate",
    supportedReasoningEfforts: base.supportedReasoningEfforts.filter(e => e.reasoningEffort !== "high") };
  const codex = new HistoricalCodex(undefined, [], [base, alternate]);
  const tasks = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(),
    new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  tasks.start();
  try {
    const run = async (effort: string | null) => {
      const session = env.database.getSession(env.session.id)!;
      const task = await tasks.submit(session, "继续", "analyze", new FakeReplyChannel());
      await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
      assert.equal(task.reasoningEffort, effort);
      assert.equal(codex.turnOptions.at(-1)?.reasoningEffort, effort);
      if (session.codexThreadId) assert.equal(codex.turnOptions.at(-1)?.threadId, session.codexThreadId);
      return task;
    };
    env.config.codex.model = base.model;
    env.config.codex.reasoningEffort = "low";
    env.database.setSessionModelSelection(env.session.id, alternate.model, null);
    const before = await run("low");
    env.config.codex.reasoningEffort = "high";
    const after = await run("medium");
    assert.equal(after.model, alternate.model);
    assert.notEqual(before.policyDigest, after.policyDigest);
    assert.equal(env.database.getSession(env.session.id)?.selectedReasoningEffort, null);
    const inherited = await tasks.configureReasoningEffort(env.database.getSession(env.session.id)!, null);
    assert.equal(tasks.currentModelSelection(inherited.session).reasoningEffort, "medium");
    await assert.rejects(tasks.configureReasoningEffort(inherited.session, "high"), /不支持推理强度/);
    env.database.setSessionModelSelection(env.session.id, null, "high");
    env.config.codex.model = alternate.model;
    env.config.codex.reasoningEffort = "low";
    await run("medium");
    env.config.codex.model = null;
    env.config.codex.reasoningEffort = null;
    await run(null);
    env.config.codex.model = base.model;
    await run("high");
  } finally {
    await tasks.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

for (const scenario of ["automatic", "already archived", "restore failed", "missing after restore"] as const) {
  test(`主人临时归档和原线程恢复：${scenario}`, async () => {
    const env = await fixture();
    class ArchivingCodex extends HistoricalCodex {
      archivedId: string | null = null;
      readonly archiveCalls: { id: string; cwd: string; turnId: string; archived: boolean }[] = [];
      restored = false;

      override async resumeThread(id: string, options: Parameters<FakeCodex["resumeThread"]>[1]) {
        if (this.archivedId === id) throw new CodexRpcError(-32600, `session ${id} is archived`);
        if (this.restored && scenario === "missing after restore") throw new CodexRpcError(-32600, "no rollout found");
        return super.resumeThread(id, options);
      }

      async setBridgeConversationArchived(id: string, cwd: string, turnId: string, archived: boolean) {
        this.archiveCalls.push({ id, cwd, turnId, archived });
        if (archived) {
          if (scenario === "already archived") return false;
          this.archivedId = id;
          this.threadStatuses.set(id, "notLoaded");
          return true;
        }
        assert.equal(this.archivedId, id);
        if (scenario === "restore failed") throw new Error("最新回合不匹配");
        this.archivedId = null;
        this.restored = true;
        return true;
      }
    }
    const codex = new ArchivingCodex();
    const orchestrator = new TaskOrchestrator(
      env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
      new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
    );
    orchestrator.start();
    try {
      const first = await orchestrator.submit(env.session, "建立原会话", "analyze", new FakeReplyChannel());
      await waitFor(() => scenario === "already archived"
        ? codex.releasedThreads.length === 1
        : !!env.database.taskAuditDetail(first.id, "owner.thread.archived"));
      const saved = env.database.getTask(first.id)!;
      const id = saved.codexThreadId!;
      assert.equal(saved.status, "SUCCEEDED");
      if (scenario === "already archived") codex.archivedId = id;

      const session = env.database.getSession(env.session.id)!;
      const next = await orchestrator.submit(session, "继续原会话", "edit", new FakeReplyChannel());
      const failed = scenario === "restore failed" || scenario === "missing after restore";
      await waitFor(() => env.database.getTask(next.id)?.status === (failed ? "FAILED" : "SUCCEEDED"));
      assert.deepEqual(codex.archiveCalls[1], {
        id, cwd: saved.executionCwd, turnId: saved.codexTurnId, archived: false,
      });
      assert.equal(codex.startedThreads.length, 1);
      assert.equal(codex.turnOptions.length, failed ? 1 : 2);
      assert.equal(env.database.currentThreadBinding(session.id)?.id, saved.threadBindingId);
      assert.equal(env.database.listThreadBindings(session.id).length, 1);
      assert.equal(env.database.getSession(session.id)?.lifecycleState, "ACTIVE");
      if (failed) {
        assert.equal(env.database.getTask(next.id)?.codexTurnId, null);
        assert.equal(env.database.taskAuditDetail(next.id, "task.preflight.blocked")?.code, "ARCHIVED_THREAD_RESTORE_FAILED");
      } else {
        assert.equal(codex.turnOptions[1]?.threadId, id);
        assert.notEqual(codex.turnOptions[1]?.cwd, saved.executionCwd);
        assert.equal(env.database.getTask(next.id)?.threadResolution, "RESUMED");
        assert.equal(env.database.taskAuditDetail(next.id, "owner.thread.restored")?.bindingId, saved.threadBindingId);
      }
    } finally {
      await orchestrator.stop();
      env.database.close();
      await rm(env.directory, { recursive: true, force: true });
    }
  });
}

test("message and execution-policy changes reuse the same session thread", async () => {
  const env = await fixture();
  class TrackingCodex extends HistoricalCodex {
    starts = 0;
    resumes = 0;

    override async startThread(options: Parameters<FakeCodex["startThread"]>[0]): Promise<string> {
      this.starts += 1;
      return super.startThread(options);
    }

    override async resumeThread(threadId: string, options: Parameters<FakeCodex["resumeThread"]>[1]): Promise<string> {
      this.resumes += 1;
      return super.resumeThread(threadId, options);
    }
  }
  const codex = new TrackingCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.database.getSession(env.session.id)!, "建立会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.status === "SUCCEEDED");
    const firstThread = env.database.getTask(first.id)?.codexThreadId;

    const second = await orchestrator.submit(env.database.getSession(env.session.id)!, "继续会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(second.id)?.status === "SUCCEEDED");
    assert.equal(env.database.getTask(second.id)?.codexThreadId, firstThread);
    assert.equal(codex.starts, 1);
    assert.equal(codex.resumes, 1);

    env.config.revision += 1;
    env.config.messageDesign.stream.maxActivityItemChars += 1;
    env.config.wecom.proactiveSend = !env.config.wecom.proactiveSend;
    const third = await orchestrator.submit(env.database.getSession(env.session.id)!, "消息配置变更后继续", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(third.id)?.status === "SUCCEEDED");
    assert.equal(env.database.getTask(third.id)?.codexThreadId, firstThread);
    assert.equal(codex.starts, 1);
    assert.equal(codex.resumes, 2);

    env.config.revision += 1;
    env.config.codex.networkAccess = true;
    env.projects.get("test").networkAccess = true;
    const fourth = await orchestrator.submit(env.database.getSession(env.session.id)!, "执行策略变更后继续", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(fourth.id)?.status === "SUCCEEDED");
    assert.equal(env.database.getTask(fourth.id)?.codexThreadId, firstThread);
    assert.equal(codex.starts, 1);
    assert.equal(codex.resumes, 3);

    const fifth = await orchestrator.submit(env.database.getSession(env.session.id)!, "继续新策略会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(fifth.id)?.status === "SUCCEEDED");
    assert.equal(env.database.getTask(fifth.id)?.codexThreadId, firstThread);
    assert.equal(codex.starts, 1);
    assert.equal(codex.resumes, 4);
    assert.equal(env.database.listThreadBindings(env.session.id).length, 1);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("only a proven missing rollout advances the session thread generation", async () => {
  const env = await fixture();
  class MissingRolloutCodex extends HistoricalCodex {
    resumeAttempts = 0;
    failNextResume = false;

    override async resumeThread(threadId: string, options: Parameters<FakeCodex["resumeThread"]>[1]): Promise<string> {
      this.resumeAttempts += 1;
      if (this.failNextResume) {
        this.failNextResume = false;
        throw new CodexRpcError(-32600, `no rollout found for thread ${threadId}`);
      }
      return super.resumeThread(threadId, options);
    }
  }
  const codex = new MissingRolloutCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.session, "建立第一代上下文", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.status === "SUCCEEDED");
    const firstThread = env.database.getTask(first.id)?.codexThreadId;
    codex.failNextResume = true;

    const recovered = await orchestrator.submit(env.database.getSession(env.session.id)!, "恢复缺失会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(recovered.id)?.status === "SUCCEEDED");

    const current = env.database.currentThreadBinding(env.session.id)!;
    const history = env.database.listThreadBindings(env.session.id);
    assert.equal(current.generation, 2);
    assert.notEqual(current.codexThreadId, firstThread);
    assert.equal(env.database.getTask(recovered.id)?.threadResolution, "RECOVERED");
    assert.equal(history.find((binding) => binding.generation === 1)?.state, "BROKEN");
    assert.equal(history.find((binding) => binding.generation === 1)?.supersedeReason, "rollout-missing");
    assert.equal(codex.startedThreads.length, 2);
    assert.equal(codex.resumeAttempts, 1);
    assert.deepEqual(codex.archivedThreads, []);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("one session workspace is reused by edit and analyze turns; cleanup preserves the thread", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  let editNumber = 0;
  const codex = new HistoricalCodex(async (adapter, options, turnId) => {
    if (options.mode === "edit") {
      editNumber += 1;
      await writeFile(path.join(options.cwd, `edit-${editNumber}.txt`), `edit ${editNumber}\n`);
    }
    completed(adapter, options.threadId, turnId, options.mode === "edit" ? "修改完成" : "只读检查完成");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.session, "第一次修改", "edit", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.deliveryStatus === "DELIVERED");
    const firstTask = env.database.getTask(first.id)!;
    const firstWorkspace = env.database.activeWorkspace(env.session.id)!;
    const threadId = firstTask.codexThreadId;

    const second = await orchestrator.submit(env.database.getSession(env.session.id)!, "第二次修改", "edit", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(second.id)?.deliveryStatus === "DELIVERED");
    const secondTask = env.database.getTask(second.id)!;
    assert.equal(secondTask.workspaceId, firstWorkspace.id);
    assert.equal(secondTask.worktreePath, firstWorkspace.path);
    assert.equal(secondTask.codexThreadId, threadId);
    assert.equal(await readFile(path.join(firstWorkspace.path, "edit-1.txt"), "utf8"), "edit 1\n");
    assert.equal(await readFile(path.join(firstWorkspace.path, "edit-2.txt"), "utf8"), "edit 2\n");

    const analyze = await orchestrator.submit(env.database.getSession(env.session.id)!, "在同一工作区检查", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(analyze.id)?.deliveryStatus === "DELIVERED");
    const analyzeTask = env.database.getTask(analyze.id)!;
    assert.equal(analyzeTask.workspaceId, firstWorkspace.id);
    assert.equal(analyzeTask.executionCwd, firstWorkspace.path);
    assert.equal(analyzeTask.codexThreadId, threadId);
    assert.deepEqual(codex.turnOptions[2]?.writableRoots, []);

    const preview = await orchestrator.previewWorkspaceCleanup(env.database.getSession(env.session.id)!);
    const cleanup = await orchestrator.confirmWorkspaceCleanup(env.database.getSession(env.session.id)!, preview.token);
    assert.deepEqual(cleanup, { examined: 1, removed: 1, reconciled: 0, skipped: [] });
    await assert.rejects(access(firstWorkspace.path));
    assert.equal(env.database.activeWorkspace(env.session.id), null);
    assert.equal(env.database.currentThreadBinding(env.session.id)?.codexThreadId, threadId);

    const afterCleanup = await orchestrator.submit(env.database.getSession(env.session.id)!, "清理后继续修改", "edit", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(afterCleanup.id)?.deliveryStatus === "DELIVERED");
    const replacementWorkspace = env.database.activeWorkspace(env.session.id)!;
    assert.notEqual(replacementWorkspace.id, firstWorkspace.id);
    assert.notEqual(replacementWorkspace.path, firstWorkspace.path);
    assert.equal(env.database.getTask(afterCleanup.id)?.codexThreadId, threadId);
    assert.equal(env.database.listThreadBindings(env.session.id).length, 1);
    assert.equal(codex.startedThreads.length, 1);
    assert.equal(codex.resumedThreads.length, 3);
    assert.equal(codex.releasedThreads.length, 4);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("desktop releases a writer after six minutes: one original task, binding, turn and final delivery", async t => {
  const env = await fixture(), codex = new HistoricalCodex();
  env.config.codex.turnTimeoutMs = 1_800_000;
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(),
    new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.session, "first", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.deliveryStatus === "DELIVERED");
    const original = env.database.currentThreadBinding(env.session.id)!;
    const elapsed = simulateWriterWait(t);
    const resume = codex.resumeThread.bind(codex);
    let moved = false;
    codex.readThreadStatus = async () => elapsed() < 60_000 ? "active" : "notLoaded";
    codex.resumeThread = async (id, options) => {
      assert.equal(id, original.codexThreadId);
      assert.ok(elapsed() >= 60_000);
      assert.equal(codex.turnOptions.length, 1);
      if (elapsed() < 330_000) throw new CodexRpcError(-32600, "thread fixture already has an active writer");
      if (elapsed() < 360_000) {
        moved = true;
        throw new CodexRpcError(-32600, "no rollout found");
      }
      return resume(id, options);
    };
    const channel = new FakeReplyChannel();
    const task = await orchestrator.submit(env.database.getSession(env.session.id)!, "continue", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED", 400_000);
    const done = env.database.getTask(task.id)!;
    assert.ok(moved);
    assert.equal(done.status, "SUCCEEDED");
    assert.equal(done.threadResolution, "RESUMED");
    assert.equal(done.threadBindingId, original.id);
    assert.equal(done.codexThreadId, original.codexThreadId);
    assert.equal(env.database.listThreadBindings(env.session.id).length, 1);
    assert.equal(codex.startedThreads.length, 1);
    assert.equal(codex.turnOptions.length, 2);
    assert.equal(codex.interrupted, false);
    assert.deepEqual(codex.archivedThreads, []);
    assert.equal(channel.updates.filter(update => update.finish).length, 1);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

for (const action of ["cancel", "stop"]) test(`${action} interrupts writer backoff without touching the desktop turn`, async t => {
  const env = await fixture(), codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(),
    new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.session, "first", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.deliveryStatus === "DELIVERED");
    const original = env.database.currentThreadBinding(env.session.id)!;
    codex.threadStatuses.set(original.codexThreadId, "active");
    const delay = timers.setTimeout;
    let waiting: AbortSignal | undefined;
    t.mock.method(timers, "setTimeout", (_ms: number, _: unknown, opts: { signal: AbortSignal }) => {
      waiting = opts.signal;
      return delay(15_000, undefined, opts);
    });
    const task = await orchestrator.submit(env.database.getSession(env.session.id)!, "continue", "analyze", new FakeReplyChannel());
    await waitFor(() => !!waiting);
    assert.match(env.database.getTask(task.id)!.phase, /等待原 Codex 会话释放/);
    if (action === "stop") await orchestrator.stop();
    else await orchestrator.cancel(task.senderId, task.id);
    assert.ok(waiting?.aborted);
    await waitFor(() => env.database.getTask(task.id)?.status === "CANCELLED");
    assert.equal(codex.threadStatuses.get(original.codexThreadId), "active");
    assert.equal(codex.turnOptions.length, 1);
    assert.equal(codex.interrupted, false);
    assert.equal(codex.resumedThreads.length, 0);
    assert.equal(env.database.taskAuditDetail(task.id, "task.turn.start_intent"), null);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("an active thread writer is retried without silently creating a replacement", async t => {
  const env = await fixture();
  class ActiveWriterCodex extends HistoricalCodex {
    starts = 0;
    resumes = 0;

    override async startThread(options: Parameters<FakeCodex["startThread"]>[0]): Promise<string> {
      this.starts += 1;
      return super.startThread(options);
    }

    override async resumeThread(): Promise<string> {
      this.resumes += 1;
      throw new CodexRpcError(-32600, "thread fixture already has an active writer");
    }
  }
  const codex = new ActiveWriterCodex();
  const { logger, events } = timingLogCapture();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), logger,
  );
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.database.getSession(env.session.id)!, "建立会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.status === "SUCCEEDED");
    const originalThread = env.database.getTask(first.id)?.codexThreadId;
    const elapsed = simulateWriterWait(t);

    const second = await orchestrator.submit(env.database.getSession(env.session.id)!, "继续会话", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(second.id)?.status === "FAILED", env.config.codex.turnTimeoutMs + 5_000);
    const failed = env.database.getTask(second.id)!;

    assert.equal(codex.starts, 1);
    assert.ok(elapsed() >= env.config.codex.turnTimeoutMs - 100);
    assert.equal(codex.turnOptions.length, 1);
    assert.equal(failed.codexThreadId, originalThread);
    assert.equal(env.database.getSession(env.session.id)?.codexThreadId, originalThread);
    assert.match(failed.errorText ?? "", /其他客户端占用/u);
    assert.ok(codex.resumes > 3);
    assert.ok(events.some((entry) => entry.event === "codex.thread.resume_retry"));
    assert.equal(events.filter((entry) => entry.event === "codex.thread.resume_blocked").length, 1);
    assert.equal(events.some((entry) => entry.taskId === second.id && entry.phase === "thread-replacement-start"), false);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("format-rich results within the byte budget stay inline without requiring file delivery", async () => {
  const env = await fixture();
  const tableResult = [
    "检查完成。",
    "",
    "| 模块 | 文件数 | 职责 | 所有者 | 状态 |",
    "| --- | ---: | --- | --- | --- |",
    "| src | 747 | 应用实现 | Bridge | 完成 |",
    "| tests | 17 | 自动化测试 | Bridge | 完成 |",
  ].join("\n");
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, tableResult));
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "生成模块检查清单", "analyze", channel);
    await waitFor(() => channel.updates.some((update) => update.finish));
    const finalUpdate = channel.updates.find((update) => update.finish)!;
    assert.match(finalUpdate.content, /检查完成/);
    assert.match(finalUpdate.content, /\| 模块/);
    assert.doesNotMatch(finalUpdate.content, /已整理为 `result\.md`/u);
    assert.deepEqual(channel.files, []);
    assert.ok(finalUpdate.content.includes(`/artifacts ${task.id}`));
    await orchestrator.stop();
    assert.equal(env.database.getTask(task.id)?.deliveryStatus, "DELIVERED");
    assert.equal(env.database.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("chat copies sanitize unsafe Markdown while the original result artifact stays unchanged", async () => {
  const env = await fixture();
  const unsafeResult = [
    "安全结论。",
    "<script>",
    "fetch('/private-endpoint');",
    "</script>",
    "![本地图](/Users/example/private/result.png)",
    "参考[价格库手册](file:///tmp/price-handbook.md)。",
    "后续说明。",
  ].join("\n");
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, unsafeResult));
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证安全摘要", "analyze", channel);
    await waitFor(() => channel.updates.some((update) => update.finish));
    const finalUpdate = channel.updates.find((update) => update.finish)!;
    assert.match(finalUpdate.content, /安全结论/u);
    assert.match(finalUpdate.content, /后续说明/u);
    assert.match(finalUpdate.content, /已移除不安全的嵌入内容/u);
    assert.match(finalUpdate.content, /图片“本地图”仅保留在成果文件中/u);
    assert.match(finalUpdate.content, /参考价格库手册。/u);
    assert.doesNotMatch(finalUpdate.content, /script|fetch|private-endpoint|Users|result\.png|price-handbook\.md/iu);

    const artifact = env.database.listArtifacts(task.id).find((item) => path.basename(item.safePath) === "result.md")!;
    const stored = await readFile(artifact.safePath, "utf8");
    assert.match(stored, /<script>/u);
    assert.match(stored, /\/Users\/example\/private\/result\.png/u);
    assert.ok(stored.includes("[价格库手册](file:///tmp/price-handbook.md)"));
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("session model controls validate supported reasoning efforts and preserve the Codex thread", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  try {
    env.database.setSessionThread(env.session.id, "old-thread");
    const withModel = await orchestrator.configureModel(env.database.getSession(env.session.id)!, "gpt-test");
    assert.equal(withModel.session.selectedModel, "gpt-test");
    assert.equal(withModel.session.codexThreadId, "old-thread");
    const withEffort = await orchestrator.configureReasoningEffort(withModel.session, "high");
    assert.equal(withEffort.session.selectedReasoningEffort, "high");
    assert.equal(withEffort.session.codexThreadId, "old-thread");
    await assert.rejects(orchestrator.configureReasoningEffort(withEffort.session, "ultra"), /不支持推理强度/);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("background files use the independent authorized channel without touching the ended stream", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex(async (adapter, options, turnId) => {
    await writeFile(path.join(options.cwd, "fallback.txt"), "delivery fallback\n");
    completed(adapter, options.threadId, turnId);
  });
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  class FailingFileChannel extends FakeReplyChannel {
    override async sendFile(): Promise<void> { throw new DeliveryFailure("simulated upload failure", "not-sent"); }
  }
  const channel = new FailingFileChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证附件补发", "edit", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    assert.equal(wecom.proactive.length, 0);
    assert.deepEqual(wecom.proactiveFiles.map((item) => item.filename), ["changes.patch"]);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("a final stream rejection uses the one-shot response_url fallback", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, "可靠通道完成"));
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  class FinalRejectedChannel extends FakeReplyChannel {
    override hasFallback = true;
    override async update(content: string, finish = false, guaranteed = false, card?: Parameters<FakeReplyChannel["update"]>[3]) {
      if (finish) throw new DeliveryFailure("final frame was rejected", "rejected");
      return super.update(content, finish, guaranteed, card);
    }
  }
  const channel = new FinalRejectedChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证可靠回复", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    assert.equal(channel.fallbacks.length, 1);
    assert.match(channel.fallbacks[0]?.content ?? "", /可靠通道完成/u);
    assert.equal(wecom.proactive.length, 0);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an ambiguous final ACK never triggers response_url or proactive duplication", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, "可能已送达"));
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  class AmbiguousFinalChannel extends FakeReplyChannel {
    override hasFallback = true;
    override async update(content: string, finish = false, guaranteed = false, card?: Parameters<FakeReplyChannel["update"]>[3]) {
      if (finish) throw new DeliveryFailure("final ACK timed out", "uncertain");
      return super.update(content, finish, guaranteed, card);
    }
  }
  const channel = new AmbiguousFinalChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证不重复", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "UNCERTAIN");
    assert.equal(channel.fallbacks.length, 0);
    assert.equal(wecom.proactive.length, 0);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("entry card uncertainty is durably separate from the first and final text ACKs", async () => {
  const env = await fixture();
  const channel = new FakeReplyChannel(new DeliveryFailure("offline card ACK uncertainty", "uncertain"));
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, "fixed result"));
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "独立首帧回执样本", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "DELIVERED");
    assert.deepEqual(env.database.db.prepare("SELECT channel_kind,outcome FROM delivery_attempts WHERE task_id=? ORDER BY rowid").all(task.id).map((row) => [row.channel_kind, row.outcome]), [["reply-open", "ACKED"], ["entry-card", "UNCERTAIN"], ["reply-final", "ACKED"]]);
    assert.deepEqual(channel.updates.map((update) => update.finish), [false, true]);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("a routed result file remains independently deliverable when final text ACK is uncertain", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(
    adapter,
    options.threadId,
    turnId,
    `超长交付结果\n${"你".repeat(8_000)}`,
  ));
  const wecom = new FakeWeCom();
  class UncertainFinal extends FakeReplyChannel {
    override async update(content: string, finish = false, guaranteed = false): Promise<"sent"> {
      if (finish) {
        assert.equal(env.database.pendingOutbox().filter((item) => item.kind === "file").length, 1, "file batch must be durable before final IO");
        throw new DeliveryFailure("offline final ACK uncertainty", "uncertain");
      }
      return super.update(content, finish, guaranteed);
    }
  }
  const channel = new UncertainFinal();
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "独立交付样本", "analyze", channel);
    await waitFor(() => wecom.proactiveFiles.length === 1);
    await orchestrator.stop();
    assert.equal(env.database.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
    assert.equal(env.database.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
    assert.equal(channel.files.length, 0);
    assert.equal(wecom.proactive.length, 0);
    assert.deepEqual(env.database.db.prepare("SELECT channel_kind,outcome FROM delivery_attempts WHERE intent_id=? OR intent_id LIKE ? ORDER BY rowid").all(`${task.id}:final`, `${task.id}:file:%`).map((row) => [row.channel_kind, row.outcome]), [["reply-final", "UNCERTAIN"], ["proactive-file", "ACKED"]]);
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("an ambiguous file acknowledgement is never duplicated through proactive delivery", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex(async (adapter, options, turnId) => {
    await writeFile(path.join(options.cwd, "ambiguous-file.txt"), "delivery may have happened\n");
    completed(adapter, options.threadId, turnId);
  });
  class AmbiguousFileWeCom extends FakeWeCom {
    attempts = 0;
    override async sendProactiveFile(): Promise<void> {
      this.attempts += 1;
      throw new DeliveryFailure("file ACK timed out", "uncertain");
    }
  }
  const wecom = new AmbiguousFileWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  class AmbiguousFileChannel extends FakeReplyChannel {
    attempts = 0;
    override async sendFile(): Promise<void> {
      this.attempts += 1;
      throw new DeliveryFailure("file ACK timed out", "uncertain");
    }
  }
  const channel = new AmbiguousFileChannel();
  try {
    const task = await orchestrator.submit(env.session, "验证文件不重复", "edit", channel);
    // The edit fixture creates a real worktree and patch before the simulated
    // file ACK. Wait for terminal delivery, then assert its exact outcome.
    await waitFor(() => ["UNCERTAIN", "DELIVERED", "FAILED"].includes(env.database.getTask(task.id)?.deliveryStatus ?? ""), 20_000);
    assert.equal(env.database.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
    assert.equal(channel.attempts, 0);
    assert.equal(wecom.attempts, 1);
    assert.equal(wecom.proactiveFiles.length, 0);
    const patchArtifact = env.database.listArtifacts(task.id).find((artifact) => path.basename(artifact.safePath) === "changes.patch");
    assert.equal(patchArtifact?.deliveryStatus, "UNCERTAIN");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an ambiguous first proactive send is not inserted into the outbox", async () => {
  const env = await fixture();
  env.config.wecom.proactiveSend = true;
  const codex = new HistoricalCodex((adapter, options, turnId) => completed(adapter, options.threadId, turnId, "后台完成"));
  class AmbiguousProactiveWeCom extends FakeWeCom {
    attempts = 0;
    override async sendProactive(): Promise<void> {
      this.attempts += 1;
      throw new DeliveryFailure("proactive ACK timed out", "uncertain");
    }
  }
  class FinalNotSentChannel extends FakeReplyChannel {
    override async update(content: string, finish = false, guaranteed = false, card?: Parameters<FakeReplyChannel["update"]>[3]) {
      if (finish) throw new DeliveryFailure("reply context expired", "not-sent");
      return super.update(content, finish, guaranteed, card);
    }
  }
  const wecom = new AmbiguousProactiveWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "验证主动发送不重复", "analyze", new FinalNotSentChannel());
    await waitFor(() => env.database.getTask(task.id)?.deliveryStatus === "UNCERTAIN");
    assert.equal(wecom.attempts, 1);
    assert.equal(env.database.pendingOutbox().length, 0);
    assert.equal(env.database.listArtifacts(task.id)[0]?.deliveryStatus, "UNCERTAIN");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("cancel during preparation prevents a Codex turn from starting", async () => {
  const env = await fixture();
  let entered!: () => void;
  let release!: () => void;
  const preparing = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  class DelayedWorktreeManager extends WorktreeManager {
    override async createFromPlan(
      project: Parameters<WorktreeManager["createFromPlan"]>[0],
      plan: Parameters<WorktreeManager["createFromPlan"]>[1],
    ) {
      entered();
      await gate;
      return super.createFromPlan(project, plan);
    }
  }
  const codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new DelayedWorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "取消准备中的任务", "edit", new FakeReplyChannel());
    await preparing;
    await orchestrator.cancel(env.session.senderId, task.id);
    release();
    await waitFor(() => env.database.getTask(task.id)?.status === "CANCELLED");
    assert.equal(codex.turnOptions.length, 0);
  } finally {
    release();
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("a system turn timeout is reported as failure, not user cancellation", async () => {
  const env = await fixture();
  env.config.codex.turnTimeoutMs = 20;
  const codex = new HistoricalCodex(() => undefined);
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "触发超时", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    const failed = env.database.getTask(task.id)!;
    assert.match(failed.errorText ?? "", /超时/);
    assert.equal(codex.interrupted, true);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime aborts any attempted subagent activity", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: { type: "subAgentActivity", id: "sub-1", kind: "started", agentThreadId: "other", agentPath: "other" },
      },
    } as ServerNotification);
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "保持单智能体", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    assert.match(env.database.getTask(task.id)?.errorText ?? "", /子智能体/);
    assert.equal(codex.interrupted, true);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime treats MCP tool entries as sparse overrides instead of an allowlist", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_query: { enabled: true, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-1", server: "mysql", tool: "mysql_execute", status: "inProgress",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true, result: null, error: null, durationMs: null,
        },
      },
    } as ServerNotification);
    completed(adapter, options.threadId, turnId, "未覆盖的 MCP 工具继承 Codex 配置");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "只读查询", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.interrupted, false);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime blocks an MCP tool that has an explicit disabled override", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_execute: { enabled: false, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-disabled", server: "mysql", tool: "mysql_execute", status: "inProgress",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true, result: null, error: null, durationMs: null,
        },
      },
    } as ServerNotification);
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "不要执行被关闭的工具", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    assert.match(env.database.getTask(task.id)?.errorText ?? "", /本地 MCP 工具 mysql\/mysql_execute 已被项目关闭/);
    assert.equal(codex.interrupted, true);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime permits an explicitly enabled MCP tool", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_query: { enabled: true, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-allowed", server: "mysql", tool: "mysql_query", status: "completed",
          arguments: { sql: "select 1" }, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
          result: { content: [], structuredContent: null, _meta: null }, error: null, durationMs: 1,
        },
      },
    } as ServerNotification);
    completed(adapter, options.threadId, turnId, "只读查询完成");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "只读查询", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.interrupted, false);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime reloads a definitely closed MCP transport and continues once", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_query: { enabled: true, approvalMode: "inherit" },
    },
  };
  let attempt = 0;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    attempt += 1;
    if (attempt === 1) {
      adapter.emitNotification({
        method: "item/completed",
        params: {
          threadId: options.threadId,
          turnId,
          completedAtMs: Date.now(),
          item: {
            type: "mcpToolCall", environmentId: null, id: "mcp-closed", server: "mysql", tool: "mysql_query", status: "failed",
            arguments: { sql: "select 1" }, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
            result: null, error: { message: "tool call failed: Transport closed" }, durationMs: 0,
          },
        },
      } as ServerNotification);
      return;
    }
    completed(adapter, options.threadId, turnId, "恢复后查询完成");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "执行只读查询", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.mcpReloads, 1);
    assert.equal(codex.restarts, 0);
    assert.equal(codex.turnOptions.length, 2);
    assert.match(codex.turnOptions[1]?.inputs[0]?.type === "text" ? codex.turnOptions[1].inputs[0].text : "", /仅重试此前未送达/);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime restarts Codex once when MCP reload itself fails", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.database = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      query: { enabled: true, approvalMode: "inherit" },
    },
  };
  let attempt = 0;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    attempt += 1;
    if (attempt === 1) {
      adapter.emitNotification({
        method: "item/completed",
        params: {
          threadId: options.threadId,
          turnId,
          completedAtMs: Date.now(),
          item: {
            type: "mcpToolCall", environmentId: null, id: "mcp-closed", server: "database", tool: "query", status: "failed",
            arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
            result: null, error: { message: "channel is closed" }, durationMs: 0,
          },
        },
      } as ServerNotification);
      return;
    }
    completed(adapter, options.threadId, turnId, "重启后查询完成");
  });
  codex.mcpReloadError = new Error("reload unavailable");
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "查询数据库", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.mcpReloads, 1);
    assert.equal(codex.restarts, 1);
    assert.equal(codex.turnOptions.length, 2);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime never restarts or retries an MCP server that requires authentication", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.database = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      query: { enabled: true, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-auth", server: "database", tool: "query", status: "failed",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
          result: null, error: { message: "Transport closed" }, durationMs: 0,
        },
      },
    } as ServerNotification);
  });
  codex.mcpReloadResult = "authenticationRequired";
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "查询数据库", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "FAILED");
    assert.equal(codex.mcpReloads, 1);
    assert.equal(codex.restarts, 0);
    assert.equal(codex.turnOptions.length, 1);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime does not replay an MCP call whose delivery is uncertain", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.database = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      query: { enabled: true, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-reset", server: "database", tool: "query", status: "failed",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
          result: null, error: { message: "ECONNRESET" }, durationMs: 120,
        },
      },
    } as ServerNotification);
    completed(adapter, options.threadId, turnId, "连接中断，未自动重放");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "查询数据库", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.mcpReloads, 0);
    assert.equal(codex.restarts, 0);
    assert.equal(codex.turnOptions.length, 1);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime attempts MCP transport recovery only once per task", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.database = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      query: { enabled: true, approvalMode: "inherit" },
    },
  };
  let attempt = 0;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    attempt += 1;
    adapter.emitNotification({
      method: "item/completed",
      params: {
        threadId: options.threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: `mcp-closed-${attempt}`, server: "database", tool: "query", status: "failed",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true,
          result: null, error: { message: "Transport closed" }, durationMs: 0,
        },
      },
    } as ServerNotification);
    if (attempt > 1) completed(adapter, options.threadId, turnId, "第二次失败，不再循环恢复");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "查询数据库", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.mcpReloads, 1);
    assert.equal(codex.turnOptions.length, 2);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime permits an explicitly authorized MCP tool without a read-only hint", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_query: { enabled: true, approvalMode: "inherit" },
    },
  };
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "item/started",
      params: {
        threadId: options.threadId,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "mcpToolCall", environmentId: null, id: "mcp-no-hint", server: "mysql", tool: "mysql_query", status: "inProgress",
          arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null,
        },
      },
    } as ServerNotification);
    completed(adapter, options.threadId, turnId, "已授权工具完成");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "只读查询", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.interrupted, false);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("task-scoped MCP authorization blocks Codex until the owner approves", async () => {
  const env = await fixture();
  env.config.limits.approvalTtlMs = 30_000;
  env.projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mysql_execute: { enabled: true, approvalMode: "task" },
    },
  };
  const codex = new HistoricalCodex();
  const { logger, events } = timingLogCapture();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), logger,
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "执行已配置的数据库维护工具", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.status === "WAITING_APPROVAL");
    assert.equal(codex.turnOptions.length, 0);
    const waitingStages = events.filter((entry) => entry.taskId === task.id && String(entry.event).startsWith("task.preparation.stage."));
    assert.equal(waitingStages.at(-1)?.phase, "capability-approval-wait");
    assert.equal(waitingStages.at(-1)?.outcome, "started");
    assert.ok(!waitingStages.some((entry) => entry.phase === "thread-start"));
    const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
    assert.equal(approval.requestType, "task-capabilities");
    await waitFor(() => channel.updates.some((item) => item.content.includes(approval.id)));
    const message = [...channel.updates].reverse().find((item) => item.content.includes(approval.id))!.content;
    assert.match(message, /mysql_execute/);
    assert.match(message, /请在 30 秒内确认/);
    const code = new RegExp(`/approve ${approval.id} (\\d{6})`).exec(message)?.[1];
    assert.ok(code);
    assert.equal((await orchestrator.approve("user-1", approval.id, code, true)).ok, true);
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.turnOptions.length, 1);
    const approvalEnd = events.findIndex((entry) => entry.taskId === task.id && entry.phase === "capability-approval-wait" && entry.outcome === "succeeded");
    const threadStart = events.findIndex((entry) => entry.taskId === task.id && entry.phase === "thread-start");
    assert.ok(approvalEnd >= 0 && threadStart > approvalEnd);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("denying task-scoped MCP authorization stops the task before Codex starts", async () => {
  const env = await fixture();
  env.projects.get("test").mcpServers.external = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: {
      mutate: { enabled: true, approvalMode: "task" },
    },
  };
  const codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "不要执行外部变更", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.status === "WAITING_APPROVAL");
    const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
    await waitFor(() => channel.updates.some((item) => item.content.includes(approval.id)));
    const message = [...channel.updates].reverse().find((item) => item.content.includes(approval.id))!.content;
    const code = new RegExp(`/deny ${approval.id} (\\d{6})`).exec(message)?.[1];
    assert.ok(code);
    assert.equal((await orchestrator.approve("user-1", approval.id, code, false)).ok, true);
    await waitFor(() => env.database.getTask(task.id)?.status === "CANCELLED");
    assert.equal(codex.turnOptions.length, 0);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime keeps running when Codex reports a Skill inventory change", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({ method: "skills/changed", params: {} } as ServerNotification);
    completed(adapter, options.threadId, turnId, "Skill 变化由 Codex 原生处理");
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "保持技能白名单不变", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    assert.equal(codex.interrupted, false);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

for (const failure of [null, "not-sent", "uncertain"] as const) {
  test(`approval records and receipts before dispatch; application ${failure ?? "success"} is durable and single-use`, async () => {
    const env = await fixture();
    let releaseReceipt!: () => void;
    let releaseDispatch!: () => void;
    const receipt = new Promise<void>((resolve) => { releaseReceipt = resolve; });
    const dispatch = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    class ApprovalCodex extends HistoricalCodex {
      calls = 0;
      override async respond(requestId: string | number, result: unknown): Promise<void> {
        this.calls++;
        await dispatch;
        if (failure) throw new CodexResponseFailure("offline test response failure", failure);
        return super.respond(requestId, result);
      }
    }
    const codex = new ApprovalCodex((adapter, options, turnId) => {
      adapter.emitRequest({ method: "item/commandExecution/requestApproval", id: "approval-io",
        params: { kind: "command", threadId: options.threadId, turnId, itemId: "cmd", startedAtMs: Date.now(), environmentId: null, command: "echo safe", cwd: options.cwd } } as ServerRequest);
    });
    const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
    orchestrator.start();
    let operation: ReturnType<TaskOrchestrator["approveFromCard"]> | undefined;
    try {
      const channel = new FakeReplyChannel();
      const task = await orchestrator.submit(env.session, "审批故障样本", "analyze", channel);
      await waitFor(() => env.database.pendingApprovalsForTask(task.id).length === 1);
      const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
      await waitFor(() => channel.updates.some((item) => item.content.includes(approval.id)));
      const text = channel.updates.find((item) => item.content.includes(approval.id))!.content;
      const code = new RegExp(`/approve ${approval.id} (\\d{6})`).exec(text)![1]!;
      let receiptStarted = false;
      operation = orchestrator.approveFromCard("user-1", approval.id, true, async () => {
        assert.equal(env.database.getApproval(approval.id)?.status, "APPROVED");
        assert.equal(env.database.approvalApplication(approval.id), "PENDING");
        receiptStarted = true;
        await receipt;
      });
      assert.equal(receiptStarted, true);
      assert.equal(codex.calls, 0);
      assert.equal((await orchestrator.approve("user-1", approval.id, code, true)).ok, false);
      assert.equal((await orchestrator.approveFromCard("user-1", approval.id, false)).ok, false);
      releaseReceipt();
      await waitFor(() => codex.calls === 1);
      assert.equal(env.database.approvalApplication(approval.id), "APPLYING");
      releaseDispatch();
      const result = await operation;
      assert.equal(result.ok, failure === null);
      assert.equal(result.decisionRecorded, true);
      assert.equal(env.database.approvalApplication(approval.id), failure === "not-sent" ? "FAILED" : failure === "uncertain" ? "UNCERTAIN" : "DISPATCHED");
      assert.equal(env.database.getApproval(approval.id)?.status, "APPROVED");
      assert.doesNotMatch(result.message, /操作未执行|已批准本次操作/);
      if (!failure) assert.match(result.message, /不代表操作执行成功/);
      assert.equal(codex.calls, 1);
      if (failure) assert.equal(env.database.getTask(task.id)?.status, "WAITING_APPROVAL");
      else assert.equal(env.database.getTask(task.id)?.status, "RUNNING");
    } finally {
      releaseReceipt(); releaseDispatch(); await operation;
      await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true });
    }
  });
}

test("cancellation during approval receipt prevents dispatch and does not revive the task", async () => {
  const env = await fixture();
  let releaseReceipt!: () => void;
  const receipt = new Promise<void>((resolve) => { releaseReceipt = resolve; });
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitRequest({ method: "item/commandExecution/requestApproval", id: "approval-cancel-race",
      params: { kind: "command", threadId: options.threadId, turnId, itemId: "cmd", startedAtMs: Date.now(), environmentId: null, command: "echo safe", cwd: options.cwd } } as ServerRequest);
  });
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  let operation: ReturnType<TaskOrchestrator["approveFromCard"]> | undefined;
  orchestrator.start();
  try {
    const channel = new FakeReplyChannel();
    const task = await orchestrator.submit(env.session, "取消竞态样本", "analyze", channel);
    await waitFor(() => env.database.pendingApprovalsForTask(task.id).length === 1);
    const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
    await waitFor(() => channel.updates.some((item) => item.content.includes(approval.id)));
    operation = orchestrator.approveFromCard("user-1", approval.id, true, () => receipt);
    assert.equal(env.database.getApproval(approval.id)?.status, "APPROVED");
    assert.equal(env.database.approvalApplication(approval.id), "PENDING");
    await orchestrator.cancel("user-1", task.id);
    await waitFor(() => env.database.getTask(task.id)?.status === "CANCELLED");
    releaseReceipt();
    const result = await operation;
    assert.equal(result.ok, false);
    assert.equal(result.decisionRecorded, true);
    assert.equal(env.database.approvalApplication(approval.id), "FAILED");
    assert.equal(env.database.getTask(task.id)?.status, "CANCELLED");
    assert.equal(codex.responses.length, 0);
    assert.equal((await orchestrator.approveFromCard("user-1", approval.id, true)).ok, false);
    assert.equal(codex.responses.length, 0);
  } finally {
    releaseReceipt(); await operation; await orchestrator.stop(); env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

for (const outcome of ["approve", "deny", "expire", "unsupported"] as const) test(`external MCP confirmation ${outcome} uses bounded existing approvals`, async () => {
  const env = await fixture();
  if (outcome === "expire") env.config.limits.approvalTtlMs = 25;
  let requestContext: { adapter: FakeCodex; threadId: string; turnId: string } | null = null;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    requestContext = { adapter, threadId: options.threadId, turnId };
    adapter.emitRequest({ method: "mcpServer/elicitation/request", id: "mcp-confirm", params: {
      threadId: options.threadId, turnId: null, serverName: "choerodon", environmentId: null, mode: "form", _meta: null,
      message: "Allow this issue query? token=fixture-secret-value",
      requestedSchema: { type: "object", properties: outcome === "unsupported" ? { password: { type: "string" } } : {}, required: [] },
    } } as ServerRequest);
  });
  const channel = new FakeReplyChannel();
  const orchestrator = new TaskOrchestrator(env.config, env.database, env.projects, codex, new FakeWeCom(),
    new AttachmentExtractor(env.config), new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"));
  orchestrator.start();
  try {
    const task = await orchestrator.submit(env.session, "Read-only confirmation fixture", "analyze", channel);
    if (outcome === "approve" || outcome === "deny") {
      await waitFor(() => env.database.getTask(task.id)?.status === "WAITING_APPROVAL");
      const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
      assert.equal(approval.requestType, "mcp-elicitation");
      assert.match(approval.summary, /choerodon/);
      assert.ok(!approval.summary.includes("fixture-secret-value"));
      assert.equal(codex.responses.length, 0, "must wait for a real owner decision");
      assert.equal((await orchestrator.approveFromCard("other-user", approval.id, true)).ok, false);
      assert.equal((await orchestrator.approveFromCard(env.session.senderId, approval.id, outcome === "approve")).ok, true);
      assert.equal((await orchestrator.approveFromCard(env.session.senderId, approval.id, true)).ok, false);
    }
    await waitFor(() => codex.responses.some(r => r.requestId === "mcp-confirm"));
    assert.deepEqual(codex.responses.filter(r => r.requestId === "mcp-confirm"), [{ requestId: "mcp-confirm",
      result: { action: outcome === "approve" ? "accept" : "cancel", content: outcome === "approve" ? {} : null, _meta: null } }]);
    assert.equal(env.database.pendingApprovalsForTask(task.id).length, 0);
    assert.ok(requestContext);
    const context = requestContext as { adapter: FakeCodex; threadId: string; turnId: string };
    completed(context.adapter, context.threadId, context.turnId, "Confirmation fixture completed");
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
    const events = env.database.db.prepare("SELECT detail_json FROM audit_events WHERE task_id=? AND event_type='task.external_confirmation'").all(task.id);
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(String(events[0]!.detail_json)).supported, outcome !== "unsupported");
  } finally { await orchestrator.stop(); env.database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("approval is bound to the sender, summary and one-time code", async () => {
  const env = await fixture();
  env.config.limits.approvalTtlMs = 90_000;
  let requestContext: { adapter: FakeCodex; threadId: string; turnId: string } | null = null;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    requestContext = { adapter, threadId: options.threadId, turnId };
    adapter.emitRequest({
      method: "item/commandExecution/requestApproval",
      id: "rpc-approval",
      params: {
        kind: "command", threadId: options.threadId, turnId, itemId: "command-1", startedAtMs: Date.now(),
        environmentId: null, command: "echo safe", cwd: options.cwd,
      },
    } as ServerRequest);
  });
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "执行需要审批的检查", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.status === "WAITING_APPROVAL");
    const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
    await waitFor(() => channel.updates.some((item) => item.content.includes(approval.id)));
    const approvalMessage = [...channel.updates].reverse().find((item) => item.content.includes(approval.id))!.content;
    assert.match(approvalMessage, /请在 1 分钟 30 秒内确认/);
    const code = new RegExp(`/approve ${approval.id} (\\d{6})`).exec(approvalMessage)?.[1];
    assert.ok(code);
    assert.equal((await orchestrator.approve("other-user", approval.id, code, true)).ok, false);
    assert.equal((await orchestrator.approve("user-1", approval.id, "000000", true)).ok, false);
    assert.equal((await orchestrator.approve("user-1", approval.id, code, true)).ok, true);
    assert.deepEqual(codex.responses.at(-1), { requestId: "rpc-approval", result: { decision: "accept" } });
    assert.ok(requestContext);
    const context = requestContext as { adapter: FakeCodex; threadId: string; turnId: string };
    completed(context.adapter, context.threadId, context.turnId, "审批后完成");
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("approval card consumes the same approval once while text commands remain a fallback", async () => {
  const env = await fixture();
  env.config.wecom.approvalCards = true;
  let requestContext: { adapter: FakeCodex; threadId: string; turnId: string } | null = null;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    requestContext = { adapter, threadId: options.threadId, turnId };
    adapter.emitRequest({
      method: "item/commandExecution/requestApproval",
      id: "rpc-card-approval",
      params: {
        kind: "command", threadId: options.threadId, turnId, itemId: "command-card", startedAtMs: Date.now(),
        environmentId: null, command: "echo card-safe", cwd: options.cwd,
      },
    } as ServerRequest);
  });
  const wecom = new FakeWeCom();
  const interactions = new InteractionService(env.config, env.database);
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, wecom, new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"), undefined, interactions,
  );
  orchestrator.start();
  const channel = new FakeReplyChannel();
  try {
    const task = await orchestrator.submit(env.session, "用卡片处理审批", "analyze", channel);
    await waitFor(() => env.database.getTask(task.id)?.status === "WAITING_APPROVAL");
    await waitFor(() => channel.cards.some((card) => card.tone === "approval"));
    const approval = env.database.pendingApprovalsForTask(task.id)[0]!;
    const card = channel.cards.find((card) => card.tone === "approval")!;
    assert.match(card.title, /需要你的确认/);
    assert.deepEqual(card.actions?.map((item) => item.text), ["允许", "拒绝"]);
    assert.deepEqual(card.actions?.map((item) => item.style), [1, 2]);
    const allow = card.actions![0]!;
    const claim = interactions.claim({
      installationId: env.config.installationId,
      botId: env.session.botId,
      eventId: "approval-card-event",
      requestId: "approval-card-request",
      senderId: env.session.senderId,
      chatType: "single",
      channelKey: env.session.channelKey,
      cardInstanceId: card.cardId!,
      actionKey: allow.key,
      rawReplyContext: {},
    });
    assert.equal(claim.ok, true);
    const result = await orchestrator.approveFromCard(env.session.senderId, approval.id, true);
    assert.equal(result.ok, true);
    if (claim.ok) interactions.complete(claim.action.id, result.ok);
    assert.equal((await orchestrator.approve(env.session.senderId, approval.id, "000000", true)).ok, false);
    assert.deepEqual(codex.responses.at(-1), { requestId: "rpc-card-approval", result: { decision: "accept" } });
    assert.ok(requestContext);
    const context = requestContext as { adapter: FakeCodex; threadId: string; turnId: string };
    completed(context.adapter, context.threadId, context.turnId, "卡片审批后完成");
    await waitFor(() => env.database.getTask(task.id)?.status === "SUCCEEDED");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("workspace transition note is acknowledged only after a Codex turn starts", async () => {
  const env = await fixture();
  class FlakyTurnCodex extends HistoricalCodex {
    failuresRemaining = 1;
    override async startTurn(options: Parameters<FakeCodex["startTurn"]>[0]) {
      if (this.failuresRemaining > 0) {
        this.failuresRemaining -= 1;
        throw new Error("simulated turn start failure");
      }
      return super.startTurn(options);
    }
  }
  const codex = new FlakyTurnCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  const note = "上一个编辑工作区已清理；下一任务必须重新确认运行目录。";
  env.database.db.prepare("UPDATE sessions SET pending_workspace_note=? WHERE id=?").run(note, env.session.id);
  orchestrator.start();
  try {
    const first = await orchestrator.submit(env.database.getSession(env.session.id)!, "first", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(first.id)?.deliveryStatus === "DELIVERED");
    assert.equal(env.database.getTask(first.id)?.status, "FAILED");
    assert.equal(env.database.peekWorkspaceNote(env.session.id), note);

    const second = await orchestrator.submit(env.database.getSession(env.session.id)!, "second", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(second.id)?.deliveryStatus === "DELIVERED");
    assert.equal(env.database.getTask(second.id)?.status, "SUCCEEDED");
    assert.equal(env.database.peekWorkspaceNote(env.session.id), null);
    assert.match(JSON.stringify(codex.turnOptions.at(-1)?.inputs), /上一个编辑工作区已清理/u);
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("sealed Input Batch creates one atomically linked Task and replay returns the same Task", async () => {
  const env = await fixture();
  const codex = new HistoricalCodex();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  const store = new SqliteInputBatchStore(env.database);
  orchestrator.start();
  try {
    const acceptedAt = "2026-09-26T08:00:00.000Z";
    const accepted = store.acceptInbound(inputBatchCommand(env.session, "B-ATOMIC", "inspect atomically", acceptedAt));
    assert.equal(accepted.kind, "ACCEPTED");
    if (accepted.kind !== "ACCEPTED") throw new Error("fixture batch accept failed");
    const sealed = store.trySeal({
      batchId: accepted.aggregate.batch.id,
      expectedRevision: accepted.aggregate.batch.revision,
      reason: "MANUAL_SEND",
      targetStatus: "SEALED",
      promptText: "inspect atomically",
      mode: "analyze",
      mediaDeadlineAt: null,
      sealedAt: "2026-09-26T08:00:01.000Z",
    });
    assert.equal(sealed.kind, "SEALED");
    if (sealed.kind !== "SEALED") throw new Error("fixture batch seal failed");

    const firstChannel = new FakeReplyChannel();
    const first = await orchestrator.dispatchInputBatch(sealed.aggregate, firstChannel, store);
    assert.equal(first.kind, "DISPATCHED");
    if (first.kind !== "DISPATCHED") throw new Error("fixture batch dispatch failed");
    assert.equal(env.database.getTask(first.taskId)?.inputBatchId, "B-ATOMIC");
    assert.equal(store.getById("B-ATOMIC")?.batch.status, "DISPATCHED");
    assert.equal(store.getById("B-ATOMIC")?.taskId, first.taskId);
    assert.equal(env.database.listTasks(env.session.senderId, 10).filter((task) => task.inputBatchId === "B-ATOMIC").length, 1);
    assert.ok(firstChannel.updates.length > 0);

    const replayChannel = new FakeReplyChannel();
    const replay = await orchestrator.dispatchInputBatch(sealed.aggregate, replayChannel, store);
    assert.deepEqual(replay, { kind: "EXISTING", taskId: first.taskId });
    assert.equal(env.database.listTasks(env.session.senderId, 10).filter((task) => task.inputBatchId === "B-ATOMIC").length, 1);
    assert.equal(replayChannel.updates.length, 0, "idempotent replay must not create a second ProgressReporter");
  } finally {
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("Input Batch dispatch revalidates write policy and fails closed without creating a Task", async () => {
  const env = await fixture();
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, new HistoricalCodex(), new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  const store = new SqliteInputBatchStore(env.database);
  const bindings = new InputBatchReplyBindings();
  const clock = new FakeInputBatchClock(Date.parse("2026-09-26T08:10:00.000Z"));
  const coordinator = new InputBatchCoordinator(store, {
    maxPromptChars: env.config.limits.maxPromptChars,
    clock,
    dispatcher: new InputBatchTaskDispatcher(orchestrator, store, bindings),
  });
  orchestrator.start();
  try {
    const command = inputBatchCommand(env.session, "B-POLICY", "modify safely", clock.now().toISOString(), "edit");
    const accepted = await coordinator.accept({ command });
    assert.equal(accepted.kind, "ACCEPTED");
    bindings.bind("B-POLICY", new FakeReplyChannel());
    env.projects.get(env.session.projectAlias).allowWrite = false;

    const result = await coordinator.forceSeal(command.batch.scope, command.batch.scopeKeyHash, "MANUAL_SEND");
    assert.notEqual(result.kind, "NO_ACTIVE");
    assert.equal(store.getById("B-POLICY")?.batch.status, "FAILED");
    assert.equal(store.getById("B-POLICY")?.batch.terminalReason, "POLICY_CHANGED");
    assert.equal(store.getById("B-POLICY")?.taskId, null);
  } finally {
    await coordinator.stop();
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("Input Batch queue admission is atomic and preserves the global single active Task", async () => {
  const env = await fixture();
  env.config.limits.maxQueuedTasks = 1;
  const codex = new HistoricalCodex((adapter, options, turnId) => {
    adapter.emitNotification({
      method: "turn/started",
      params: {
        threadId: options.threadId,
        turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null },
      },
    } as ServerNotification);
  });
  const orchestrator = new TaskOrchestrator(
    env.config, env.database, env.projects, codex, new FakeWeCom(), new AttachmentExtractor(env.config),
    new WorktreeManager(env.config), new ArtifactService(env.config, env.database), createLogger("silent"),
  );
  const store = new SqliteInputBatchStore(env.database);
  const bindings = new InputBatchReplyBindings();
  const clock = new FakeInputBatchClock(Date.parse("2026-09-26T08:20:00.000Z"));
  const coordinator = new InputBatchCoordinator(store, {
    maxPromptChars: env.config.limits.maxPromptChars,
    clock,
    dispatcher: new InputBatchTaskDispatcher(orchestrator, store, bindings),
  });
  orchestrator.start();
  try {
    const active = await orchestrator.submit(env.session, "keep active", "analyze", new FakeReplyChannel());
    await waitFor(() => env.database.getTask(active.id)?.status === "RUNNING");
    const queued = await orchestrator.submit(env.session, "stay queued", "analyze", new FakeReplyChannel());
    assert.equal(env.database.getTask(queued.id)?.status, "QUEUED");
    assert.equal(codex.turnOptions.length, 1);

    const command = inputBatchCommand(env.session, "B-QUEUE", "third task", clock.now().toISOString());
    const accepted = await coordinator.accept({ command });
    assert.equal(accepted.kind, "ACCEPTED");
    bindings.bind("B-QUEUE", new FakeReplyChannel());
    await coordinator.forceSeal(command.batch.scope, command.batch.scopeKeyHash, "MANUAL_SEND");

    assert.equal(store.getById("B-QUEUE")?.batch.status, "FAILED");
    assert.equal(store.getById("B-QUEUE")?.batch.terminalReason, "QUEUE_CAPACITY");
    assert.equal(store.getById("B-QUEUE")?.taskId, null);
    assert.equal(codex.turnOptions.length, 1, "queue rejection must not start a second Agent turn");
  } finally {
    await coordinator.stop();
    await orchestrator.stop();
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});
