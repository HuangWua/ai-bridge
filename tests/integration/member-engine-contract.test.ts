import assert from "node:assert/strict";
import test from "node:test";
import { type MemberEngine } from "../../src/agents/member-engine.js";
import type { AgentTurn } from "../../src/agents/types.js";
import { FakeAgent } from "../fakes/agent.js";
import { memberEngineFixture } from "../fakes/member-engine.js";
import { waitFor } from "../helpers.js";

function registration(agent: FakeAgent): MemberEngine {
  return { async warmup() {},
    async listSkills() { return []; }, async createAgent() { return agent; } };
}

const cases = [
  ["reordered", "SUCCEEDED", /唯一答案/],
  ["quota", "FAILED", /额度不足/],
  ["startup", "FAILED", /助手暂时不可用/],
  ["capability-lost", "FAILED", /暂时无法处理这类请求/],
  ["timeout", "FAILED", /回复超时/],
  ["cancel", "CANCELLED", /已取消/],
  ["exit", "FAILED", /助手暂时不可用/],
  ["exit-before-ack", "FAILED", /暂时无法确认请求是否已收到/],
  ["invalid", "FAILED", /没能拿到完整回复/],
] as const;

// The temporary V19 store only accepts Codex identities. The fixture exercises
// the real member workflow without using any provider-specific protocol.
for (const [mode, expected, hint] of cases) test("模拟成员引擎 " + mode, async t => {
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const selected = registration(agent);
  const created = t.mock.method(selected, "createAgent");
  const other = registration(new FakeAgent({}, "unselected"));
  const fallback = t.mock.method(other, "createAgent");
  const { db, config, channel, send, restartWith } = await memberEngineFixture(t, selected);
  if (mode === "timeout") config.codex.turnTimeoutMs = 500;
  if (mode === "startup") agent.start = async () => { throw new Error("fixture start failed"); };
  if (mode === "capability-lost") {
    const capabilities = agent.capabilities.bind(agent);
    agent.capabilities = () => {
      const snapshot = capabilities();
      if (agent.started) snapshot.features.networkPolicy = "unknown";
      return snapshot;
    };
  }
  const turnId = "fixture-turn";
  const completion = (conversationId: string) => agent.emit({ type: "turnCompleted", conversationId, turnId, status: "completed", error: null });
  agent.beginTurn = async options => {
    agent.turnOptions.push(options);
    if (mode === "exit-before-ack") agent.exit();
    if (mode === "reordered") {
      completion("unrelated");
      completion(options.conversationId);
      completion(options.conversationId);
      agent.emit({ type: "turnStarted", conversationId: options.conversationId, turnId });
    }
    return { turnId };
  };
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const interrupted = t.mock.method(agent, "interruptTurn");
  const reads: string[] = [];
  agent.inspectTurn = async (conversationId, id): Promise<AgentTurn> => {
    reads.push(conversationId + "/" + id);
    if (mode === "quota") return { id, status: "failed", error: { message: "private-quota" }, failureKind: "quota", items: [] };
    if (mode !== "reordered") await blocked; // Deliberately ignore cancellation.
    const text = "唯一答案";
    return { id, status: "completed", error: null, items: [{ type: "agentMessage", id: "m", phase: "final_answer", text }] };
  };
  await send("offline question");
  if (mode === "cancel" || mode === "exit" || mode === "invalid") {
    await waitFor(() => reads.length > 0);
    if (mode === "cancel") await send("/cancel");
    if (mode === "exit") agent.exit();
    if (mode === "invalid") agent.emit({ type: "protocolInvalid", conversationId: null, turnId: null });
  }
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  const task = db.latestTask("member")!;
  const deliveries = channel.deliveries.length;
  release();
  completion("fake-conversation-1");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(channel.deliveries.length, deliveries);
  assert.equal(db.getTask(task.id)?.status, expected);
  assert.equal(db.getTask(task.id)?.resultText, expected === "SUCCEEDED" ? "唯一答案" : null);
  const replies = channel.deliveries.filter(d => d.kind === "reply-text").map(d => d.markdown);
  assert.equal(replies.filter(text => hint.test(text)).length, 1);
  assert.doesNotMatch(replies.join(""), /private-quota/);
  assert.equal(agent.started, false);
  const preflightFailure = mode === "capability-lost" || mode === "startup";
  assert.equal(agent.starts.length, preflightFailure ? 0 : 1);
  assert.equal(agent.turnOptions.length, preflightFailure ? 0 : 1);
  assert.equal(created.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(reads, preflightFailure || mode === "exit-before-ack" ? [] : ["fake-conversation-1/" + turnId]);
  assert.equal(interrupted.mock.callCount(), ["cancel", "timeout", "exit", "invalid"].includes(mode) ? 1 : 0);
  if (mode === "reordered") {
    const binding = db.currentAgentConversationBinding(task.sessionId);
    assert.equal(binding?.agentKind, "codex");
    const alternate = new FakeAgent({ memberToolIsolation: "supported" }, "offline");
    await restartWith(registration(alternate));
    await send("another question");
    await waitFor(() => db.latestTask("member")?.id !== task.id && db.latestTask("member")?.deliveryStatus === "DELIVERED");
    assert.equal(db.latestTask("member")?.status, "FAILED");
    assert.deepEqual(db.currentAgentConversationBinding(task.sessionId), binding);
    assert.equal(created.mock.callCount(), 1);
    assert.deepEqual([alternate.starts, alternate.resumes, alternate.turnOptions], [[], [], []]);
  }
});
