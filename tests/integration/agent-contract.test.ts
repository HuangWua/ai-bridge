import { seedCli } from "../fakes/cli.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { type MemberEngine } from "../../src/agents/member-engine.js";
import { CodexAgentAdapter } from "../../src/adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../../src/adapters/codex/client.js";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeReplyChannel, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";
import { FakeAgent } from "../fakes/agent.js";
import { discoverCapabilities } from "../../src/config/inventory.js";
import { memberAgentFactory } from "../../src/runtime/member-agent.js";
import { handbook, server, registration } from "../fakes/shared-tools.js";
import { memberEngineFixture } from "../fakes/member-engine.js";

test("protocol-free Agent contract runs two turns on one durable conversation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-fake-agent-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const now = new Date().toISOString();
  database.createSession({
    id: "S-FAKE-AGENT", sessionKey: "fake-agent", installationId: config.installationId,
    botId: "fixture-bot", senderId: "user-1", channelKey: "user-1", projectAlias: "test",
    sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
  });
  const agent = new FakeAgent();
  const orchestrator = new TaskOrchestrator(
    config, database, await ProjectRegistry.create(config), agent, new FakeWeCom(),
    new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, database),
    createLogger("silent"),
  );
  orchestrator.start();
  try {
    for (const prompt of ["first", "second"]) {
      const task = await orchestrator.submit(database.getSession("S-FAKE-AGENT")!, prompt, "analyze", new FakeReplyChannel());
      await waitFor(() => database.getTask(task.id)?.deliveryStatus === "DELIVERED");
      assert.equal(database.getTask(task.id)?.status, "SUCCEEDED");
      assert.match(database.getTask(task.id)?.resultText ?? "", /Fake Agent 已完成/u);
    }
    assert.equal(agent.starts.length, 1);
    assert.deepEqual(agent.resumes, ["fake-conversation-1"]);
    assert.equal(agent.turnOptions.length, 2);
    assert.equal(agent.turnOptions[0]?.conversationId, agent.turnOptions[1]?.conversationId);
    assert.equal(agent.turnOptions[0]?.inputs[0]?.kind, "text");
    const binding = database.currentAgentConversationBinding("S-FAKE-AGENT")!;
    assert.equal(binding.agentKind, "codex");
    assert.equal(binding.instanceOrigin, "CONFIGURED");
    assert.ok(binding.agentInstanceId);
    assert.equal(binding.generation, 1);
    assert.deepEqual(database.bindingMirrorReport(), { oldCount: 1, mirrorCount: 1, differenceCount: 0, pointerMismatchCount: 0 });
  } finally {
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("unknown required Agent capability blocks admission before any turn", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-capability-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const agent = new FakeAgent({ interruption: "unknown" });
  const orchestrator = new TaskOrchestrator(
    config, database, await ProjectRegistry.create(config), agent, new FakeWeCom(),
    new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, database),
    createLogger("silent"),
  );
  try {
    assert.throws(() => orchestrator.start(), /Agent 缺少必需能力：interruption/u);
    assert.equal(agent.turnOptions.length, 0);
    assert.equal(database.bindingMirrorReport().oldCount, 0);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("member engines assemble the same scope before seeing ordinary questions and receive the original turns", async t => {
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const inputs: unknown[] = [];
  const { send, db } = await memberEngineFixture(t, {
    async warmup() {},
    async listSkills() { return []; },
    async createAgent(run) {
      // Compare the whole serializable envelope, including any future routing hints.
      inputs.push(JSON.parse(JSON.stringify(run)));
      return agent;
    },
  });
  const questions = ["你好", "核对日志、订单和公开资料，失败后自己判断下一步。"];
  for (const question of questions) {
    await send(question);
    const task = db.latestTask("member")!;
    await waitFor(() => db.getTask(task.id)?.deliveryStatus === "DELIVERED");
    assert.equal(db.getTask(task.id)?.status, "SUCCEEDED");
  }
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[0], inputs[1]);
  assert.deepEqual(agent.turnOptions.map(turn => turn.inputs), questions.map(text => [{ kind: "text", text }]));
  assert.equal(agent.starts.length, 1);
  assert.deepEqual(agent.resumes, [agent.turnOptions[0]!.conversationId]);
});

test("late start acknowledgement after member service restart cannot replay or finish an uncertain turn", async t => {
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const registration: MemberEngine = {
    async warmup() {},
    async listSkills() { return []; }, async createAgent() { return agent; },
  };
  const create = t.mock.method(registration, "createAgent");
  const selected = registration;
  const { send, db, channel, restartWith } = await memberEngineFixture(t, selected);
  let acknowledge!: (value: { turnId: string }) => void;
  const pending = new Promise<{ turnId: string }>(resolve => { acknowledge = resolve; });
  agent.beginTurn = async options => {
    agent.turnOptions.push(options);
    return pending;
  };
  agent.stop = async () => { throw new Error("fixture could not confirm shutdown"); };
  const inspect = t.mock.method(agent, "inspectTurn");
  await send("synthetic request");
  await waitFor(() => agent.turnOptions.length === 1);
  const { conversationId } = agent.turnOptions[0]!;
  agent.exit();
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  const task = db.latestTask("member")!;
  assert.equal(task.status, "NEEDS_RECONCILIATION");
  assert.deepEqual(db.taskAuditDetail(task.id, "member.engine.ack_uncertain"), { turnAcknowledged: false });
  const count = channel.deliveries.length;
  db.recoverInterruptedTasks();
  await restartWith(selected);
  const turnId = "delayed-ack";
  acknowledge({ turnId });
  agent.emit({ type: "turnStarted", conversationId, turnId });
  agent.emit({ type: "turnCompleted", conversationId, turnId, status: "completed", error: null });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(create.mock.callCount(), 1);
  assert.equal(agent.turnOptions.length, 1);
  assert.equal(inspect.mock.callCount(), 0);
  assert.equal(channel.deliveries.length, count);
  const after = db.latestTask("member")!;
  assert.equal(after.id, task.id);
  assert.equal(after.status, "NEEDS_RECONCILIATION");
  assert.equal(after.codexTurnId, null);
  assert.equal(after.resultText, null);
  await send("another user", "colleague");
  assert.equal(db.latestTask("colleague"), null);
  assert.equal(create.mock.callCount(), 1);
});

for (const answered of [true, false]) test("an unconfirmed engine exit holds the slot across restart, answered=" + answered, async t => {
  const pid = 564321;
  let probe: "exists" | "EPERM" | "ESRCH" = "exists";
  t.mock.method(process, "kill", (candidate: number, signal: number) => {
    assert.equal(candidate, pid);
    assert.equal(signal, 0);
    if (probe !== "exists") throw Object.assign(new Error("probe"), { code: probe });
    return true;
  });
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  let creations = 0;
  const engine: MemberEngine = {
    async warmup() {}, async listSkills() { return []; },
    async createAgent() { creations++; return agent; },
  };
  const { send, db, channel, restartWith, config } = await memberEngineFixture(t, engine);
  config.limits.maxConcurrentUsers = 1;
  let failStop!: () => void;
  const stopping = new Promise<void>(resolve => { failStop = resolve; });
  let waiting = false;
  if (!answered) {
    const begin = agent.beginTurn.bind(agent);
    agent.beginTurn = async options => {
      if (agent.turnOptions.length) return begin(options);
      agent.turnOptions.push(options);
      throw new Error("synthetic missing answer");
    };
  }
  agent.stop = async () => {
    if (waiting) return;
    waiting = true;
    await stopping;
    throw Object.assign(new Error("synthetic"), { code: "AGENT_EXIT_UNCONFIRMED", pid });
  };
  await send("first");
  try {
    await waitFor(() => waiting);
    await send("second", "colleague");
    assert.equal(db.latestTask("colleague")?.status, "QUEUED");
  } finally { failStop(); }
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  await new Promise(resolve => setImmediate(resolve));
  const first = db.latestTask("member")!;
  assert.equal(first.status, "NEEDS_RECONCILIATION");
  assert.equal(first.resultText, answered ? "Fake Agent 已完成" : null);
  const firstReplies = () => channel.deliveries.filter(d => d.kind === "reply-text"
    && d.target.identity.senderIdentityId === "member" && d.markdown === "Fake Agent 已完成");
  assert.equal(firstReplies().length, answered ? 1 : 0);
  assert.equal(creations, 1);
  probe = "EPERM";
  config.limits.maxConcurrentUsers = 3;
  db.recoverInterruptedTasks();
  await restartWith(engine);
  assert.equal(db.getTask(first.id)?.status, "NEEDS_RECONCILIATION");
  assert.equal(db.latestTask("colleague")?.status, "QUEUED");
  await send("third", "blocked");
  assert.equal(db.latestTask("blocked"), null);
  assert.ok(channel.deliveries.some(d => d.kind === "reply-text" && d.markdown.includes("暂停接收")));
  assert.equal(creations, 1);
  probe = "ESRCH";
  await restartWith(engine);
  await waitFor(() => creations === 2 && !!db.latestTask("colleague")?.finishedAt);
  assert.equal(db.getTask(first.id)?.status, answered ? "SUCCEEDED" : "FAILED");
  assert.equal(firstReplies().length, answered ? 1 : 0, "reconciliation must not resend a confirmed answer");
  assert.deepEqual(db.taskAuditDetail(first.id, "member.engine.exit_confirmed"), {});
  assert.equal(agent.turnOptions.length, 2);
  const second = db.latestTask("colleague")!;
  db.updateTask(second.id, { status: "NEEDS_RECONCILIATION" });
  db.recoverInterruptedTasks();
  assert.equal(db.getTask(second.id)?.status, "FAILED", "old unrelated reconciliation retains its normal recovery");
});

test("a local stop timeout is not an exit receipt, even after both signals", async t => {
  const client = new CodexAppServerClient(testConfig("/test/project", "/test/state"), createLogger("silent"), { observer: true });
  const signals: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: { end() {} }, pid: 456789, exitCode: null, signalCode: null,
    kill(signal: string) { signals.push(signal); return true; },
  });
  Object.assign(client, { process: child });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = client.stop();
  t.mock.timers.tick(5500);
  await assert.rejects(stopped, { code: "AGENT_EXIT_UNCONFIRMED", pid: child.pid });
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.listenerCount("exit"), 0);
  const confirmed = client.stop();
  child.emit("exit", 0, null);
  await confirmed;
});

test("共享盘离线和恢复期间，普通私聊仍交付给原发送人，保留私聊和原生线程", async t => {
  const proto = CodexAppServerClient.prototype;
  t.mock.method(proto, "start", async () => {});
  t.mock.method(proto, "stop", async () => {});
  t.mock.method(proto, "readEffectiveConfig", async () => ({}));
  t.mock.method(proto, "listSkills", async () => []);
  t.mock.method(proto, "startTurn", async () => assert.fail("不能启动模型"));
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const visible: string[][] = [];
  const engine: MemberEngine = {
    async warmup() {}, async listSkills() { return []; },
    async createAgent(run) {
      const created = await factory.createAgent({ ...run, tools: [] });
      try {
        assert.ok(created instanceof CodexAgentAdapter && created["client"] instanceof CodexAppServerClient);
        visible.push([...(created["client"]["options"].memberTools!.readOnlyRoots ?? [])]);
      } finally { await created.stop(); }
      return agent;
    },
  };
  const { config, db, send, restartWith, channel } = await memberEngineFixture(t, engine);
  const base = await realpath(path.dirname(config.stateDir));
  const drive = path.join(base, "drive"), good = path.join(base, "docs");
  await mkdir(good);
  config.members.model = null;
  config.members.reasoningEffort = null;
  config.members.sharing.publicSearch = false;
  config.members.sharing.readOnlyRoots = [drive, good];
  await seedCli(config);
  const factory = memberAgentFactory(config, createLogger("silent"));
  await restartWith(engine);
  const turn = async () => {
    const previous = db.latestTask("member")?.id;
    await send("你好 " + visible.length);
    await waitFor(() => {
      const task = db.latestTask("member");
      return !!task && task.id !== previous && task.deliveryStatus === "DELIVERED";
    });
    const task = db.latestTask("member")!;
    assert.equal(task.status, "SUCCEEDED");
    return [task.sessionId, task.codexThreadId];
  };
  const first = await turn();
  assert.ok(first[0] && first[1]);
  await mkdir(drive);
  assert.deepEqual(await turn(), first);
  await rm(drive, { recursive: true });
  assert.deepEqual(await turn(), first);
  assert.deepEqual(visible, [[good], [drive, good], [good]]);
  const replies = channel.deliveries.filter(d => d.kind === "reply-text" && d.markdown === "Fake Agent 已完成");
  assert.equal(replies.length, 3);
  assert.ok(replies.every(d => d.target.identity.senderIdentityId === "member"));
});

test("同一授权下 2→1→2 个工具、模型切换和服务重启都沿用原会话，主动撤权后隔离", async t => {
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const visible: number[] = [];
  const sources = [server("a", handbook("first")), server("b", handbook("second"))];
  let available = sources;
  const discovery = {
    readEffectiveConfig: async () => ({ mcp_servers: { a: registration, b: registration } }),
    listSkills: async () => [], listInstalledPlugins: async () => [], listMcpServerStatuses: async () => available,
  };
  const proto = CodexAppServerClient.prototype;
  for (const method of Object.keys(discovery) as (keyof typeof discovery)[])
    t.mock.method(proto, method, discovery[method]);
  t.mock.method(proto, "start", async () => {});
  t.mock.method(proto, "stop", async () => {});
  t.mock.method(proto, "startThread", async () => assert.fail("不能创建真实会话"));
  t.mock.method(proto, "startTurn", async () => assert.fail("不能调用模型"));
  t.mock.method(proto, "listModels", async () => ["fixture", "next"].map(model => ({
    id: model, model, supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  })));
  const engine: MemberEngine = {
    async warmup() {}, async listSkills() { return []; },
    async createAgent(run) {
      // Exercise actual discovery and grant projection but never run a native turn.
      const created = await factory.createAgent({ ...run, tools: [] });
      assert.ok(created instanceof CodexAgentAdapter && created["client"] instanceof CodexAppServerClient);
      visible.push(created["client"]["options"].memberTools!.tools.length);
      await created.stop();
      return agent;
    },
  };
  const { config, db, send, restartWith } = await memberEngineFixture(t, engine);
  const sharing = config.members.sharing;
  const { snapshot } = await discoverCapabilities(config, discovery);
  for (const item of snapshot.items) sharing.tools[item.key] = item.pin!;
  await seedCli(config);
  const factory = memberAgentFactory(config, createLogger("silent"));
  await restartWith(engine);
  const turn = async () => {
    const previous = db.latestTask("member")?.id;
    await send("继续核对第 " + (visible.length + 1) + " 组");
    await waitFor(() => {
      const task = db.latestTask("member");
      return !!task && task.id !== previous && task.deliveryStatus === "DELIVERED";
    });
    const task = db.latestTask("member")!;
    assert.equal(task.status, "SUCCEEDED");
    return task;
  };
  const initial = await turn();
  const repeated = await turn();
  available = sources.slice(0, 1);
  await factory.warmup(true);
  const degraded = await turn();
  available = sources;
  await factory.warmup(true);
  const restored = await turn();
  config.members.model = "next";
  await restartWith(engine);
  const changed = await turn();
  assert.deepEqual(visible, [2, 2, 1, 2, 2]);
  assert.equal(changed.model, "next");
  assert.ok(initial.codexThreadId);
  for (const row of [repeated, degraded, restored, changed]) {
    assert.equal(row.sessionId, initial.sessionId);
    assert.equal(row.threadBindingId, initial.threadBindingId);
    assert.equal(row.codexThreadId, initial.codexThreadId);
  }
  assert.deepEqual([agent.starts.length, agent.resumes.length], [1, 4]);
  delete sharing.tools["b/second"];
  await restartWith(engine);
  const revoked = await turn();
  assert.notEqual(revoked.sessionId, initial.sessionId);
  assert.notEqual(revoked.codexThreadId, initial.codexThreadId);
  sharing.tools["b/second"] = snapshot.items.find(i => i.key === "b/second")!.pin!;
  await restartWith(engine);
  assert.equal((await turn()).codexThreadId, initial.codexThreadId);
});
