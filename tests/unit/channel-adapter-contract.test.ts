import assert from "node:assert/strict";
import test from "node:test";
import { genericEventKey, deployedWeComEventKey, projectChannelMessage, projectChannelInteraction } from "../../src/channels/projection.js";
import { durableTarget, parseDurableTarget, serializeDurableTarget } from "../../src/channels/target.js";
import { effectiveCapability } from "../legacy/presentation/capabilities.js";
import type { ChannelIdentity, InboundChannelEvent } from "../../src/channels/types.js";
import { requireAccepted } from "../../src/delivery/channel-send.js";
import { FakeChannelAdapter } from "../fakes/channel.js";

const identity: ChannelIdentity = {
  installationId: "installation", channelKind: "wecom", channelAccountId: "bot",
  conversation: { kind: "direct", id: "user" }, senderIdentityId: "user",
};

function message(parts: Extract<InboundChannelEvent, { kind: "message" }>["parts"]): Extract<InboundChannelEvent, { kind: "message" }> {
  return { kind: "message", identity, providerMessageId: "M-1", occurredAt: "2026-09-28T00:00:00.000Z",
    timeSource: "provider", parts, eventRef: "opaque-diagnostic" };
}

test("channel keys preserve deployed WeCom claims and length-prefix future namespaces", () => {
  const event = message([{ kind: "text", text: "hi", source: "typed", ordinal: 0 }]);
  assert.equal(deployedWeComEventKey(event), "installation|bot|M-1");
  const card: Extract<InboundChannelEvent, { kind: "interaction" }> = {
    kind: "interaction", identity, providerEventId: "E-1", cardInstanceId: "C-1", actionKey: "K-1",
    selectedItems: [], occurredAt: event.occurredAt, timeSource: "provider", eventRef: "opaque-card",
  };
  assert.equal(deployedWeComEventKey(card), "installation|bot|card|E-1");
  assert.notEqual(genericEventKey(event), genericEventKey({ ...event, identity: { ...identity, channelKind: "fake" } }));
  assert.notEqual(genericEventKey(event), genericEventKey({ ...event, identity: { ...identity, channelAccountId: "bot|M-1" } }));
});

test("ordered parts retain message shape while compatibility projection rejects incomplete media", () => {
  const media = { handle: "opaque-media", expiresAt: "2099-01-01T00:00:00.000Z", mediaKind: "file" as const };
  const event = message([
    { kind: "media", media, origin: "body", name: "notes.txt", ordinal: 2 },
    { kind: "text", text: "first", source: "mixed", ordinal: 0 },
    { kind: "text", text: "second", source: "mixed", ordinal: 3 },
    { kind: "quote", text: "引用内容：previous", ordinal: 4 },
    { kind: "unsupported", providerType: "incomplete-media", ordinal: 5 },
  ]);
  const projected = projectChannelMessage(event);
  assert.equal(projected.text, "first\nsecond\n\n引用内容：previous");
  assert.equal(projected.attachments.length, 1);
  assert.equal(projected.attachments[0]?.mediaRef?.handle, "opaque-media");
  assert.equal(projected.unsupportedType, "incomplete-media");
  assert.equal(projected.rawReplyContext, undefined);
  assert.equal(projected.attachments[0]?.url, undefined);
  assert.throws(() => projectChannelMessage(message([
    { kind: "text", text: "a", source: "typed", ordinal: 0 },
    { kind: "text", text: "b", source: "typed", ordinal: 0 },
  ])), /part order/);
});

test("card interaction projects identity and one-use selections without provider context", () => {
  const event: Extract<InboundChannelEvent, { kind: "interaction" }> = {
    kind: "interaction", identity, providerEventId: "E-2", cardInstanceId: "C-2", actionKey: "K-2",
    selectedItems: [{ questionKey: "mode", optionIds: ["safe"] }],
    occurredAt: "2026-09-28T00:00:00.000Z", timeSource: "provider", eventRef: "opaque-event",
  };
  const projected = projectChannelInteraction(event);
  assert.equal(projected.senderId, "user");
  assert.deepEqual(projected.selectedItems, [{ questionKey: "mode", optionIds: ["safe"] }]);
  assert.equal(projected.rawReplyContext, undefined);
});

test("durable targets accept only exact, stable direct identities", () => {
  const serialized = serializeDurableTarget(durableTarget(identity));
  assert.deepEqual(parseDurableTarget(serialized), durableTarget(identity));
  assert.throws(() => parseDurableTarget(serialized.replace('"version":1', '"version":2')), /Unsupported/);
  assert.throws(() => parseDurableTarget(serialized.replace('"mode":"proactive"', '"mode":"reply"')), /Unsupported/);
  assert.throws(() => parseDurableTarget(serialized.slice(0, -1) + ',"responseUrl":"secret"}'), /shape/);
  assert.throws(() => durableTarget({ ...identity, conversation: { kind: "group", id: "room" } }), /direct/);
});

test("capability intersection fails closed on unknown, expiry and declaration gaps", () => {
  const evidence = { id: "C-COMBINED-CARD", provider: "wecom", sdkVersion: "1.0.7",
    declared: true, implemented: true, configured: true, verification: "VERIFIED" as const,
    source: "native-visual-probe", observedAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2026-10-01T00:00:00.000Z" };
  const at = new Date("2026-09-28T00:00:00.000Z").getTime();
  assert.deepEqual(effectiveCapability(evidence, at), { usable: true, reasonCode: "available" });
  assert.equal(effectiveCapability({ ...evidence, declared: false }, at).reasonCode, "not-declared");
  assert.equal(effectiveCapability({ ...evidence, verification: "UNKNOWN" }, at).reasonCode, "unverified");
  assert.equal(effectiveCapability(evidence, new Date(evidence.expiresAt).getTime()).reasonCode, "expired");
});

test("Fake Channel observes one inbound subscriber, owner-bound media and all four receipts", async () => {
  const fake = new FakeChannelAdapter();
  const observed: string[] = [];
  fake.onInbound(async (event) => { observed.push(event.kind); });
  assert.throws(() => fake.onInbound(async () => undefined), /one|duplicate/);
  await fake.start(); await fake.start();
  await fake.publish(message([{ kind: "text", text: "hello", source: "typed", ordinal: 0 }]));
  assert.deepEqual(observed, ["message"]);
  fake.addMedia("H-1", identity, Buffer.from("content"));
  const ref = { handle: "H-1", mediaKind: "file" as const, expiresAt: "2099-01-01T00:00:00.000Z" };
  await assert.rejects(fake.fetchMedia(ref, { ...identity, senderIdentityId: "intruder" }), /unavailable/);
  assert.equal(Buffer.from((await fake.fetchMedia(ref, identity)).bytes).toString(), "content");
  await assert.rejects(fake.fetchMedia(ref, identity), /unavailable/);
  for (const outcome of ["ACKED", "NOT_SENT", "REJECTED", "UNCERTAIN"] as const) {
    const receipt = outcome === "ACKED" ? { outcome } : { outcome, reasonCode: "fixture" };
    if (outcome === "ACKED") assert.doesNotThrow(() => requireAccepted(receipt));
    else assert.throws(() => requireAccepted(receipt), /Channel/);
  }
  await fake.stop(); await fake.stop();
  assert.equal(fake.health().state, "STOPPED");
});
