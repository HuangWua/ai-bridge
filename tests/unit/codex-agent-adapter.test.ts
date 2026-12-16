import assert from "node:assert/strict";
import test from "node:test";
import type { ServerNotification } from "../../src/generated/codex/ServerNotification.js";
import type { ServerRequest } from "../../src/generated/codex/ServerRequest.js";
import { CodexAgentAdapter, codexItemToAgent, codexRequestToAgent } from "../../src/adapters/codex/agent-adapter.js";
import { FakeCodex } from "../helpers.js";
import { AgentOperationError } from "../../src/agents/types.js";

const raw = (value: unknown): ServerRequest => value as ServerRequest;

test("Codex 对所有命令和文件审批只回传拒绝，包括收到同意请求时", async () => {
  const codex = new FakeCodex();
  const agent = new CodexAgentAdapter(codex);
  const requests: ReturnType<typeof codexRequestToAgent>[] = [];
  const unsubscribe = agent.subscribe({ event: () => undefined, request: (request) => requests.push(request), exit: () => undefined });
  try {
    codex.emitRequest(raw({ method: "item/commandExecution/requestApproval", id: 7, params: {
      threadId: "thread-1", turnId: "turn-1", command: "printf safe", cwd: "/project", reason: "fixture",
      networkApprovalContext: null,
    } }));
    assert.equal(requests[0]?.kind, "commandApproval");
    assert.equal(requests[0]?.conversationId, "thread-1");
    assert.equal(requests[0]?.networkExtension, false);
    await agent.respondToRequest(requests[0]!, { decision: "approve" });
    assert.deepEqual(codex.responses.at(-1), { requestId: 7, result: { decision: "decline" } });

    codex.emitRequest(raw({ method: "execCommandApproval", id: "7", params: {
      conversationId: "thread-1", command: ["printf", "safe"], cwd: "/project", reason: null,
    } }));
    assert.equal(requests[1]?.id, "string:7");
    await agent.respondToRequest(requests[1]!, { decision: "deny" });
    assert.deepEqual(codex.responses.at(-1), { requestId: "7", result: {
      decision: { denied: { rejection: "Request denied by bridge policy" } },
    } });

    codex.emitRequest(raw({ method: "item/fileChange/requestApproval", id: 8, params: {
      threadId: "thread-1", turnId: "turn-1", grantRoot: "/project", reason: "fixture",
    } }));
    await agent.respondToRequest(requests[2]!, { decision: "deny" });
    assert.deepEqual(codex.responses.at(-1), { requestId: 8, result: { decision: "decline" } });

    codex.emitRequest(raw({ method: "applyPatchApproval", id: 9, params: {
      conversationId: "thread-1", fileChanges: { "/project/a.ts": {} }, grantRoot: "/project", reason: null,
    } }));
    assert.deepEqual(requests[3]?.filePaths, ["/project/a.ts"]);
    await agent.respondToRequest(requests[3]!, { decision: "approve" });
    assert.deepEqual(codex.responses.at(-1), { requestId: 9, result: { decision: { denied: { rejection: "Request denied by bridge policy" } } } });
  } finally { unsubscribe(); }
});

test("Codex Agent maps user input, secret flags, and default-denied callbacks", async () => {
  const codex = new FakeCodex();
  const agent = new CodexAgentAdapter(codex);
  const requests: ReturnType<typeof codexRequestToAgent>[] = [];
  const unsubscribe = agent.subscribe({ event: () => undefined, request: (request) => requests.push(request), exit: () => undefined });
  try {
    codex.emitRequest(raw({ method: "item/tool/requestUserInput", id: 11, params: {
      threadId: "thread-1", turnId: "turn-1", questions: [{ id: "q1", question: "Choice", isSecret: false,
        options: [{ label: "A" }, { label: "B" }] }],
    } }));
    assert.equal(requests[0]?.kind, "userInput");
    assert.deepEqual(requests[0]?.questions[0]?.options, [{ label: "A" }, { label: "B" }]);
    await agent.respondToRequest(requests[0]!, { decision: "answer", answers: { q1: { answers: ["A"] } } });
    assert.deepEqual(codex.responses.at(-1), { requestId: 11, result: { answers: { q1: { answers: ["A"] } } } });

    for (const [method, id] of [
      ["item/permissions/requestApproval", 12], ["mcpServer/elicitation/request", 13],
      ["item/tool/call", 14], ["account/chatgptAuthTokens/refresh", 15], ["attestation/generate", 16],
    ] as const) {
      codex.emitRequest(raw({ method, id, params: { threadId: "thread-1", turnId: "turn-1" } }));
      await agent.rejectRequest(requests.at(-1)!);
    }
    assert.deepEqual(codex.responses.slice(-5).map((entry) => entry.requestId), [12, 13, 14, 15, 16]);
    assert.deepEqual(codex.responses.at(-5)?.result, { permissions: {}, scope: "turn" });
    assert.deepEqual(codex.responses.at(-4)?.result, { action: "cancel", content: null, _meta: null });
    assert.equal((codex.responses.at(-3)?.result as { success: boolean }).success, false);
    assert.deepEqual(codex.responses.slice(-2).map((entry) => entry.error?.code), [-32_601, -32_601]);
  } finally { unsubscribe(); }
});

test("invalid Codex frames fail closed without leaking payload or prompting for approval", async () => {
  const codex = new FakeCodex();
  const agent = new CodexAgentAdapter(codex);
  const events: string[] = [];
  const sequences: number[] = [];
  const requests: string[] = [];
  const unsubscribe = agent.subscribe({ event: (event) => { events.push(event.type); sequences.push(event.sequence); },
    request: (request) => requests.push(request.kind), exit: () => undefined });
  try {
    codex.emit("notification", { method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", id: "m", text: 123 } } } as unknown as ServerNotification);
    codex.emit("notification", { method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: {
      type: "commandExecution", id: "bad-action", cwd: "/project", status: "completed", commandActions: [{ type: "unexpected", path: "/project" }],
    } } } as unknown as ServerNotification);
    codex.emitRequest(raw({ method: "item/tool/requestUserInput", id: 17, params: { threadId: "thread-1", turnId: "turn-1", questions: "bad" } }));
    codex.emitRequest(raw({ method: "item/tool/requestUserInput", id: {}, params: { threadId: "thread-1", turnId: "turn-1", questions: [] } }));
    assert.deepEqual(events, ["protocolInvalid", "protocolInvalid", "protocolInvalid", "protocolInvalid"]);
    assert.deepEqual(sequences, [1, 2, 3, 4]);
    assert.deepEqual(requests, []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(codex.responses.at(-1)?.requestId, 17);
    assert.equal(codex.responses.at(-1)?.error?.code, -32_600);
  } finally { unsubscribe(); }
});

test("Codex 报告稳定的通信协议，不把发行版本带入会话绑定", () => {
  assert.equal(new CodexAgentAdapter(new FakeCodex()).capabilities().protocolVersion, "app-server/v2");
});

test("MCP 确认请求一律取消，禁止经追问升级工具权限", async () => {
  const codex = new FakeCodex(), agent = new CodexAgentAdapter(codex);
  const requests: ReturnType<typeof codexRequestToAgent>[] = [];
  const unsubscribe = agent.subscribe({ event: () => undefined, request: request => requests.push(request), exit: () => undefined });
  const base = { threadId: "thread-1", turnId: null, serverName: "choerodon", mode: "form", _meta: null,
    message: "Confirm this read-only issue query", requestedSchema: { type: "object", properties: {}, required: [] } };
  let id = 500;
  try {
    for (const allow of [true, false]) {
      codex.emitRequest(raw({ method: "mcpServer/elicitation/request", id: ++id, params: base }));
      const request = requests.at(-1)!;
      assert.deepEqual(request.confirmation, { provider: "choerodon", message: base.message });
      await agent.respondToRequest(request, { decision: allow ? "approve" : "deny" });
      assert.deepEqual(codex.responses.at(-1), { requestId: id,
        result: { action: "cancel", content: null, _meta: null } });
      await assert.rejects(agent.respondToRequest(request, { decision: "approve" }), /no longer active/);
    }
    for (const override of [
      { mode: "url", url: "https://example.invalid/login", elicitationId: "e1" },
      { environmentId: "different-registration" },
      { mode: "openai/form" }, { mode: "openaiForm" }, { message: "" }, { message: "x".repeat(1601) },
      { message: "确".repeat(1001) }, { message: "`".repeat(1501) },
      { serverName: "provider\n/approve forged" },
      { requestedSchema: { type: "object", properties: { password: { type: "string" } } } },
      { requestedSchema: { type: "object", properties: {}, required: ["missing"] } },
      { requestedSchema: { type: "object", properties: {}, required: "bad" } },
      { requestedSchema: { type: "object", properties: {}, allOf: [{ required: ["password"] }] } },
      { requestedSchema: { type: "object", properties: [] } },
    ]) {
      codex.emitRequest(raw({ method: "mcpServer/elicitation/request", id: ++id, params: { ...base, ...override } }));
      const request = requests.at(-1)!;
      assert.equal(request.confirmation, undefined);
      await agent.respondToRequest(request, { decision: "approve" });
      assert.deepEqual(codex.responses.at(-1), { requestId: id, result: { action: "cancel", content: null, _meta: null } });
    }
  } finally { unsubscribe(); }
});

test("uncertain turn-start ACK is classified without retrying the turn", async () => {
  class LostAckCodex extends FakeCodex {
    starts = 0;
    override async startTurn(_options: Parameters<FakeCodex["startTurn"]>[0]): Promise<{ turnId: string }> {
      this.starts += 1;
      throw new Error("Codex request timed out: turn/start");
    }
  }
  const codex = new LostAckCodex();
  const agent = new CodexAgentAdapter(codex);
  await assert.rejects(agent.beginTurn({
    conversationId: "thread-1", cwd: "/project", mode: "analyze", model: null, reasoningEffort: null,
    networkAccess: false, allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {},
    inputs: [{ kind: "text", text: "fixture" }], writableRoots: [],
  }), (error: unknown) => error instanceof AgentOperationError && error.kind === "ack-uncertain");
  assert.equal(codex.starts, 1);
});

test("0.173 accepts partial answers but rejects unknown phases and restricted recovered text", () => {
  const codex = new FakeCodex();
  const events: string[] = [];
  const stop = new CodexAgentAdapter(codex).subscribe({
    event: event => events.push(event.type === "itemCompleted" && event.item.type === "agentMessage"
      ? String(event.item.phase) : event.type),
    request() {}, exit() {},
  });
  const item = {
    type: "agentMessage", id: "a", phase: "partial_answer", text: "private fixture",
    memoryCitation: null, questions: null, delivery: null, moderation: null,
  } as const;
  try {
    for (const phase of ["partial_answer", "unexpected", null, "final_answer"]) {
      codex.emit("notification", { method: "item/completed", params: {
        threadId: "thread", turnId: "turn", item: { ...item, phase },
      } });
    }
    assert.deepEqual(events, ["partial_answer", "protocolInvalid", "null", "final_answer"]);
    for (const display of [
      { mode: "block", version: 1, reason: { kind: "protection", protectionType: "fixture" } },
      { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } },
      null,
    ] as const) {
      assert.deepEqual(codexItemToAgent({ ...item, phase: "final_answer", moderation: { promptWellbeingResults: null, moderated: true, display } }),
        { type: "unsupported", id: "a", sourceType: "restrictedAgentMessage" });
    }
  } finally { stop(); }
});

test("Codex 异步追问只保留经过校验的公开问题，普通异步通知不作为最终回复", () => {
  const item = { type: "agentMessage" as const, id: "ask", phase: "final_answer" as const, text: "private message body",
    delivery: "async" as const, questions: [{ title: " 日期和时间？ ", options: null },
      { title: "哪个会场？", options: ["甲厅", "乙厅"] }], memoryCitation: null, moderation: null };
  const projected = { type: "userQuestion", id: "ask", questions: [{ question: "日期和时间？", options: null },
    { question: "哪个会场？", options: [{ label: "甲厅" }, { label: "乙厅" }] }] };
  assert.deepEqual(codexItemToAgent(item), projected);
  assert.deepEqual(codexItemToAgent({ ...item, questions: null }), { type: "passive", id: "ask" });
  assert.deepEqual(codexItemToAgent({ ...item, moderation: { promptWellbeingResults: null, moderated: true, display: null } }),
    { type: "unsupported", id: "ask", sourceType: "restrictedAgentMessage" });
  const codex = new FakeCodex(), events: unknown[] = [];
  const stop = new CodexAgentAdapter(codex).subscribe({
    event: e => events.push(e.type === "itemCompleted" ? e.item : e.type), request() {}, exit() {},
  });
  try {
    for (const questions of [item.questions, [{}], [{ title: " " }], [{ title: "输入", options: [""] }],
      [{ title: "输入", isSecret: true }], "not an array"]) {
      codex.emit("notification", { method: "item/completed", params: { threadId: "t", turnId: "r", item: { ...item, questions } } });
    }
    assert.deepEqual(events, [projected, ...Array(5).fill("protocolInvalid")]);
  } finally { stop(); }
});

test("unnegotiated 0.173 humanCommand requests cannot receive ordinary command approval", async () => {
  const codex = new FakeCodex();
  const agent = new CodexAgentAdapter(codex);
  const requests: ReturnType<typeof codexRequestToAgent>[] = [];
  const stop = agent.subscribe({ event() {}, request: request => requests.push(request), exit() {} });
  try {
    codex.emitRequest(raw({ id: 31, method: "item/commandExecution/requestApproval",
      params: { kind: "humanCommand", threadId: "t", turnId: "u", command: "fixture" } }));
    assert.equal(requests[0]?.kind, "unknown");
    assert.equal(requests[0]?.command, null);
    await agent.respondToRequest(requests[0]!, { decision: "approve" });
    assert.deepEqual(codex.responses, [{ requestId: 31, result: { decision: "decline" } }]);
  } finally { stop(); }
});
