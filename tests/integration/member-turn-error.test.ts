import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { MemberEngine } from "../../src/agents/member-engine.js";
import { AgentOperationError } from "../../src/agents/types.js";
import type { TurnError } from "../../src/generated/codex/v2/TurnError.js";
import { memberEngineFixture } from "../fakes/member-engine.js";
import { FakeAgent } from "../fakes/agent.js";
import { FakeCodex, waitFor } from "../helpers.js";

for (const route of ["both", "item", "terminal", "late", "status", "contradiction", "partial", "foreign", "restricted", "conflict", "interrupted"] as const) {
  test("只采用本轮已完成的可见终稿，历史接口不可用 " + route, async t => {
    const text = "本轮完整答复。";
    const item = { type: "agentMessage", id: "final", phase: "final_answer", text,
      memoryCitation: null, moderation: null, delivery: null, questions: null } as const;
    class Engine extends FakeCodex { readonly memberToolIsolation = true; }
    let complete!: () => void;
    const agent = new Engine((client, options, turnId) => {
      const threadId = options.threadId;
      const turn = client.turns.get(turnId)!;
      const other = route === "foreign";
      if (route !== "terminal") client.emitNotification({ method: "item/completed", params: {
        threadId, turnId: other ? "other" : turnId, completedAtMs: Date.now(),
        item: route === "partial" ? { ...item, phase: "partial_answer" } : item,
      } });
      complete = () => client.emitNotification({ method: "turn/completed", params: { threadId, turn: {
        ...turn, status: route === "interrupted" ? "interrupted" : "completed", error: null,
        items: route === "restricted" ? [{ ...item, moderation: { display: null, moderated: true, promptWellbeingResults: null } }]
          : route === "conflict" ? [{ ...item, id: "second" }]
          : route === "both" || route === "terminal" ? [item] : [],
      } } });
      if (!["late", "status", "contradiction"].includes(route)) complete();
      else client.threadStatuses.set(threadId, "idle");
    });
    const read = t.mock.method(agent, "inspectTurn", async (_: string, id: string, view?: string) => {
      if (route === "late") { setImmediate(complete); return new Promise<never>(() => {}); }
      if (route === "status" || route === "contradiction") {
        assert.equal(view, "status");
        return { id, status: "completed" as const, items: [], error: route === "status" ? null : { message: "synthetic" } };
      }
      throw new Error("synthetic history timeout");
    });
    const { send, db, channel } = await memberEngineFixture(t, {
      async warmup() {}, async listSkills() { return []; }, async createAgent() { return agent; },
    });
    await send("合成回读样例", "member", true);
    await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
    const task = db.latestTask("member")!;
    const success = ["both", "item", "terminal", "late", "status"].includes(route);
    assert.equal(task.status, success ? "SUCCEEDED" : "FAILED");
    assert.equal(task.resultText, success ? text : null);
    assert.equal(agent.turnOptions.length, 1);
    if (success) assert.equal(read.mock.callCount(), route === "late" || route === "status" ? 1 : 0);
    const finished = channel.channels.flatMap(c => c.updates).filter(u => u.finish);
    assert.equal(finished.length, 1);
    assert.equal(finished[0]!.content.includes(text), success);
  });
}

// The CLI can briefly report an empty interrupted turn immediately after
// accepting it. A history snapshot alone must not close the active writer.
for (const mode of ["active", "streaming", "late-history", "lost-event", "probe-failed", "probe-stalled", "cancel", "interrupted"] as const) {
  test("同一轮完成与历史落盘不同步 " + mode, async t => {
    const agent = new FakeAgent({ memberToolIsolation: "supported" });
    const { send, db, channel } = await memberEngineFixture(t, {
      async warmup() {}, async listSkills() { return []; }, async createAgent() { return agent; },
    });
    const turnId = "only-turn";
    const text = "已收到你的问题。";
    const reads: string[] = [];
    let active = mode === "active" || mode === "streaming" || mode === "cancel" || mode === "probe-stalled";
    let probes = 0;
    agent.readConversationStatus = async () => {
      probes++;
      if (probes === 1 && mode === "probe-failed") throw new Error("temporary status failure");
      if (probes === 1 && mode === "probe-stalled") return new Promise<never>(() => {});
      return active ? "active" : "idle";
    };
    agent.beginTurn = async options => {
      agent.turnOptions.push(options);
      const ids = { conversationId: options.conversationId, turnId };
      if (mode === "late-history" || mode === "interrupted") agent.emit({
        type: "turnCompleted", ...ids, status: mode === "interrupted" ? "interrupted" : "completed", error: null,
      });
      return { turnId };
    };
    agent.inspectTurn = async (thread, id) => {
      reads.push(thread + "/" + id);
      if (active || reads.length === 1 && (mode === "late-history" || mode === "lost-event")) return { id, status: "interrupted", items: [], error: null };
      return { id, status: "completed", error: null, items: [{ type: "agentMessage", id: "msg", phase: "final_answer", text }] };
    };
    const interrupt = t.mock.method(agent, "interruptTurn");
    await send("你好", "member", true);
    if (active) {
      await waitFor(() => agent.turnOptions.length > 0);
      const conversationId = agent.turnOptions[0]!.conversationId;
      if (mode === "streaming") {
        for (let i = 0; i < 6; i++) {
          agent.emit({ type: "messageDelta", turnId, conversationId, itemId: "msg", delta: "好" });
          await wait(200);
        }
        assert.equal(probes, 0, "有同轮事件时不额外查询 CLI");
      } else await waitFor(() => probes > 0 || reads.length > 0);
      agent.emit({ type: "turnCompleted", turnId: "old", conversationId, status: "completed", error: null });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reads.length, 0, "不能提前把活动轮次的历史当作结果");
      if (mode === "cancel") await send("/cancel");
      active = false;
      agent.emit({ type: "turnCompleted", conversationId, turnId, status: "completed", error: null });
    }
    await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
    const task = db.latestTask("member")!;
    const success = mode !== "cancel" && mode !== "interrupted";
    assert.equal(task.status, success ? "SUCCEEDED" : mode === "cancel" ? "CANCELLED" : "FAILED");
    assert.equal(task.resultText, success ? text : null);
    assert.equal(agent.turnOptions.length, 1);
    assert.equal(interrupt.mock.callCount(), mode === "cancel" ? 1 : 0);
    assert.ok(reads.every(s => s === task.codexThreadId + "/" + turnId));
    if (mode === "probe-failed" || mode === "probe-stalled") assert.equal(reads.length, 1);
    assert.equal(channel.channels.flatMap(c => c.updates).filter(u => u.finish && u.content === text).length, success ? 1 : 0);
  });
}

const generic = /没能拿到完整回复/;
const inputs = [
  ["auth", "unauthorized", "FAILED", /助手暂时连不上服务/],
  ["routing", "other", "FAILED", /助手暂时连不上服务/],
  ["http", { httpConnectionFailed: { httpStatusCode: 401 } }, "FAILED", /助手暂时连不上服务/],
  ["quota", "usageLimitExceeded", "FAILED", /额度不足/],
  ["budget", "sessionBudgetExceeded", "FAILED", /会话已达到使用上限/],
  ["rate", "rateLimitExceeded", "FAILED", /过于频繁/],
  ["capacity", "serverOverloaded", "FAILED", /服务暂时繁忙/],
  ["model", "modelNotFound", "FAILED", /模型不可用/],
  ["unknown", "other", "FAILED", generic],
  ["foreign", "unauthorized", "FAILED", generic],
  ["interrupted", "unauthorized", "FAILED", /回复中断了/],
  ["unconfirmed", "unauthorized", "FAILED", generic],
  ["no-ack", "unauthorized", "FAILED", /暂时无法确认请求是否已收到/],
  ["no-ack-stop-failure", "unauthorized", "NEEDS_RECONCILIATION", /执行状态待核对/],
  ["unavailable", "unauthorized", "FAILED", /助手暂时不可用/],
  ["retry", "unauthorized", "SUCCEEDED", /已回复/],
  ["policy", "unauthorized", "FAILED", /暂时无法确认可用的资料范围/],
  ["no-isolation", "unauthorized", "FAILED", /暂时无法处理这类请求/],
  ["cancel", "unauthorized", "CANCELLED", /已取消/],
  ["timeout", "unauthorized", "FAILED", /回复超时/],
  ["stop-failure", "unauthorized", "NEEDS_RECONCILIATION", /执行状态待核对/],
] as const;

for (const [mode, info, expectedStatus, expectedHint] of inputs) test("member turn " + mode, async (t) => {
  const error: TurnError = { codexErrorInfo: info, additionalDetails: "synthetic-private-extra", misalignment: null,
    message: mode === "routing" ? "workspace routing discovery unauthorized (401)" : "MCP 401 Unauthorized synthetic-private-detail" };
  class MockCodex extends FakeCodex { readonly memberToolIsolation = mode !== "no-isolation"; }
  const fake = new MockCodex((adapter, options, turnId) => {
    const threadId = options.threadId;
    const turn = adapter.turns.get(turnId)!;
    if (mode === "retry" || mode === "unconfirmed") {
      adapter.emitNotification({ method: "error", params: { threadId, turnId, error, willRetry: mode === "retry" } });
    }
    if (mode === "retry") {
      const text = JSON.stringify({ status: "completed", summary: "已回复", nextAction: "", artifacts: [] });
      adapter.emitNotification({ method: "turn/completed", params: { threadId, turn: {
        ...turn, status: "completed", error: null, items: [{ type: "agentMessage", id: "final", text,
          phase: "final_answer", moderation: null, memoryCitation: null, delivery: null, questions: null }],
      } } });
      return;
    }
    adapter.emitNotification({ method: "turn/completed", params: { threadId, turn: {
      ...turn, status: mode === "interrupted" ? "interrupted" : "failed", error,
    } } });
    if (mode === "foreign") adapter.turns.set(turnId, { ...turn, status: "failed", id: "other-turn", error });
    if (mode === "unconfirmed") adapter.turns.set(turnId, { ...turn, status: "failed", error: null });
  });
  let attempted = 0;
  if (mode.startsWith("no-ack")) fake.beginTurn = async () => {
    attempted++;
    throw new AgentOperationError("ack-uncertain", "synthetic-private acknowledgement missing 401 Unauthorized");
  };
  if (mode === "policy") fake.createConversation = async () => {
    throw new AgentOperationError("member-policy-mismatch", "synthetic-private-policy");
  };
  const engine: MemberEngine = {
    async warmup() {}, async listSkills() { return []; },
    async createAgent() {
      if (mode === "unavailable") throw new Error("synthetic-private-unavailable");
      return fake;
    },
  };
  const { send, db, config, records, channel } = await memberEngineFixture(t, engine);
  if (mode === "timeout") config.codex.turnTimeoutMs = 400;
  if (mode === "cancel") fake.stop = async () => { await send("/cancel"); };
  if (mode === "timeout") fake.stop = async () => { await wait(500); };
  if (mode.endsWith("stop-failure")) fake.stop = async () => { throw new Error("synthetic-private-stop"); };
  await send("offline fixture");
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  const task = db.latestTask("member")!;
  const reply = channel.deliveries.filter(item => item.kind === "reply-text").map(item => item.markdown).join("\n");
  assert.equal(task.status, expectedStatus);
  assert.match(reply, expectedHint);
  assert.doesNotMatch(JSON.stringify([task.phase, task.errorText, task.resultText, reply, records]),
    /synthetic-private|本机|登录|workspace routing|Unauthorized|Codex 身份验证/);
  if (expectedStatus !== "FAILED" || expectedHint === generic) assert.doesNotMatch(reply, /助手暂时连不上服务/);
  assert.equal(fake.turnOptions.length, ["policy", "no-isolation", "unavailable"].includes(mode) || mode.startsWith("no-ack") ? 0 : 1);
  if (mode.startsWith("no-ack")) {
    assert.equal(attempted, 1);
    assert.equal(task.codexTurnId, null);
    assert.deepEqual(db.taskAuditDetail(task.id, "member.engine.ack_uncertain"), { turnAcknowledged: false });
    assert.equal(!!db.unfinishedMemberTask(db.getSession(task.sessionId)!, task.projectAlias), mode.endsWith("stop-failure"));
  }
  assert.equal(fake.restarts, 0);
  assert.equal(fake.mcpReloads, 0);
  for (const opts of fake.turnOptions) {
    assert.equal(opts.mode, "analyze");
    assert.equal(opts.networkAccess, false);
    assert.deepEqual(opts.writableRoots, []);
    assert.deepEqual(opts.allowedMcpServers, {});
    assert.deepEqual(opts.allowedPlugins, {});
  }
});
