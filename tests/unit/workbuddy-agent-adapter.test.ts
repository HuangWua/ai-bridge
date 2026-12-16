import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { AgentConversationOptions, AgentEvent, AgentRequest, AgentTurnOptions } from "../../src/agents/types.js";
import { AgentOperationError, AgentResponseFailure, requireAgentFeatures } from "../../src/agents/types.js";
import { WorkBuddyFixtureAgentAdapter } from "../../src/adapters/workbuddy/agent-adapter.js";
import { FakeWorkBuddyGateway } from "../fakes/workbuddy-gateway.js";

const options: AgentConversationOptions = {
  cwd: "/fixture", mode: "analyze", model: null, reasoningEffort: null, networkAccess: false,
  allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {},
};

function turnOptions(conversationId: string, text = "fixture"): AgentTurnOptions {
  return { ...options, conversationId, inputs: [{ kind: "text", text }], writableRoots: [] };
}

function kind(error: unknown, expected: AgentOperationError["kind"]): boolean {
  return error instanceof AgentOperationError && error.kind === expected;
}

async function fixture(autoComplete = false) {
  const gateway = new FakeWorkBuddyGateway();
  gateway.autoComplete = autoComplete;
  const agent = new WorkBuddyFixtureAgentAdapter(gateway, gateway.instanceId, gateway.profile);
  await agent.start();
  return { gateway, agent };
}

test("version, identity, evidence and readiness fail before Gateway starts", async () => {
  for (const change of [
    { contract: { major: 1, minor: 0 } }, { contract: { major: 0, minor: 1 } },
    { instanceId: "other" }, { profile: "cloud-acp" }, { providerProtocol: "" },
    { source: "official-versioned" }, { authentication: "required" }, { reachability: "unavailable" },
  ]) {
    const gateway = new FakeWorkBuddyGateway();
    gateway.probeResult = { ...gateway.hello, ...change };
    const agent = new WorkBuddyFixtureAgentAdapter(gateway, gateway.instanceId, gateway.profile);
    await assert.rejects(agent.start(), (error: unknown) => error instanceof AgentOperationError
      && (error.kind === "protocol-invalid" || error.kind === "capability-unavailable"));
    assert.equal(gateway.starts, 0);
    assert.equal(gateway.creates.length, 0);
  }
});

test("fixture capabilities cannot admit an Engine task or expand read-only policy", async () => {
  const { gateway, agent } = await fixture();
  try {
    const capability = agent.capabilities();
    assert.equal(capability.kind, "workbuddy");
    assert.equal(capability.source, "test-fixture");
    assert.equal(capability.features.conversation, "supported");
    assert.equal(capability.features.readOnlySandbox, "unknown");
    assert.equal(capability.features.singleAgentEnforcement, "unknown");
    assert.throws(() => requireAgentFeatures(agent, ["conversation", "readOnlySandbox"]), (error: unknown) => kind(error, "capability-unavailable"));
    await assert.rejects(agent.createConversation({ ...options, mode: "edit" }), (error: unknown) => kind(error, "capability-unavailable"));
    await assert.rejects(agent.createConversation({ ...options, networkAccess: true }), (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(gateway.creates.length, 0);
    const conversationId = await agent.createConversation(options);
    await assert.rejects(agent.beginTurn({ ...turnOptions(conversationId), inputs: [{ kind: "localImage", path: "/private/image.png", detail: "original" }] }),
      (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(gateway.begins.length, 0);
  } finally { await agent.stop(); }
});

test("begin Turn preserves not-sent versus ACK-uncertain and never replays uncertain writes", async () => {
  const { gateway, agent } = await fixture();
  try {
    const conversationId = await agent.createConversation(options);
    gateway.queueFault("begin", "not-sent");
    await assert.rejects(agent.beginTurn(turnOptions(conversationId)), (error: unknown) => kind(error, "temporary-unavailable"));
    assert.equal(gateway.turns.size, 0);
    const accepted = await agent.beginTurn(turnOptions(conversationId));
    assert.equal(accepted.turnId, "fixture-turn-1");
    gateway.completeTurn(conversationId, accepted.turnId);

    gateway.queueFault("begin", "ack-uncertain");
    await assert.rejects(agent.beginTurn(turnOptions(conversationId)), (error: unknown) => kind(error, "ack-uncertain"));
    assert.equal(gateway.turns.size, 2);
    const calls = gateway.begins.length;
    await assert.rejects(agent.beginTurn(turnOptions(conversationId)), (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(gateway.begins.length, calls);
    assert.equal((await agent.readConversationStatus(conversationId)), "active");
    await agent.restart();
    await assert.rejects(agent.beginTurn(turnOptions(conversationId)), (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(agent.capabilities().features.turn, "unknown");
  } finally { await agent.stop(); }
});

test("uncertain Conversation create blocks a second create; confirmed active writer does not", async () => {
  const first = await fixture();
  try {
    first.gateway.queueFault("create", "active-writer");
    await assert.rejects(first.agent.createConversation(options), (error: unknown) => kind(error, "active-writer"));
    assert.equal(await first.agent.createConversation(options), "fixture-conversation-1");
  } finally { await first.agent.stop(); }

  const second = await fixture();
  try {
    second.gateway.queueFault("create", "ack-uncertain");
    await assert.rejects(second.agent.createConversation(options), (error: unknown) => kind(error, "ack-uncertain"));
    const calls = second.gateway.creates.length;
    await assert.rejects(second.agent.createConversation(options), (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(second.gateway.creates.length, calls);
  } finally { await second.agent.stop(); }
});

test("Gateway exit cannot be cleared by a direct start or restart", async () => {
  const { gateway, agent } = await fixture();
  try {
    const conversationId = await agent.createConversation(options);
    await agent.beginTurn(turnOptions(conversationId));
    gateway.exit();
    assert.equal(gateway.subscriptions.size, 0);
    await agent.start();
    assert.equal(gateway.subscriptions.size, 1);
    await assert.rejects(agent.beginTurn(turnOptions(conversationId)), (error: unknown) => kind(error, "capability-unavailable"));
    await agent.restart();
    assert.equal(agent.capabilities().features.turn, "unknown");
    await assert.rejects(agent.createConversation(options), (error: unknown) => kind(error, "capability-unavailable"));
    assert.equal(gateway.begins.length, 1);
  } finally { await agent.stop(); }
});

test("validated events retain correlation, dedupe terminal, and fail closed on altered duplicate or tool activity", async () => {
  const { gateway, agent } = await fixture();
  const events: AgentEvent[] = [];
  const unsubscribe = agent.subscribe({ event: (event) => events.push(event), request: () => undefined, exit: () => undefined });
  try {
    const conversationId = await agent.createConversation(options);
    const { turnId } = await agent.beginTurn(turnOptions(conversationId));
    const started = gateway.event(conversationId, turnId, { type: "turnStarted" }, "event-1");
    gateway.emitEvent(started);
    gateway.emitEvent(started);
    const final = gateway.event(conversationId, turnId, { type: "agentMessage", itemId: "m1", text: "answer", phase: "final_answer" }, "event-2");
    gateway.emitEvent(final);
    const terminal = gateway.event(conversationId, turnId, { type: "turnCompleted", status: "completed", error: null, providerConfirmed: true }, "event-3");
    gateway.emitEvent(terminal);
    gateway.emitEvent({ ...terminal, eventId: "event-4" });
    assert.deepEqual(events.map((event) => event.type), ["turnStarted", "itemCompleted", "turnCompleted"]);
    assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3]);
    gateway.emitEvent({ ...terminal, payload: { type: "turnCompleted", status: "completed", error: "changed", providerConfirmed: true } });
    assert.equal(events.at(-1)?.type, "protocolInvalid");
    assert.equal(agent.capabilities().features.turn, "unknown");
  } finally { unsubscribe(); await agent.stop(); }

  const second = await fixture();
  const unsafeEvents: AgentEvent[] = [];
  second.agent.subscribe({ event: (event) => unsafeEvents.push(event), request: () => undefined, exit: () => undefined });
  try {
    const id = await second.agent.createConversation(options);
    const { turnId } = await second.agent.beginTurn(turnOptions(id));
    second.gateway.emitEvent(second.gateway.event(id, turnId, { type: "turnStarted" }));
    second.gateway.emitEvent(second.gateway.event(id, turnId, { type: "toolActivity", kind: "fileChange" }));
    assert.equal(unsafeEvents.at(-1)?.type, "protocolInvalid");
  } finally { await second.agent.stop(); }
});

test("requests are bound to exact Turn, rejected on unsafe kinds, and uncertain replies are not repeated", async () => {
  const { gateway, agent } = await fixture();
  const requests: AgentRequest[] = [];
  const events: AgentEvent[] = [];
  agent.subscribe({ event: (event) => events.push(event), request: (request) => requests.push(request), exit: () => undefined });
  try {
    const id = await agent.createConversation(options);
    const { turnId } = await agent.beginTurn(turnOptions(id));
    gateway.emitEvent(gateway.event(id, turnId, { type: "turnStarted" }));
    const approval = gateway.request(id, turnId, "req-1");
    gateway.emitRequest(approval);
    assert.equal(requests.length, 1);
    await assert.rejects(agent.respondToRequest({ ...requests[0]!, turnId: "other" }, { decision: "approve" }),
      (error: unknown) => error instanceof AgentResponseFailure && error.kind === "not-sent");
    assert.equal(gateway.responses.length, 0);
    gateway.queueFault("respond", "ack-uncertain");
    await assert.rejects(agent.respondToRequest(requests[0]!, { decision: "approve" }),
      (error: unknown) => error instanceof AgentResponseFailure && error.kind === "uncertain");
    assert.equal(gateway.responses.length, 1);
    await assert.rejects(agent.respondToRequest(requests[0]!, { decision: "approve" }),
      (error: unknown) => error instanceof AgentResponseFailure && error.kind === "not-sent");
    assert.equal(gateway.responses.length, 1);
  } finally { await agent.stop(); }

  const unsafe = await fixture();
  const unsafeRequests: AgentRequest[] = [];
  const unsafeEvents: AgentEvent[] = [];
  unsafe.agent.subscribe({ event: (event) => unsafeEvents.push(event), request: (request) => unsafeRequests.push(request), exit: () => undefined });
  try {
    const id = await unsafe.agent.createConversation(options);
    const { turnId } = await unsafe.agent.beginTurn(turnOptions(id));
    unsafe.gateway.emitEvent(unsafe.gateway.event(id, turnId, { type: "turnStarted" }));
    unsafe.gateway.emitRequest(unsafe.gateway.request(id, turnId, "secret-1", "credential"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unsafeRequests.length, 0);
    assert.equal(unsafeEvents.at(-1)?.type, "protocolInvalid");
    assert.deepEqual(unsafe.gateway.responses.at(-1), { requestId: "secret-1", response: null });
  } finally { await unsafe.agent.stop(); }

  const input = await fixture();
  const inputRequests: AgentRequest[] = [];
  input.agent.subscribe({ event: () => undefined, request: (request) => inputRequests.push(request), exit: () => undefined });
  try {
    const id = await input.agent.createConversation(options);
    const { turnId } = await input.agent.beginTurn(turnOptions(id));
    input.gateway.emitEvent(input.gateway.event(id, turnId, { type: "turnStarted" }));
    input.gateway.emitRequest({
      ...input.gateway.request(id, turnId, "question-1", "userInput"),
      questions: [{ id: "q1", question: "Choose", isSecret: false, options: null }],
    });
    assert.equal(inputRequests.length, 1);
    await assert.rejects(input.agent.respondToRequest(inputRequests[0]!, {
      decision: "answer", answers: { q1: { answers: ["A"] }, extra: { answers: ["private"] } },
    }), (error: unknown) => error instanceof AgentResponseFailure && error.kind === "not-sent");
    assert.equal(input.gateway.responses.length, 0);
    await input.agent.respondToRequest(inputRequests[0]!, { decision: "answer", answers: { q1: { answers: ["A"] } } });
    assert.deepEqual(input.gateway.responses.at(-1)?.response, { decision: "answer", answers: { q1: { answers: ["A"] } } });
  } finally { await input.agent.stop(); }
});

test("duplicate, late, cross-Turn and secret requests never reach approval handlers", async () => {
  const { gateway, agent } = await fixture();
  const requests: AgentRequest[] = [];
  const events: AgentEvent[] = [];
  agent.subscribe({ event: (event) => events.push(event), request: (request) => requests.push(request), exit: () => undefined });
  try {
    const id = await agent.createConversation(options);
    const { turnId } = await agent.beginTurn(turnOptions(id));
    gateway.emitEvent(gateway.event(id, turnId, { type: "turnStarted" }));
    gateway.emitRequest(gateway.request(id, "other-turn", "cross-1"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 0);
    assert.equal(events.at(-1)?.type, "protocolInvalid");
    assert.equal(gateway.responses.length, 0);
  } finally { await agent.stop(); }

  const late = await fixture();
  const lateRequests: AgentRequest[] = [];
  const lateEvents: AgentEvent[] = [];
  late.agent.subscribe({ event: (event) => lateEvents.push(event), request: (request) => lateRequests.push(request), exit: () => undefined });
  try {
    const id = await late.agent.createConversation(options);
    const { turnId } = await late.agent.beginTurn(turnOptions(id));
    late.gateway.completeTurn(id, turnId);
    late.gateway.emitRequest(late.gateway.request(id, turnId, "late-1"));
    assert.equal(lateRequests.length, 0);
    assert.equal(lateEvents.at(-1)?.type, "protocolInvalid");
    assert.equal(late.gateway.responses.length, 0);
  } finally { await late.agent.stop(); }

  const duplicate = await fixture();
  const accepted: AgentRequest[] = [];
  const rejectedEvents: AgentEvent[] = [];
  duplicate.agent.subscribe({ event: (event) => rejectedEvents.push(event), request: (request) => accepted.push(request), exit: () => undefined });
  try {
    const id = await duplicate.agent.createConversation(options);
    const { turnId } = await duplicate.agent.beginTurn(turnOptions(id));
    duplicate.gateway.emitEvent(duplicate.gateway.event(id, turnId, { type: "turnStarted" }));
    const request = duplicate.gateway.request(id, turnId, "duplicate-1");
    duplicate.gateway.emitRequest(request);
    await duplicate.agent.respondToRequest(accepted[0]!, { decision: "deny" });
    const responsesBeforeDuplicate = duplicate.gateway.responses.length;
    duplicate.gateway.emitRequest(request);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(accepted.length, 1);
    assert.equal(rejectedEvents.at(-1)?.type, "protocolInvalid");
    assert.equal(duplicate.gateway.responses.length, responsesBeforeDuplicate);
  } finally { await duplicate.agent.stop(); }

  const secret = await fixture();
  const secretRequests: AgentRequest[] = [];
  secret.agent.subscribe({ event: () => undefined, request: (request) => secretRequests.push(request), exit: () => undefined });
  try {
    const id = await secret.agent.createConversation(options);
    const { turnId } = await secret.agent.beginTurn(turnOptions(id));
    secret.gateway.emitEvent(secret.gateway.event(id, turnId, { type: "turnStarted" }));
    const question = { ...secret.gateway.request(id, turnId, "secret-2", "userInput"),
      questions: [{ id: "q1", question: "secret fixture", isSecret: true, options: null }] };
    secret.gateway.emitRequest(question);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(secretRequests.length, 0);
    assert.deepEqual(secret.gateway.responses.at(-1), { requestId: "secret-2", response: null });
  } finally { await secret.agent.stop(); }

  const fileChange = await fixture();
  const fileChangeRequests: AgentRequest[] = [];
  const fileChangeEvents: AgentEvent[] = [];
  fileChange.agent.subscribe({
    event: (event) => fileChangeEvents.push(event),
    request: (request) => fileChangeRequests.push(request), exit: () => undefined,
  });
  try {
    const id = await fileChange.agent.createConversation(options);
    const { turnId } = await fileChange.agent.beginTurn(turnOptions(id));
    fileChange.gateway.emitEvent(fileChange.gateway.event(id, turnId, { type: "turnStarted" }));
    fileChange.gateway.emitRequest({
      ...fileChange.gateway.request(id, turnId, "file-change-1", "fileChangeApproval"),
      filePaths: ["/fixture/output.txt"],
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fileChangeRequests.length, 0);
    assert.equal(fileChangeEvents.at(-1)?.type, "protocolInvalid");
    assert.deepEqual(fileChange.gateway.responses.at(-1), { requestId: "file-change-1", response: null });
  } finally { await fileChange.agent.stop(); }
});

test("bounded event history fails closed instead of dropping terminal or approval events", async () => {
  const { gateway, agent } = await fixture();
  let invalid = 0;
  agent.subscribe({ event: (event) => { if (event.type === "protocolInvalid") invalid += 1; }, request: () => undefined, exit: () => undefined });
  try {
    const id = await agent.createConversation(options);
    const { turnId } = await agent.beginTurn(turnOptions(id));
    gateway.emitEvent(gateway.event(id, turnId, { type: "turnStarted" }));
    for (let index = 0; index < 4_100; index += 1) {
      gateway.emitEvent(gateway.event(id, turnId, { type: "messageDelta", itemId: "m", delta: "x" }));
    }
    gateway.emitEvent(gateway.event(id, turnId, { type: "turnCompleted", status: "completed", error: null, providerConfirmed: true }));
    assert.equal(invalid, 1);
    assert.equal(agent.capabilities().features.turn, "unknown");
    await assert.rejects(agent.beginTurn(turnOptions(id)), (error: unknown) => kind(error, "capability-unavailable"));
  } finally { await agent.stop(); }
});

test("confirmed missing does not poison the instance; release never archives or deletes history", async () => {
  const { gateway, agent } = await fixture();
  try {
    await assert.rejects(agent.resumeConversation("absent", options), (error: unknown) => kind(error, "conversation-missing"));
    const id = await agent.createConversation(options);
    assert.equal(await agent.releaseConversation(id), "unsubscribed");
    assert.deepEqual(gateway.releases, [id]);
    assert.equal(gateway.archives, 0);
    await assert.rejects(agent.archiveConversation(id), (error: unknown) => kind(error, "capability-unavailable"));
  } finally { await agent.stop(); }
});

test("persisted Turn inspection requires the requested conversation and provider-confirmed terminal", async () => {
  const { gateway, agent } = await fixture();
  try {
    const id = await agent.createConversation(options);
    const { turnId } = await agent.beginTurn(turnOptions(id));
    gateway.completeTurn(id, turnId);
    assert.equal((await agent.inspectPersistedTurn(id, turnId))?.status, "completed");
    gateway.turns.set(turnId, { conversationId: "other-conversation", id: turnId, status: "completed", items: [], error: null, providerConfirmed: true });
    await assert.rejects(agent.inspectPersistedTurn(id, turnId), (error: unknown) => kind(error, "protocol-invalid"));
  } finally { await agent.stop(); }
});

test("T5-A keeps production runtime and configuration Codex-only", async () => {
  const runtime = await readFile(new URL("../../src/runtime/app.ts", import.meta.url), "utf8");
  const config = await readFile(new URL("../../src/config/schema.ts", import.meta.url), "utf8");
  assert.doesNotMatch(runtime, /adapters\/workbuddy|WorkBuddyFixtureAgentAdapter/u);
  assert.doesNotMatch(config, /workbuddyGateway|workbuddyAgent/u);
  const factory = await readFile(new URL("../../src/runtime/member-agent.ts", import.meta.url), "utf8");
  assert.match(runtime, /memberAgentFactory\(chat,/u);
  assert.doesNotMatch(factory, /adapters\/workbuddy|WorkBuddyFixtureAgentAdapter/u);
  assert.match(factory, /const client = new CodexAppServerClient\(/u);
  assert.match(factory, /new CodexAgentAdapter\(client,/u);
});
