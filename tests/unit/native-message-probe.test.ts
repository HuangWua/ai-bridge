import assert from "node:assert/strict";
import test from "node:test";
import AiBot from "@wecom/aibot-node-sdk";
import { NativeMessageProbe } from "../legacy/testing/native-message-probe.js";

function fixture() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const ack = { errcode: 0, headers: { req_id: "ack" } };
  const transport = Object.fromEntries(["replyStream", "replyTemplateCard", "replyStreamWithCard", "sendMessage", "updateTemplateCard", "sendMediaMessage"].map((method) => [method, async (...args: unknown[]) => {
    calls.push({ method, args }); return ack;
  }]));
  transport.uploadMedia = async (...args: unknown[]) => { calls.push({ method: "uploadMedia", args }); return { media_id: "media" } as never; };
  return { calls, transport };
}
function message(content: string, overrides = {}) {
  return { headers: { req_id: "inbound" }, body: { msgid: "message", aibotid: "bot", chattype: "single", from: { userid: "user" }, msgtype: "text", text: { content }, ...overrides } } as never;
}
function event(probe: NativeMessageProbe, id: string, kind: string, overrides = {}) {
  return { headers: { req_id: id }, body: { msgid: id, aibotid: "bot", chattype: "single", from: { userid: "user" }, msgtype: "event",
    event: { eventtype: "template_card_event", template_card_event: { task_id: `${probe.cardId}-APPROVAL`, event_key: `K-${probe.nonce}-${kind}` } }, ...overrides } } as never;
}

test("native probe requires exact nonce, bot, sender and single chat before any send", async () => {
  const { calls, transport } = fixture();
  const probe = new NativeMessageProbe(transport as never, "bot", "user", false);
  await probe.message(message("hello"));
  await probe.message(message(probe.command, { aibotid: "other" }));
  await probe.message(message(probe.command, { from: { userid: "other" } }));
  await probe.message(message(probe.command, { chattype: "group" }));
  assert.equal(calls.length, 0);
  await probe.message(message(probe.command));
  await probe.message(message(probe.command));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.args[1], calls[1]!.args[1]);
  assert.equal(calls[0]!.args[3], false);
  assert.equal(calls[1]!.args[3], true);
  assert.equal(calls[1]!.args.length, 4);
  assert.doesNotMatch(JSON.stringify(calls), /emphasis_content/);
});

test("native probe isolates proactive fixtures, single decision, callback duplicate and expiry", async () => {
  const { calls, transport } = fixture();
  let now = Date.now();
  const probe = new NativeMessageProbe(transport as never, "bot", "user", true, undefined, () => now);
  await probe.message(message(probe.command));
  assert.deepEqual(calls.map((call) => call.method), ["replyStreamWithCard", "replyStreamWithCard", "sendMessage", "uploadMedia", "sendMediaMessage"]);
  await probe.interaction(event(probe, "evt-1", "allow", { from: { userid: "intruder" } }));
  assert.equal(calls.length, 5);
  await probe.interaction(event(probe, "evt-1", "allow"));
  await probe.interaction(event(probe, "evt-1", "allow"));
  assert.equal(calls.length, 6);
  await probe.interaction(event(probe, "evt-2", "deny"));
  assert.match(JSON.stringify(calls[6]!.args), /模拟允许/);
  assert.doesNotMatch(JSON.stringify(calls[6]!.args), /emphasis_content/);
  now += 11 * 60_000;
  await probe.interaction(event(probe, "evt-3", "status"));
  assert.equal(calls.length, 7);
});

test("uncertain first ACK is not retried or followed by a finishing frame", async () => {
  const { calls, transport } = fixture();
  transport.replyStreamWithCard = async () => { throw new Error("ACK timeout token=never-log-this"); };
  const probe = new NativeMessageProbe(transport as never, "bot", "user", false);
  await probe.message(message(probe.command));
  assert.equal(calls.length, 0);
  assert.equal(probe.evidence[0]?.result, "uncertain");
  assert.doesNotMatch(JSON.stringify(probe.evidence), /never-log-this/);
});

test("final-card probe sends one card only on its terminal combined frame", async () => {
  const { calls, transport } = fixture();
  const probe = new NativeMessageProbe(transport as never, "bot", "user", false, undefined, Date.now, true);
  await probe.message(message(probe.command));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.args[4], undefined);
  assert.equal(typeof (calls[1]!.args[4] as { templateCard?: unknown })?.templateCard, "object");
});

test("minimal SDK example uses only the documented sample fields and an observable first frame", async () => {
  const { calls, transport } = fixture();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const probe = new NativeMessageProbe(transport as never, "bot", "user", false, undefined, Date.now, false, "combined-minimal", () => barrier);
  const sending = probe.message(message(probe.command));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const card = (calls[0]!.args[4] as { templateCard: object }).templateCard;
  assert.deepEqual(Object.keys(card).sort(), ["button_list", "card_type", "main_title", "task_id"]);
  release();
  await sending;
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.args[4], undefined);
});

test("passive card comparison sends exactly one card and no stream or media", async () => {
  const { calls, transport } = fixture();
  const probe = new NativeMessageProbe(transport as never, "bot", "user", false, undefined, Date.now, false, "passive-card");
  await probe.message(message(probe.command));
  assert.deepEqual(calls.map((call) => call.method), ["replyTemplateCard"]);
});

test("independent stable task card is authorized separately and never appended to the stream", async () => {
  const { calls, transport } = fixture();
  assert.throws(() => new NativeMessageProbe(transport as never, "bot", "user", false, undefined, Date.now, false, "independent-card"), /authorization/);
  const probe = new NativeMessageProbe(transport as never, "bot", "user", true, undefined, Date.now, false, "independent-card");
  await probe.message(message(probe.command));
  assert.deepEqual(calls.map((call) => call.method), ["replyStream", "sendMessage", "replyStream"]);
  assert.equal(calls[0]!.args[1], calls[2]!.args[1]);
  assert.equal(calls[2]!.args[3], true);
  assert.equal(calls[1]!.args[0], "user");
  const body = { event: { eventtype: "template_card_event", template_card_event: { task_id: probe.cardId, event_key: `K-${probe.nonce}-status` } } };
  await probe.interaction(event(probe, "status-1", "status", body));
  assert.equal(calls[3]!.method, "updateTemplateCard");
  assert.match(JSON.stringify(calls[3]!.args), /测试状态快照/);
});

test("independent-card uncertainty is not retried and does not suppress final text", async () => {
  const { calls, transport } = fixture();
  transport.sendMessage = async () => { throw new Error("ACK timeout"); };
  const probe = new NativeMessageProbe(transport as never, "bot", "user", true, undefined, Date.now, false, "independent-card");
  await probe.message(message(probe.command));
  assert.deepEqual(calls.map((call) => call.method), ["replyStream", "replyStream"]);
  assert.equal(probe.evidence.find((entry) => entry.step === "proactive.task-card")?.result, "uncertain");
  assert.equal(probe.evidence.at(-1)?.step, "plain.final");
});

test("installed SDK serializes both combined frames with the original request and a single top-level card", async () => {
  // Never connect: intercept the public reply boundary, not a real WebSocket.
  const client = new AiBot.WSClient({ botId: "test", secret: "test-fixture-not-a-credential" });
  const wires: Array<{ reqId: string; body: any }> = [];
  client.reply = async (frame, body) => { wires.push({ reqId: frame.headers.req_id, body }); return { errcode: 0, headers: frame.headers }; };
  const probe = new NativeMessageProbe(client, "bot", "user", false, undefined, Date.now, false, "combined-minimal");
  await probe.message(message(probe.command));
  assert.equal(wires.length, 2);
  assert.deepEqual(wires.map((wire) => wire.reqId), ["inbound", "inbound"]);
  assert.deepEqual(wires.map((wire) => wire.body.msgtype), ["stream_with_template_card", "stream_with_template_card"]);
  assert.equal(wires[0]!.body.template_card.card_type, "button_interaction");
  assert.equal(wires[1]!.body.template_card, undefined);
  assert.equal(wires[0]!.body.stream.id, wires[1]!.body.stream.id);
  assert.equal(wires[1]!.body.stream.finish, true);
});
