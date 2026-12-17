import { codexItemToAgent } from "../../src/adapters/codex/agent-adapter.js";
import { renderMemberDraft } from "../../src/tasks/member-report.js";
import { existsSync } from "node:fs";
import { python } from "../../src/compute/native.js";
import { readImageDimensions } from "../../src/attachments/classify.js";
import { computeInput } from "../../src/compute/input.js";
import { AssistantController } from "../../src/bridge/assistant-controller.js";
import { assistantScope } from "../../src/domain/assistant.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AgentOperationError, type AgentConversationOptions, type AgentSkill, type AgentTurn, type AgentTurnOptions } from "../../src/agents/types.js";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { deployedWeComEventKey, genericEventKey } from "../../src/channels/projection.js";
import { DeliveryFailure, type InboundChannelEvent } from "../../src/channels/types.js";
import { MaintenanceAdmissionGate, MaintenanceServer, requestMaintenance } from "../../src/runtime/maintenance.js";
import { requestCliSwitch } from "../../src/codex-runtime/cli-update.js";
import { readBridgeStatus } from "../../src/runtime/status.js";
import { OutboxWorker } from "../../src/delivery/outbox.js";
import { memberDeliveryAllowed } from "../../src/delivery/target.js";
import { SessionService } from "../../src/domain/sessions.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { ArtifactService } from "../../src/tasks/artifacts.js";
import { MemberSupport } from "../../src/tasks/member-support.js";
import { FakeAgent } from "../fakes/agent.js";
import { FakeChannelAdapter } from "../fakes/channel.js";
import { readDelivery, samplePng, sampleSheet, withMedia } from "../fakes/member-materials.js";
import type { MemberRun } from "../../src/agents/member-engine.js";
import { FileCalls } from "../fakes/task-files.js";
import { testConfig, captureLogger, TEST_MODELS, waitFor } from "../helpers.js";

const owner = "user-1";
function answer(summary: string, content?: string) {
  return { summary, artifacts: content ? [{ filename: "建议.sql", content }] : [] };
}

// Simulate distinct processes with one durable provider. Every process reuses
// the same turn numbers deliberately, so a global turn ID cannot route results.
class MemberAgent extends FakeAgent {
  delayedRead = false;
  interrupted = false;
  didStart = false;
  constructor(readonly threads: Set<string>, readonly outputs: unknown[], isolated: boolean,
    readonly saved: Map<string, { cwd: string; turnId: string }>, readonly run: MemberRun) {
    super({ memberToolIsolation: isolated ? "supported" : "unknown" });
  }
  override async start() { this.didStart = true; await super.start(); }
  override async createConversation(options: AgentConversationOptions) {
    this.starts.push(options);
    const id = "thread-" + this.threads.size;
    this.threads.add(id);
    return id;
  }
  override async resumeConversation(id: string) {
    assert.ok(this.threads.has(id));
    assert.ok(!this.saved.has(id), "must unarchive before resuming");
    this.resumes.push(id);
    return id;
  }
  async setBridgeConversationArchived(id: string, cwd: string, turnId: string, archived: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (archived) {
      assert.equal(this.turnOptions.at(-1)?.conversationId, id);
      assert.equal(this.turnOptions.at(-1)?.cwd, cwd);
      this.saved.set(id, { cwd, turnId });
      return true;
    }
    if (!this.saved.has(id)) return false;
    assert.deepEqual(this.saved.get(id), { cwd, turnId });
    return this.saved.delete(id);
  }
  override async beginTurn(options: AgentTurnOptions) {
    this.turnOptions.push(options);
    return { turnId: "turn-" + this.turnOptions.length };
  }
  override async inspectTurn(conversationId: string, id: string): Promise<AgentTurn | null> {
    assert.equal(conversationId, this.turnOptions.at(-1)?.conversationId);
    if (this.delayedRead) {
      this.delayedRead = false;
      throw new AgentOperationError("other", "turn not materialized");
    }
    if (!this.outputs.length) return { id, status: "inProgress", error: null, items: [] };
    const calls = new FileCalls(this.run.tools, this.run.signal);
    for (const action of this.outputs) {
      if (typeof action === "function") { await action(calls); continue; }
      const value = action as { question?: string; summary: string; artifacts?: { filename: string; content: string }[] };
      if (value.question) return { id, status: "completed", error: null, items: [
        { type: "userQuestion", id: "q", questions: [{ question: value.question, options: null }] },
      ] };
      if (value.artifacts?.length) {
        const preview = await calls.render({ documents: value.artifacts });
        await calls.register(preview.ids);
      }
      return { id, status: "completed", error: null, items: [
        { type: "agentMessage", id: "result", text: value.summary, phase: "final_answer" },
      ] };
    }
    return { id, status: "inProgress", error: null, items: [] };
  }
  override async interruptTurn() { this.interrupted = true; }
}

function advertiseMemberFast(t: TestContext, model: string) {
  t.mock.method(MemberAgent.prototype, "listModels", async () => [{
    ...TEST_MODELS[0]!, id: model, model, serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed" }],
  }]);
}

async function fixture(t: TestContext, discovery?: Promise<void>,
  lifecycle?: { gate: MaintenanceAdmissionGate; warmup(): Promise<void>; watchSources?(refresh: () => void): () => void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "member-support-"));
  const project = path.join(root, "project");
  await mkdir(project);
  const config = testConfig(project, path.join(root, "state"));
  Object.assign(config.members, { enabled: true, model: "member-model", reasoningEffort: "low" });
  config.members.sharing.publicSearch = true;
  config.codex.turnTimeoutMs = 30_000;
  const databaseFile = path.join(config.stateDir, "bridge.sqlite");
  let db = new BridgeDatabase(databaseFile);
  const channel = new FakeChannelAdapter();
  const { logger } = captureLogger();
  const agents: MemberAgent[] = [];
  const availableSkills: AgentSkill[] = [];
  const threads = new Set<string>();
  const saved = new Map<string, { cwd: string; turnId: string }>();
  const scripts: unknown[][] = [];
  let isolated = true;
  let delayed = false;
  let members: MemberSupport;
  const start = () => {
    db.initialize();
    db.recoverInterruptedTasks();
    db.recoverInterruptedDeliveries();
    const sessions = new SessionService(config, db);
    const artifacts = new ArtifactService(config, db);
    members = new MemberSupport(config, db, sessions, channel, artifacts, logger, {
      ...lifecycle, projectAlias: assistantScope(config), ...config.members,
      async listSkills() { return availableSkills; },
      createAgent(run) {
        assert.equal("text" in run, false);
        const agent = new MemberAgent(threads, scripts.shift() ?? [], isolated, saved, run);
        agent.delayedRead = delayed;
        agents.push(agent);
        return discovery ? discovery.then(() => agent) : agent;
      },
    });
    const controller = new AssistantController(channel, "bot", config.installationId,
      new AttachmentService(config, db, undefined, logger, channel), lifecycle?.gate ?? new MaintenanceAdmissionGate(),
      config.members.enabled ? members : undefined);
    controller.start();
    return controller;
  };
  let controller = start();
  await channel.start();
  t.after(async () => {
    controller.stop();
    await controller.drain();
    await channel.stop();
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  let serial = 0;
  function message(sender: string, text: string, group = false): Extract<InboundChannelEvent, { kind: "message" }> {
    const id = "M-" + ++serial;
    return { kind: "message", providerMessageId: id, eventRef: id, occurredAt: new Date().toISOString(),
      timeSource: "provider", identity: { channelKind: "wecom", installationId: config.installationId,
        channelAccountId: "bot", senderIdentityId: sender, conversation: { kind: group ? "group" : "direct", id: group ? "room" : sender } },
      parts: [{ kind: "text", text, source: "typed", ordinal: 0 }],
      reply: { handle: "reply-" + id, expiresAt: new Date(Date.now() + 60_000).toISOString(), actions: ["text", "file", "stream"] } };
  }
  const send = (sender: string, text: string) => channel.publish(message(sender, text));
  const questionSent = (sender: string) => {
    const task = db.latestTask(sender);
    return task?.status === "WAITING_INPUT" && db.taskAuditDetail(task.id, "member.question.acked")?.revision === task.inputRevision;
  };


  const finished = (id: string, timeoutMs?: number) => waitFor(() => db.getTask(id)?.deliveryStatus === "DELIVERED", timeoutMs);
  return { get db() { return db; }, get members() { return members; }, channel, project, agents, scripts, config, send, message, finished, questionSent,
    availableSkills,
    get observations() {
      return agents.flatMap(a => a.turnOptions.map(turn => {
        const first = turn.inputs[0]!;
        assert.equal(first.kind, "text");
        return first.text;
      }));
    },
    noIsolation() { isolated = false; },
    delayRead() { delayed = true; },
    flush: () => new OutboxWorker(config, db, channel, logger, "bot").flush(),
    async restart(crashSnapshot = false) {
      // Capture the exact pre-shutdown WAL state without leaving live timers
      // attached to the newly opened database.
      const file = crashSnapshot ? path.join(root, "crash.sqlite") : db.filePath;
      if (crashSnapshot) db.db.prepare("VACUUM INTO ?").run(file);
      controller.stop();
      await controller.drain();
      db.close();
      db = new BridgeDatabase(file);
      controller = start();
    },
  };
}

test("普通用户可列出项目技能、临时点名或设会话默认，普通只读隔离继续生效", async t => {
  const e = await fixture(t);
  const teamRead = { name: "team-read", description: "项目技能", path: path.join(e.project, ".agents/skills/team-read/SKILL.md"),
    pluginId: null, enabled: true };
  const archery = { name: "sample-ops:archery", description: "查询", path: path.join(e.project, "plugin/archery/SKILL.md"),
    pluginId: "sample-ops@fixture", enabled: true };
  e.availableSkills.push(teamRead, archery);
  await e.send("a", "/skills");
  const catalog = e.channel.deliveries.at(-1);
  assert.ok(catalog?.kind === "reply-text");
  assert.match(catalog.markdown, /自动选择/);
  assert.match(catalog.markdown, /\$team-read/);
  assert.doesNotMatch(catalog.markdown, /disabled-skill|SKILL\.md/);
  await e.send("a", "/use-skill team-read");
  assert.equal(e.agents.length, 0, "skill commands must not start a model turn");

  const run = async (sender: string, request: string) => {
    e.scripts.push([answer("查询完成")]);
    await e.send(sender, request);
    const task = e.db.latestTask(sender)!;
    await e.finished(task.id);
    const options = e.agents.at(-1)!.turnOptions[0]!;
    assert.equal(options.mode, "analyze");
    assert.equal(options.networkAccess, false);
    assert.equal(options.cwd, path.join(e.config.stateDir, "member-contexts", task.sessionId));
    assert.deepEqual(options.writableRoots, []);
    assert.deepEqual(options.allowedMcpServers, {});
    assert.deepEqual(options.allowedPlugins, {});
    return options;
  };
  const explicit = await run("a", "/run $sample-ops:archery 查一下");
  assert.deepEqual(explicit.selectedSkills, [{ name: archery.name, pluginId: archery.pluginId }]);
  assert.deepEqual(explicit.inputs.at(-1), { kind: "skill", name: archery.name, path: archery.path });
  const pair = await run("a", "/run $sample-ops:archery 和 $team-read 一起核对");
  assert.deepEqual(pair.inputs.filter(i => i.kind === "skill").map(i => i.name), [archery.name, teamRead.name]);
  const preset = await run("a", "查一下当前状态");
  assert.deepEqual(preset.selectedSkills, [{ name: teamRead.name, pluginId: null }]);
  assert.deepEqual(preset.inputs.at(-1), { kind: "skill", name: teamRead.name, path: teamRead.path });
  assert.deepEqual((await run("b", "查一下当前状态")).selectedSkills, []);

  e.scripts.push([{ question: "查询哪张单据？" }], [answer("已确认结果")]);
  await e.send("a", "查单据状态");
  const clarification = e.db.latestTask("a")!;
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "PO-123");
  await e.finished(clarification.id);
  assert.deepEqual(e.agents.slice(-2).flatMap(a => a.turnOptions.map(turn => turn.inputs.at(-1))), [preset.inputs.at(-1), preset.inputs.at(-1)]);
  assert.deepEqual(e.observations.slice(-2), ["查单据状态", "此前待补充的问题\n查询哪张单据？\n\n用户补充\nPO-123"]);

  await e.send("a", "恢复自动选择");
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /已取消当前会话的默认技能/u);
  const automatic = await run("a", "查一下当前状态");
  assert.deepEqual(automatic.selectedSkills, []);
  assert.ok(automatic.inputs.every(input => input.kind !== "skill"));

  e.scripts.push([answer("已收到")]);
  const msg = e.message("a", "总结这段话");
  await e.channel.publish({ ...msg, parts: [...msg.parts, { kind: "quote", ordinal: 1, text: "$sample-ops:archery 采购订单" }] });
  await e.finished(e.db.latestTask("a")!.id);
  const quoted = e.agents.at(-1)!.turnOptions[0]!;
  assert.equal(e.observations.at(-1), "总结这段话\n\n$sample-ops:archery 采购订单");
  assert.ok(quoted.inputs.every(item => item.kind !== "skill"));
  assert.deepEqual(quoted.selectedSkills, []);

  const agentCount = e.agents.length;
  await e.send("a", "请使用 $disabled-skill 查一下");
  const rejected = e.db.latestTask("a")!;
  await e.finished(rejected.id);
  assert.equal(e.db.getTask(rejected.id)?.status, "FAILED");
  assert.match(e.db.getTask(rejected.id)?.phase ?? "", /不可用/);
  assert.equal(e.agents.length, agentCount);
});

test("Codex 接受请求后首查尚未就绪，只重读原轮次，不重复提交模型任务", async t => {
  const e = await fixture(t);
  e.delayRead();
  e.scripts.push([answer("已完成")]);
  await e.send("a", "合成请求");
  const id = e.db.latestTask("a")!.id;
  await e.finished(id);
  assert.equal(e.db.getTask(id)?.status, "SUCCEEDED");
  assert.equal(e.agents.length, 1);
  assert.equal(e.agents[0]?.turnOptions.length, 1);
});

test("成员用量按实际线程和回合去重，续接归档沿用已验证边界", async t => {
  const e = await fixture(t);
  const send = async (sender: string, outputs: unknown[] = [answer("查询完成")]) => {
    e.scripts.push(outputs);
    await e.send(sender, "查询用量测试");
    return e.db.latestTask(sender)!;
  };
  const usage = (taskId: string) => e.db.db.prepare(`SELECT turn_id,input_tokens,cached_input_tokens,output_tokens,
    total_tokens,has_measured_usage,is_partial FROM member_turn_usage WHERE task_id=? ORDER BY turn_id`)
    .all(taskId).map(row => ({ ...row }));
  const counts = (turn_id: string, measured = true, partial = false) => ({ turn_id, input_tokens: measured ? 100 : 0,
    cached_input_tokens: measured ? 60 : 0, output_tokens: measured ? 20 : 0, total_tokens: measured ? 120 : 0,
    has_measured_usage: Number(measured), is_partial: Number(partial) });

  const history = await send("legacy");
  await e.finished(history.id);
  assert.deepEqual(usage(history.id), [counts("turn-1", false, true)]);
  const oldThread = e.db.getTask(history.id)!.codexThreadId!;
  const providerTurns = new Map([[oldThread, 10]]);
  const begin = MemberAgent.prototype.beginTurn;
  t.mock.method(MemberAgent.prototype, "beginTurn", async function (this: MemberAgent, options: AgentTurnOptions) {
    await begin.call(this, options);
    const conversationId = options.conversationId;
    const current = (providerTurns.get(conversationId) ?? 0) + 1;
    providerTurns.set(conversationId, current);
    const turnId = `turn-${current}`;
    const event = { type: "tokenUsageUpdated" as const, conversationId, turnId,
      total: { inputTokens: 100 * current, cachedInputTokens: 60 * current, outputTokens: 20 * current, totalTokens: 120 * current } };
    this.emit({ ...event, conversationId: "unrelated-thread" });
    this.emit({ ...event, turnId: "unrelated-turn" });
    this.emit(event);
    this.emit(event);
    this.emit({ type: "turnCompleted", status: "completed", error: null, conversationId, turnId });
    return { turnId };
  });

  const a = await send("a"), b = await send("b");
  await Promise.all([e.finished(a.id), e.finished(b.id)]);
  assert.deepEqual(usage(a.id), [counts("turn-1")]);
  assert.deepEqual(usage(b.id), [counts("turn-1")]);
  await e.restart();
  const continued = await send("a", [
    { question: "哪个环境？" },
  ]);
  e.scripts.push([answer("核对完成")]);
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "TEST");
  await e.finished(continued.id);
  assert.deepEqual(usage(continued.id), [counts("turn-2"), counts("turn-3")]);

  const oldResumed = await send("legacy");
  await e.finished(oldResumed.id);
  assert.deepEqual(usage(oldResumed.id), [counts("turn-11", false, true)]);
  const measured = await send("legacy");
  await e.finished(measured.id);
  assert.deepEqual(usage(measured.id), [counts("turn-12")]);
});

test("追问续接没有 started 通知，先缺轮次再缺正文，仅读取同一轮且只提交一次补充", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "哪个环境？" }], [answer("核对完成")]);
  await e.send("a", "核对订单");
  await waitFor(() => e.questionSent("a"));
const read = MemberAgent.prototype.inspectTurn;
  const ids: string[] = [];
  t.mock.method(MemberAgent.prototype, "inspectTurn", async function(this: MemberAgent, conversation: string, id: string) {
    ids.push(id);
    if (ids.length === 1) return null;
    if (ids.length === 2) return { id, status: "completed", error: null, items: [] };
    return read.call(this, conversation, id);
  });
  await e.send("a", "TEST");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.latestTask("a")?.resultText, "核对完成");
  assert.deepEqual(ids, ["turn-1", "turn-1", "turn-1"]);
  assert.deepEqual(e.agents.map(a => a.turnOptions.length), [1, 1]);
});

test("已有结论直接交付，连续两次补参后继续同一任务并保留原会话", async t => {
  const e = await fixture(t);
  const missing = { question: "还有版本号吗？" };
  e.scripts.push([answer("已找到字段。如果需要对比，可以提供版本吗？")],
    [{ ...missing, question: "哪个环境？" }], [missing], [answer("核对完成")], [answer("接续完成")]);
  await e.send("a", "查字段");
  const first = e.db.latestTask("a")!;
  await e.finished(first.id);
  assert.equal(e.db.taskAuditDetail(first.id, "member.question.acked"), null);
  await e.send("a", "核对部署");
  const second = e.db.latestTask("a")!;
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "TEST");
  await waitFor(() => e.questionSent("a") && e.agents.length === 3);
  await e.send("a", "v1");
  await e.finished(second.id);
  assert.equal(e.db.getTask(second.id)!.resultText, "核对完成");
  assert.deepEqual(e.agents.map(agent => agent.turnOptions.length), [1, 1, 1, 1]);
  assert.deepEqual(e.observations.slice(0, 2), ["查字段", "核对部署"]);
  assert.equal(e.observations[2], "此前待补充的问题\n哪个环境？\n\n用户补充\nTEST");
  assert.equal(e.observations[3], "此前待补充的问题\n还有版本号吗？\n\n用户补充\nv1");
  await e.send("a", "继续");
  const third = e.db.latestTask("a")!;
  await e.finished(third.id);
  assert.equal(e.db.getTask(third.id)!.codexThreadId, e.db.getTask(first.id)!.codexThreadId);
});

test("同一句问话由 Codex 决定是普通回复还是下一轮追问，不按文字或标点判失败", async t => {
  const e = await fixture(t);
  const question = "哪个环境？";
  e.scripts.push([answer(question)], [{ question }], [{ question: "哪个环境?" }], [answer("已按 TEST 核对")]);
  await e.send("a", "替我问一句环境");
  const first = e.db.latestTask("a")!;
  await e.finished(first.id);
  assert.equal(e.db.getTask(first.id)?.status, "SUCCEEDED");
  assert.equal(e.db.taskAuditDetail(first.id, "member.question.acked"), null);
  await e.send("a", "核查");
  const task = e.db.latestTask("a")!;
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "刚才没说清楚");
  await waitFor(() => e.questionSent("a") && e.agents.length === 3);
  assert.equal(e.db.latestTask("a")?.id, task.id);
  await e.send("a", "TEST");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 2);
  assert.equal(e.db.getTask(task.id)?.resultText, "已按 TEST 核对");
});

test("原生问题不含其他说明时，原私聊只追问一次，另问后可回来补齐", async t => {
  const e = await fixture(t);
  const question = "读书会通知的日期和时间分别是什么？";
  e.scripts.push([{ question: question }],
    [answer("All materials have been received.")], [answer("读书会于 12 月 16 日 15:30 在青禾厅举行。")]);
  await e.send("a", "请起草读书会通知，地点在青禾厅，先问日期和时间。只用对话信息。");
  await waitFor(() => e.questionSent("a") || e.db.latestTask("a")?.status === "FAILED");
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "WAITING_INPUT");
  assert.equal(e.agents[0]!.started, false);
  const sent = e.channel.channels.flatMap(c => c.updates.map(u => u.content));
  assert.equal(sent.filter(text => text.includes(question)).length, 1);
  assert.doesNotMatch(sent.join(""), /未能完成|nextAction|审批/);
  await e.send("a", "另外问一句，只把资料已收齐翻成英语，不使用任何工具。");
  const side = e.db.latestTask("a")!;
  assert.notEqual(side.id, task.id);
  assert.equal(side.sessionId, task.sessionId);
  await e.finished(side.id);
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  await e.send("a", "继续刚才的读书会通知，12 月 16 日 15:30，地点不变。");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
  const resumed = e.agents[2]!.turnOptions[0]!;
  assert.notEqual(resumed.conversationId, e.agents[1]!.turnOptions[0]!.conversationId);
  assert.match(JSON.stringify(resumed.inputs), /青禾厅.*日期和时间.*15:30/);
  assert.doesNotMatch(JSON.stringify(resumed.inputs), /只把资料已收齐/);
  assert.equal(e.db.getTask(task.id)?.resultText, "读书会于 12 月 16 日 15:30 在青禾厅举行。");
});

// Both items had phase=final_answer in the 0.177.3 incident. The accepted
// async question must win even when an empty structured tail follows it.
for (const route of ["通知", "回读", "两者重叠"]) test("异步追问" + route + "只交付一次，空查询尾帧不执行，回复后续接同任务", async t => {
  const e = await fixture(t);
  const question = codexItemToAgent({ type: "agentMessage", id: "q", phase: "final_answer", text: "PRIVATE",
    memoryCitation: null, moderation: null, delivery: "async",
    questions: [{ title: "读书会通知的日期和时间分别是什么？", options: ["我会填写具体日期和时间"] }] });
  const tail = { type: "agentMessage" as const, id: "final", phase: "final_answer" as const,
    text: "" };
  const original = MemberAgent.prototype.beginTurn;
  const begin = t.mock.method(MemberAgent.prototype, "beginTurn", async function(this: MemberAgent, options: AgentTurnOptions) {
    const result = await original.call(this, options);
    const ids = { conversationId: options.conversationId, turnId: result.turnId };
    if (route !== "回读") {
      this.emit({ ...ids, type: "itemStarted", item: question });
      this.emit({ ...ids, type: "itemCompleted", item: question });
      this.emit({ ...ids, type: "itemCompleted", item: question });
    }
    return result;
  });
  const inspect = t.mock.method(MemberAgent.prototype, "inspectTurn", async (_: string, id: string): Promise<AgentTurn> =>
    route === "通知" ? { id, status: "inProgress", items: [], error: null } :
      { id, status: "completed", items: [question, tail], error: null });
  await e.send("a", "青禾厅读书会，还没定时间，请向我追问。只用对话信息。");
  await waitFor(() => e.questionSent("a"));
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "WAITING_INPUT");
  assert.equal(e.agents[0]!.started, false);
  assert.equal(e.agents[0]!.responses.length, 0);
  const replies = e.channel.channels.flatMap(c => c.updates.map(u => u.content));
  assert.equal(replies.filter(x => x.includes("日期和时间分别是什么")).length, 1);
  assert.doesNotMatch(replies.join(""), /PRIVATE|未能完成|nextAction|审批/);
  begin.mock.restore();
  inspect.mock.restore();
  e.scripts.push([answer("12 月 16 日 15:30 在青禾厅举行。")]);
  await e.send("a", "12 月 16 日 15:30");
  await e.finished(task.id);
  assert.equal(e.db.latestTask("a")?.id, task.id);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
  const [first, next] = e.agents.map(a => a.turnOptions[0]!);
  assert.equal(next!.conversationId, first!.conversationId);
  assert.match(JSON.stringify(first!.inputs), /青禾厅/);
  assert.match(JSON.stringify(next!.inputs), /日期和时间.*15:30/);
  assert.doesNotMatch(JSON.stringify(next!.inputs), /青禾厅|PRIVATE/);
  assert.equal(e.agents.length, 2);
});

test("异步追问忽略错误线程、错误轮次、仅开始的项目，敏感问题不可见", async t => {
  const e = await fixture(t);
  await e.send("a", "拟一行会议通知");
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const agent = e.agents[0]!, conversationId = agent.turnOptions[0]!.conversationId, turnId = "turn-1";
  const task = e.db.latestTask("a")!;
  const item = { type: "userQuestion" as const, id: "bad", questions: [{ question: "不属于本轮的追问", options: null }] };
  agent.emit({ type: "itemStarted", conversationId, turnId, item });
  agent.emit({ type: "itemCompleted", conversationId: "other", turnId, item });
  agent.emit({ type: "itemCompleted", conversationId, turnId: "other", item });
  agent.emit({ type: "itemCompleted", conversationId, turnId, item: { ...item, questions: [{ question: "给我登录验证码", options: null }] } });
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.status, "FAILED");
  assert.ok(!e.questionSent("a"));
  assert.doesNotMatch(JSON.stringify(e.channel.channels.flatMap(c => c.updates)), /不属于本轮|验证码/);
});

test("追问续接的原生提问早于启动回执，核对轮次后再交给本人", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "哪个环境？" }]);
  await e.send("a", "核对订单");
  await waitFor(() => e.questionSent("a"));
  const task = e.db.latestTask("a")!;
  const start = MemberAgent.prototype.beginTurn;
  const mock = t.mock.method(MemberAgent.prototype, "beginTurn", async function(this: MemberAgent, options: AgentTurnOptions) {
    const result = await start.call(this, options);
    this.request({ id: "ask", kind: "userInput", conversationId: options.conversationId, turnId: result.turnId,
      command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false,
      questions: [{ id: "order", question: "哪个单号？", options: null, isSecret: false }] });
    return result;
  });
  await e.send("a", "TEST");
  await waitFor(() => e.questionSent("a") && e.db.getTask(task.id)?.inputRevision === 1);
  assert.match(e.channel.channels.at(-1)!.updates.at(-1)!.content, /哪个单号/);
  assert.ok(e.agents.every(a => !a.started));
  mock.mock.restore();
  e.scripts.push([answer("完成")]);
  await e.send("a", "PO-123");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 2);
  assert.deepEqual(e.agents.map(a => a.turnOptions.length), [1, 1, 1]);
  assert.ok(!e.agents.flatMap(a => a.responses).some(r => r.response?.decision === "answer"));
  const turns = e.agents.map(a => a.turnOptions[0]!);
  assert.equal(new Set(turns.map(turn => turn.conversationId)).size, 1);
  assert.match(JSON.stringify(turns[1]!.inputs), /哪个环境.*TEST/);
  assert.match(JSON.stringify(turns[2]!.inputs), /哪个单号.*PO-123/);
  assert.doesNotMatch(JSON.stringify(turns[2]!.inputs), /核对订单|哪个环境|TEST/);
});

test("追问续接的启动回执不明时不重复提交，不交付猜测结果", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "哪个环境？" }]);
  await e.send("a", "核对订单");
  await waitFor(() => e.questionSent("a"));
  t.mock.method(MemberAgent.prototype, "beginTurn", async function(this: MemberAgent, options: AgentTurnOptions) {
    this.turnOptions.push(options);
    throw new AgentOperationError("ack-uncertain", "start acknowledgement lost");
  });
  const event = e.message("a", "TEST");
  await e.channel.publish(event);
  await e.finished(e.db.latestTask("a")!.id);
  await e.channel.publish(event);
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "FAILED");
  assert.equal(task.resultText, null);
  assert.equal(task.codexTurnId, null);
  assert.deepEqual(e.agents.map(a => a.turnOptions.length), [1, 1]);
});

test("连续 20 批三人追问，交错回复、重复消息、取消和重开库后无串话或积压", async t => {
  const e = await fixture(t);
  const senders = ["a", "b", "c"];
  const threads = new Map<string, string>();
  let processes = 0;
  for (let i = 0; i < 20; i++) {
    for (const sender of senders) {
      const key = sender + "-" + i;
      e.scripts.push([{ question: "哪个环境？" }]);
      const message = e.message(sender, "核对 " + key);
      await e.channel.publish(message);
      await e.channel.publish(message);
      await waitFor(() => e.questionSent(sender));
      processes++;
    }
    if (i === 10) await e.restart(true);
    assert.equal(e.db.queuedCount("member"), 0);
    assert.equal(e.agents.filter(a => a.started).length, 0);
    await e.send("b", "/answer " + e.db.latestTask("a")!.id + " 代答");
    assert.equal(e.db.latestTask("b")?.status, "WAITING_INPUT");
    for (const sender of ["b", "c", "a"]) {
      const task = e.db.latestTask(sender)!;
      assert.equal(task.status, "WAITING_INPUT");
      const key = sender + "-" + i;
      const reply = e.message(sender, key);
      const cancelled = sender === "b" && i % 4 === 0;
      if (cancelled) await e.send(sender, "/cancel");
      else {
        e.scripts.push([answer("完成 " + key)]);
        await e.channel.publish(reply);
        await e.finished(task.id);
        await e.channel.publish(reply);
        processes++;
        const agent = e.agents.at(-1)!;
        assert.ok(JSON.stringify(agent.turnOptions[0]?.inputs).includes(key));
        assert.equal(e.channel.envelopes.at(-1)!.senderId, sender);
        assert.equal(e.channel.channels.at(-1)!.updates.at(-1)?.content, "完成 " + key);
      }
      const result = e.db.getTask(task.id)!;
      assert.equal(result.status, cancelled ? "CANCELLED" : "SUCCEEDED");
      assert.equal(result.resultText, cancelled ? null : "完成 " + key);
      if (!i) threads.set(sender, task.codexThreadId!);
      assert.equal(task.codexThreadId, threads.get(sender));
    }
    assert.equal(e.db.queuedCount("member"), 0);
    assert.equal(e.db.activeTasks().length, 0);
    assert.equal(e.agents.length, processes);
    assert.ok(e.agents.every(agent => !agent.started));
  }
  assert.equal(new Set(threads.values()).size, 3);
});

test("原话只传一次，核查 SQL 仅作为本人文件交付，项目文件不变", async t => {
  const e = await fixture(t);
  const sql = "SELECT value FROM sample;";
  const file = path.join(e.project, "建议.sql");
  await writeFile(file, "已有源码");
  e.scripts.push([answer("部分收货", sql)]);
  await e.send("a", "查询测试单并写一份核查 SQL");
  const task = e.db.latestTask("a")!;
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  const options = e.agents[0]!.turnOptions;
  assert.equal(options.length, 1);
  for (const turn of options) {
    assert.equal(turn.mode, "analyze");
    assert.equal(turn.networkAccess, false);
    assert.equal(turn.model, "member-model");
    assert.equal(turn.reasoningEffort, "low");
    assert.notEqual(turn.cwd, e.project);
    assert.deepEqual(turn.writableRoots, []);
    assert.deepEqual(turn.allowedPlugins, {});
    assert.deepEqual(turn.allowedMcpServers, {});
    assert.deepEqual(turn.allowedSkills, []);
    assert.ok(!("outputSchema" in turn));
  }
  assert.deepEqual(options[0]!.inputs, [{ kind: "text", text: "查询测试单并写一份核查 SQL" }]);
  assert.doesNotMatch(JSON.stringify(options), /DO-NOT-DISCLOSE/);
  const delivery = e.channel.deliveries.find(d => d.kind === "reply-file")!;
  assert.equal(delivery.target.identity.senderIdentityId, "a");
  assert.equal((await delivery.file.readValidated()).toString(), sql);
  assert.equal(await readFile(file, "utf8"), "已有源码");
  assert.equal(e.db.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
});

test("同一轮 MCP 参数错误后允许引擎继续纠参，Bridge 不重启、不代查、不转发回包", async t => {
  const e = await fixture(t);
  const key = "sample-pangu-mcp/archery_query", pin = "a".repeat(64);
  e.config.members.sharing.tools = { [key]: pin };
  await e.restart();
  const prompt = "按刚才选的环境核对采购订单";
  await e.send(owner, prompt);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const agent = e.agents[0]!, task = e.db.latestTask(owner)!;
  const conversationId = agent.turnOptions[0]!.conversationId;
  const turnId = "turn-1";
  for (const id of ["rpc-failure", "bad-param", "corrected"]) {
    const failed = id === "rpc-failure";
    agent.emit({ type: "itemCompleted", conversationId, turnId, item: { type: "mcpToolCall", id,
      status: failed ? "failed" : "completed", server: "sample-pangu-mcp", tool: "archery_query",
      pluginId: "sample-ops@sample-plugins-local", durationMs: 7,
      error: failed ? { message: "PRIVATE-ERROR" } : null,
      result: failed ? null : { isError: id === "bad-param", content: [{ type: "text", text: "PRIVATE-RAW" }] },
    } });
  }
  await waitFor(() => e.db.taskAuditDetail(task.id, "member.tool.called")?.completed === true);
  assert.equal(e.db.getTask(task.id)?.status, "RUNNING");
  const audit = e.db.db.prepare("SELECT detail_json FROM audit_events WHERE task_id=? AND event_type=? ORDER BY id")
    .all(task.id, "member.tool.called").map(row => JSON.parse(String(row.detail_json)));
  assert.deepEqual(audit, [false, false, true].map(completed => ({ key, pin, completed })));
  agent.outputs.push(answer("核对完成"));
  agent.emit({ type: "turnCompleted", conversationId, turnId, status: "completed", error: null });
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  assert.deepEqual(e.observations, [prompt]);
  assert.equal(agent.turnOptions.length, 1);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /PRIVATE-/);
});

test("直接查询只交给模型原问题，继续拒绝权限申请且不转发原始工具结果", async t => {
  const e = await fixture(t);
  const prompt = "请查 DEV 采购申请单的表结构";
  e.scripts.push([]);
  await e.send("a", prompt);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const agent = e.agents[0]!;
  const turn = agent.turnOptions[0]!;
  assert.deepEqual(turn.inputs, [{ kind: "text", text: prompt }]);
  assert.equal("outputSchema" in turn, false);
  assert.equal(turn.mode, "analyze");
  assert.equal(turn.networkAccess, false);
  agent.emit({ type: "itemCompleted", conversationId: turn.conversationId, turnId: "turn-1",
    item: { type: "mcpToolCall", id: "one", status: "completed", server: "sample-pangu-mcp", tool: "get_table",
      pluginId: "sample-ops@sample-plugins-local", result: { raw: "PRIVATE-RAW" }, error: null, durationMs: 5 } });
  agent.outputs.push(answer("字段已核对"));
  agent.emit({ type: "turnCompleted", conversationId: turn.conversationId, turnId: "turn-1", status: "completed", error: null });
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.latestTask("a")!.status, "SUCCEEDED");
  assert.equal(agent.turnOptions.length, 1);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /PRIVATE-RAW/);
  await e.send("a", "请修改");
  await waitFor(() => e.agents[1]?.turnOptions.length === 1);
  const resumed = e.agents[1]!;
  assert.equal(resumed.turnOptions[0]!.conversationId, turn.conversationId);
  resumed.request({ id: "approval", kind: "fileChangeApproval", conversationId: turn.conversationId, turnId: "turn-1",
    command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false, questions: [] });
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(resumed.responses[0]?.response, null);
  assert.equal(e.db.latestTask("a")!.status, "FAILED");
});

test("只读拒绝答复在原线程交付，不完整的拒绝答复不作为成功结果", async t => {
  const e = await fixture(t);
  e.scripts.push([answer("字段为 po_num")], [answer("不能修改 po_num\n\n请联系负责人复核")],
    [answer("  ")]);
  await e.send("a", "查询 DEV 字段");
  await e.finished(e.db.latestTask("a")!.id);
  const first = e.db.latestTask("a")!;
  await e.send("a", "能直接修改该字段吗");
  await e.finished(e.db.latestTask("a")!.id);
  const refused = e.db.latestTask("a")!;
  assert.equal(refused.codexThreadId, first.codexThreadId);
  assert.equal(refused.threadResolution, "RESUMED");
  assert.equal(refused.resultText, "不能修改 po_num\n\n请联系负责人复核");
  assert.deepEqual(e.db.listArtifacts(refused.id), []);
  await e.send("a", "再次询问");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.latestTask("a")!.status, "FAILED");
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /不完整回答/);
});

test("群聊、其他人的卡片和管理命令不进入模型。缺少隔离能力时在启动前拒绝", async t => {
  const e = await fixture(t);
  for (const sender of ["a", owner]) {
    const group = e.message(sender, "@机器人 问题", true);
    await e.channel.publish(group);
    await e.channel.publish({ ...group, kind: "interaction", providerEventId: sender, cardInstanceId: "card",
      selectedItems: [], actionKey: "approve" });
    assert.equal(e.db.listSessions(sender).length, 0);
  }
  assert.equal(e.channel.deliveries.length, 0);
  for (const command of ["/edit 修改文件", "/project another", "/model custom", "/effort high", "/approve A-ID 123456"]) {
    await e.send("a", command);
  }
  assert.equal(e.db.latestTask("a"), null);
  e.noIsolation();
  await e.send("a", "普通问题");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.agents[0]!.didStart, false);
  assert.equal(e.db.latestTask("a")!.status, "FAILED");
});

test("设为 1 人时同一消息只接收一次，维护者与同事共用一个执行名额，只有本人可以取消", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 1;
  const first = e.message("a", "第一项");
  await Promise.all([e.channel.publish(first), e.channel.publish(first)]);
  await waitFor(() => !!e.agents[0]?.turnOptions.length);
  assert.equal(e.db.listTasks("a").length, 1);
  const a = e.db.latestTask("a")!;
  await e.send("b", "第二项");
  await e.send(owner, "第三项");
  assert.equal(e.agents.length, 1);
  assert.equal(e.db.latestTask("b")!.status, "QUEUED");
  assert.equal(e.db.latestTask(owner)!.status, "QUEUED");
  await e.send(owner, "/cancel " + a.id);
  assert.equal(e.db.getTask(a.id)!.status, "RUNNING");
  e.scripts.push([answer("B")], [answer("C")]);
  await e.send("a", "/cancel");
  await e.finished(e.db.latestTask(owner)!.id);
  assert.equal(e.db.latestTask("b")!.resultText, "B");
  assert.equal(e.db.latestTask(owner)!.resultText, "C");
});

for (const fault of ["once", "mysql", "persistent", "policy"] as const) {
  test("普通用户首问只对迟到技能或可选工具故障重试一次，校验通过才绑定线程 " + fault, async t => {
    const e = await fixture(t);
    const create = MemberAgent.prototype.createConversation;
    const starts = t.mock.method(MemberAgent.prototype, "start");
    const restarts = t.mock.method(MemberAgent.prototype, "restart");
    let attempts = 0;
    t.mock.method(MemberAgent.prototype, "createConversation", async function (this: MemberAgent, options: AgentConversationOptions) {
      attempts++;
      if (fault === "policy") throw new AgentOperationError("member-policy-mismatch", "sandbox");
      if (fault === "mysql" && attempts === 1) throw new AgentOperationError("member-tools-changed", "offline");
      if (attempts === 1 || fault === "persistent") throw new AgentOperationError("member-skills-changed", "late");
      return create.call(this, options);
    });
    e.scripts.push([answer("首问完成")]);
    await e.send("a", "开始");
    await e.finished(e.db.latestTask("a")!.id);
    const done = e.db.latestTask("a")!;
    assert.equal(attempts, fault === "policy" ? 1 : 2);
    assert.equal(starts.mock.callCount(), 1);
    assert.equal(restarts.mock.callCount(), attempts - 1);
    const success = fault === "once" || fault === "mysql";
    assert.equal(done.status, success ? "SUCCEEDED" : "FAILED");
    assert.equal(e.agents[0]!.turnOptions.length, Number(success));
    assert.equal(e.db.listThreadBindings(done.sessionId).length, Number(success));
  });
}

for (const trigger of ["timeout", "cancel"] as const) {
  test("归档时超过任务时限仍交付已生成的回复和文件，明确取消则停止投递 " + trigger, async t => {
    const e = await fixture(t);
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    e.config.codex.turnTimeoutMs = 8_888;
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 8_888 ? deadline.signal : timeout(ms));
    const change = MemberAgent.prototype.setBridgeConversationArchived;
    let waiting = false;
    t.mock.method(MemberAgent.prototype, "setBridgeConversationArchived", async function (this: MemberAgent,
      ...args: Parameters<typeof change>) {
      if (!waiting && args[3]) {
        waiting = true;
        return new Promise<boolean>(() => {}); // No acknowledgement, even after the deadline.
      }
      return change.apply(this, args);
    });
    e.scripts.push([answer("完整答复", "SELECT 1")], [answer("继续")]);
    await e.send("a", "第一问");
    await waitFor(() => waiting);
    if (trigger === "timeout") deadline.abort();
    else await e.send("a", "/cancel");
    await e.finished(e.db.latestTask("a")!.id);
    const first = e.db.latestTask("a")!;
    assert.equal(first.status, trigger === "timeout" ? "SUCCEEDED" : "CANCELLED");
    assert.equal(first.resultText, trigger === "timeout" ? "完整答复" : null);
    assert.equal(e.channel.deliveries.filter(d => d.kind === "reply-file").length, Number(trigger === "timeout"));
    if (trigger === "cancel") {
      const [draft] = e.db.listArtifacts(first.id);
      assert.equal(first.deliveryStatus, "DELIVERED"); // The cancellation notice only.
      assert.equal(draft?.deliveryStatus, "NOT_STARTED");
      assert.deepEqual(e.db.artifactFilesBefore(first.finishedAt!), []);
      assert.deepEqual(e.db.artifactFilesBefore("2099-01-01T00:00:00.000Z").map(r => r.id), [draft.id]);
    }
    assert.equal(e.agents[0]!.turnOptions.length, 1);
    e.config.codex.turnTimeoutMs = 10_000;
    await e.send("a", "第二问");
    await e.finished(e.db.latestTask("a")!.id);
    assert.equal(e.db.latestTask("a")!.resultText, "继续");
    assert.equal(e.db.latestTask("a")!.threadBindingId, first.threadBindingId);
  });
}

test("普通用户在追问与最终答复后归档，重启后通过只读执行器恢复本人尚未加载的原线程", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "哪个环境？" }], [answer("甲首轮")],
    [answer("乙首轮")], [answer("新话题")], [answer("原话题")]);
  await e.send("a", "开始");
  await waitFor(() => e.questionSent("a"));
  const saved = e.agents[0]!.saved;
  assert.equal(saved.size, 1);
  await e.send("a", "TEST");
  await e.finished(e.db.latestTask("a")!.id);
  const first = e.db.latestTask("a")!;
  assert.equal(saved.get(first.codexThreadId!)?.turnId, "turn-1");
  assert.equal(e.db.getSession(first.sessionId)?.lifecycleState, "ACTIVE");
  await e.send("b", "乙的问题");
  await e.finished(e.db.latestTask("b")!.id);
  await e.send("a", "/new");
  await e.send("a", "新问题");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(saved.size, 3);
  await e.restart();
  const readStatus = MemberAgent.prototype.readConversationStatus;
  t.mock.method(MemberAgent.prototype, "readConversationStatus", async function (this: MemberAgent, id: string) {
    if (id === first.codexThreadId && this.saved.has(id)) {
      throw new AgentOperationError("conversation-not-loaded", "thread not loaded");
    }
    return readStatus.call(this, id);
  });
  await e.send("a", "/resume " + first.sessionId);
  await e.send("a", "继续");
  await e.finished(e.db.latestTask("a")!.id);
  const last = e.db.latestTask("a")!;
  assert.equal(last.resultText, "原话题");
  assert.equal(last.threadResolution, "RESUMED");
  assert.equal(last.threadBindingId, first.threadBindingId);
  const resumedAgent = e.agents.at(-1)!;
  assert.deepEqual(resumedAgent.resumes, [first.codexThreadId]);
  assert.deepEqual(resumedAgent.starts, []);
  assert.deepEqual(resumedAgent.released, []);
  assert.equal(resumedAgent.turnOptions.length, 1);
  assert.equal(resumedAgent.turnOptions[0]!.mode, "analyze");
  assert.deepEqual(resumedAgent.turnOptions[0]!.writableRoots, []);
  assert.equal(e.db.taskAuditDetail(last.id, "member.thread.restored")?.bindingId, first.threadBindingId);
  assert.equal(saved.get(first.codexThreadId!)?.turnId, "turn-1");
  assert.equal(saved.size, 3);
});

test("原归档记录和线程均已缺失时，在同一普通用户会话内重建只读线程", async t => {
  const e = await fixture(t);
  e.scripts.push([answer("原会话答复")], [answer("新线程答复")]);
  await e.send("a", "开始");
  await e.finished(e.db.latestTask("a")!.id);
  const first = e.db.latestTask("a")!;
  assert.equal(e.db.taskAuditDetail(first.id, "member.thread.archived")?.bindingId, first.threadBindingId);
  assert.equal(e.agents[0]!.saved.delete(first.codexThreadId!), true);
  t.mock.method(MemberAgent.prototype, "resumeConversation", async (id: string) => {
    assert.equal(id, first.codexThreadId);
    throw new AgentOperationError("conversation-missing", "no rollout found for thread id " + id);
  });

  await e.send("a", "继续");
  await e.finished(e.db.latestTask("a")!.id);
  const next = e.db.latestTask("a")!;
  assert.equal(next.status, "SUCCEEDED");
  assert.equal(next.threadResolution, "RECOVERED");
  assert.equal(next.sessionId, first.sessionId);
  assert.notEqual(next.codexThreadId, first.codexThreadId);
  assert.equal(e.db.getThreadBinding(first.threadBindingId!)?.state, "BROKEN");
  assert.equal(e.db.getTask(first.id)?.resultText, "原会话答复");
  assert.match(next.resultText!, /原线程已丢失，未保留此前上下文。\n\n新线程答复/);
  assert.equal(e.agents[1]!.starts.length, 1);
  assert.equal(e.agents[1]!.turnOptions.length, 1);
  assert.equal(e.agents[1]!.turnOptions[0]!.mode, "analyze");
  assert.deepEqual(e.agents[1]!.turnOptions[0]!.writableRoots, []);
});

for (const fault of ["archive", "lost-ack", "restore", "missing", "cancel"] as const) {
  test("临时归档异常保留原绑定且不重复执行 " + fault, async t => {
    const e = await fixture(t);
    e.scripts.push([answer("有效答复")], [answer("继续")]);
    const save = MemberAgent.prototype.setBridgeConversationArchived;
    let restoring = false;
    t.mock.method(MemberAgent.prototype, "setBridgeConversationArchived", async function (this: MemberAgent,
      ...args: Parameters<typeof save>) {
      const [, , , archived, signal] = args;
      if (archived && fault === "archive") throw new Error("archive failed");
      if (!archived) {
        restoring = true;
        if (fault === "restore") throw new AgentOperationError("conversation-missing", "not found");
        if (fault === "cancel") await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      }
      const changed = await save.apply(this, args);
      if (archived && fault === "lost-ack") throw new Error("ACK lost");
      return changed;
    });
    await e.send("a", "开始");
    await e.finished(e.db.latestTask("a")!.id);
    const first = e.db.latestTask("a")!;
    assert.equal(first.resultText, "有效答复");
    if (fault === "missing") t.mock.method(MemberAgent.prototype, "resumeConversation", async () => {
      throw new AgentOperationError("conversation-missing", "not found");
    });
    await e.send("a", "继续");
    const id = e.db.latestTask("a")!.id;
    if (fault === "cancel") {
      await waitFor(() => restoring);
      await e.send("a", "/cancel");
    }
    await e.finished(id);
    const done = e.db.getTask(id)!;
    const success = fault === "archive" || fault === "lost-ack";
    assert.equal(done.status, success ? "SUCCEEDED" : fault === "cancel" ? "CANCELLED" : "FAILED");
    if (fault === "restore" || fault === "missing") assert.match(done.phase, /无法恢复原会话/);
    assert.equal(e.db.currentThreadBinding(first.sessionId)?.id, first.threadBindingId);
    assert.equal(e.agents[1]!.turnOptions.length, Number(success));
    assert.equal(e.agents[1]!.starts.length, 0);
  });
}

test("甲的原线程被桌面端占用时乙能先完成，释放后甲自动续接且只提交一次", async t => {
  const e = await fixture(t);
  e.scripts.push([answer("甲的首轮")], [answer("甲的续接")], [answer("乙的结果")]);
  await e.send("a", "建立会话");
  const first = e.db.latestTask("a")!;
  await e.finished(first.id);
  const original = e.db.getTask(first.id)!;
  let busy = true;
  const resume = MemberAgent.prototype.resumeConversation;
  t.mock.method(MemberAgent.prototype, "resumeConversation", async function (this: MemberAgent, id: string) {
    if (busy && id === original.codexThreadId) throw new AgentOperationError("active-writer", "occupied");
    return resume.call(this, id);
  });
  await e.send("a", "继续");
  const pending = e.db.latestTask("a")!.id;
  await waitFor(() => e.db.getTask(pending)?.phase === "正在等待原 Codex 会话释放");
  await e.send("b", "乙的问题");
  const other = e.db.latestTask("b")!.id;
  await e.finished(other);
  assert.equal(e.db.getTask(pending)?.phase, "正在等待原 Codex 会话释放");
  assert.equal(e.agents[1]!.turnOptions.length, 0);
  busy = false;
  await e.finished(pending);
  assert.equal(e.db.getTask(other)?.resultText, "乙的结果");
  const done = e.db.getTask(pending)!;
  assert.equal(done.resultText, "甲的续接");
  assert.equal(done.threadResolution, "RESUMED");
  assert.equal(done.threadBindingId, original.threadBindingId);
  assert.equal(done.codexThreadId, original.codexThreadId);
  assert.equal(e.agents[1]!.turnOptions.length, 1);
  assert.notEqual(done.codexThreadId, e.db.getTask(other)?.codexThreadId);
});

for (const reason of ["member-skills-changed", "member-tools-changed"] as const)
test("占用解除后仅重启本任务客户端并复核原线程，保留本人上下文且只提交一次 " + reason, async t => {
  const e = await fixture(t);
  e.scripts.push([answer("首轮")], [answer("继续")]);
  await e.send("a", "建立会话");
  await e.finished(e.db.latestTask("a")!.id);
  const original = e.db.latestTask("a")!;
  const attempts: string[] = [];
  const stop = MemberAgent.prototype.stop;
  const starts = t.mock.method(MemberAgent.prototype, "start");
    const restarts = t.mock.method(MemberAgent.prototype, "restart");
  t.mock.method(MemberAgent.prototype, "stop", async function (this: MemberAgent) {
    this.exit();
    await stop.call(this);
  });
  t.mock.method(MemberAgent.prototype, "resumeConversation", async function (this: MemberAgent, id: string) {
    attempts.push(id);
    if (attempts.length === 1) throw new AgentOperationError("active-writer", "occupied");
    if (attempts.length === 2) throw new AgentOperationError(reason, "changed");
    assert.ok(this.started);
    return id;
  });
  await e.send("a", "继续");
  const id = e.db.latestTask("a")!.id;
  await e.finished(id);
  const done = e.db.getTask(id)!;
  assert.equal(done.status, "SUCCEEDED");
  assert.equal(done.threadResolution, "RESUMED");
  assert.equal(done.threadBindingId, original.threadBindingId);
  assert.equal(done.sessionId, original.sessionId);
  assert.deepEqual(attempts, Array(3).fill(original.codexThreadId));
  assert.equal(starts.mock.callCount(), 1);
  assert.equal(restarts.mock.callCount(), 1);
  assert.equal(e.agents[1]!.turnOptions.length, 1);
  assert.equal(e.agents[1]!.starts.length, 0);
  assert.equal(done.resultText, "继续");
});

for (const failure of ["member-skills-changed", "conversation-missing", "member-policy-mismatch", "cancel"] as const) {
  test("权限复核失败或取消不会替换原线程或提交模型任务 " + failure, async t => {
    const e = await fixture(t);
    e.scripts.push([answer("首轮")]);
    await e.send("a", "建立会话");
    await e.finished(e.db.latestTask("a")!.id);
    const original = e.db.latestTask("a")!;
    let attempts = 0;
    t.mock.method(MemberAgent.prototype, "resumeConversation", async (id: string) => {
      attempts++;
      assert.equal(id, original.codexThreadId);
      if (failure === "member-policy-mismatch") throw new AgentOperationError(failure, "unsafe");
      if (attempts === 1 || failure === "cancel") throw new AgentOperationError("member-skills-changed", "changed");
      throw new AgentOperationError(failure, "again");
    });
    const stop = MemberAgent.prototype.restart;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    if (failure === "cancel") t.mock.method(MemberAgent.prototype, "restart", async function (this: MemberAgent) {
      await wait;
      await stop.call(this);
    });
    await e.send("a", "续接");
    const id = e.db.latestTask("a")!.id;
    if (failure === "cancel") {
      try {
        await waitFor(() => e.db.getTask(id)?.phase === "正在重新核对只读权限");
        await e.send("a", "/cancel");
      } finally { release(); }
    }
    await e.finished(id);
    const done = e.db.getTask(id)!;
    assert.equal(done.status, failure === "cancel" ? "CANCELLED" : "FAILED");
    if (failure.startsWith("member-")) assert.match(done.phase, /暂时无法确认可用的资料范围/);
    assert.equal(attempts, failure === "cancel" || failure === "member-policy-mismatch" ? 1 : 2);
    assert.equal(e.db.getSession(original.sessionId)?.activeThreadBindingId, original.threadBindingId);
    assert.equal(e.agents[1]!.turnOptions.length, 0);
    assert.equal(e.agents[1]!.starts.length, 0);
  });
}

test("新会话、跨人拒绝、重开 SQLite 后原线程续接均核对持久化绑定", async t => {
  const e = await fixture(t);
  async function ask(sender: string) {
    e.scripts.push([answer(sender)]);
    await e.send(sender, "继续");
    const id = e.db.latestTask(sender)!.id;
    await e.finished(id);
    return e.db.getTask(id)!;
  }
  const a = await ask("a");
  const b = await ask("b");
  await e.send("b", "/resume " + a.sessionId);
  const b2 = await ask("b");
  assert.equal(b2.codexThreadId, b.codexThreadId);
  assert.notEqual(b2.codexThreadId, a.codexThreadId);
  await e.send("a", "/new");
  const next = await ask("a");
  assert.notEqual(next.codexThreadId, a.codexThreadId);
  await e.send("a", "/sessions");
  const list = e.channel.deliveries.at(-1)!;
  assert.ok(list.kind === "reply-text" && list.markdown.includes(a.sessionId) && list.markdown.includes(next.sessionId)
    && !list.markdown.includes(b.sessionId));
  await e.send("a", "/resume " + a.sessionId);
  await e.restart();
  const resumed = await ask("a");
  assert.equal(resumed.threadResolution, "RESUMED");
  assert.equal(resumed.sessionId, a.sessionId);
  assert.equal(resumed.threadBindingId, a.threadBindingId);
  assert.equal(resumed.codexThreadId, a.codexThreadId);
  assert.deepEqual(e.agents.at(-1)!.resumes, [a.codexThreadId]);
});

for (const trigger of ["cancel", "timeout"]) test("共享初始化等待期间释放普通用户名额 " + trigger, async t => {
  let release!: () => void;
  const discovery = new Promise<void>(resolve => { release = resolve; });
  const e = await fixture(t, discovery);
  e.config.limits.maxConcurrentUsers = 1;
  await e.restart();
  e.scripts.push([answer("不应执行")], [answer("下一位已完成")]);
  try {
    if (trigger === "timeout") e.config.codex.turnTimeoutMs = 100;
    await e.send("a", "第一位");
    await waitFor(() => e.agents.length === 1);
    e.config.codex.turnTimeoutMs = 30_000;
    await e.send("b", "第二位");
    assert.equal(e.db.latestTask("b")?.status, "QUEUED");
    if (trigger === "cancel") await e.send("a", "/cancel");
    await waitFor(() => e.agents.length === 2);
    assert.equal(e.db.latestTask("a")?.phase, trigger === "cancel" ? "已取消" : "回复超时");
    assert.equal(e.db.latestTask("b")?.status, "PREPARING");
    release();
    await e.finished(e.db.latestTask("b")!.id);
    assert.equal(e.db.latestTask("b")?.resultText, "下一位已完成");
    assert.equal(e.agents[0]!.didStart, false);
  } finally { release(); }
});

test("收集新输入时 /status 优先显示当前批次，按任务号仍能查看历史", async t => {
  const e = await fixture(t);
  e.scripts.push([answer("上一次")]);
  await e.send("a", "第一问");
  const id = e.db.latestTask("a")!.id;
  await e.finished(id);
  e.config.inputBatch.enabled = true;
  await e.send("a", "第二问");
  const reply = async (command: string) => {
    await e.send("a", command);
    const last = e.channel.deliveries.at(-1);
    assert.ok(last?.kind === "reply-text");
    return last.markdown;
  };
  assert.equal(await reply("/status"), "正在收集本次输入。");
  assert.match(await reply("/status " + id), /已完成/);
  await reply("/input cancel");
  assert.match(await reply("/status"), /已完成/);
  assert.equal(await reply("/input status"), "当前没有待提交的输入。");
});

test("查询提供方忽略取消时，及时停止并丢弃晚到结果", async t => {
  const e = await fixture(t);
  let release: ((value: unknown) => void) | undefined;
  e.scripts.push([async () => new Promise(resolve => { release = resolve; }), answer("迟到的结果")]);
  await e.send("a", "收货情况");
  await waitFor(() => !!release);
  const task = e.db.latestTask("a")!;
  await e.send("a", "/cancel");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.status, "CANCELLED");
  e.scripts.push([answer("新任务")]);
  await e.send("a", "重新提问");
  release!({ status: "received" });
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.latestTask("a")?.resultText, "新任务");
  assert.equal(e.agents[0]!.turnOptions.length, 1);
  assert.ok(!e.channel.deliveries.some(d => d.kind === "reply-text" && d.markdown.includes("迟到")));
});

test("已排队任务被取消后不会启动，普通用户无法占用主人通道或跨人撤销", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 2;
  await e.send("a", "甲");
  await e.send("b", "乙");
  await e.send("c", "丙");
  const task = e.db.latestTask("c")!;
  await e.send("a", "/cancel " + task.id);
  assert.equal(e.db.getTask(task.id)?.status, "QUEUED");
  await e.send("c", "/cancel");
  await e.send("a", "/cancel");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.getTask(task.id)?.status, "CANCELLED");
  assert.equal(e.agents.length, 2);
});

test("超时只停止目标执行器，回执不明不重复投递", async t => {
  const e = await fixture(t);
  e.config.codex.turnTimeoutMs = 200;
  await e.send("a", "模拟超时");
  await waitFor(() => !!e.agents[0]?.turnOptions.length);
  e.config.codex.turnTimeoutMs = 10000;
  await e.send("b", "正常任务");
  await waitFor(() => !!e.agents[1]?.turnOptions.length);
  assert.equal(e.db.latestTask("b")?.status, "RUNNING");
  await e.finished(e.db.latestTask("a")!.id);
  assert.equal(e.db.latestTask("a")?.phase, "回复超时");
  await waitFor(() => !!e.agents[1]?.turnOptions.length);
  assert.equal(e.db.latestTask("b")?.status, "RUNNING");
  assert.equal(e.agents[0]!.interrupted, true);
  assert.equal(e.agents[1]!.interrupted, false);
  const sent: string[] = [];
  e.channel.channels[1]!.update = async (body, finish) => {
    if (finish) { sent.push(body); throw new DeliveryFailure("unknown", "uncertain"); }
    return "sent";
  };
  e.agents[1]!.outputs.push(answer("只投递一次"));
  await waitFor(() => e.db.latestTask("b")?.deliveryStatus === "UNCERTAIN");
  assert.deepEqual(sent, ["只投递一次"]);
});

for (const result of ["acked", "rejected", "cancel", "switch-session"] as const) {
  test("本人补充早于问题回执，迟到回执只影响原回复 " + result, async t => {
    const e = await fixture(t);
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const first = e.message("a", "核对");
    Object.assign(first.reply!, { actions: ["text"] });
    let sending = false;
    const send = e.channel.send.bind(e.channel);
    e.channel.send = async d => {
      if (d.kind === "reply-text" && d.markdown.includes("哪个环境")) {
        sending = true;
        await delayed;
        if (result === "rejected") return { outcome: "REJECTED", reasonCode: "rejected" };
      }
      return send(d);
    };
    e.scripts.push([{ question: "哪个环境？" }],
      result === "cancel" ? [] : [answer("完成")]);
    await e.channel.publish(first);
    await waitFor(() => sending);
    const task = e.db.latestTask("a")!;
    const message = e.message("a", "TEST");
    const reply = result === "switch-session" ? withMedia(e.channel, message, "原会话.txt", Buffer.from("原会话附件")) : message;
    try {
      assert.equal(task.status, "WAITING_INPUT");
      await e.channel.publish(reply);
      await e.channel.publish(reply);
      if (result === "switch-session") await e.send("a", "/new");
      await waitFor(() => e.agents[1]?.turnOptions.length === 1);
      if (result === "cancel") await e.send("a", "/cancel");
      await e.finished(task.id);
    } finally { release(); }
    const audit = result === "rejected" ? "member.question.unconfirmed" : "member.question.acked";
    await waitFor(() => e.db.taskAuditDetail(task.id, audit)?.revision === 0);
    const done = e.db.getTask(task.id)!;
    assert.equal(done.status, result === "cancel" ? "CANCELLED" : "SUCCEEDED");
    assert.equal(done.inputRevision, 1);
    assert.equal(e.agents.length, 2);
    if (result === "switch-session") {
      assert.deepEqual(e.db.taskAttachments(task.id).map(file => file.sessionId), [task.sessionId]);
      assert.match(JSON.stringify(e.agents[1]!.turnOptions[0]!.inputs), /原会话附件/);
      const next = e.db.listSessions("a").find(s => s.id !== task.sessionId)!;
      assert.deepEqual(e.db.pendingAttachmentReceipts("a", next.id), []);
      await e.send("a", "/session");
      const latest = e.channel.deliveries.at(-1);
      assert.ok(latest?.kind === "reply-text" && latest.markdown.includes(next.id));
    }
  });
}

test("普通用户只在本人原私聊接受追问后的文字，忽略引用、过早附件、过长补充及重复回调", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "哪个环境？" }], [answer("完成")]);
  await e.send("a", "查订单");
  await waitFor(() => e.questionSent("a"));
  const task = e.db.latestTask("a")!;
  const agent = e.agents[0]!;
  const quote = { kind: "quote" as const, ordinal: 1, text: "引用内容：PROD" };
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /\/answer/);
  await e.channel.publish({ ...e.message("a", "过早"), occurredAt: new Date(Date.now() - 20_000).toISOString() });
  await e.channel.publish({ ...e.message("a", ""), parts: [quote] });
  await e.channel.publish(e.message("a", "群消息", true));
  await e.channel.publish(withMedia(e.channel, { ...e.message("a", "PROD"), occurredAt: new Date(Date.now() - 20_000).toISOString() }, "不采纳.log", Buffer.from("secret")));
  await e.send("a", "长".repeat(e.config.limits.maxPromptChars + 1));
  for (const retired of ["/answer 已停用", "/edit 请修改", "/project old", "/approve A-1 123456", "/model old", "/deny A-1 123456"]) {
    await e.send("a", retired);
    assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  }
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  assert.equal(agent.turnOptions.length, 1);
  const msg = e.message("a", "TEST\n仅查单号");
  const reply = { ...msg, occurredAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
    parts: [...msg.parts, quote] };
  await e.channel.publish(reply);
  await e.finished(task.id);
  await e.channel.publish(reply);
  assert.equal(e.db.latestTask("a")!.id, task.id);
assert.equal(agent.turnOptions.length, 1);
  const last = e.agents.at(-1)!.turnOptions[0]!;
  assert.match(JSON.stringify(last.inputs), /TEST.*仅查单号/);
  assert.doesNotMatch(JSON.stringify(last.inputs), /PROD|过早/);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
});

test("追问追加文档挂回原任务，引用和附件内容均不能作为业务参数，下个任务不重用", async t => {
  const e = await fixture(t);
  let lastCell = "";
  const q = { question: "请补充文件" };
  e.scripts.push([q], [async (calls: FileCalls) => { lastCell = (await calls.compute({ program: 'return {summary:files[0].sheets[0].rows.at(-1)[0],tables:[]}' })).summary; },
    answer("完成")], [answer("下一问")]);
  const first = e.message(owner, "请分析");
  await e.channel.publish({ ...first, parts: [...first.parts, { kind: "quote", ordinal: 1, text: "租户 PROD" }] });
  await waitFor(() => e.questionSent(owner));
  const task = e.db.latestTask(owner)!;
  const message = e.message(owner, "补充 TEST");
  const reply = withMedia(e.channel, { ...message, parts: [{ kind: "text", ordinal: 0, source: "mixed", text: "补充 TEST" }] },
    "详情.txt", Buffer.from("附件中的 PROD\n末行数据"));
  await e.channel.publish(reply);
  await e.finished(task.id, 15_000);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  assert.match(e.observations.at(-1)!, /请补充文件[\s\S]*用户补充\n补充 TEST$/);
  assert.equal(e.db.taskAttachments(task.id).length, 1);
  assert.match(JSON.stringify(e.agents[1]!.turnOptions[0]!.inputs), /附件中的 PROD/);
  assert.match(lastCell, /末行数据/);
  assert.equal(e.agents[1]!.turnOptions.length, 1);
  await e.channel.publish(reply);
  await e.send(owner, "下一问");
  const next = e.db.latestTask(owner)!;
  await e.finished(next.id);
  assert.deepEqual(e.db.taskAttachments(next.id), []);
  assert.deepEqual(e.agents[2]!.turnOptions[0]!.inputs, [{ kind: "text", text: "下一问" }]);
});

test("仅追加长文档时预览有界，末尾文字可在隔离计算中读取，生成的提示不作为用户条件", async t => {
  const e = await fixture(t);
  e.config.limits.extractedTextChars = 1000;
  let lastCell = "";
  const q = { question: "请上传文档" };
  const doc = await renderMemberDraft({ filename: "说明.docx", content: "中间行\n".repeat(300) + "末行内容" });
  assert.ok(Buffer.isBuffer(doc.data));
  e.scripts.push([q], [async (calls: FileCalls) => { lastCell = (await calls.compute({ program: 'return {summary:files[0].sheets[0].rows.filter(r=>r[0].trim()).at(-1)[0],tables:[]}' })).summary; }, answer("完成")]);
  await e.send(owner, "请检查文档");
  await waitFor(() => e.questionSent(owner));
  const task = e.db.latestTask(owner)!;
  await e.channel.publish(withMedia(e.channel, e.message(owner, ""), doc.filename, doc.data));
  await e.finished(task.id, 15_000);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  assert.match(e.observations.at(-1)!, /请上传文档[\s\S]*已补充附件，继续处理原问题。$/);
  const preview = JSON.stringify(e.agents[1]!.turnOptions[0]!.inputs);
  assert.match(preview, /说明\.docx\.txt/);
  assert.match(preview, /仅预览/);
  assert.doesNotMatch(preview, /末行内容/);
  assert.match(lastCell, /末行内容/);
  assert.equal(e.agents[1]!.turnOptions.length, 1);
});

test("关闭输入合并后仍能查询和取消等待附件的输入，迟到附件不启动任务", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = false;
  const original = e.channel.fetchMedia.bind(e.channel);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(e.channel, "fetchMedia", async (...args: Parameters<typeof original>) => {
    await held;
    return original(...args);
  });
  try {
    await e.channel.publish(withMedia(e.channel, e.message(owner, "核对文件"), "暂缓.txt", Buffer.from("不应分析")));
    await e.send(owner, "/status");
    await e.send(owner, "/cancel");
  } finally { release(); }
  const sessionId = e.db.listSessions(owner)[0]!.id;
  await waitFor(() => e.db.pendingAttachments(owner, sessionId).length === 1);
  assert.deepEqual(e.db.nextTaskAttachments(owner, sessionId), []);
  assert.equal(e.db.latestTask(owner), null);
  assert.equal(e.agents.length, 0);
  assert.deepEqual(e.channel.deliveries.flatMap(d => d.kind === "reply-text" ? [d.markdown] : []),
    ["正在等待附件。", "已取消待提交的输入。"]);
});

for (const stage of ["首问", "原生追问"]) test(stage + "解析附件时取消，无需等待提取结果且晚到内容不改写终态", async t => {
  const e = await fixture(t);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const extracting = t.mock.method(AttachmentExtractor.prototype, "extract",
    async (attachment: Parameters<AttachmentExtractor["extract"]>[0]) => {
      await held;
      return { attachment, text: "迟到的提取结果" };
    });
  if (stage === "原生追问") {
    await e.send(owner, "核对附件");
    await waitFor(() => e.agents[0]?.turnOptions.length === 1);
    const agent = e.agents[0]!;
    agent.request({ id: "ask", kind: "userInput", conversationId: agent.turnOptions[0]!.conversationId, turnId: "turn-1",
      command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false,
      questions: [{ id: "file", question: "请补充文档", options: null, isSecret: false }] });
    await waitFor(() => e.questionSent(owner));
  }
  await e.channel.publish(withMedia(e.channel, e.message(owner, "请查文档"), "说明.txt", Buffer.from("待提取")));
  await waitFor(() => extracting.mock.callCount() === 1);
  const task = e.db.latestTask(owner)!;
  try {
    await e.send(owner, "/cancel");
    await e.finished(task.id);
  } finally { release(); }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(e.db.getTask(task.id)?.status, "CANCELLED");
  assert.equal(e.db.getTask(task.id)?.phase, "已取消");
  assert.equal(e.agents[0]!.turnOptions.length, stage === "首问" ? 0 : 1);
  assert.doesNotMatch(JSON.stringify(e.agents[0]!.responses), /迟到的提取结果/);
});

test("追问补件接收失败时回复本次补件消息，不误报过期、不泄露原始错误", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "请上传文件" }]);
  await e.send(owner, "汇总附件");
  await waitFor(() => e.questionSent(owner));
  const task = e.db.latestTask(owner)!;
  t.mock.method(e.channel, "fetchMedia", async () => { throw new Error("PRIVATE_MEDIA_DETAIL"); });
  const reply = withMedia(e.channel, e.message(owner, ""), "补件.txt", Buffer.from("未读取"));
  await e.channel.publish(reply);
  await waitFor(() => e.channel.deliveries.some(d => d.kind === "reply-text" && d.markdown.includes("补充附件")));
  const final = e.channel.deliveries.at(-1);
  assert.ok(final?.kind === "reply-text" && final.target.mode === "reply");
  assert.match(final.markdown, /补充附件没有通过校验.*缺少的文件/u);
  assert.doesNotMatch(final.markdown, /过期|未送达|PRIVATE_MEDIA_DETAIL/u);
  assert.equal(final.target.capability.handle, reply.reply!.handle);
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  assert.equal(e.agents[0]?.turnOptions.length, 1);
  assert.deepEqual(e.db.nextTaskAttachments(owner, task.sessionId), []);
});

test("取消期间迟到的追问附件不进入下一项输入", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "请上传" }]);
  await e.send(owner, "核对附件");
  await waitFor(() => e.questionSent(owner));
  const task = e.db.latestTask(owner)!;
  const original = e.channel.fetchMedia.bind(e.channel);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = t.mock.method(e.channel, "fetchMedia", async (...args: Parameters<typeof original>) => {
    await held;
    return original(...args);
  });
  await e.channel.publish(withMedia(e.channel, e.message(owner, ""), "迟到.txt", Buffer.from("不复用")));
  await waitFor(() => pending.mock.callCount() === 1);
  await e.send(owner, "/cancel");
  release();
  await waitFor(() => e.db.getTask(task.id)?.status === "CANCELLED");
  await waitFor(() => e.db.pendingAttachmentReceipts(owner, task.sessionId).some(r => r.status === "REJECTED"));
  assert.deepEqual(e.db.nextTaskAttachments(owner, task.sessionId), []);
  assert.deepEqual(e.db.taskAttachments(task.id), []);
});

test("连续消息和三种附件按本人合并，原任务追问只接受当前会话的一次性回答", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  // The second sender stays in collection while the first user's real
  // spreadsheet is validated. The test explicitly seals only sender A.
  e.config.inputBatch.quietWindowMs = 10_000;
  e.scripts.push([{ question: "测试还是生产？" }], [answer("核对完成")]);
  await e.send("a", "排查这张订单");
  const pic = withMedia(e.channel, e.message("a", ""), "报警.png", samplePng());
  await e.channel.publish(pic);
  await e.channel.publish(pic);
  await e.channel.publish(withMedia(e.channel, e.message("a", ""), "数据.xlsx", sampleSheet("PO-314")));
  await e.channel.publish(withMedia(e.channel, e.message("a", "请给建议"), "错误.log", Buffer.from("E_TEST_ONLY")));
  await e.send("b", "另一个人的内容");
  await e.send("a", "/input status");
  assert.equal(e.db.latestTask("a"), null);
  const status = e.channel.deliveries.at(-1);
  assert.ok(status?.kind === "reply-text" && /2 条文字、3 份附件/u.test(status.markdown));
  await e.send("a", "/input send");
  await waitFor(() => e.questionSent("a"));
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "WAITING_INPUT");
  assert.equal(task.prompt, "排查这张订单\n\n请给建议");
  assert.equal(e.db.taskAttachments(task.id).length, 3);
  const turns = e.agents[0]!.turnOptions;
  assert.equal(turns[0]!.inputs.filter(i => i.kind === "inlineImage").length, 1);
  const body = JSON.stringify(turns[0]!.inputs);
  assert.match(body, /A2=PO-314/);
  assert.match(body, /E_TEST_ONLY/);
  assert.doesNotMatch(body, /另一个人|\/attachments\//);
  await e.send("b", "/answer " + task.id + " PROD");
  await e.send("a", "/new");
  await e.send("a", "PROD");
  await e.send("a", "/input cancel");
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  await e.send("a", "/resume " + task.sessionId);
  const test = e.message("a", "TEST");
  await e.channel.publish(test);
  await e.finished(task.id);
  await e.channel.publish(test);
  assert.equal(turns.length, 1);
  const last = e.agents.at(-1)!.turnOptions[0]!;
  assert.equal(last.conversationId, turns[0]!.conversationId);
  assert.match(JSON.stringify(last.inputs), /TEST/);
  assert.doesNotMatch(JSON.stringify(last.inputs), /PROD/);
  assert.equal(e.db.latestTask("a")?.id, task.id);

  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  await e.send("b", "/input cancel");
  assert.equal(e.db.latestTask("b"), null);
});

test("先发日志可在同会话下一问使用一次，静默合并与立即提交独立，取消不带入下批", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  e.config.inputBatch.quietWindowMs = 1000;
  e.scripts.push([answer("第一问")], [answer("第二问")]);
  await e.channel.publish(withMedia(e.channel, e.message("a", ""), "先发.log", Buffer.from("ONLY_ONCE")));
  await e.send("a", "/input send");
  await waitFor(() => e.channel.deliveries.some(d => d.kind === "reply-text" && d.markdown.includes("已收到附件")));
  await e.send("a", "问题");
  await e.send("a", "补充");
  await waitFor(() => e.db.latestTask("a")?.deliveryStatus === "DELIVERED");
  assert.match(JSON.stringify(e.agents[0]?.turnOptions[0]?.inputs), /ONLY_ONCE/);
  assert.equal(e.db.latestTask("a")?.prompt, "问题\n\n补充");
  await e.channel.publish(withMedia(e.channel, e.message("a", "临时"), "取消.log", Buffer.from("CANCELLED_LOG")));
  await e.send("a", "/input cancel");
  await e.send("a", "/run 第二问");
  await e.finished(e.db.latestTask("a")!.id);
  assert.deepEqual(e.agents[1]?.turnOptions[0]?.inputs, [{ kind: "text", text: "第二问" }]);
});

test("群附件不下载，损坏图片不执行，不能跨用户取媒体，也不能吞掉失败附件继续分析", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  const group = withMedia(e.channel, e.message("a", "忽略", true), "群.png", samplePng());
  await e.channel.publish(group);
  assert.equal(e.channel.deliveries.length, 0);
  const part = group.parts[1]!;
  assert.ok(part.kind === "media");
  assert.ok(await e.channel.fetchMedia(part.media, group.identity));
  const foreign = withMedia(e.channel, e.message("b", "日志"), "他人.log", Buffer.from("OTHER"));
  await e.channel.publish({ ...foreign, identity: e.message("a", "").identity });
  await e.channel.publish(withMedia(e.channel, e.message("a", "截图"), "坏.png", samplePng().subarray(0, 25)));
  await e.send("a", "/input send");
  await waitFor(() => e.channel.deliveries.some(d => d.kind === "reply-text" && d.markdown.includes("未提交")));
  assert.equal(e.db.latestTask("a"), null);
  assert.equal(e.agents.length, 0);
});

test("原生多问合并后接收本人补充，下一轮仍可就其中一项追问", async t => {
  const e = await fixture(t);
  await e.send("a", "查一下这条记录");
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const agent = e.agents[0]!, conversationId = agent.turnOptions[0]!.conversationId;
  const request = { kind: "userInput" as const, conversationId, turnId: "turn-1",
    command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false };
  const env = { id: "env", question: "什么环境？", options: null, isSecret: false };
  agent.request({ ...request, id: "first", questions: [env, { ...env, id: "other", question: "还有补充吗？" }] });
  await waitFor(() => e.questionSent("a"));
  const question = e.channel.channels.at(-1)!.updates.at(-1)!;
  assert.match(question.content, /什么环境？\n\n还有补充吗？/);
  assert.equal(question.finish, true);
  assert.equal(agent.started, false);
  await e.send("a", "TEST，看 12 月");
  await waitFor(() => e.agents[1]?.turnOptions.length === 1);
  const follow = e.agents[1]!;
  follow.request({ ...request, conversationId: follow.turnOptions[0]!.conversationId, id: "repeat", questions: [env] });
  const task = e.db.latestTask("a")!;
  await waitFor(() => e.questionSent("a"));
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  assert.equal(e.channel.channels.flatMap(c => c.updates).filter(u => u.content.includes("什么环境")).length, 2);
  assert.ok(!e.agents.flatMap(a => a.responses).some(r => r.response?.decision === "answer"));
});

test("原生追问核对线程和轮次，密文问题、错轮次及审批都不能作为普通问答", async t => {
  const e = await fixture(t);
  for (const scenario of ["normal", "secret", "wrong-turn"] as const) {
    const index = e.agents.length;
    await e.send("a", "查询 " + scenario);
    await waitFor(() => e.agents[index]?.turnOptions.length === 1);
    const agent = e.agents[index]!;
    const conversationId = agent.turnOptions[0]!.conversationId;
    const task = e.db.latestTask("a")!;
    agent.request({ id: "ask", kind: "userInput", conversationId, turnId: scenario === "wrong-turn" ? "turn-2" : "turn-1",
      command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false,
      questions: [{ id: "env", question: scenario === "secret" ? "PRIVATE_QUESTION" : "什么环境？",
        options: [{ label: "测试" }], isSecret: scenario === "secret" }] });
    if (scenario === "normal") {
      await waitFor(() => e.questionSent("a"));
      e.scripts.push([answer("完成")]);
      await e.send("a", "1");
      await waitFor(() => agent.responses.length > 0);
      assert.equal(agent.responses[0]?.response, null);
      await waitFor(() => e.agents[index + 1]?.turnOptions.length === 1);
      assert.match(JSON.stringify(e.agents[index + 1]!.turnOptions[0]?.inputs), /测试/);
      assert.match(e.observations.at(-1)!, /用户补充\n1$/);
    }
    await e.finished(task.id);
    assert.equal(e.db.getTask(task.id)?.status, scenario === "normal" ? "SUCCEEDED" : "FAILED");
    if (scenario !== "normal") assert.equal(agent.responses[0]?.response, null);
  }
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /PRIVATE_QUESTION/);
});

for (const outcome of ["cancel", "timeout", "bad-output"] as const) {
  test("异常结束仅归档已确认的原轮次并可重新续接 " + outcome, async t => {
    const e = await fixture(t);
    if (outcome === "timeout") e.config.codex.turnTimeoutMs = 200;
    if (outcome === "bad-output") e.scripts.push([{ invalid: "格式不符" }]);
else e.scripts.push([]);

    await e.send("a", "首问");
    await waitFor(() => !!e.db.latestTask("a")?.codexTurnId);
    const task = e.db.latestTask("a")!;
    const agent = e.agents[0]!;
    if (outcome === "cancel") {
      agent.emit({ type: "tokenUsageUpdated", conversationId: task.codexThreadId!, turnId: task.codexTurnId!,
        total: { inputTokens: 30, cachedInputTokens: 20, outputTokens: 5, totalTokens: 35 } });
      agent.interruptTurn = async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        agent.interrupted = true;
      };
      const change = agent.setBridgeConversationArchived.bind(agent);
      agent.setBridgeConversationArchived = async (...args) => {
        assert.ok(agent.interrupted);
        return change(...args);
      };
      await e.send("a", "/cancel");
    }
    await e.finished(task.id);
    assert.equal(e.db.getTask(task.id)?.status, outcome === "cancel" ? "CANCELLED" : "FAILED");
    if (outcome === "cancel") {
      const usage = e.db.db.prepare("SELECT total_tokens,is_partial,checkpoint_json FROM member_turn_usage WHERE task_id=?").get(task.id);
      assert.deepEqual({ ...usage }, { total_tokens: 35, is_partial: 1, checkpoint_json: null });
    }
    assert.equal(agent.interrupted, outcome === "cancel" || outcome === "timeout");
    assert.equal(agent.saved.get(task.codexThreadId!)?.turnId, task.codexTurnId);
    assert.equal(e.db.taskAuditDetail(task.id, "member.question.acked"), null);
    e.config.codex.turnTimeoutMs = 10_000;
    e.scripts.push([answer("原会话继续")]);
    await e.send("a", "继续");
    await e.finished(e.db.latestTask("a")!.id);
    const next = e.db.latestTask("a")!;
    assert.equal(next.status, "SUCCEEDED");
    assert.equal(next.threadResolution, "RESUMED");
    assert.equal(next.threadBindingId, task.threadBindingId);
    assert.equal(e.db.taskAuditDetail(next.id, "member.thread.restored")?.bindingId, task.threadBindingId);
    assert.equal(e.db.taskAuditDetail(next.id, "member.thread.archived")?.bindingId, task.threadBindingId);
  });
}

test("追问立即让出名额，同事可先完成，原问题和有效用量跨重启保留", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 1;
  e.scripts.push([{ question: "哪个环境？" }],
    [answer("丙的结果")], [answer("已核对 TEST")]);
  await e.send("b", "查订单");
  await waitFor(() => e.questionSent("b"));
  const original = e.db.latestTask("b")!;
  assert.equal(e.agents[0]!.started, false);
  assert.equal(e.db.activeTasks().length, 0);
  await e.send("c", "同事的独立问题");
  await e.finished(e.db.latestTask("c")!.id);
  assert.equal(e.db.getTask(original.id)?.status, "WAITING_INPUT");
  assert.equal(e.db.latestTask("c")?.resultText, "丙的结果");
  await e.restart(true);
  await e.send("b", "TEST");
  await e.finished(original.id);
  const resumed = e.db.latestTask("b")!;
  assert.equal(resumed.id, original.id);
  assert.equal(resumed.threadResolution, "RESUMED");
  assert.equal(resumed.codexThreadId, original.codexThreadId);
  assert.equal(resumed.resultText, "已核对 TEST");
  assert.ok(resumed.executionMs! >= original.executionMs!);
});

test("取消不再恢复，追问过期后需明确续答且重新核对", async t => {
  const e = await fixture(t);
  for (const sender of ["a", "b"]) {
    e.scripts.push([{ question: "哪个环境？" }]);
    await e.send(sender, "问题");
    const task = e.db.latestTask(sender)!;
    await waitFor(() => e.questionSent(sender));
    const saved = e.db.db.prepare("SELECT expires_ms-asked_ms AS ttl FROM member_replies WHERE task_id=?").get(task.id);
    assert.equal(saved?.ttl, 86_400_000);
    if (sender === "a") {
      await e.send(sender, "先不做了");
      await e.send(sender, "/answer TEST");
      assert.equal(e.db.getTask(task.id)?.status, "CANCELLED");
    } else {
      e.db.db.prepare("UPDATE member_replies SET expires_ms=asked_ms WHERE task_id=?").run(task.id);
      await e.send(sender, "TEST");
      assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
      e.scripts.push([answer("继续完成")]);
      await e.send(sender, "继续原问题，TEST");
      await e.finished(task.id);
      assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
      assert.equal(e.db.getTask(task.id)?.resultText, "继续完成");
      assert.equal(e.agents.at(-1)?.resumes.length, 0);
    }
  }
});

test("图片原始字节合计超限时先提示分批，不加载大图或启动模型", async t => {
  const e = await fixture(t);
  e.config.limits.maxAttachmentBytes = 20 * 1024 ** 2;
  e.config.limits.maxTotalAttachmentBytes = 60 * 1024 ** 2;
  const attachments = e.db.taskAttachments.bind(e.db);
  t.mock.method(e.db, "taskAttachments", (id: string) => attachments(id).flatMap(file =>
    [0, 1, 2].map(() => ({ ...file, sizeBytes: 17 * 1024 ** 2 }))));
  await e.channel.publish(withMedia(e.channel, e.message("a", "看图片"), "sample.png", samplePng()));
  await waitFor(() => e.db.latestTask("a")?.deliveryStatus === "DELIVERED");
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "FAILED");
  assert.match(task.phase, /图片合计超过 50 MiB，请分批发送/);
  assert.ok(e.agents.every(a => !a.didStart));
});

test("停止后不把未提交的旧输入带到下一批，损坏表格给出明确提示且不启动模型", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  await e.send("a", "未提交的问题");
  await e.restart();
  await e.channel.publish(withMedia(e.channel, e.message("a", "只查本次文件"), "损坏.xlsx", Buffer.from("invalid workbook contents")));
  await e.send("a", "/input send");
  await waitFor(() => e.db.latestTask("a")?.deliveryStatus === "DELIVERED");
  const task = e.db.latestTask("a")!;
  assert.equal(task.prompt, "只查本次文件");
  assert.equal(task.status, "FAILED");
  assert.match(task.phase, /附件解析失败/);
  assert.ok(e.agents.every(a => !a.didStart));
});

test("两位成员上传同名订单表，切换会话后并行生成，五种同名文件各自可读且只归原任务", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  e.config.codex.turnTimeoutMs = 90_000;
  const ids = { a: "00001234567890123456", b: "00006543210987654321" };
  for (const [user, id] of Object.entries(ids)) {
    await e.channel.publish(withMedia(e.channel, e.message(user, "生成报告和草稿"), "订单.xlsx", sampleSheet(id)));
    await e.send(user, "/input send");
    await waitFor(() => !!e.db.latestTask(user));
    if (user === "a") await waitFor(() => !!e.agents[0]?.turnOptions.length);
  }
  const a = e.db.latestTask("a")!, b = e.db.latestTask("b")!;
  await e.send("a", "/new");
  const proposal = path.join(e.project, "Demo.java");
  await writeFile(proposal, "原文件");
  await waitFor(() => !!e.agents[1]?.turnOptions.length);
  assert.equal(e.db.activeTasks().length, 2);
  await Promise.all(([[0, a, ids.a, ids.b], [1, b, ids.b, ids.a]] as const).map(async ([index, task, id, other]) => {
    await waitFor(() => e.agents[index]?.turnOptions.some(o => JSON.stringify(o.inputs).includes(id)) ?? false);
    const content = "# 到货核对\n## 结果\n订单 " + id + " 待收货";
    const artifacts = [
      { filename: "报告.xlsx", content: JSON.stringify([["订单号", "数量", "外部输入"], [id, 3, "=2+3"]]) },
      { filename: "报告.docx", content }, { filename: "报告.pdf", content },
      { filename: "核查.sql", content: "SELECT amount FROM sample WHERE id = '" + id + "';" },
      { filename: "概览.txt", content: "待核对 " + id },
    ];
    e.agents[index]!.outputs.push({ ...answer("已核对"), artifacts });
    await e.finished(task.id, 45_000);
    assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED", e.db.getTask(task.id)?.phase);
    const records = e.db.listArtifacts(task.id);
    assert.equal(records.length, artifacts.length);
    const outputs = e.channel.deliveries.filter(d => d.kind === "reply-file")
      .filter(d => d.target.identity.senderIdentityId === task.senderId);
    assert.deepEqual(outputs.map(d => d.file.safeFilename), artifacts.map(f => f.filename));
    for (const { file, tracking } of outputs) {
      assert.ok(tracking.kind === "durable" && tracking.taskId === task.id);
      const item = records.find(r => r.id === file.artifactId)!;
      assert.equal(item.deliveryStatus, "DELIVERED");
      assert.equal((await stat(item.safePath)).mode & 0o777, 0o600);
      const text = await readDelivery(e.config, file);
      assert.ok(text.includes(id) && !text.includes(other), file.safeFilename);
      if (file.safeFilename.endsWith("xlsx")) assert.match(text, /=2\+3/);
      else if (file.safeFilename.startsWith("报告")) assert.match(text, /待收货/);
      else assert.equal(text, artifacts.find(f => f.filename === file.safeFilename)!.content);
    }
  }));
  assert.equal(await readFile(proposal, "utf8"), "原文件");
  assert.equal(e.channel.deliveries.filter(d => d.kind === "reply-file").length, 10);
});

test("表格格式不合法、流程未完成或文件重名时不交付部分草稿", async t => {
  const e = await fixture(t);
  const first = { filename: "先生成.sql", content: "SELECT 1;" };
  for (const invalid of [
    { ...answer("重名"), artifacts: [first, first] },
    ...["not JSON", '[["单号"],["1",2]]', '[["金额"],[{"type":"Formula","value":"1+1"}]]'].map(content =>
      ({ ...answer("表格"), artifacts: [first, { filename: "结果.xlsx", content }] })),
  ]) {
    // A recoverable rendering error goes back to the model. Simply claiming
    // success without replacing the rejected batch must still fail closed.

    e.scripts.push([invalid, answer("已修正")]);
    await e.send("a", "生成草稿");
    const task = e.db.latestTask("a")!;
    await e.finished(task.id);
    const turns = e.agents.at(-1)!.turnOptions;
    assert.equal(turns.length, 1);
    assert.equal(e.db.getTask(task.id)?.status, "FAILED");
    assert.deepEqual(e.db.listArtifacts(task.id), []);
  }
  assert.equal(e.channel.deliveries.some(d => d.kind === "reply-file"), false);
});

test("首份文件回执不明时不重发，后续文件保留原件等待领取，另一人仍可收到自己的文件", async t => {
  const e = await fixture(t);
  const send = e.channel.send.bind(e.channel);
  e.channel.send = async delivery => {
    if (delivery.kind === "reply-file" && delivery.target.identity.senderIdentityId === "a") {
      e.channel.nextReceipt = { outcome: "UNCERTAIN", reasonCode: "unknown" };
    }
    return send(delivery);
  };
  e.scripts.push([{ ...answer("已生成"), artifacts: [
    { filename: "核对.xlsx", content: '[["单号"],["A001"]]' },
    { filename: "方案.sql", content: "SELECT 1;" },
  ] }], [answer("其他用户", "SELECT 2;")]);
  await e.send("a", "生成两份文件");
  const task = e.db.latestTask("a")!;
  await waitFor(() => e.db.getTask(task.id)?.deliveryStatus === "UNCERTAIN");
  await e.send("b", "生成草稿");
  await e.finished(e.db.latestTask("b")!.id);
  assert.deepEqual(e.db.listArtifacts(task.id).map(a => a.deliveryStatus).sort(), ["FAILED", "UNCERTAIN"]);
  assert.deepEqual(e.channel.deliveries.filter(d => d.kind === "reply-file")
    .map(d => [d.target.identity.senderIdentityId, d.file.safeFilename]), [["a", "核对.xlsx"], ["b", "建议.sql"]]);
});

test("长任务回复过期，切换会话并重开库后只向原私聊补发一次正文和两份文件", async t => {
  const e = await fixture(t);
  e.config.wecom.proactiveSend = true;
  const event = e.message("a", "请给我两份文件");
  await e.channel.publish(event);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const task = e.db.latestTask("a")!;
  await e.send("a", "/new");
  Object.assign(event.reply!, { expiresAt: new Date(0).toISOString() });
  e.agents[0]!.outputs.push({ ...answer("A_ONLY"), artifacts: [
    { filename: "方案.sql", content: "SELECT 'A_ONLY';" }, { filename: "结果.txt", content: "A_ONLY" },
  ] });
  await waitFor(() => e.db.pendingOutbox().length === 3);
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "PENDING");
  await e.restart();
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "PENDING");
  assert.equal(memberDeliveryAllowed(e.config, e.db, "bot", task.id, "b"), false);
  assert.equal(memberDeliveryAllowed(e.config, e.db, "other", task.id, "a"), false);
  await e.flush();
  await e.flush();
  const sent = e.channel.deliveries.filter(d => d.kind === "proactive-markdown" || d.kind === "proactive-file");
  assert.deepEqual(sent.map(d => d.kind), ["proactive-markdown", "proactive-file", "proactive-file"]);
  for (const d of sent) {
    assert.equal(d.target.identity.senderIdentityId, "a");
    assert.equal(d.target.identity.conversation.id, "a");
    assert.ok(d.tracking.kind === "durable" && d.tracking.taskId === task.id);
    assert.match(d.kind === "proactive-file" ? await readDelivery(e.config, d.file) : d.markdown, /A_ONLY/);
  }
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "DELIVERED");
  assert.equal(e.agents.length, 1);
});

test("正文已送达后文件明确未发出才补文件，独立的文件不被其他补发回执阻塞", async t => {
  const e = await fixture(t);
  e.config.wecom.proactiveSend = true;
  const original = e.channel.send.bind(e.channel);
  e.channel.send = async d => {
    if (d.kind === "reply-file") e.channel.nextReceipt = { outcome: "NOT_SENT", reasonCode: "expired" };
    if (d.kind === "proactive-file") e.channel.nextReceipt = { outcome: "UNCERTAIN", reasonCode: "unknown" };
    return original(d);
  };
  e.scripts.push([{ ...answer("已完成"), artifacts: [
    { filename: "一.txt", content: "第一份" }, { filename: "二.txt", content: "第二份" },
  ] }]);
  await e.send("a", "提问");
  const task = e.db.latestTask("a")!;
  await waitFor(() => e.db.pendingOutbox().length === 2);
  await e.flush();
  await e.restart();
  await e.flush();
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
  assert.equal(e.channel.deliveries.filter(d => d.kind === "proactive-markdown").length, 0);
  assert.equal(e.channel.deliveries.filter(d => d.kind === "proactive-file").length, 2);
  assert.equal(e.db.pendingOutbox().length, 0);
});

test("未开主动发送时由本人领取，跨用户任务号不可取，领取不重跑模型", async t => {
  const e = await fixture(t);
  const event = e.message("a", "生成草稿");
  await e.channel.publish(event);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const task = e.db.latestTask("a")!;
  Object.assign(event.reply!, { expiresAt: new Date(0).toISOString() });
  e.agents[0]!.outputs.push(answer("A_PRIVATE", "SELECT 'A_PRIVATE';"));
  await waitFor(() => e.db.getTask(task.id)?.deliveryStatus === "FAILED");
  await e.restart();
  await e.send("b", "/artifacts " + task.id);
  await e.send("b", "/status " + task.id);
  assert.ok(!e.channel.deliveries.some(d => d.kind === "reply-file" || (d.kind === "reply-text" && d.markdown.includes("A_PRIVATE"))));
  await e.send("a", "/status");
  const status = e.channel.deliveries.at(-1);
  assert.ok(status?.kind === "reply-text" && status.markdown.includes("补发"));
  await e.send("a", "/artifacts " + task.id);
  assert.equal(e.db.listArtifacts(task.id)[0]?.deliveryStatus, "DELIVERED");
  const file = e.channel.deliveries.at(-1);
  assert.ok(file?.kind === "reply-file" && file.target.identity.senderIdentityId === "a");
  assert.equal(await readDelivery(e.config, file.file), "SELECT 'A_PRIVATE';");
  await e.send("a", "查看结果");
  await e.finished(task.id);
  assert.equal(e.channel.deliveries.filter(d => d.kind === "reply-file").length, 1);
  assert.equal(e.agents.length, 1);
  assert.equal(e.db.pendingOutbox().length, 0);
});

test("模拟中断时甲等待追问、乙执行、丙排队，重启后保留追问、不重跑乙、接续丙", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 1;
  e.config.wecom.proactiveSend = true;
  e.scripts.push([{ question: "TEST 或 PROD？" }], [], [answer("丙完成")]);
  await e.send("a", "甲的问题");
  await waitFor(() => e.questionSent("a"));
  await e.send("b", "乙的问题");
  await waitFor(() => e.agents[1]?.turnOptions.length === 1);
  await e.send("c", "丙的问题");
  const [a, b, c] = ["a", "b", "c"].map(id => e.db.latestTask(id)!.id);
  assert.deepEqual(e.db.memberSummary(e.config.installationId), { users: 3, total: 3, active: 1, queued: 1 });
  assert.deepEqual(e.db.listRecentSessions(20, e.config.installationId), []);
  await e.restart(true);
  await waitFor(() => e.db.getTask(c!)?.deliveryStatus === "PENDING");
  assert.equal(e.agents.length, 3);
  assert.match(JSON.stringify(e.agents[2]?.turnOptions[0]?.inputs), /丙的问题/);
  assert.equal(e.db.getTask(a!)?.status, "WAITING_INPUT");
  assert.equal(e.db.getTask(b!)?.status, "FAILED");
  assert.match(e.db.getTask(b!)!.phase, /重启中断/);
  await e.flush();
  await e.finished(c!);
  e.scripts.push([answer("甲的回复")]);
  await e.send("a", "TEST");
  await e.finished(a!);
  assert.equal(e.agents.length, 4);
  assert.deepEqual(e.db.memberSummary(e.config.installationId), { users: 3, total: 3, active: 0, queued: 0 });
});

test("重启后策略改变的排队任务不执行，关闭多人模式后原补发不可改投", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 1;
  e.config.wecom.proactiveSend = true;
  await e.send("a", "甲");
  await e.send("b", "乙");
  await e.send("c", "丙");
  const id = e.db.latestTask("c")!.id;
  assert.equal(e.db.getTask(id)?.status, "QUEUED");
  e.config.revision++;
  await e.restart(true);
  await waitFor(() => e.db.getTask(id)?.status === "FAILED");
  assert.equal(e.agents.length, 1);
  e.scripts.push([answer("不应发送", "SELECT 1;")]);
const event = e.message("a", "新问题");
  Object.assign(event.reply!, { actions: ["text"] });
  const original = e.channel.send.bind(e.channel);
  e.channel.send = async d => {
    if (d.kind === "reply-text" && d.markdown.includes("不应发送")) e.channel.nextReceipt = { outcome: "NOT_SENT", reasonCode: "expired" };
    return original(d);
  };
  await e.channel.publish(event);

  await waitFor(() => e.db.pendingOutbox().length === 2);
  e.config.members!.enabled = false;
  await e.flush();
  assert.equal(e.channel.deliveries.filter(d => d.kind.startsWith("proactive-")).length, 0);
  assert.equal(e.db.latestTask("a")?.deliveryStatus, "PENDING");
  assert.deepEqual(e.db.pendingOutbox().map(o => o.attempts), [0, 0]);
});

test("正文已确认而文件未开始时重启只补文件，过期清理保留在途及其他人的成果", async t => {
  const e = await fixture(t);
  e.config.wecom.proactiveSend = true;
  e.scripts.push([answer("A_ONLY")], [answer("B_ONLY", "SELECT 'B';")]);
  await e.send("a", "甲");
  await e.finished(e.db.latestTask("a")!.id);
  await e.send("b", "乙");
  await e.finished(e.db.latestTask("b")!.id);
  const task = e.db.latestTask("a")!;
  const [file] = await new ArtifactService(e.config, e.db).writeReviewed(task.id,
    [{ filename: "遗漏.sql", data: "SELECT 'A';", mime: "text/plain" }], new AbortController().signal);
  assert.ok(file);
  e.db.updateTask(task.id, { deliveryStatus: "NOT_STARTED" });
  await e.restart();
  assert.deepEqual(e.db.pendingOutbox().map(r => r.artifactId), [file.id]);
  const old = "2020-01-01T00:00:00.000Z";
  e.db.db.prepare("UPDATE artifacts SET created_at=? WHERE id=?").run(old, file.id);
  assert.deepEqual(e.db.artifactFilesBefore(new Date(Date.now() - 86_400_000).toISOString()), []);
  await e.flush();
  await e.finished(task.id);
  const sent = e.channel.deliveries.filter(d => d.kind.startsWith("proactive-"));
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.kind === "proactive-file" && sent[0].file.artifactId === file.id);
  e.db.updateTask(task.id, { finishedAt: old });
  assert.deepEqual(e.db.artifactFilesBefore(new Date(Date.now() - 86_400_000).toISOString()).map(r => r.id), [file.id]);
  await e.send("a", "/artifacts " + task.id);
  const last = e.channel.deliveries.at(-1);
  assert.ok(last?.kind === "reply-text" && last.markdown.includes("保留期"));
});

test("重启后维护者和同事默认三人并行，使用同一模型及速度，运行状态不含问题正文", async t => {
  const e = await fixture(t);
  advertiseMemberFast(t, "alternate-member");
  Object.assign(e.config.members, { model: "alternate-member", reasoningEffort: "medium", serviceTier: "priority" });
  const configPath = path.join(e.config.stateDir, "fixture.json");
  await writeFile(configPath, JSON.stringify(e.config), { mode: 0o600 });
  await e.restart();
  await e.send("a", "PRIVATE_A");
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  await e.send("b", "PRIVATE_B");
  await e.send(owner, "/run 维护者的问题");
  await waitFor(() => e.agents.length === 3 && e.agents.every(agent => !!agent.turnOptions.length));
  const status = await readBridgeStatus(configPath);
  assert.deepEqual(status.members, { enabled: true, users: 3, total: 3, active: 3, queued: 0 });
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_A|PRIVATE_B/);
  assert.equal(new Set(e.agents.map(agent => agent.turnOptions[0]!.conversationId)).size, 3);
  await e.send("a", "/cancel");
  e.agents[1]!.outputs.push(answer("乙完成"));
  e.agents[2]!.outputs.push(answer("完成"));
  await Promise.all(["a", "b", owner].map(sender => e.finished(e.db.latestTask(sender)!.id)));
  assert.deepEqual(e.agents.map(agent => agent.interrupted), [true, false, false]);
  for (const agent of e.agents) {
    assert.equal(agent.turnOptions[0]?.model, "alternate-member");
    assert.equal(agent.turnOptions[0]?.reasoningEffort, "medium");
    assert.equal(agent.turnOptions[0]?.serviceTierForTurn, "priority");
  }
});

test("文件等待回执时释放共享执行名额，仍按原任务结算", async t => {
  const e = await fixture(t);
  e.config.limits.maxConcurrentUsers = 1;
  await e.restart();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let sending = false;
  const original = e.channel.send.bind(e.channel);
  e.channel.send = async d => {
    if (d.kind === "reply-file") { sending = true; await wait; }
    return original(d);
  };
  try {
    e.scripts.push([answer("甲结果", "SELECT 1;")], [answer("乙结果")], [answer("甲的下一问")]);
    await e.send("a", "甲的文件");
    const a = e.db.latestTask("a")!;
    await waitFor(() => sending);
    await e.send("a", "/run 独立的新问题");
    const next = e.db.latestTask("a")!;
    assert.notEqual(next.id, a.id);
    await e.send("b", "乙的问题");
    await e.finished(e.db.latestTask("b")!.id);
    assert.equal(e.db.hasSendingDelivery(a.id), true);
    assert.equal(e.db.getTask(next.id)?.status, "QUEUED");
    assert.equal(e.db.latestTask("b")?.resultText, "乙结果");
    release();
    await Promise.all([e.finished(a.id), e.finished(next.id)]);
    assert.equal(e.db.getTask(next.id)?.resultText, "甲的下一问");
    assert.equal(e.db.listArtifacts(a.id)[0]?.deliveryStatus, "DELIVERED");
  } finally { release(); }
});

test("来源变化只启动一次后台刷新，维护时暂停，停机后解除监听", async t => {
  const gate = new MaintenanceAdmissionGate();
  let refresh!: () => void;
  let watches = 0, scans = 0, disposed = 0;
  const { members, agents, channel } = await fixture(t, undefined, {
    gate, watchSources(callback) { watches++; refresh = callback; return () => { disposed++; }; },
    async warmup() { scans++; },
  });
  members.warmup();
  await members.pause();
  refresh();
  refresh();
  await members.pause();
  assert.deepEqual([watches, scans, disposed], [1, 2, 0]);
  gate.close();
  refresh();
  assert.equal(scans, 2);
  gate.reopen();
  members.resume();
  await members.pause();
  assert.equal(scans, 3);
  await members.stop();
  refresh();
  assert.deepEqual([watches, scans, disposed], [1, 3, 1]);
  assert.equal(agents.length + channel.deliveries.length, 0);
});

test("CLI 切换等共享预热结束，期间继续接单，真实工作不被当成预热", async t => {
  const gate = new MaintenanceAdmissionGate();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const e = await fixture(t, undefined, { gate, warmup: () => pending });
  const dir = e.config.stateDir;
  let commits = 0;
  const server = new MaintenanceServer(dir, "boot", gate, async () => {}, async () => {}, async () => {
    assert.equal(gate.activeOperations, 0);
    assert.equal(gate.paused, true);
    commits++;
  });
  server.start();
  try {
    e.members.warmup();
    await assert.rejects(requestMaintenance(dir, "boot", "probe", "SWITCH_CLI"), /CLI_WARMUP/);
    const signal = AbortSignal.timeout(5000);
    await gate.run(async () => {
      await assert.rejects(requestCliSwitch(dir, "boot", "mixed", signal), /CLI_BUSY/);
    });
    const change = requestCliSwitch(dir, "boot", "change", signal);
    const ack = path.join(dir, ".runtime/maintenance-ack.json");
    for (let i = 0; i < 100 && JSON.parse(await readFile(ack, "utf8")).operationId !== "change"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(JSON.parse(await readFile(ack, "utf8")).blockers, ["warmup"]);
    assert.equal(gate.paused, false);
    assert.equal(commits, 0);
    release();
    await change;
    assert.equal(commits, 1);
    assert.equal(gate.paused, false);
  } finally { release(); await server.stop(); }
});

test("多人清单预热不阻塞启动，维护期间不启动，暂停和停机等待在途发现退出", async t => {
  const gate = new MaintenanceAdmissionGate();
  let release!: () => void;
  const pending = new Promise<void>(done => { release = done; });
  let calls = 0;
  const e = await fixture(t, undefined, { gate, async warmup() { calls++; await pending; } });
  assert.equal(calls, 0);
  gate.close();
  e.members.warmup();
  assert.equal(calls, 0);
  gate.reopen();
  e.members.resume();
  e.members.warmup();
  assert.equal(calls, 1);
  assert.equal(gate.activeOperations, 1);
  assert.equal(e.agents.length, 0);
  gate.close();
  let paused = false, stopped = false;
  const pause = e.members.pause().then(() => { paused = true; });
  const stop = e.members.stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.equal(paused, false);
  assert.equal(stopped, false);
  await Promise.all([pause, stop]);
  assert.equal(gate.activeOperations, 0);
  assert.equal(e.channel.deliveries.length, 0);
});

test("统一入口无项目运行，旧主人无特权，同一队列且关闭后不回退个人助手", async t => {
  const e = await fixture(t);
  await e.channel.publish(e.message(owner, "/edit 更改项目", true));
  assert.equal(e.channel.deliveries.length, 0);
  for (const command of ["/project SRM", "/edit 修改代码", "/approve A-123 123456", "/model other"]) {
    await e.send(owner, command);
  }
  assert.ok(!e.db.latestTask(owner));
  await e.send(owner, "查验附件");
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const first = e.db.latestTask(owner)!;
  assert.equal(first.projectAlias, assistantScope(e.config));
  assert.equal(first.mode, "analyze");
  e.scripts.push([answer("乙的结果")]);
  await e.send("b", "第二个问题");
  const second = e.db.latestTask("b")!;
  await e.finished(second.id);
  assert.equal(e.db.getTask(first.id)?.status, "RUNNING");
  assert.equal(e.agents.length, 2);
  e.agents[0]!.outputs.push(answer("原用户的结果"));
  await Promise.all([e.finished(first.id), e.finished(second.id)]);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(first.model, second.model);
  await e.send("b", "/resume " + first.sessionId);
  await e.send("b", "/artifacts " + first.id);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries.filter(d => d.target.identity.senderIdentityId === "b")), /原用户的结果/);
  e.config.members!.enabled = false;
  await e.restart();
  const count = e.channel.deliveries.length;
  await e.send(owner, "无权绕过总开关");
  assert.equal(e.channel.deliveries.length, count);
  assert.equal(e.db.latestTask(owner)?.id, first.id);
});

test("同会话计算读取预览之外的 CSV，纠正程序后生成已核对的工作簿，附件禁止跨人复用", async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  const rows = Array.from({ length: 3000 }, (_, n) => [n + 1, "记录" + (n + 1)].join(","));
  const data = Buffer.from(["编号,名称", ...rows].join("\n"));
  const trace: string[] = [];
  e.scripts.push([async (tools: FileCalls) => {
    try { await tools.compute({ program: "throw Error('不可外发')" }); }
    catch { trace.push("failed"); }
    const result = await tools.compute({ program:
      'const rows=files[0].sheets[0].rows;return {summary:String(rows.length-1),tables:[{name:"摘要",rows:[["尾行"],[rows.at(-1)[1]]]}]}' });
    trace.push(result.summary);
    const output = await tools.render({ result_id: result.result_id });
    await tools.register(output.ids);
  }, answer("已核对 3000 行。")]);
  await e.channel.publish(withMedia(e.channel, e.message(owner, "汇总并校验最后一行"), "订单.csv", data));
  await e.send(owner, "/input send");
  await waitFor(() => e.db.latestTask(owner)?.deliveryStatus === "DELIVERED", 25000);
  const task = e.db.latestTask(owner)!;
  const turns = e.agents[0]!.turnOptions;
  assert.equal(task.status, "SUCCEEDED", task.phase);
  assert.equal(turns.length, 1);
  assert.doesNotMatch(JSON.stringify(turns[0]!.inputs), /记录3000/u);
  assert.deepEqual(trace, ["failed", "3000"]);
  assert.equal(new Set(turns.map(t => t.conversationId)).size, 1);
  const delivery = e.channel.deliveries.find(d => d.kind === "reply-file");
  assert.ok(delivery?.kind === "reply-file");
  assert.equal(delivery.file.safeFilename, "计算结果.xlsx");
  assert.match(await readDelivery(e.config, delivery.file), /记录3000/u);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /不可外发|files\[0\]/u);
  const id = e.db.taskAttachments(task.id)[0]!.id;
  await e.send("b", "/attachments use " + id);
  await e.send(owner, "/attachments use " + id);
  assert.equal(e.db.selectedAttachments(task.sessionId)[0]?.id, id);
  await e.send(owner, "/new");
  await e.send(owner, "/attachments use " + id);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries.at(-1)), /下一项任务会使用/u);
});

test("私聊按本次附件汇总、预览、修正图表，只回传最后一批成品", { skip: !existsSync(python) }, async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  const chart = { type: "column", sheet: "汇总", label: "月份", value: "金额", title: "按月统计" };
  let summary = "";
  const previews: string[] = [];
  e.scripts.push([async (calls: FileCalls) => {
    const result = await calls.compute({ sources: [{ file: 0 }], uniqueBy: ["单号"], groupBy: ["月份"], sum: ["金额"] }, "aggregate_tables");
    summary = result.summary;
    const first = await calls.render({ result_id: result.result_id, chart, png: "旧图.png", workbook: "初稿.xlsx" });
    const last = await calls.render({ result_id: result.result_id, chart: { ...chart, type: "line" }, png: "趋势图.png", workbook: "月报.xlsx" });
    previews.push(first.images[0]!, last.images[0]!);
    await calls.register(last.ids);
  }, answer("已核对汇总和图表")]);
  const csv = "单号,月份,金额\n0001,01月,0.1\n0002,01月,0.2\n0002,01月,0.2\n0003,02月,5";
  await e.channel.publish(withMedia(e.channel, e.message(owner, "按单号去重统计趋势"), "订单.csv", Buffer.from(csv)));
  await e.send(owner, "/input send");
  await waitFor(() => e.db.latestTask(owner)?.deliveryStatus === "DELIVERED", 30_000);
  const task = e.db.latestTask(owner)!;
  assert.equal(task.status, "SUCCEEDED", task.phase);
  const turns = e.agents[0]!.turnOptions;
  assert.equal(turns.length, 1);
  assert.ok(turns.every(t => !t.networkAccess && !t.writableRoots.length && t.conversationId === turns[0]!.conversationId));
  assert.match(JSON.stringify(turns[0]!.inputs), /计算文件序号 0/u);
  assert.match(JSON.stringify(turns[0]!.inputs), /本次共 1 份/u);
  assert.match(summary, /去重移除 1 行.*金额=5\.3/u);
  assert.equal(previews.length, 2);
  const files = e.channel.deliveries.filter(d => d.kind === "reply-file");
  assert.deepEqual(files.map(d => d.file.safeFilename).sort(), ["月报.xlsx", "趋势图.png"].sort());
  const received = await files.find(d => d.file.safeFilename === "趋势图.png")!.file.readValidated();
  assert.equal(previews[1], "data:image/png;base64," + Buffer.from(received).toString("base64"));
  const data = await files.find(d => d.file.safeFilename === "月报.xlsx")!.file.readValidated();
  const [book] = JSON.parse(computeInput([{ name: "月报.xlsx", data: Buffer.from(data) }]));
  assert.equal(book.sheets[0].rows[1][0], "0001");
  assert.deepEqual(book.sheets[1].rows.slice(1), [["01月", 2, 0.3], ["02月", 1, 5]]);
  assert.equal(e.db.listArtifacts(task.id).length, 2);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries), /旧图|初稿|base64,|file-tools\.py/u);
});

test("私聊图片只允许当前任务引用，不能在其他用户或下一任务凭序号读取", { skip: !existsSync(python) }, async t => {
  const e = await fixture(t);
  e.config.inputBatch.enabled = true;
  let imageCount = 0;
  const request = async (calls: FileCalls) => {
    const result = await calls.render({ source: 0, crop: [0, 0, 80, 50], rotate: 90, filename: "截图.png" }, "render_image");
    imageCount += result.images.length;
    await calls.register(result.ids);
  };
  e.scripts.push([request, answer("已核对图片")]);
  await e.channel.publish(withMedia(e.channel, e.message("a", "请裁剪后旋转"), "示例.png", samplePng()));
  await e.send("a", "/input send");
  await waitFor(() => e.db.latestTask("a")?.deliveryStatus === "DELIVERED", 15_000);
  const file = e.channel.deliveries.find(d => d.kind === "reply-file");
  assert.ok(file?.kind === "reply-file");
  assert.deepEqual(readImageDimensions(Buffer.from(await file.file.readValidated())), { width: 50, height: 80 });
  assert.equal(imageCount, 1);
  for (const user of ["b", "a"]) {
    const prev = e.db.latestTask(user)?.id;
    e.scripts.push([request, answer("继续交付")]);
    await e.send(user, "用之前的序号取图");
    await e.send(user, "/input send");
    await waitFor(() => e.db.latestTask(user)?.id !== prev && e.db.latestTask(user)?.deliveryStatus === "DELIVERED", 15_000);
    const task = e.db.latestTask(user)!;
    assert.equal(task.status, "FAILED");
    assert.equal(e.db.listArtifacts(task.id).length, 0);
    assert.equal(e.agents.at(-1)!.run.tools.some(t => t.name === "render_image"), false);
  }
});

test("正文、文件和追问不按示例语句筛选，运行仍只读，文件类型仍需核验", async t => {
  const e = await fixture(t);
  const example = "UPDATE sample SET name = 'X' WHERE id=5;";
  e.scripts.push([answer(example, "SELECT 'update' AS action;")]);
  await e.send(owner, "解释示例并返回查询文件");
  const first = e.db.latestTask(owner)!;
  await e.finished(first.id);
  assert.equal(e.db.getTask(first.id)?.resultText, example);
  assert.equal(e.db.listArtifacts(first.id).length, 1);
  assert.deepEqual(e.agents[0]!.turnOptions[0]!.writableRoots, []);

  e.scripts.push([{ ...answer("结果"), artifacts: [{ filename: "Patch.java", content: "class Patch{}" }] }]);
  await e.send(owner, "申请不支持的文件类型");
  const unsupported = e.db.latestTask(owner)!;
  await e.finished(unsupported.id);
  assert.equal(e.db.getTask(unsupported.id)?.status, "FAILED");
  assert.deepEqual(e.db.listArtifacts(unsupported.id), []);

  const question = example + "\n是要解释这一句吗？";
  e.scripts.push([{ question }]);
  await e.send(owner, "解释一下例子");
  await waitFor(() => e.questionSent(owner));
  assert.ok(e.channel.channels.some(stream => stream.updates.some(update => update.content.includes(question))));
});

test("共享范围收窄后隔离旧线程、历史文件和补发，保留未发状态且新任务可用", async t => {
  const e = await fixture(t);
  e.config.wecom.proactiveSend = true;
  e.config.members.sharing.tools = { "mysql/mysql_query": "a".repeat(64) };
  await e.restart();
  const event = e.message(owner, "第一次核对");
  await e.channel.publish(event);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const task = e.db.latestTask(owner)!;
  Object.assign(event.reply!, { expiresAt: new Date(0).toISOString() });
  e.agents[0]!.outputs.push(answer("OLD_SCOPE", "SELECT 'OLD_SCOPE';"));
  await waitFor(() => e.db.pendingOutbox().length === 2);
  assert.ok(memberDeliveryAllowed(e.config, e.db, "bot", task.id, owner));
  e.config.members.sharing.tools = {};
  await e.restart();
  assert.equal(memberDeliveryAllowed(e.config, e.db, "bot", task.id, owner), false);
  const start = e.channel.deliveries.length;
  await e.flush();
  await e.send(owner, "/resume " + task.sessionId);
  await e.send(owner, "/artifacts " + task.id);
  await e.send(owner, "/result " + task.id);
  assert.doesNotMatch(JSON.stringify(e.channel.deliveries.slice(start)), /OLD_SCOPE|建议.sql/u);
  assert.deepEqual(e.db.pendingOutbox().map(row => row.attempts), [0, 0]);
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "PENDING");
  e.scripts.push([answer("新范围")]);
  await e.send(owner, "第二次核对");
  const next = e.db.latestTask(owner)!;
  await e.finished(next.id);
  assert.notEqual(next.sessionId, task.sessionId);
  assert.notEqual(next.projectAlias, task.projectAlias);
});

test("统一入口同时识别两种旧企微回执，不让重递的消息改变会话或续答", async t => {
  const e = await fixture(t);
  const replay = async (text: string) => {
    for (const keyOf of [deployedWeComEventKey, genericEventKey]) {
      const event = e.message(owner, text);
      const key = keyOf(event);
      assert.equal(e.db.claimInbound(key, owner, event.providerMessageId, "text"), true);
      e.db.setInboundStatus(key, "PROCESSED");
      const count = e.channel.deliveries.length;
      await e.channel.publish(event);
      assert.equal(e.channel.deliveries.length, count);
    }
  };
  await replay("旧版已处理的问题");
  await replay("/new");
  assert.equal(e.db.db.prepare("SELECT count(*) n FROM sessions").get()?.n, 0);
  assert.equal(e.agents.length, 0);
  e.scripts.push([{ question: "哪个环境？" }], [answer("完成")]);
  const question = e.message(owner, "核对当前问题");
  await e.channel.publish(question);
  await waitFor(() => e.questionSent(owner));
  const task = e.db.latestTask(owner)!;
  await replay("旧回复");
  await replay("/cancel");
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  const fresh = e.message(owner, "新回复");
  await e.channel.publish(fresh);
  await e.finished(task.id);
  assert.deepEqual(e.agents.map(a => a.turnOptions.length), [1, 1]);
  assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  await e.restart();
  const count = e.channel.deliveries.length;
  for (const event of [question, fresh]) {
    await e.channel.publish(event);
    await e.channel.publish({ ...e.message("other", "/new"), providerMessageId: event.providerMessageId });
    assert.equal(e.db.db.prepare("SELECT count(*) n FROM inbound_messages WHERE message_id=?")
      .get(event.providerMessageId)?.n, 1);
    assert.equal(e.db.inboundSender(deployedWeComEventKey(event)), owner);
    assert.equal(e.db.inboundSender(genericEventKey(event)), owner);
  }
  assert.equal(e.channel.deliveries.length, count);
  assert.equal(e.db.db.prepare("SELECT count(*) n FROM sessions").get()?.n, 1);
  assert.equal(e.db.db.prepare("SELECT count(*) n FROM tasks").get()?.n, 1);
  assert.equal(e.db.db.prepare("SELECT count(*) n FROM input_batch_items").get()?.n, 1);
});

test("提及联网的引用、语音和文件沿用普通私聊输入与已选技能", async t => {
  const e = await fixture(t);
  e.availableSkills.push({ name: "project", path: path.join(e.project, ".agents/skills/project/SKILL.md"),
    description: "示例", enabled: true, pluginId: null });
  await e.send("a", "/use-skill project");
  const text = "联网查一下公开说明，结合现有资料做对比";
  const quoted = e.message("a", text);
  for (const event of [
    { ...quoted, parts: [...quoted.parts, { kind: "quote" as const, ordinal: 1, text: "合成引用" }] },
    { ...e.message("a", text), parts: [{ kind: "text" as const, text: text + "。", source: "voice-transcript" as const, ordinal: 0 }] },
    withMedia(e.channel, e.message("a", text + "，附上资料"), "示例.txt", Buffer.from("合成资料")),
  ]) {
    e.scripts.push([answer("核对完成")]);
    const previous = e.db.latestTask("a")?.id;
    await e.channel.publish(event);
    await waitFor(() => !!e.db.latestTask("a") && e.db.latestTask("a")?.id !== previous);
    const task = e.db.latestTask("a")!;
    await e.finished(task.id);
    assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
    assert.deepEqual(e.agents.at(-1)!.run.skills.map(skill => skill.name), ["project"]);
    assert.match(JSON.stringify(e.agents.at(-1)!.turnOptions[0]!.inputs), /联网查一下公开说明/);
  }
  assert.match(JSON.stringify(e.agents[0]!.turnOptions[0]!.inputs), /合成引用/);
  assert.match(JSON.stringify(e.agents[2]!.turnOptions[0]!.inputs), /合成资料/);
  assert.equal(new Set(e.agents.map(agent => agent.turnOptions[0]!.conversationId)).size, 1);
});

async function chat(t: TestContext) {
  const e = await fixture(t);
  const submit = async (user: string, text: string) => {
    const event = e.message(user, text);
    await e.channel.publish({ ...event, reply: { ...event.reply!, actions: ["text", "file", "stream", "card"] } });
    return e.db.latestTask(user)!;
  };
  const active = async (index = 0) => {
    await waitFor(() => !!e.agents[index]?.turnOptions.length);
    const agent = e.agents[index]!;
    const ids = { conversationId: agent.turnOptions[0]!.conversationId, turnId: "turn-1" };
    const complete = (output: unknown) => {
      agent.outputs.push(output);
      agent.emit({ ...ids, type: "turnCompleted", status: "completed", error: null });
    };
    return { agent, ids, complete };
  };
  return { e, submit, active };
}

for (const limit of [1, 2, 3, 8]) test("多人并发上限、按顺序补位与排队容量独立 " + limit, async t => {
  const { e, submit, active } = await chat(t);
  if (limit !== 3) e.config.limits.maxConcurrentUsers = limit;
  e.config.limits.maxQueuedTasks = 2;
  const users = Array.from({ length: limit }, (_, i) => "user-" + i);
  const tasks = await Promise.all(users.map(user => submit(user, user + " 的问题")));
  const running = await Promise.all(users.map((_, i) => active(i)));
  assert.equal(new Set(running.map(job => job.ids.conversationId)).size, limit);
  assert.equal(new Set(running.map(job => job.agent.run.signal)).size, limit);
  const next = await submit("next", "排队第一位");
  const last = await submit("last", "排队第二位");
  await e.send("extra", "已排满");
  assert.equal(e.db.latestTask("extra"), null);
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /队列已满/u);
  assert.equal(e.db.activeTasks().length, limit);
  assert.equal(e.db.queuedCount("member"), 2);
  assert.equal(e.agents.length, limit);
  running.at(-1)!.complete(answer("先完成这一位"));
  const promoted = await active(limit);
  assert.equal(promoted.agent.run.sessionId, next.sessionId);
  assert.equal(e.db.getTask(last.id)?.status, "QUEUED");
  assert.equal(e.db.activeTasks().length, limit);
  promoted.complete(answer("第一位完成"));
  const tail = await active(limit + 1);
  assert.equal(tail.agent.run.sessionId, last.sessionId);
  assert.equal(e.db.activeTasks().length, limit);
  assert.equal(e.db.queuedCount("member"), 0);
  tail.complete(answer("第二位完成"));
  for (const job of running.slice(0, -1)) job.complete(answer("完成"));
  await Promise.all([...tasks, next, last].map(task => e.finished(task.id)));
  assert.equal(e.db.activeTasks().length, 0);
  assert.equal(e.agents.length, limit + 2);
});

test("多人并发时跨会话也按本人排队，队首同人的后续问题不挡住其他人", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 2;
  e.config.limits.maxQueuedTasks = 1;
  const first = await submit("a", "第一问");
  const a = await active();
  await e.send("a", "/new");
  const second = await submit("a", "新会话的第二问");
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(e.db.getTask(second.id)?.status, "QUEUED");
  const other = await submit("b", "独立问题");
  const b = await active(1);
  assert.equal(b.agent.run.sessionId, other.sessionId);
  assert.equal(e.db.queuedCount("member"), 1);
  await e.send("b", "/cancel " + first.id);
  assert.equal(a.agent.run.signal.aborted, false);
  a.complete(answer("第一问已完成"));
  const next = await active(2);
  assert.equal(next.agent.run.sessionId, second.sessionId);
  assert.notEqual(next.ids.conversationId, a.ids.conversationId);
  assert.equal(e.db.getTask(other.id)?.status, "RUNNING");
  next.complete(answer("第二问已完成"));
  b.complete(answer("乙已完成"));
  await Promise.all([first, second, other].map(task => e.finished(task.id)));
  assert.deepEqual(e.channel.channels.map(c => c.updates.at(-1)?.content), ["第一问已完成", "第二问已完成", "乙已完成"]);
});

test("多人并发中一人追问让位，满员时的补充仍沿用原记录、原线程和最新回复位置", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 2;
  const first = await submit("a", "按月统计");
  const a = await active();
  const other = await submit("b", "乙的问题");
  const b = await active(1);
  const third = await submit("c", "丙的问题");
  a.complete({ question: "统计哪一年？" });
  await waitFor(() => e.questionSent("a"));
  const c = await active(2);
  assert.equal(c.agent.run.sessionId, third.sessionId);
  const more = e.message("a", "2026 年");
  await e.channel.publish(more);
  await e.channel.publish(more);
  assert.equal(e.db.getTask(first.id)?.status, "QUEUED");
  assert.equal(e.db.getTask(first.id)?.inputRevision, 1);
  assert.equal(e.db.listTasks("a").length, 1);
  await waitFor(() => e.channel.channels.at(-1)?.updates.at(-1)?.content === "已收到补充，正在排队。");
  await e.send("c", "/cancel");
  const resumed = await active(3);
  assert.equal(resumed.ids.conversationId, a.ids.conversationId);
  await waitFor(() => e.channel.channels.at(-1)?.updates.at(-1)?.content === "正在处理你的问题。");
  assert.equal(e.db.getTask(other.id)?.status, "RUNNING");
  assert.equal(c.agent.interrupted, true);
  assert.equal(b.agent.interrupted, false);
  resumed.complete(answer("月汇总已完成"));
  b.complete(answer("乙的结果"));
  await Promise.all([first, other, third].map(task => e.finished(task.id)));
  assert.equal(e.db.getTask(third.id)?.status, "CANCELLED");
  assert.equal(e.channel.envelopes.at(-1)?.messageId, more.providerMessageId);
  assert.equal(e.channel.channels.at(-1)?.updates.at(-1)?.content, "月汇总已完成");
  assert.equal(e.channel.channels[1]?.updates.at(-1)?.content, "乙的结果");
});

test("并发队列跳过正在补件的成员，其他成员先开始，附件仍归原对话", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 1;
  const head = await submit("a", "第一问");
  const a = await active();
  const waiting = await submit("b", "阅读资料");
  const tail = await submit("c", "独立问题");
  const fetch = e.channel.fetchMedia.bind(e.channel);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = t.mock.method(e.channel, "fetchMedia", async (...args: Parameters<typeof fetch>) => {
    await held;
    return fetch(...args);
  });
  try {
    await e.channel.publish(withMedia(e.channel, e.message("b", "附上资料"), "示例.txt", Buffer.from("只属于乙")));
    await waitFor(() => pending.mock.callCount() === 1);
    a.complete(answer("甲完成"));
    const c = await active(1);
    assert.equal(c.agent.run.sessionId, tail.sessionId);
    assert.equal(e.db.getTask(waiting.id)?.status, "QUEUED");
    assert.doesNotMatch(JSON.stringify(c.agent.turnOptions), /只属于乙/u);
    release();
    await waitFor(() => e.db.getTask(waiting.id)?.inputRevision === 1);
    c.complete(answer("丙完成"));
    const b = await active(2);
    assert.equal(b.agent.run.sessionId, waiting.sessionId);
    assert.match(JSON.stringify(b.agent.turnOptions), /只属于乙/u);
    b.complete(answer("乙完成"));
    await Promise.all([head, waiting, tail].map(task => e.finished(task.id)));
  } finally { release(); }
});

test("多人并发维护时等待所有客户端结束，恢复后才继续排队的问题", async t => {
  const gate = new MaintenanceAdmissionGate();
  const e = await fixture(t, undefined, { gate, async warmup() {} });
  e.config.limits.maxConcurrentUsers = 2;
  await Promise.all([e.send("a", "甲"), e.send("b", "乙")]);
  await waitFor(() => e.agents.length === 2 && e.agents.every(agent => !!agent.turnOptions.length));
  await e.send("c", "丙");
  const queued = e.db.latestTask("c")!;
  gate.close();
  try {
    await e.members.pause();
    assert.equal(gate.activeOperations, 2);
    e.agents[0]!.outputs.push(answer("第一条完成"));
    await waitFor(() => gate.activeOperations === 1);
    assert.equal(e.db.getTask(queued.id)?.status, "QUEUED");
    e.agents[1]!.outputs.push(answer("第二条完成"));
    await gate.drain();
    assert.equal(e.agents.length, 2);
    assert.equal(e.db.activeTasks().length, 0);
    e.scripts.push([answer("丙的结果")]);
  } finally {
    gate.reopen();
    e.members.resume();
  }
  await e.finished(queued.id);
  assert.equal(e.db.getTask(queued.id)?.resultText, "丙的结果");
});

test("并发恢复时不重放中断的两轮，按上限接续队列且已取消的请求不执行", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 2;
  e.config.wecom.proactiveSend = true;
  const first = await submit("a", "甲");
  const second = await submit("b", "乙");
  await Promise.all([active(), active(1)]);
  const queued = await submit("c", "丙");
  const cancelled = await submit("d", "丁");
  const last = await submit("e", "戊");
  await e.send("d", "/cancel");
  await e.restart(true);
  const [c, lastJob] = await Promise.all([active(2), active(3)]);
  assert.deepEqual([first, second, queued, cancelled, last].map(task => e.db.getTask(task.id)?.status),
    ["FAILED", "FAILED", "RUNNING", "CANCELLED", "RUNNING"]);
  assert.deepEqual(e.agents.map(agent => agent.run.sessionId), [first, second, queued, last].map(task => task.sessionId));
  assert.deepEqual(e.agents.slice(0, 2).map(agent => agent.interrupted), [true, true]);
  c.complete(answer("丙的回复"));
  lastJob.complete(answer("戊的回复"));
  await waitFor(() => [queued, last].every(task => e.db.getTask(task.id)?.deliveryStatus === "PENDING"));
  await e.flush();
  await Promise.all([e.finished(queued.id), e.finished(last.id)]);
  assert.equal(e.agents.length, 4);
  assert.equal(e.db.queuedCount("member"), 0);
});

test("调整人数后普通会话和等待补充的原线程均保留，各自继续", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 1;
  const first = await submit("a", "第一回合");
  const a = await active();
  a.complete(answer("已完成"));
  await e.finished(first.id);
  const second = await submit("b", "帮我统计");
  const b = await active(1);
  b.complete({ question: "哪一年？" });
  await waitFor(() => e.questionSent("b"));
  e.config.limits.maxConcurrentUsers = 2;
  e.config.revision++;
  await e.restart();
  const continued = await submit("a", "接着聊");
  await e.send("b", "今年");
  const [next, resume] = await Promise.all([active(2), active(3)]);
  assert.equal(continued.sessionId, first.sessionId);
  assert.equal(e.db.latestTask("b")?.id, second.id);
  assert.equal(next.ids.conversationId, a.ids.conversationId);
  assert.equal(resume.ids.conversationId, b.ids.conversationId);
  next.complete(answer("好的"));
  resume.complete(answer("已统计"));
  await Promise.all([e.finished(continued.id), e.finished(second.id)]);
});

test("短答只有一条完整正文，无受理通知、卡片、命令尾注或多发文件", async t => {
  const { e, submit } = await chat(t);
  e.scripts.push([answer("明早九点开会。")]);
  const task = await submit("a", "帮我改成一句话");
  await e.finished(task.id);
  assert.deepEqual(e.channel.channels[0]?.updates, [{ finish: true, content: "明早九点开会。" }]);
  assert.deepEqual(e.channel.channels[0]?.cards, []);
  assert.deepEqual(e.channel.deliveries, []);
  assert.equal(e.db.hasAckedSend(task.id + ":final"), true);
});

test("同一回复显示持续增长的正文，忽略计划、旧轮次、思考、工具参数与原始 JSON", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "写一段说明");
  const { agent, ids, complete } = await active();
  const updates = e.channel.channels[0]!.updates;
  agent.emit({ ...ids, type: "planUpdated", explanation: "隐藏", plan: [{ step: "隐藏", status: "completed" }] });
  agent.emit({ ...ids, type: "itemStarted", item: { id: "reason", type: "reasoning", summary: ["隐藏"] } });
  const delta = (delta: string, itemId = "final", turnId = "turn-1") =>
    agent.emit({ ...ids, type: "messageDelta", itemId, turnId, delta });
  const invalid = '{"status":"completed","paragraphs":["隐藏"]}';
  delta(invalid, "reason");
  agent.emit({ ...ids, type: "itemStarted", item: { id: "final", type: "agentMessage", phase: "final_answer", text: "" } });
  delta(invalid, "final", "wrong");
  delta("**第一段。**\n\n第");
  await waitFor(() => updates.some(u => u.content === "**第一段。**"));
  delta("二段。\n\n第三");
  await waitFor(() => updates.some(u => u.content === "**第一段。**\n\n第二段。"));
  delta("段。");
  complete(answer("**第一段。**\n\n第二段。\n\n第三段。"));
  await e.finished(task.id);
  assert.equal(updates.filter(u => u.finish).length, 1);
  assert.equal(updates.at(-1)?.content, "**第一段。**\n\n第二段。\n\n第三段。");
  assert.doesNotMatch(JSON.stringify(updates), /隐藏|paragraphs|program/u);
  assert.equal(e.channel.cards.length + e.channel.deliveries.length, 0);
});

test("正文回读变化时显式更正，告知用户以最终核对为准", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "写作");
  const { agent, ids, complete } = await active();
  agent.emit({ ...ids, type: "itemStarted", item: { id: "final", type: "agentMessage", phase: "final_answer", text: "" } });
  agent.emit({ ...ids, type: "messageDelta", itemId: "final", delta: '初步答复。'});
  await waitFor(() => e.channel.channels[0]?.updates[0]?.content === "初步答复。");
  complete(answer("已重新核对。"));
  await e.finished(task.id);
  assert.match(e.channel.channels[0]!.updates.at(-1)!.content, /更正.*\n\n已重新核对/u);
  assert.ok(e.db.taskAuditDetail(task.id, "member.reply.corrected"));
});

test("连续发送，最新有效输入承接合并结果，状态请求和重复回调不抢位置", async t => {
  const { e } = await chat(t);
  e.config.inputBatch.enabled = true;
  e.scripts.push([answer("结果")]);
  await e.send("a", "算一下");
  const event = e.message("a", "第二句");
  await e.channel.publish(event);
  await e.channel.publish(event);
  await e.send("a", "/status");
  await e.send("a", "/input send");
  await waitFor(() => !!e.db.latestTask("a")?.id);
  const task = e.db.latestTask("a")!;
  await e.finished(task.id);
  assert.equal(task.prompt, "算一下\n\n第二句");
  assert.equal(e.channel.envelopes[0]?.messageId, event.providerMessageId);
  assert.equal(e.agents.length, 1);
  assert.equal(e.channel.channels.length, 1);
});

test("排队时补充合并到原任务，保持顺序和最新回复位置", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 1;
  const head = await submit("a", "先处理");
  const { complete } = await active();
  e.scripts.push([answer("补充已采用")], [answer("第三项")]);
  const queued = await submit("b", "准备说明");
  const last = await submit("c", "别的问题");
  const update = e.message("b", "再加一段使用示例");
  await e.channel.publish(update);
  assert.equal(e.db.latestTask("b")?.id, queued.id);
  assert.equal(e.db.getTask(queued.id)?.inputRevision, 1);
  assert.equal(e.agents.length, 1);
  complete(answer("第一项"));
  await Promise.all([head, queued, last].map(task => e.finished(task.id)));
  assert.match(JSON.stringify(e.agents[1]?.turnOptions[0]?.inputs), /准备说明.*再加一段/u);
  const i = e.channel.envelopes.findIndex(item => item.messageId === update.providerMessageId);
  assert.equal(e.channel.channels[i]!.updates.at(-1)?.content, "补充已采用");
  assert.equal(e.db.getTask(last.id)?.resultText, "第三项");
});
for (const receipt of ["applied", "unavailable", "uncertain"] as const) {
  test("执行中补充沿用任务并跟随新回调，轮次追加 " + receipt, async t => {
    const { e, submit, active } = await chat(t);
    const task = await submit("a", "帮我写一段介绍");
    const { agent, ids, complete } = await active();
    await waitFor(() => !!e.channel.channels[0]?.updates.length);
    const steers: string[] = [];
    Object.assign(agent, { async steerTurn(thread: string, turn: string, key: string, text: string) {
      assert.equal(thread, ids.conversationId);
      assert.equal(turn, ids.turnId);
      assert.equal(key.length, 32);
      steers.push(text);
      return receipt;
    } });
    e.scripts.push([answer("新内容")]);
    const supplement = e.message("a", "再加一句结尾");
    await e.channel.publish(supplement);
    await e.channel.publish(supplement);
    assert.equal(e.db.latestTask("a")!.id, task.id);
    assert.deepEqual(steers, ["再加一句结尾"]);
    if (receipt === "applied") complete(answer("新内容"));
    else complete(answer("过期内容"));
    if (receipt === "uncertain") {
      await waitFor(() => e.db.getTask(task.id)?.status === "NEEDS_RECONCILIATION");
      assert.equal(e.db.getTask(task.id)?.resultText, null);
      assert.equal(e.agents.length, 1);
    } else {
      await e.finished(task.id);
      assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
      assert.equal(e.agents.length, receipt === "applied" ? 1 : 2);
      assert.equal(e.channel.channels[1]?.updates.at(-1)?.content, "新内容");
      if (receipt === "unavailable") {
        assert.match(JSON.stringify(e.agents[1]!.turnOptions[0]!.inputs), /再加一句结尾/u);
        assert.ok(!agent.started);
      }
    }
    assert.equal(e.channel.envelopes[1]?.messageId, supplement.providerMessageId);
    assert.equal(e.channel.channels[0]?.updates.filter(u => u.finish).length, 1);
    assert.doesNotMatch(JSON.stringify(e.channel.channels.map(c => c.updates)), /过期内容/u);
  });
}

test("执行中提到其他来源仍追加到当前 Codex 轮次，工具使用由模型决定", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "帮我分析问题");
  const { agent, complete } = await active();
  const inputs: string[] = [];
  Object.assign(agent, { async steerTurn(_thread: string, _turn: string, _key: string, text: string) {
    inputs.push(text);
    return "applied";
  } });
  await e.send("a", "再看看日志和脚本");
  assert.deepEqual(inputs, ["再看看日志和脚本"]);
  complete(answer("已综合核对"));
  await e.finished(task.id);
  assert.equal(e.db.latestTask("a")?.id, task.id);
  assert.equal(e.db.latestTask("a")?.inputRevision, 1);
  assert.equal(e.agents.length, 1);
  assert.equal(e.channel.channels[1]?.updates.at(-1)?.content, "已综合核对");
});

test("补充排版要求或大段背景沿用正在分析的轮次，遵守原有输入总上限", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "帮忙分析原因");
  const { agent, complete } = await active();
  const received: string[] = [];
  Object.assign(agent, { async steerTurn(_thread: string, _turn: string, _key: string, text: string) {
    received.push(text);
    return "applied";
  } });
  const extra = ["仅用中文说明，不用太长", "补充现场背景，" + "缺少一行。".repeat(305)];
  for (const text of extra) await e.send("a", text);
  assert.deepEqual(received, extra);
  complete(answer("已核对"));
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 2);
  assert.equal(e.agents.length, 1);
});

test("普通补充由 Codex 解释，改查目标、限定来源或调整回复要求都不重开任务", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "核对订单 TEST");
  const { agent, complete } = await active();
  const received: string[] = [];
  Object.assign(agent, { async steerTurn(_thread: string, _turn: string, _key: string, text: string) {
    received.push(text);
    return "applied";
  } });
  const changes = ["$HOME 是什么？", "换成 DEV，不用查日志了", "补充，不使用任何工具。", "只用已有资料回答，不发文件。"];
  for (const text of changes) await e.send("a", text);
  assert.deepEqual(received, changes);
  complete(answer("已按补充条件核对"));
  await e.finished(task.id);
  assert.equal(e.agents.length, 1);
  assert.equal(e.db.getTask(task.id)?.inputRevision, changes.length);
  assert.equal(e.db.getTask(task.id)?.resultText, "已按补充条件核对");
  assert.deepEqual(e.db.listArtifacts(task.id), []);
});

test("普通私聊只将原话送进回合，同一共享清单不接收提问文本，不按措辞过滤工具", async t => {
  const { e, submit } = await chat(t);
  const questions = ["这张单据打不开，帮我查一下原因。", "这张单据打不开，页面显示“禁止查询”，帮我查一下原因。",
    "这张单据打不开，帮我查一下原因，别查错了。", "本轮只用附件", "本轮只用这份附件", "只用文字回复", "不使用任何工具"];
  for (const prompt of questions) {
    e.scripts.push([answer("收到")]);
    await e.finished((await submit("a", prompt)).id);
    const agent = e.agents.at(-1)!;
    assert.equal("text" in agent.run, false);
    assert.deepEqual(agent.run.tools.map(t => t.name), ["compute", "render_files", "register_files"]);
    assert.deepEqual(agent.turnOptions[0]!.inputs, [{ kind: "text", text: prompt }]);
  }
  assert.equal(new Set(e.agents.map(a => a.turnOptions[0]!.conversationId)).size, 1);
});

test("显式仅附件在本次对话中隔离共享能力。附件可后补，下一问恢复普通清单", async t => {
  const { e, submit } = await chat(t);
  e.availableSkills.push({ name: "project", path: path.join(e.project, ".agents/skills/project/SKILL.md"),
    description: "示例", enabled: true, pluginId: null });
  await e.send("a", "/use-skill project");
  e.scripts.push([answer("普通问题已核对")], [{ question: "汇总金额还是数量？" }], [answer("已汇总金额")], [answer("新的普通问题")]);
  await e.finished((await submit("a", "上一问")).id);
  const task = await submit("a", "/attachments only 请汇总这个文件，文中可能提到联网查资料");
  await waitFor(() => e.questionSent("a"));
  assert.equal(e.agents.length, 1);
  await e.channel.publish(withMedia(e.channel, e.message("a", "文件在这里"), "示例.txt", Buffer.from("合成金额 5 元")));
  await waitFor(() => e.questionSent("a") && e.agents.length === 2);
  await e.send("a", "金额");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)!.inputRevision, 2);
  assert.equal(e.db.getTask(task.id)!.status, "SUCCEEDED");
  for (const a of e.agents.slice(1)) {
    assert.equal(a.run.attachmentsOnly, true);
    assert.deepEqual(a.run.skills, []);
    assert.equal(a.resumes.length, 0);
    assert.match(JSON.stringify(a.turnOptions[0]!.inputs), /请汇总这个文件.*合成金额/);
    assert.doesNotMatch(JSON.stringify(a.turnOptions[0]!.inputs), /attachments only|上一问/);
  }
  await e.finished((await submit("a", "新问题")).id);
  assert.equal(e.agents.at(-1)!.run.attachmentsOnly, false);
  assert.deepEqual(e.agents.at(-1)!.run.skills.map(s => s.name), ["project"]);
});

test("等待期间可聊别的，恢复原任务时隔离另一话题", async t => {
  const { e, submit } = await chat(t);
  e.scripts.push([{ question: "哪个单号？" }],
    [answer("weekly report")], [answer("查到单号")]);
  const first = await submit("a", "查采购订单");
  await waitFor(() => e.questionSent("a"));
  const topic = await submit("a", "另外问一句，周报用英语怎么说");
  await e.finished(topic.id);
  assert.notEqual(first.id, topic.id);
  assert.equal(e.db.getTask(first.id)?.status, "WAITING_INPUT");
  assert.equal(e.db.getTask(topic.id)?.resultText, "weekly report");
  await e.send("a", "继续查订单 PO-123");
  await e.finished(first.id);
  assert.equal(e.db.getTask(first.id)?.resultText, "查到单号");
  assert.doesNotMatch(JSON.stringify(e.agents[2]!.turnOptions), /周报|weekly report/);
  assert.match(e.observations[2]!, /查采购订单[\s\S]*继续查订单 PO-123/);
  assert.notEqual(e.db.getTask(first.id)?.codexThreadId, e.db.getTask(topic.id)?.codexThreadId);
});

test("普通补充不按翻译或问句关键词拆开，Codex 在同一对话理解原话", async t => {
  const { e, submit } = await chat(t);
  e.scripts.push([{ question: "希望怎么处理这句话？" }], [answer("weekly report")]);
  const initial = await submit("a", "帮我处理“周报”");
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "翻译成英文怎么说？");
  await e.finished(initial.id);
  assert.equal(e.db.latestTask("a")?.id, initial.id);
  assert.equal(e.db.getTask(initial.id)?.inputRevision, 1);
  assert.equal(e.db.getTask(initial.id)?.resultText, "weekly report");
  assert.equal(e.agents[0]!.turnOptions[0]!.conversationId, e.agents[1]!.turnOptions[0]!.conversationId);
  assert.match(JSON.stringify(e.agents[1]!.turnOptions[0]!.inputs), /翻译成英文怎么说？/);
});

test("两件事都在等补充时不猜测，清单序号只在当次对话生效", async t => {
  const { e, submit } = await chat(t);
  const ask = (text: string) => ({ question: text });
  e.scripts.push([ask("哪张订单？")], [ask("哪一份合同？")], [answer("已继续")]);
  const order = await submit("a", "查订单");
  await waitFor(() => e.questionSent("a"));
  const contract = await submit("a", "/run 查合同");
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "继续核对订单 123");
  const item = e.channel.deliveries.at(-1)!;
  assert.ok(item.kind === "reply-text" && item.markdown.includes("查订单") && item.markdown.includes("查合同"));
  assert.equal(e.agents.length, 2);
  await e.send("a", item.markdown.includes("1. 查订单") ? "1" : "2");
  await e.finished(order.id);
  assert.equal(e.db.getTask(contract.id)?.status, "WAITING_INPUT");
  assert.match(JSON.stringify(e.agents.at(-1)?.turnOptions[0]?.inputs), /继续核对订单 123/);
  await e.send("a", "/cancel");
  assert.equal(e.db.getTask(contract.id)?.status, "CANCELLED");
});

test("正文格式保留，附件按原名、原字节投递，不展开同批其他文件", async t => {
  const { e, submit } = await chat(t);
  const markdown = ["## 结果", "", "| 字段 | 说明 |", "| --- | --- |", "| 状态 | 已发布 |", "", "```sql", "SELECT v FROM example;", "```"].join("\n");
  e.scripts.push([{ ...answer(markdown), artifacts: [{ filename: "发布说明.md", content: markdown }, { filename: "摘要.txt", content: "合成摘要" }] }]);
  const task = await submit("a", "分析发布流程并提供 Markdown 文件");
  await e.finished(task.id);
  const output = e.channel.channels[0]!.updates.at(-1)!;
  assert.ok(output.content.includes(markdown) && output.finish);
  await e.send("a", "补发 发布说明.md");
  const files = e.channel.deliveries.filter(d => d.kind === "reply-file");
  assert.deepEqual(files.map(d => d.file.safeFilename), ["发布说明.md", "摘要.txt", "发布说明.md"]);
  assert.equal(await readDelivery(e.config, files[0]!.file), markdown);
  assert.deepEqual(await files[2]!.file.readValidated(), await files[0]!.file.readValidated());
  await e.send("a", "补发全部文件");
  const batch = e.channel.deliveries.filter(d => d.kind === "reply-file").slice(3);
  assert.deepEqual(batch.map(d => d.file.artifactId), files.slice(0, 2).map(d => d.file.artifactId));
  assert.equal(e.agents.length, 1);
});

for (const failed of ["writeReviewed", "writeResult"] as const) {
  test("本地保存失败保留本轮正文，交付只含已核验文件 " + failed, async t => {
    const { e, submit } = await chat(t);
    const body = "最终核对结论。" + (failed === "writeResult" ? "\n\n" + "数据明细".repeat(2200) : "");
    const write = t.mock.method(ArtifactService.prototype, failed, async () => { throw new Error("PRIVATE path"); });
    e.scripts.push([answer(body, "SELECT 1;")]);
    const task = await submit("a", "生成说明和文件");
    await waitFor(() => e.db.getTask(task.id)?.deliveryStatus !== "NOT_STARTED");
    assert.equal(write.mock.callCount(), 1);
    const saved = e.db.getTask(task.id)!;
    assert.equal(saved.status, "SUCCEEDED");
    assert.ok(saved.resultText?.includes(body));
    assert.equal(saved.deliveryStatus, "FAILED");
    const replies = e.channel.channels[0]!.updates.filter(u => u.finish);
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.content, /最终核对结论/);
    assert.match(replies[0]!.content, /未能保存|保存失败/);
    assert.doesNotMatch(replies[0]!.content, /完整正文见|PRIVATE|没能拿到|本次不生成文件/);
    if (failed === "writeResult") assert.match(replies[0]!.content, /文件单独发送/);
    assert.ok(Buffer.byteLength(replies[0]!.content) <= 20_480);
    assert.deepEqual(e.channel.deliveries.filter(d => d.kind === "reply-file").map(d => d.file.safeFilename),
      failed === "writeResult" ? ["建议.sql"] : []);
    assert.equal(e.db.hasAckedSend(task.id + ":final"), true);
    await e.restart();
    assert.equal(e.db.getTask(task.id)?.deliveryStatus, "FAILED");
    await e.send("a", "/status");
    const status = e.channel.deliveries.at(-1);
    assert.ok(status?.kind === "reply-text");
    assert.match(status.markdown, /正文已发送，文件未全部送达/);
    assert.doesNotMatch(status.markdown, /补发 文件名|未发出/);
    await e.send("a", "查看结果");
    const collected = e.channel.deliveries.at(-1);
    assert.ok(collected?.kind === "reply-text");
    assert.match(collected.markdown, /最终核对结论/);
    assert.doesNotMatch(collected.markdown, /完整正文见|本次不生成文件|文件单独发送/);
    assert.equal(e.db.getTask(task.id)?.deliveryStatus, "FAILED");
    assert.equal(write.mock.callCount(), 1);
    assert.equal(e.agents.length, 1);
  });
}

test("正文按 UTF-8 字节控制，超长时完整交付 result.md，按需只重发原件", async t => {
  const { e, submit } = await chat(t);
  const markdown = "## 核对结论\n\n金额正确。\n\n" + "明细文字🙂".repeat(2000) + "\n\n```sql\nSELECT 1;\n```";
  e.scripts.push([answer(markdown)]);
  const task = await submit("a", "写出详细说明");
  await e.finished(task.id);
  const last = e.channel.channels[0]!.updates.at(-1)!.content;
  assert.match(last, /金额正确。.*result\.md/su);
  assert.ok(Buffer.byteLength(last) <= 20_480);
  await e.send("a", "补发 result.md");
  await e.send("a", "查看结果");
  const sent = e.channel.deliveries.filter(d => d.kind === "reply-file");
  assert.equal(sent.length, 3);
  for (const d of sent) {
    assert.equal(d.file.safeFilename, "result.md");
    assert.equal((await d.file.readValidated()).toString(), markdown);
  }
});
// Both suites below render and read back real Office files before a simulated
// transfer starts. This wait is independent of the SDK's per-stage ACK timer.
const pairPreparationMs = 25_000;
const pair = { ...answer("已生成两份文件"), artifacts: [
  { filename: "明细.xlsx", content: '[["单号"],["000000000000000001"]]' },
  { filename: "说明.docx", content: "一笔订单。" },
] };

for (const fail of ["once", "always", "rejected", "unknown"] as const) {
  test("逐份交付、独立结算、上传重试和指定领取 " + fail, async t => {
    const { e, submit } = await chat(t);
    const send = e.channel.send.bind(e.channel);
    const originals: Uint8Array[] = [];
    e.channel.send = async d => {
      if (d.kind === "reply-file" && d.file.safeFilename === "明细.xlsx") {
        originals.push(await d.file.readValidated());
        if (originals.length === 1 || fail === "always" && originals.length === 2) {
          d.file.onTransfer?.({ stage: "init", outcome: "started", elapsedMs: 0, waitMs: 30_000 });
          if (fail === "unknown") {
            d.file.onTransfer?.({ stage: "message", outcome: "started", elapsedMs: 0, waitMs: 30_000 });
            e.channel.nextReceipt = { outcome: "UNCERTAIN", reasonCode: "unknown" };
          } else if (fail === "rejected") e.channel.nextReceipt = { outcome: "REJECTED", reasonCode: "provider-rejected" };
          else e.channel.nextReceipt = { outcome: "NOT_SENT", reasonCode: "upload-chunk-timeout" };
        }
      }
      return send(d);
    };
    e.scripts.push([pair]);
    const task = await submit("a", "写清单和说明");
    const sent = () => e.channel.deliveries.filter(d => d.kind === "reply-file").map(d => d.file.safeFilename);
    await waitFor(() => e.db.getTask(task.id)?.deliveryStatus !== "NOT_STARTED", pairPreparationMs);
    if (fail === "unknown") {
      assert.deepEqual(sent(), ["明细.xlsx"]);
      assert.equal(e.db.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
      await e.send("a", "补发 Excel");
      await e.send("a", "补发全部");
      assert.deepEqual(sent(), ["明细.xlsx"]);
      await e.send("a", "没收到，重发 Excel");
      await e.send("a", "补发 Word");
      assert.deepEqual(sent(), ["明细.xlsx", "明细.xlsx", "说明.docx"]);
    } else {
      assert.deepEqual(sent(), fail === "rejected" ? ["明细.xlsx", "说明.docx"] : ["明细.xlsx", "说明.docx", "明细.xlsx"]);
      if (fail !== "once") {
        const notice = e.channel.deliveries.at(-1);
        assert.ok(notice?.kind === "reply-text" && notice.markdown.includes("说明.docx") && notice.markdown.includes("企微已确认"));
        await e.send("a", "/status");
        const status = e.channel.deliveries.at(-1);
        assert.ok(status?.kind === "reply-text");
        assert.match(status.markdown, /正文已发送，文件未全部送达/);
        assert.match(status.markdown, /补发 文件名/);
        await e.send("a", "补发 Excel");
      }
    }
    await e.finished(task.id);
    assert.ok(originals.length >= 2);
    for (const data of originals.slice(1)) assert.deepEqual(data, originals[0]);
    assert.equal(e.agents.length, 1);
    assert.equal(e.channel.channels[0]!.updates.filter(u => u.finish).length, 1);
    assert.equal(sent().filter(name => name.endsWith("docx")).length, 1);
  });
}

for (const boundary of ["chunk", "message", "confirmed", "unrecorded"] as const) {
  test("恢复只补未发送的独立文件，区分进程中断位置 " + boundary, async t => {
    const { e, submit } = await chat(t);
    e.config.wecom.proactiveSend = true;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const send = e.channel.send.bind(e.channel);
    e.channel.send = async d => {
      if (d.kind === "reply-file" && !started) {
        started = true;
        if (boundary !== "unrecorded") {
          d.file.onTransfer?.({ stage: "init", outcome: "started", elapsedMs: 0, waitMs: 30_000 });
          d.file.onTransfer?.({ stage: "chunk", outcome: "started", index: 0, elapsedMs: 0, waitMs: 30_000 });
          if (boundary !== "chunk") d.file.onTransfer?.({ stage: "message", outcome: "started", elapsedMs: 0, waitMs: 30_000 });
          if (boundary === "confirmed") d.file.onTransfer?.({ stage: "message", outcome: "confirmed", elapsedMs: 123, waitMs: 30_000 });
        }
        await hold;
      }
      return send(d);
    };
    e.scripts.push([pair]);
    const task = await submit("a", "生成两份文件");
    let restart: Promise<void>;
    try {
      await waitFor(() => started, pairPreparationMs);
      restart = e.restart(true);
    } finally { release(); }
    await restart;
    await e.flush();
    await e.flush();
    const recovered = e.channel.deliveries.filter(d => d.kind === "proactive-file");
    assert.deepEqual(recovered.map(d => d.file.safeFilename), boundary === "chunk" ? ["明细.xlsx", "说明.docx"] : ["说明.docx"]);
    assert.equal(e.channel.deliveries.some(d => d.kind === "proactive-markdown"), false);
    assert.equal(e.db.getTask(task.id)?.deliveryStatus, boundary === "message" || boundary === "unrecorded" ? "UNCERTAIN" : "DELIVERED");
    assert.equal(e.agents.length, 1);
  });
}

test("新会话的短消息交给当前线程，不读取或消费其他会话的追问", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "原会话私有内容，请补环境和编号" }], [answer("完成")]);
  await e.send("a", "核对项目");
  await waitFor(() => e.questionSent("a"));
  const original = e.db.latestTask("a")!;
  await e.send("a", "/new");
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /新建会话.*sessions/u);
  const start = e.channel.deliveries.length;
  e.scripts.push([answer("原问题已处理")]);
  await e.send("a", "DEV，1001");
  await e.finished(e.db.latestTask("a")!.id);
  const text = JSON.stringify(e.channel.deliveries.slice(start));
  assert.equal(e.observations.at(-1), "DEV，1001");
  assert.doesNotMatch(text, /原会话私有内容|核对项目/);
  assert.equal(e.agents.length, 2);
  assert.equal(e.db.getTask(original.id)?.status, "WAITING_INPUT");
  await e.send("a", "/sessions");
  const list = e.channel.deliveries.at(-1)!;
  assert.ok(list.kind === "reply-text");
  const index = list.markdown.split("\n").find(item => item.includes(original.sessionId))?.split(".")[0];
  assert.ok(index);
  assert.match(list.markdown, /核对项目/u);
  assert.match(list.markdown, /待补充/u);
  await e.send("a", index);
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /切回会话.*原会话私有内容/u);
  await e.send("a", "DEV，1001");
  await e.finished(original.id);
  assert.equal(e.db.getTask(original.id)?.inputRevision, 1);
});

test("过期追问释放附件保留，继续时记住补充，只用重发文件", async t => {
  const e = await fixture(t);
  e.scripts.push([{ question: "按什么口径？" }], [answer("按地区完成")]);
  await e.channel.publish(withMedia(e.channel, e.message("a", "分析上传的文件"), "销售.txt", Buffer.from("旧值甲")));
  await waitFor(() => e.questionSent("a"));
  const task = e.db.latestTask("a")!;
  const old = e.db.taskAttachments(task.id)[0]!;
  e.db.db.prepare("UPDATE attachments SET expires_at=? WHERE id=?").run("2001-01-01T00:00:00.000Z", old.id);
  assert.equal(e.db.expireAttachments(), 0);
  e.db.db.prepare("UPDATE member_replies SET expires_ms=asked_ms WHERE task_id=?").run(task.id);
  assert.equal(e.db.expireAttachments(), 1);
  assert.equal(e.db.attachmentFilesBefore("2050-01-01").some(f => f.id === old.id), true);
  await e.send("a", "继续，按地区");
  await waitFor(() => e.db.getTask(task.id)?.inputRevision === 1 && e.questionSent("a"));
  assert.equal(e.agents.length, 1);
  assert.match(e.channel.channels.at(-1)!.updates.at(-1)!.content, /原附件有 1 份已过期/);
  await e.channel.publish(withMedia(e.channel, e.message("a", ""), "销售.txt", Buffer.from("新值乙")));
  await e.finished(task.id);
  const inputs = JSON.stringify(e.agents[1]?.turnOptions[0]?.inputs);
  assert.match(inputs, /按地区/);
  assert.match(inputs, /新值乙/);
  assert.doesNotMatch(inputs, /旧值甲/);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 2);
  assert.equal(e.agents[1]?.resumes.length, 0);
});

for (const proactive of [true, false]) test("回复窗口结束后追问只通知本人，主动通知 " + proactive, async t => {
  const e = await fixture(t);
  e.config.wecom.proactiveSend = proactive;
  const event = e.message("a", "整理表格");
  await e.channel.publish(event);
  await waitFor(() => e.agents[0]?.turnOptions.length === 1);
  const task = e.db.latestTask("a")!;
  Object.assign(event.reply!, { expiresAt: new Date(0).toISOString() });
  e.agents[0]!.outputs.push({ question: "需要哪几列？" });
  await waitFor(() => !!e.db.taskAuditDetail(task.id, proactive ? "member.question.acked" : "member.question.unconfirmed"));
  assert.equal(e.db.getTask(task.id)?.status, "WAITING_INPUT");
  const sent = e.channel.deliveries.filter(d => d.kind === "proactive-markdown");
  assert.equal(sent.length, proactive ? 1 : 0);
  for (const delivery of sent) {
    assert.equal(delivery.target.identity.senderIdentityId, "a");
    assert.match(delivery.markdown, /需要哪几列/);
  }
  await e.send("a", "查看进度");
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /需要哪几列/);
  e.scripts.push([answer("完成")]);
  await e.send("a", "单号和金额");
  await e.finished(task.id);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
});

test("主动发送中首份回执不明、次份被拒绝，汇总仍为待核对且不重发首份", async t => {
  const { e, submit } = await chat(t);
  e.config.wecom.proactiveSend = true;
  const send = e.channel.send.bind(e.channel);
  e.channel.send = async d => {
    if (d.kind === "reply-file") e.channel.nextReceipt = { outcome: "NOT_SENT", reasonCode: "expired" };
    if (d.kind === "proactive-file") e.channel.nextReceipt = d.file.safeFilename === "一.txt"
      ? { outcome: "UNCERTAIN", reasonCode: "unknown" } : { outcome: "REJECTED", reasonCode: "provider-rejected" };
    return send(d);
  };
  e.scripts.push([{ ...answer("已完成"), artifacts: [
    { filename: "一.txt", content: "第一份" }, { filename: "二.txt", content: "第二份" },
  ] }]);
  const task = await submit("a", "两份说明");
  await waitFor(() => e.db.pendingOutbox().length === 2);
  await e.flush();
  await e.flush();
  assert.equal(e.db.getTask(task.id)?.deliveryStatus, "UNCERTAIN");
  assert.equal(e.channel.deliveries.filter(d => d.kind === "proactive-file").length, 2);
  await e.send("a", "查看进度");
  const status = e.channel.deliveries.at(-1);
  assert.ok(status?.kind === "reply-text");
  assert.match(status.markdown, /一\.txt · 发送结果待核对/u);
  assert.match(status.markdown, /二\.txt · 未发出/u);
});

for (const stage of ["upload", "message"] as const) test("文件发送中补充，停止旧版后续文件，终稿跟随最新一条 " + stage, async t => {
  const { e, submit } = await chat(t);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  const send = e.channel.send.bind(e.channel);
  e.channel.send = async d => {
    if (!started && d.kind === "reply-file") {
      started = true;
      d.file.onTransfer?.({ stage: "init", outcome: "started", elapsedMs: 0, waitMs: 30_000 });
      if (stage === "message") d.file.onTransfer?.({ stage, outcome: "started", elapsedMs: 0, waitMs: 30_000 });
      await hold;
      if (stage === "upload" && !d.file.beforeTransfer?.("message")) return { outcome: "NOT_SENT", reasonCode: "superseded" };
    }
    return send(d);
  };
  e.scripts.push([{ ...answer("原稿"), artifacts: [
    { filename: "一.txt", content: "旧文件" }, { filename: "二.txt", content: "未发出的文件" },
  ] }], [{ ...answer("最新版"), artifacts: [{ filename: "一.txt", content: "新版文件" }] }]);
  const task = await submit("a", "给我两份说明");
  const update = e.message("a", "改成一份，合并重点");
  try {
    await waitFor(() => started);
    await e.channel.publish(update);
    assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
  } finally { release(); }
  await e.finished(task.id);
  assert.equal(e.db.latestTask("a")?.id, task.id);
  const files = e.channel.deliveries.filter(d => d.kind === "reply-file");
  assert.deepEqual(files.map(f => f.file.safeFilename), stage === "message" ? ["一.txt", "一.txt"] : ["一.txt"]);
  assert.equal((await files.at(-1)!.file.readValidated()).toString(), "新版文件");
  assert.equal(e.db.listArtifacts(task.id).length, 1);
  assert.equal(e.channel.envelopes.at(-1)?.messageId, update.providerMessageId);
  assert.match(e.channel.channels.at(-1)!.updates.at(-1)!.content, /最新版/);
  assert.equal(e.channel.channels.at(-1)!.updates.at(-1)!.content.includes("上一版已有文件发出"), stage === "message");
  assert.equal(e.agents.length, 2);
});

test("同一轮确认接收补充后，后续正文在新气泡逐段增长", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "写一份通知");
  const { agent, ids, complete } = await active();
  Object.assign(agent, { async steerTurn() { return "applied"; } });
  const next = e.message("a", "再写清楚会议地点");
  await e.channel.publish(next);
  const updates = e.channel.channels.at(-1)!.updates;
  agent.emit({ ...ids, type: "itemStarted", item: { id: "reply", type: "agentMessage", phase: "final_answer", text: "" } });
  agent.emit({ ...ids, type: "messageDelta", itemId: "reply", delta: '通知。\n\n地' });
  await waitFor(() => updates.some(x => !x.finish && x.content === "通知。"));
  complete(answer("通知。\n\n地点为一楼。"));
  await e.finished(task.id);
  assert.equal(updates.at(-1)?.content, "通知。\n\n地点为一楼。");
  assert.equal(e.channel.envelopes.at(-1)?.messageId, next.providerMessageId);
  assert.equal(e.agents.length, 1);
});

test("旧终稿已经开始后再补充，旧段落不串到新版气泡", async t => {
  const { e, submit, active } = await chat(t);
  const task = await submit("a", "整理通知");
  const { agent, ids, complete } = await active();
  agent.emit({ ...ids, type: "itemStarted", item: { id: "reply", type: "agentMessage", phase: "final_answer", text: "" } });
  agent.emit({ ...ids, type: "messageDelta", itemId: "reply", delta: '旧段落。\n\n未' });
  await waitFor(() => e.channel.channels[0]!.updates.some(x => x.content === "旧段落。"));
  let steers = 0;
  Object.assign(agent, { async steerTurn() { steers++; return "applied"; } });
  e.scripts.push([answer("通知含地点。")]);
  await e.send("a", "再加会议地点");
  complete(answer("不再有效的旧终稿"));
  await e.finished(task.id);
  assert.equal(steers, 0);
  assert.equal(e.channel.channels[0]!.updates.filter(u => u.finish).length, 1);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
  assert.doesNotMatch(JSON.stringify(e.channel.channels[1]!.updates), /旧段落|旧终稿/u);
  assert.match(e.channel.channels[1]!.updates.at(-1)!.content, /通知含地点/u);
});
test("自定义长文阈值用于实际交付，调整设置后已生成的正文仍按原件领取", async t => {
  const { e, submit } = await chat(t);
  e.config.wecom.inlineMaxBytes = 4096;
  const markdown = "前言。\n\n" + "内容".repeat(800);
  e.scripts.push([answer(markdown)]);
  const task = await submit("a", "写一份说明");
  await e.finished(task.id);
  const saved = e.db.listArtifacts(task.id);
  assert.equal(saved.length, 1);
  assert.match(e.channel.channels[0]!.updates.at(-1)!.content, /result\.md/u);
  e.config.wecom.inlineMaxBytes = 20_480;
  await e.send("a", "查看结果");
  const delivered = e.channel.deliveries.filter(d => d.kind === "reply-file");
  assert.equal(delivered.length, 2);
  assert.ok(delivered.every(d => d.file.artifactId === saved[0]?.id));
  assert.equal((await delivered[1]!.file.readValidated()).toString(), markdown);
  assert.equal(e.agents.length, 1);
});
test("附件序号可累计，过期或无效选择不转成任务，显式清单不夹带其他库存文件", async t => {
  const { e, submit } = await chat(t);
  for (const i of [1, 2, 3, 4]) {
    await e.channel.publish(withMedia(e.channel, e.message("a", ""), i + ".txt", Buffer.from("test-" + i)));
    await waitFor(() => e.channel.deliveries.length === i);
  }
  const sessionId = e.db.listSessions("a")[0]!.id;
  const selected = () => e.db.selectedAttachments(sessionId).map(item => item.originalName).sort();
  await e.send("a", "/attachments");
  await e.send("a", "1、3");
  assert.deepEqual(selected(), ["1.txt", "3.txt"]);
  await e.send("a", "2、9");
  assert.deepEqual(selected(), ["1.txt", "3.txt"]);
  await e.send("a", "1");
  assert.deepEqual(selected(), ["1.txt", "3.txt"]);
  e.config.limits.maxAttachmentsPerTask = 3;
  await e.send("a", "2、4");
  assert.deepEqual(selected(), ["1.txt", "3.txt"]);
  await e.send("a", "2");
  assert.deepEqual(selected(), ["1.txt", "2.txt", "3.txt"]);
  const confirmation = e.channel.deliveries.at(-1)!;
  assert.ok(confirmation.kind === "reply-text" && /共 3 份/u.test(confirmation.markdown));
  assert.equal(e.db.latestTask("a"), null);
  e.db.db.prepare("UPDATE member_choices SET expires_ms=0 WHERE session_id=?").run(sessionId);
  await e.send("a", "4");
  assert.equal(e.agents.length, 0);
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /重新打开清单/u);
  e.scripts.push([answer("完成")]);
  const task = await submit("a", "检查我选中的文件");
  await e.finished(task.id);
  assert.deepEqual(e.db.taskAttachments(task.id).map(f => f.originalName).sort(), ["1.txt", "2.txt", "3.txt"]);
  assert.deepEqual(selected(), []);
  await e.send("a", "/attachments");
  await e.send("a", "3");
  assert.deepEqual(selected(), ["3.txt"]);
  await e.send("a", "重选附件");
  assert.deepEqual(selected(), []);
  assert.equal(e.db.pendingAttachments("a", sessionId).length, 4);
  assert.equal(e.agents.length, 1);
});

test("查看结果优先当前待答，显式旧文件请求仍能单独领取", async t => {
  const { e, submit } = await chat(t);
  e.scripts.push([{ ...answer("旧结果"), artifacts: [{ filename: "旧版.txt", content: "原文" }] }],
    [{ question: "新问题要哪个月份？" }]);
  const first = await submit("a", "生成说明");
  await e.finished(first.id);
  const pending = await submit("a", "另外核对月报");
  await waitFor(() => e.questionSent("a"));
  await e.send("a", "补发 旧版.txt");
  assert.equal(e.channel.deliveries.filter(d => d.kind === "reply-file").length, 2);
  await e.send("a", "查看结果");
  const last = e.channel.deliveries.at(-1)!;
  assert.ok(last.kind === "reply-text" && last.markdown.includes("哪个月份") && !last.markdown.includes("旧结果"));
  assert.equal(e.db.getTask(pending.id)?.status, "WAITING_INPUT");
  assert.equal(e.agents.length, 2);
});

test("迟到的旧回调不抢合并回复位置，也不能覆盖排队中的新要求", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxConcurrentUsers = 1;
  const head = await submit("b", "先处理");
  const { complete } = await active();
  e.config.inputBatch.enabled = true;
  e.scripts.push([answer("已处理")]);
  const current = e.message("a", "新要求");
  const delayed = (name: string) => ({ ...e.message("a", name), occurredAt: new Date(Date.now() - 90_000).toISOString() });
  await e.channel.publish(current);
  await e.channel.publish(delayed("较早的条件"));
  await e.send("a", "/input send");
  const task = e.db.latestTask("a")!;
  assert.equal(task.status, "QUEUED");
  assert.equal(e.channel.envelopes.at(-1)?.messageId, current.providerMessageId);
  await e.channel.publish(delayed("过时修改"));
  assert.equal(e.db.getTask(task.id)?.inputRevision, 0);
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /未替换当前要求/u);
  complete(answer("第一项"));
  await Promise.all([head, task].map(item => e.finished(item.id)));
  assert.equal(e.channel.envelopes.at(-1)?.messageId, current.providerMessageId);
  assert.doesNotMatch(JSON.stringify(e.agents[1]!.turnOptions[0]?.inputs), /过时修改/u);
});
test("明确另问不并入仍在收集的前一问，各自在对应消息下回答", async t => {
  const { e } = await chat(t);
  e.config.inputBatch.enabled = true;
  e.config.inputBatch.quietWindowMs = 10_000;
  e.scripts.push([answer("纪要完成")], [answer("活动标题")]);
  const first = e.message("a", "帮我整理纪要");
  const second = e.message("a", "/run 另外帮我写一个活动标题");
  await e.channel.publish(first);
  await e.channel.publish(second);
  await e.send("a", "/input send");
  const tasks = e.db.listTasks("a");
  assert.equal(tasks.length, 2);
  assert.equal(new Set(tasks.map(item => item.sessionId)).size, 1);
  assert.deepEqual(tasks.map(item => item.prompt).sort(), ["帮我整理纪要", "另外帮我写一个活动标题"].sort());
  await Promise.all(tasks.map(task => e.finished(task.id)));
  assert.deepEqual(e.channel.envelopes.map(m => m.messageId), [first.providerMessageId, second.providerMessageId]);
  assert.deepEqual(e.channel.channels.map(c => c.updates.at(-1)?.content), ["纪要完成", "活动标题"]);
});

for (const event of ["timeout", "cancel"] as const) test("进度查询和中断只保留确实完成的步骤 " + event, async t => {
  const { e, active } = await chat(t);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = new AbortController();
  e.config.codex.turnTimeoutMs = 8_888;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 8_888 ? deadline.signal : timeout(ms));
  await e.channel.publish(withMedia(e.channel, e.message("a", "根据文件做统计"), "明细.txt", Buffer.from("合成材料")));
  await active();
  const task = e.db.latestTask("a")!;
  await e.send("a", "查看进度");
  const status = e.channel.deliveries.at(-1);
  assert.ok(status?.kind === "reply-text" && status.markdown.includes("已读取 1 份附件"));
  if (event === "timeout") deadline.abort();
  else await e.send("a", "停一下");
  await e.finished(task.id);
  const text = e.channel.channels[0]!.updates.at(-1)?.content ?? "";
  assert.match(text, /已读取 1 份附件/u);
  assert.match(text, event === "timeout" ? /处理超时/u : /已停止/u);
  assert.doesNotMatch(text, /合成材料|生成成功|发送成功/u);
  assert.equal(e.db.getTask(task.id)?.resultText, null);
  assert.deepEqual(e.db.listArtifacts(task.id), []);
  assert.equal(e.channel.envelopes.length, 1);
});
test("执行中明确另问可以同人同会话排队，单任务执行且不串回复", async t => {
  const { e, submit, active } = await chat(t);
  e.config.limits.maxQueuedTasks = 1;
  const first = await submit("a", "整理会议纪要");
  const { complete } = await active();
  e.scripts.push([answer("第二问完成")]);
  const separate = await submit("a", "/run 另写活动标题");
  assert.notEqual(first.id, separate.id);
  assert.equal(first.sessionId, separate.sessionId);
  assert.equal(e.db.getTask(separate.id)?.status, "QUEUED");
  assert.equal(e.db.getTask(first.id)?.inputRevision, 0);
  await e.send("a", "/run 另外想一句宣传语");
  assert.match(JSON.stringify(e.channel.deliveries.at(-1)), /队列已满/u);
  assert.equal(e.db.listTasks("a").length, 2);
  assert.equal(e.agents.length, 1);
  complete(answer("第一问完成"));
  await Promise.all([e.finished(first.id), e.finished(separate.id)]);
  assert.deepEqual(e.channel.channels.map(c => c.updates.at(-1)?.content), ["第一问完成", "第二问完成"]);
  assert.equal(e.agents.length, 2);
});

test("普通问题直达模型，不冒充领取、凭据或技能操作", async t => {
  const { e, submit } = await chat(t);
  for (const text of ["重发订单会重复扣款吗？", "查看文件为什么上传失败", "查看结果为什么是空的", "密码是否过期了？", "$HOME 是什么意思？"]) {
    e.scripts.push([answer("收到原话")]);
    const task = await submit("a", text);
    assert.equal(task?.prompt, text);
    await e.finished(task.id);
    assert.equal(e.observations.at(-1), text);
    assert.equal(e.db.getTask(task.id)?.status, "SUCCEEDED");
  }
});

test("询问验证码报错阶段不索取凭据，另外一个条件是同轮补充", async t => {
  const { e, submit } = await chat(t);
  e.scripts.push([{ question: "报错发生在输入验证码之前还是之后？" }], [answer("已核实")]);
  const first = await submit("a", "查登录失败");
  await waitFor(() => e.questionSent("a") || e.db.getTask(first.id)?.status === "FAILED");
  assert.equal(e.db.getTask(first.id)?.status, "WAITING_INPUT");
  await e.send("a", "另外一个条件是只看本月，输入之前。");
  assert.equal(e.db.latestTask("a")?.id, first.id);
  await e.finished(first.id);
  assert.equal(e.db.getTask(first.id)?.inputRevision, 1);
  assert.match(e.observations.at(-1)!, /另外一个条件是只看本月/);
});

test("已有附件的普通文字补充交给正在执行的 Codex，不重新读取或起轮", async t => {
  const { e, active } = await chat(t);
  await e.channel.publish(withMedia(e.channel, e.message("a", "分析这份清单"), "清单.txt", Buffer.from("示例")));
  const { agent, complete } = await active();
  const task = e.db.latestTask("a")!;
  const received: string[] = [];
  Object.assign(agent, { async steerTurn(_thread: string, _turn: string, _key: string, text: string) {
    received.push(text);
    return "applied";
  } });
  await e.send("a", "只看第一行");
  assert.deepEqual(received, ["只看第一行"]);
  complete(answer("已核对"));
  await e.finished(task.id);
  assert.equal(e.agents.length, 1);
  assert.equal(e.db.getTask(task.id)?.inputRevision, 1);
});
