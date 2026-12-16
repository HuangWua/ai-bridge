import assert from "node:assert/strict";
import test from "node:test";
import type { MemberEngine, MemberRun } from "../../src/agents/member-engine.js";
import type { AgentItem } from "../../src/agents/types.js";
import { FakeAgent } from "../fakes/agent.js";
import { memberEngineFixture } from "../fakes/member-engine.js";
import { waitFor } from "../helpers.js";

function scenario() {
  const agent = new FakeAgent({ memberToolIsolation: "supported" });
  const runs: MemberRun[] = [];
  const engine: MemberEngine = {
    async warmup() {}, async listSkills() { return []; },
    async createAgent(run) { runs.push(run); return agent; },
  };
  return { agent, engine, runs };
}

for (const enabled of [true, false]) test(`同一私聊连续提问，搜索开关 ${enabled} 不改变输入和工具选择`, async t => {
  const { agent, engine, runs } = scenario();
  const { db, config, send, restartWith } = await memberEngineFixture(t, engine);
  config.members.sharing.publicSearch = enabled;
  await restartWith(engine);
  const prompts = ["帮我看一下手册", "最近修订了什么？", "联网查一下公开的说明", "不要联网查，继续总结上面的信息"];
  for (const text of prompts) {
    const previous = db.latestTask("member")?.id;
    await send(text);
    await waitFor(() => db.latestTask("member")?.id !== previous && db.latestTask("member")?.deliveryStatus === "DELIVERED");
    const task = db.latestTask("member")!;
    assert.equal(task.status, "SUCCEEDED");
    assert.equal(task.resultText, "Fake Agent 已完成");
    assert.equal(task.codexThreadId, db.currentThreadBinding(task.sessionId)?.codexThreadId);
    assert.deepEqual(agent.turnOptions.at(-1)?.inputs, [{ kind: "text", text }]);
    assert.deepEqual(runs.at(-1)?.tools.map(tool => tool.name), ["compute", "render_files", "register_files"]);
  }
  assert.equal(agent.starts.length, 1);
  assert.ok(!agent.starts[0]?.ephemeral);
  assert.equal(agent.resumes.length, prompts.length - 1);
  assert.equal(new Set(agent.turnOptions.map(turn => turn.conversationId)).size, 1);
});

test("同一轮可同时查网页和共享工具，按普通回复交付，未核实来源时不强制链接", async t => {
  const { agent, engine } = scenario();
  const { db, config, send, restartWith } = await memberEngineFixture(t, engine);
  config.members.sharing.tools["fixture/read"] = "a".repeat(64);
  await restartWith(engine);
  const text = "内部说明与公开说明不一致，暂时没有可核实的官方链接。";
  const items: AgentItem[] = [
    { type: "webSearch", id: "web" },
    { type: "mcpToolCall", id: "lookup", server: "fixture", tool: "read", pluginId: null,
      status: "completed", result: {}, error: null, durationMs: 12 },
    { type: "agentMessage", id: "answer", phase: "final_answer", text },
  ];
  agent.inspectTurn = async (_id, id) => ({ id, status: "completed", error: null, items });
  agent.beginTurn = async options => {
    const ids = { conversationId: options.conversationId, turnId: "mixed-turn" };
    for (const item of items) {
      agent.emit({ ...ids, type: "itemStarted", item });
      agent.emit({ ...ids, type: "itemCompleted", item });
    }
    agent.emit({ ...ids, type: "turnCompleted", status: "completed", error: null });
    return { turnId: ids.turnId };
  };
  await send("现在的产品说明一致吗？", "member", true);
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  const task = db.latestTask("member")!;
  assert.equal(task.status, "SUCCEEDED");
  assert.equal(task.resultText, text);
  assert.equal(db.taskAuditDetail(task.id, "member.tool.called")?.completed, true);
});

test("普通私聊根据实际搜索事件展示进展，来源和正文随同一条回复送达", async t => {
  const { agent, engine } = scenario();
  const { channel, db, send } = await memberEngineFixture(t, engine);
  const text = "共有七个基本单位。";
  const final = text + "\n[参考资料](https://example.org/units)";
  const item = { type: "agentMessage", id: "body", phase: "final_answer", text: "" } as const;
  let done = false;
  agent.beginTurn = async () => ({ turnId: "turn" });
  agent.inspectTurn = async (_id, id) => done
    ? { id, status: "completed", error: null, items: [{ ...item, text: final }] }
    : { id, status: "inProgress", error: null, items: [] };
  await send("国际单位制有几个基本单位？", "member", true);
  await waitFor(() => db.latestTask("member")?.codexTurnId === "turn");
  const ids = { conversationId: db.latestTask("member")!.codexThreadId!, turnId: "turn" };
  const updates = channel.channels[0]!.updates;
  const search = { type: "webSearch", id: "online" } as const;
  agent.emit({ ...ids, turnId: "other", type: "itemStarted", item: search });
  assert.ok(!updates.some(u => u.content.includes("正在查找公开来源")));
  agent.emit({ ...ids, type: "itemStarted", item: search });
  await waitFor(() => updates.some(u => !u.finish && u.content.includes("正在查找公开来源")));
  agent.emit({ ...ids, type: "itemCompleted", item: search });
  agent.emit({ ...ids, type: "itemStarted", item });
  agent.emit({ ...ids, type: "messageDelta", itemId: item.id, delta: text });
  await waitFor(() => updates.some(u => !u.finish && u.content === text));
  agent.emit({ ...ids, type: "itemCompleted", item: { ...item, text: final } });
  done = true;
  agent.emit({ ...ids, type: "turnCompleted", status: "completed", error: null });
  await waitFor(() => db.latestTask("member")?.deliveryStatus === "DELIVERED");
  assert.deepEqual(updates.filter(u => u.finish).map(u => u.content), [final]);
});

test("帮助和指令入口移除单独的检索命令", async t => {
  const { engine, runs } = scenario();
  const { send, channel, db } = await memberEngineFixture(t, engine);
  await send("/help");
  assert.doesNotMatch(JSON.stringify(channel.deliveries), /\/web/u);
  await send("/web 查询示例");
  assert.equal(db.latestTask("member"), null);
  assert.equal(runs.length, 0);
});
