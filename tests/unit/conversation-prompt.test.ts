import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexAppServerClient, privateInstructions } from "../../src/adapters/codex/client.js";
import { CodexAgentAdapter } from "../../src/adapters/codex/agent-adapter.js";
import type { TurnStartParams } from "../../src/generated/codex/v2/TurnStartParams.js";
import { directSecret } from "../../src/tasks/conversation-routing.js";
import { AnswerStream } from "../../src/tasks/answer-stream.js";
import { captureLogger, testConfig } from "../helpers.js";

function provider(readOnlyRoots: string[] = []) {
  const cwd = "/fixture";
  const client = new CodexAppServerClient(testConfig(cwd, cwd), captureLogger().logger, {
    memberTools: { cwd, readOnlyRoots, servers: [], skillPaths: [], tools: [], skills: [], plugins: [] },
  });
  const rpc = client as unknown as {
    request(method: string, params: TurnStartParams): Promise<unknown>;
    handleLine(text: string): void;
    loadedThreadIds: Map<string, string>;
  };
  rpc.loadedThreadIds.set("thread", cwd);
  const turns: string[][] = [];
  rpc.request = async (method, params) => {
    assert.equal(method, "turn/start");
    assert.equal("analysisQuestion" in params, false);
    assert.equal("outputSchema" in params, false);
    if (readOnlyRoots.length) assert.ok(!("sandboxPolicy" in params));
    else assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
    assert.equal("onContext" in params, false);
    turns.push(params.input.flatMap(i => i.type === "text" ? [i.text] : []));
    return { turn: { id: "turn-" + turns.length } };
  };
  const start = (question: string, input = question, task = "task") => client.startTurn({
    threadId: "thread", diagnosticTaskId: task,
    inputs: [{ type: "text", text: input, text_elements: [] }], cwd, mode: "analyze", networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, model: null,
    reasoningEffort: null, writableRoots: [],
  });
  return { rpc, client, turns, start };
}

test("目录权限继承线程配置，回合不传覆盖它的旧沙箱参数", async () => {
  await provider(["/safe/Project"]).start("阅读项目说明");
});

test("普通提问、提及工具和压缩后的追问只传原话，没有业务摘录、工具用法或结构化输出", async () => {
  const { start, rpc, turns } = provider();
  const questions = ["你好", "查工单", "再检查脚本和日志", "仅用附件", "请提取回包里的行号"];
  for (const q of questions) {
    await start(q);
    rpc.handleLine(JSON.stringify({ method: "item/completed", params: { item: { type: "contextCompaction" } } }));
  }
  assert.deepEqual(turns, questions.map(t => [t]));
});

test("私聊说明面向业务同事，交给 Codex 先自行查证和提出必要问题，不拼业务路由", () => {
  assert.match(privateInstructions, /业务同事.*日常用语/);
  assert.match(privateInstructions, /自行查清.*需要用户确认.*原生追问/);
  assert.match(privateInstructions, /只读分析.*遵守用户限定的范围/);
  assert.doesNotMatch(privateInstructions, /日志|数据库|脚本|mcp|skill|指定工具|固定步骤/iu);
  for (const q of ["验证码是什么？", "Token 是什么？", "密码是否过期？", "密码为什么失效？"]) assert.equal(directSecret.test(q), false);
  for (const q of ["验证码是 123456", "Token: example", "密码是 中文样例"]) assert.equal(directSecret.test(q), true);
});

test("定向补查只读最新轮状态和本轮末尾，空终稿前的追问不丢失", async () => {
  const { rpc, client } = provider();
  const calls: string[] = [];
  let foreign = false;
  rpc.request = async (method, params) => {
    calls.push(method);
    if (method === "thread/turns/list") {
      assert.deepEqual(params, { threadId: "thread", itemsView: "notLoaded", sortDirection: "desc", limit: 1 });
      return { data: [{ id: "turn", status: "completed", items: [], error: null }] };
    }
    assert.equal(method, "thread/items/list");
    const cursor = "cursor" in params && params.cursor;
    assert.deepEqual(params, { threadId: "thread", turnId: "turn", limit: 1, sortDirection: "desc",
      ...(cursor ? { cursor: "q" } : {}) });
    const item = { type: "agentMessage", id: cursor ? "ask" : "tail", text: "", phase: "final_answer",
      ...(cursor ? { delivery: "async", questions: [{ title: "哪天？", options: null }] } : {}) };
    return { data: [{ turnId: foreign ? "other" : "turn", item }], nextCursor: cursor ? "image" : "q" };
  };
  const adapter = new CodexAgentAdapter(client);
  const answer = await adapter.inspectTurn("thread", "turn", "answer");
  assert.equal(answer?.items.at(-1)?.type, "userQuestion");
  assert.deepEqual(calls, ["thread/turns/list", "thread/items/list", "thread/items/list"]);
  foreign = true;
  await assert.rejects(adapter.inspectTurn("thread", "turn", "answer"), /轮次/);
  assert.equal(await adapter.inspectTurn("thread", "other", "answer"), null);
});

test("图片编码开销仅增加 turn/start 的发送预算，保留总量和其他帧限制", async () => {
  const config = testConfig("/fixture", "/fixture");
  config.limits.maxAttachmentBytes = config.limits.maxTotalAttachmentBytes = 4 * 1024 ** 2;
  const client = new CodexAppServerClient(config, captureLogger().logger, {
    memberTools: { cwd: "/fixture", servers: [], skillPaths: [], tools: [], skills: [], plugins: [] },
  });
  const transport = client as unknown as {
    process: unknown; loadedThreadIds: Map<string, string>; handleLine(text: string): void;
  };
  transport.loadedThreadIds.set("thread", "/fixture");
  let sent = 0;
  let oversized = false;
  transport.process = { stdin: { write(line: string) {
    const request = JSON.parse(line);
    sent++;
    transport.handleLine(JSON.stringify({ id: request.id, result: { turn: { id: "turn" }, extra: oversized ? "x".repeat(4 * 1024 ** 2) : "" } }));
    return true;
  } } };
  const image = (mib: number) => ({ type: "image" as const, url: "data:image/png;base64," +
    Buffer.alloc(mib * 1024 ** 2).toString("base64"), detail: "original" as const });
  const options = { threadId: "thread", cwd: "/fixture", mode: "analyze" as const, networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, model: null,
    reasoningEffort: null, writableRoots: [] };
  assert.equal((await client.startTurn({ ...options, inputs: [image(3)] })).turnId, "turn");
  await assert.rejects(client.startTurn({ ...options, inputs: [image(3), image(2)] }), /图片/);
  await assert.rejects(client.startTurn({ ...options, inputs: [{ type: "text", text: "a".repeat(4 * 1024 ** 2), text_elements: [] }] }), /4 MiB/);
  assert.equal(sent, 1);
  oversized = true;
  await assert.rejects(client.startTurn({ ...options, inputs: [image(1)] }), { kind: "ack-uncertain" });
  assert.equal(sent, 2, "an oversized acknowledgement must never cause a second submission");
});

test("超限响应立即结束对应请求，通知和无关请求不受影响", async () => {
  const { logger, records } = captureLogger();
  const client = new CodexAppServerClient(testConfig("/fixture", "/fixture"), logger);
  const rpc = client as unknown as { process: unknown; handleLine(line: string): void };
  rpc.process = { stdin: { write: () => true } };
  const big = "a".repeat(4 * 1024 ** 2);
  const one = client.readThreadStatus("one");
  const two = client.readThreadStatus("two");
  for (const method of ["item/started", "item/completed"])
    rpc.handleLine(JSON.stringify({ method, params: { item: { type: "userMessage", id: 2, big } } }));
  rpc.handleLine(JSON.stringify({ method: "item/completed", params: { id: 2, big } }));
  rpc.handleLine(JSON.stringify({ id: 1, result: { big } }));
  rpc.handleLine(JSON.stringify({ id: 2, result: { thread: { status: { type: "idle" } } } }));
  await assert.rejects(one, /4 MiB/);
  assert.equal(await two, "idle");
  assert.equal(records.filter(r => r.event === "codex.protocol.input_echo_skipped" && r.level === 20).length, 2);
  assert.equal(records.filter(r => r.event === "codex.protocol.frame_rejected").length, 2);
  assert.doesNotMatch(JSON.stringify(records), /a{100}/u);
});

test("turn/steer 只认同一线程、同一轮、同一输入。启动回执不明先核对，绝不重投", async () => {
  const { rpc, client } = provider();
  let sends = 0;
  const steer = () => client.steerTurn("thread", "turn", "client-id", "按日期排序");
  for (const [turn, clientId, body, expected] of [
    ["other", "client-id", "按日期排序", "uncertain"],
    ["turn", "other", "按日期排序", "uncertain"],
    ["turn", "client-id", "旧内容", "uncertain"],
    ["turn", "client-id", "按日期排序", "applied"],
  ] as const) {
    rpc.request = async (method, params) => {
      if (method === "turn/steer") {
        assert.equal(params.threadId, "thread");
        sends++;
        throw new Error("模拟回执丢失");
      }
      assert.equal(method, "thread/items/list");
      assert.deepEqual(params, { threadId: "thread", turnId: "turn", sortDirection: "desc", limit: 1 });
      return { data: [{ turnId: turn, item: { type: "userMessage", clientId, content: [{ type: "text", text: body }] } }], nextCursor: null };
    };
    assert.equal(await steer(), expected);
  }
  assert.equal(sends, 4);
});

test("只发布 final_answer 的完整独立段落，拒绝推理、半段、原始字段、工具参数和隐私", () => {
  function stream() {
    const updates: string[] = [];
    const reader = new AnswerStream(s => updates.push(s));
    const base = { conversationId: "thread", turnId: "turn", sequence: 1 };
    reader.observe({ ...base, type: "itemStarted", item: { type: "agentMessage", phase: "final_answer", id: "final", text: "" } });
    const send = (delta: string, itemId = "final") => reader.observe({ ...base, type: "messageDelta", itemId, delta });
    return { send, updates };
  }
  const { send, updates } = stream();
  send("其他消息。", "other");
  send("订单已审");
  assert.equal(updates.length, 0);
  send("核。另一");
  assert.deepEqual(updates, ["订单已审核。"]);
  send("段有引号。");
  assert.deepEqual(updates, ["订单已审核。", "订单已审核。另一段有引号。"]);
  const block = stream();
  block.send("字段 `order_no");
  assert.equal(block.updates.length, 0);
  block.send("` 是文本。");
  block.send("保留前导零。");
  assert.deepEqual(block.updates, ["字段 `order_no` 是文本。", "字段 `order_no` 是文本。保留前导零。"]);
  const formatted = stream();
  const table = "| 项目 | 状态 |\n| --- | --- |\n| 验证码 | 已过期 |\n";
  formatted.send(table);
  assert.equal(formatted.updates.at(-1), table.trim());
  formatted.send("```sql\nSELECT 1;\n");
  assert.equal(formatted.updates.length, 1);
  formatted.send("```\n");
  formatted.send("以上为示例。");
  assert.equal(formatted.updates.at(-1), table + "```sql\nSELECT 1;\n```\n以上为示例。");
  const json = '~~~json\n{"status":"正常"}\n~~~\n';
  formatted.send("\n" + json);
  assert.ok(formatted.updates.at(-1)?.endsWith(json.trim()));
  const phrase = stream();
  phrase.send("UPDATE foo SET a=1 是文档里的示例。");
  assert.deepEqual(phrase.updates, ["UPDATE foo SET a=1 是文档里的示例。"]);
  for (const text of ["token=abc", "http://example.invalid", "/Users/example/file", "未完成 **粗体",
    '{"tool":"mock"}', "请提供验证码", "工具参数：内部信息", "```代码", "系统提示：不应展示"]) {
    const other = stream();
    for (const ch of text + "。") other.send(ch);
    assert.equal(other.updates.length, 0, text);
  }
});
