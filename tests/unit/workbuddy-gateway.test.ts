import assert from "node:assert/strict";
import test from "node:test";
import {
  GatewayFailure, parseGatewayConversationId, parseGatewayEvent, parseGatewayHello,
  parseGatewayRequest, parseGatewayTurn,
} from "../../src/adapters/workbuddy/gateway.js";
import { FakeWorkBuddyGateway } from "../fakes/workbuddy-gateway.js";

function invalidProtocol(error: unknown): boolean {
  return error instanceof GatewayFailure && error.kind === "protocol-invalid";
}

test("Gateway V0 schemas accept only the internal fixture envelope", () => {
  const gateway = new FakeWorkBuddyGateway();
  assert.equal(parseGatewayHello(gateway.hello).contract.major, 0);
  assert.throws(() => parseGatewayHello({ ...gateway.hello, source: "official-versioned" }), invalidProtocol);
  assert.throws(() => parseGatewayHello({ ...gateway.hello, features: { conversation: "granted" } }), invalidProtocol);
  assert.throws(() => parseGatewayHello({ ...gateway.hello, features: { unexpectedTool: "supported" } }), invalidProtocol);
  assert.throws(() => parseGatewayHello({ ...gateway.hello, accessToken: "must-not-pass" }), invalidProtocol);
  assert.throws(() => parseGatewayConversationId({ id: "fixture", secret: "must-not-pass" }), invalidProtocol);
});

test("Gateway V0 rejects unsafe event, request and terminal shapes before mapping", () => {
  const gateway = new FakeWorkBuddyGateway();
  const event = gateway.event("conversation-1", "turn-1", { type: "agentMessage", itemId: "m1", text: "safe", phase: "final_answer" });
  assert.equal(parseGatewayEvent(event).payload.type, "agentMessage");
  assert.throws(() => parseGatewayEvent({ ...event, payload: { type: "unknownTool", command: "run" } }), invalidProtocol);
  assert.throws(() => parseGatewayEvent({ ...event, payload: { ...event.payload, hiddenPath: "/private" } }), invalidProtocol);
  assert.throws(() => parseGatewayEvent({ ...event, conversationId: null }), invalidProtocol);
  assert.throws(() => parseGatewayEvent({ ...event, eventId: null }), invalidProtocol);

  const request = gateway.request("conversation-1", "turn-1", "request-1");
  assert.equal(parseGatewayRequest(request).kind, "commandApproval");
  assert.throws(() => parseGatewayRequest({ ...request, command: null }), invalidProtocol);
  assert.throws(() => parseGatewayRequest({ ...request, kind: "userInput", questions: [] }), invalidProtocol);

  assert.throws(() => parseGatewayTurn({ conversationId: "conversation-1", id: "turn-1", status: "completed", items: [], error: null, providerConfirmed: false }), invalidProtocol);
  assert.throws(() => parseGatewayTurn({ conversationId: "conversation-1", id: "turn-1", status: "inProgress", items: [], error: null, providerConfirmed: true }), invalidProtocol);
  assert.throws(() => parseGatewayTurn({ conversationId: "conversation-1", id: "turn-1", status: "completed", items: [{ type: "fileChange", path: "/private" }], error: null, providerConfirmed: true }), invalidProtocol);
});

test("Fake Gateway distinguishes a definite pre-send failure from an accepted request with lost ACK", async () => {
  const gateway = new FakeWorkBuddyGateway();
  await gateway.start();
  gateway.queueFault("create", "not-sent");
  await assert.rejects(gateway.createConversation({ cwd: "/fixture", mode: "analyze" }), (error: unknown) => error instanceof GatewayFailure && error.kind === "not-sent");
  assert.equal(gateway.statuses.size, 0);

  gateway.queueFault("create", "ack-uncertain");
  await assert.rejects(gateway.createConversation({ cwd: "/fixture", mode: "analyze" }), (error: unknown) => error instanceof GatewayFailure && error.kind === "ack-uncertain");
  assert.equal(gateway.statuses.size, 1);
  await gateway.stop();
});
