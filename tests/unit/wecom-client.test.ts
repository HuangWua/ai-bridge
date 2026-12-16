import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ClientRequest } from "node:http";
import https from "node:https";
import test from "node:test";
import { BridgeWSClient } from "../../src/adapters/wecom/sdk.js";
import { normalize, postResponseUrl, sendReplyWithFallback, WeComReplyChannel, WeComBotClient } from "../../src/adapters/wecom/client.js";
import { DeliveryFailure } from "../../src/adapters/wecom/types.js";
import { createLogger } from "../../src/utils/logger.js";
import { captureLogger, testConfig, waitFor } from "../helpers.js";
import { projectChannelMessage } from "../../src/channels/projection.js";
import type { ChannelDelivery, InboundChannelEvent } from "../../src/channels/types.js";

function frame(overrides: Record<string, unknown> = {}) {
  return {
    headers: { req_id: "request-1" },
    body: {
      msgid: "event-1",
      create_time: Date.now(),
      aibotid: "bot",
      chattype: "single",
      from: { userid: "user-1" },
      msgtype: "event",
      event: { eventtype: "template_card_event", event_key: "K_ABC123", task_id: "C-ABC123" },
      ...overrides,
    },
  };
}

function messageFrame(overrides: Record<string, unknown> = {}) {
  return {
    headers: { req_id: "request-message-1" },
    body: {
      msgid: "message-1",
      create_time: Date.now(),
      aibotid: "bot",
      chattype: "single",
      from: { userid: "user-1" },
      msgtype: "text",
      text: { content: "你好" },
      ...overrides,
    },
  };
}

test("message normalization captures response URLs, voice text, quoted media, and unsupported video", () => {
  const voice = normalize(messageFrame({
    msgtype: "voice",
    voice: { content: "语音转写内容" },
    response_url: "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=secret",
    quote: { msgtype: "file", file: { url: "https://wework.qpic.cn/file", aeskey: "key", filename: "quoted.txt" } },
  }) as never);
  assert.match(voice.text ?? "", /语音转写内容/u);
  assert.equal(voice.attachments[0]?.originalName, "quoted.txt");
  assert.ok(new Date(voice.attachments[0]?.urlExpiresAt ?? 0).getTime() > Date.now());
  assert.match(voice.responseUrl ?? "", /^https:\/\/qyapi\.weixin\.qq\.com\//u);

  const video = normalize(messageFrame({ msgtype: "video", video: { url: "https://wework.qpic.cn/video", aeskey: "key" } }) as never);
  assert.equal(video.unsupportedType, "video");
  assert.deepEqual(video.attachments, []);
});

test("WeCom retries when the WebSocket handshake times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempts: Array<{ request: EventEmitter; timeout: number | undefined }> = [];
  // Intercept the actual SDK handshake request before it can open a socket.
  t.mock.method(https, "request", (options: https.RequestOptions) => {
    const request = Object.assign(new EventEmitter(), { end() {}, setHeader() {}, abort() {} });
    attempts.push({ request, timeout: options.timeout });
    return request as unknown as ClientRequest;
  });

  const bot = new WeComBotClient(testConfig(process.cwd(), "/unused-state"), "bot", "fixture-secret", createLogger("silent"));
  const startupFailed = assert.rejects(bot.start(), /WeCom authentication timed out/);
  try {
    assert.deepEqual(attempts.map(({ timeout }) => timeout), [10_000]);
    attempts[0]!.request.emit("timeout");
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
    assert.deepEqual(attempts.map(({ timeout }) => timeout), [10_000, 10_000]);
  } finally {
    t.mock.timers.tick(20_000);
    await startupFailed;
  }
});

test("WeCom SDK boundary emits ordered opaque events and rejects malformed identities and media", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const { logger, records } = captureLogger();
  const bot = new WeComBotClient(config, "bot", "fixture-secret", logger);
  const transport = (bot as unknown as { client: { emit: (name: string, frame: unknown) => boolean } }).client;
  const events: InboundChannelEvent[] = [];
  const unsubscribe = bot.onInbound(async (event) => { events.push(event); });
  try {
    const mixed = messageFrame({ msgtype: "mixed", text: undefined,
      mixed: { msg_item: [
        { msgtype: "text", text: { content: "first" } },
        { msgtype: "image", image: { url: "https://example.invalid/hidden-media", aeskey: "hidden-key" } },
        { msgtype: "text", text: { content: "second" } },
      ] },
      quote: { msgtype: "text", text: { content: "quoted" } },
    });
    transport.emit("message", mixed);
    await waitFor(() => events.length === 1);
    const event = events[0]!;
    assert.equal(event.kind, "message");
    if (event.kind !== "message") return;
    assert.deepEqual(event.parts.map((part) => part.kind), ["text", "media", "text", "quote"]);
    assert.deepEqual(event.parts.map((part) => part.ordinal), [0, 1, 2, 3]);
    assert.equal(event.identity.channelAccountId, "bot");
    assert.equal(event.identity.conversation.id, "user-1");
    assert.equal(event.reply?.actions.includes("stream"), true);
    assert.doesNotMatch(JSON.stringify(event), /hidden-media|hidden-key|request-message-1|response_url/u);

    for (const invalid of [
      messageFrame({ aibotid: "" }), messageFrame({ msgid: "" }),
      messageFrame({ chattype: "unknown" }), messageFrame({ from: {} }),
    ]) transport.emit("message", invalid);
    transport.emit("message", { ...messageFrame(), headers: {} });
    assert.equal(events.length, 1);
    transport.emit("message", messageFrame({ msgid: "missing-media", msgtype: "image", image: { url: "https://example.invalid/media" } }));
    await waitFor(() => events.length === 2);
    assert.equal(events[1]?.kind, "message");
    if (events[1]?.kind === "message") assert.equal(events[1].parts[0]?.kind, "unsupported");
    transport.emit("message", messageFrame({ msgid: "missing-time", create_time: undefined,
      text: { content: "private-timestamp-fixture" } }));
    await waitFor(() => events.length === 3);
    assert.equal(events[2]?.kind, "message");
    if (events[2]?.kind === "message") {
      assert.equal(events[2].timeSource, "received");
      assert.equal(events[2].reply, undefined);
    }
    transport.emit("message", messageFrame({ msgid: "expired-reply", create_time: Date.now() - 61 * 60_000 }));
    await waitFor(() => events.length === 4);
    assert.equal(events[3]?.kind, "message");
    if (events[3]?.kind === "message") assert.equal(events[3].reply, undefined);
    assert.ok(records.some((record) => record.event === "channel.reply.capability_unavailable"
      && record.reason === "provider-timestamp-unverified" && record.timestampType === "undefined"));
    assert.ok(records.some((record) => record.event === "channel.reply.capability_unavailable"
      && record.reason === "provider-timestamp-expired" && record.timestampType === "number"));
    assert.equal(records.some((record) => JSON.stringify(record).includes("hidden-key")), false);
    assert.equal(records.some((record) => JSON.stringify(record).includes("private-timestamp-fixture")), false);
  } finally {
    unsubscribe();
    await bot.stop();
  }
});

test("authenticated live callbacks without create_time retain bounded passive replies and media", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"));
  const transport = (bot as unknown as { client: {
    emit: (name: string, frame?: unknown) => boolean;
    isConnected: boolean;
    replyStream: (...args: unknown[]) => Promise<unknown>;
  } }).client;
  Object.defineProperty(transport, "isConnected", { configurable: true, get: () => true });
  let replies = 0;
  transport.replyStream = async () => { replies++; return { errcode: 0 }; };
  let downloads = 0;
  Object.assign(bot, { mediaDownloader: { async download() {
    downloads++;
    return { buffer: Buffer.from("fixture-media"), filename: "safe.png", contentType: "image/png" };
  } } });
  const events: InboundChannelEvent[] = [];
  bot.onInbound(async (event) => { events.push(event); });
  try {
    transport.emit("authenticated");
    transport.emit("message", messageFrame({ msgid: "live-no-time", create_time: undefined,
      text: { content: "/help" },
      response_url: "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=fixture" }));
    await waitFor(() => events.length === 1);
    const textEvent = events[0]!;
    assert.equal(textEvent.kind, "message");
    if (textEvent.kind !== "message" || !textEvent.reply) return;
    assert.equal(textEvent.timeSource, "received");
    assert.ok(new Date(textEvent.reply.expiresAt).getTime() - new Date(textEvent.occurredAt).getTime() <= 15 * 60_000);
    assert.equal(JSON.stringify(textEvent).includes("response?token"), false);
    assert.equal((await bot.send({ kind: "reply-text", markdown: "ready",
      target: { mode: "reply", identity: textEvent.identity, capability: textEvent.reply },
      tracking: { kind: "best-effort", operationRef: "live-no-time" } })).outcome, "ACKED");
    assert.equal(replies, 1);

    transport.emit("message", messageFrame({ msgid: "live-media-no-time", create_time: undefined,
      msgtype: "image", image: { url: "https://example.invalid/media", aeskey: "fixture-key" } }));
    await waitFor(() => events.length === 2);
    const mediaEvent = events[1]!;
    assert.equal(mediaEvent.kind, "message");
    if (mediaEvent.kind !== "message") return;
    const part = mediaEvent.parts[0]!;
    assert.equal(part.kind, "media");
    if (part.kind !== "media") return;
    assert.ok(new Date(part.media.expiresAt).getTime() - new Date(mediaEvent.occurredAt).getTime() <= 2 * 60_000);
    assert.equal(Buffer.from((await bot.fetchMedia(part.media, mediaEvent.identity)).bytes).toString(), "fixture-media");
    assert.equal(downloads, 1);

    transport.emit("message", messageFrame({ msgid: "malformed-time", create_time: "yesterday" }));
    transport.emit("message", messageFrame({ msgid: "stale-time", create_time: Date.now() - 61 * 60_000,
      msgtype: "image", image: { url: "https://example.invalid/media", aeskey: "fixture-key" } }));
    await waitFor(() => events.length === 4);
    assert.equal(events[2]?.kind === "message" ? events[2].reply : undefined, undefined);
    assert.equal(events[3]?.kind === "message" ? events[3].reply : undefined, undefined);
    assert.equal(events[3]?.kind === "message" ? events[3].parts[0]?.kind : undefined, "unsupported");

    transport.emit("disconnected", "fixture");
    transport.emit("message", messageFrame({ msgid: "disconnected-no-time", create_time: undefined,
      msgtype: "image", image: { url: "https://example.invalid/media", aeskey: "fixture-key" } }));
    await waitFor(() => events.length === 5);
    assert.equal(events[4]?.kind === "message" ? events[4].reply : undefined, undefined);
    assert.equal(events[4]?.kind === "message" ? events[4].parts[0]?.kind : undefined, "unsupported");
    assert.equal(downloads, 1);
  } finally {
    await bot.stop();
  }
});

test("WeCom opaque media handles bind identity, expire on stop, and never fetch twice", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"));
  const transport = (bot as unknown as { client: { emit: (name: string, frame: unknown) => boolean } }).client;
  let downloads = 0;
  Object.assign(bot, { mediaDownloader: { async download() {
    downloads++;
    return { buffer: Buffer.from("fixture-media"), filename: "safe.png", contentType: "image/png" };
  } } });
  const events: InboundChannelEvent[] = [];
  bot.onInbound(async (event) => { events.push(event); });
  transport.emit("message", messageFrame({ msgtype: "image", image: { url: "https://example.invalid/media", aeskey: "fixture-key" } }));
  await waitFor(() => events.length === 1);
  const event = events[0]!;
  assert.equal(event.kind, "message");
  if (event.kind !== "message") return;
  const part = event.parts[0]!;
  assert.equal(part.kind, "media");
  if (part.kind !== "media") return;
  await assert.rejects(bot.fetchMedia(part.media, { ...event.identity, senderIdentityId: "intruder" }), /bound/);
  assert.equal(Buffer.from((await bot.fetchMedia(part.media, event.identity)).bytes).toString(), "fixture-media");
  await assert.rejects(bot.fetchMedia(part.media, event.identity), /missing/);
  assert.equal(downloads, 1);
  transport.emit("message", messageFrame({ msgid: "media-second", msgtype: "image",
    image: { url: "https://example.invalid/media", aeskey: "fixture-key" } }));
  await waitFor(() => events.length === 2);
  const second = events[1]!;
  assert.equal(second.kind, "message");
  if (second.kind === "message" && second.parts[0]?.kind === "media") {
    await bot.stop();
    await assert.rejects(bot.fetchMedia(second.parts[0].media, second.identity), /missing/);
  }
  assert.equal(downloads, 1);
});

test("WeCom Channel send returns four receipts and finalizes a logical stream once", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"));
  const transport = (bot as unknown as { client: { emit: (name: string, frame: unknown) => boolean } }).client;
  Object.defineProperty(bot, "connected", { configurable: true, get: () => true });
  let failure: DeliveryFailure | null = null;
  let calls = 0;
  Object.assign(transport, { async replyStream() {
    calls++;
    if (failure) throw failure;
  } });
  const events: InboundChannelEvent[] = [];
  bot.onInbound(async (event) => { events.push(event); });
  try {
    transport.emit("message", messageFrame());
    await waitFor(() => events.length === 1);
    const event = events[0]!;
    assert.equal(event.kind, "message");
    if (event.kind !== "message" || !event.reply) return;
    const target = { mode: "reply" as const, identity: event.identity, capability: event.reply };
    const tracking = { kind: "best-effort" as const, operationRef: "fixture" };
    const delivery: ChannelDelivery = { kind: "reply-text", target, tracking, markdown: "hello" };
    assert.equal((await bot.send(delivery)).outcome, "ACKED");
    for (const [kind, expected] of [["not-sent", "NOT_SENT"], ["rejected", "REJECTED"], ["uncertain", "UNCERTAIN"]] as const) {
      failure = new DeliveryFailure("fixture", kind);
      assert.equal((await bot.send(delivery)).outcome, expected);
    }
    failure = null;
    const frame: ChannelDelivery = { kind: "stream-frame", target, tracking, streamKey: "logical", markdown: "done", final: true };
    assert.equal((await bot.send(frame)).outcome, "ACKED");
    assert.equal((await bot.send(frame)).outcome, "NOT_SENT");
    assert.equal(calls, 5);
    assert.equal((await bot.send({ ...delivery, target: { ...target,
      identity: { ...target.identity, channelAccountId: "other-bot" } } })).outcome, "NOT_SENT");
    assert.equal(calls, 5);

    const original = "结果".repeat(1000);
    let received = "";
    Object.assign(transport, { async replyStream(_frame: unknown, _id: string, content: string) { received = content; } });
    assert.equal((await bot.send({ ...delivery, markdown: original, byteBudget: 8192 })).outcome, "ACKED");
    assert.equal(received, original);
  } finally {
    await bot.stop();
  }
});

test("已退出卡片与审批回调，旧按钮无法新建任务或触发回复", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"));
  const sdk = (bot as unknown as { client: EventEmitter }).client;
  const events: InboundChannelEvent[] = [];
  bot.onInbound(async event => { events.push(event); });
  assert.equal(sdk.listenerCount("event.template_card_event"), 0);
  sdk.emit("event.template_card_event", frame());
  assert.deepEqual(events, []);
  assert(![...bot.declaredCapabilities()].some(k => k.includes("CARD")));
  assert(!("sendCard" in WeComReplyChannel.prototype));
  assert(!("updateCard" in bot));
  Object.defineProperty(bot, "connected", { configurable: true, get: () => true });
  for (const kind of ["reply-card", "interaction-update"])
    assert.equal((await bot.send({ kind } as never)).outcome, "NOT_SENT");
  await bot.stop();
});

test("WeCom observes an inbound handler rejection without disclosing callback content", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const { logger, records } = captureLogger();
  const bot = new WeComBotClient(config, "bot", "fixture-secret", logger);
  const transport = (bot as unknown as { client: { emit: (name: string, frame: unknown) => boolean } }).client;
  bot.onInbound(async () => { throw new Error("fixture-handler-failed"); });
  try {
    transport.emit("message", messageFrame({ text: { content: "PRIVATE-FIXTURE-BODY" } }));
    await waitFor(() => records.some((record) => record.event === "channel.inbound.handler_failed"));
    const failure = records.find((record) => record.event === "channel.inbound.handler_failed")!;
    assert.match(failure.eventRef as string, /^[a-f0-9]{24}$/u);
    assert.match((failure.error as { fingerprint: string }).fingerprint, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(JSON.stringify(records).includes("PRIVATE-FIXTURE-BODY"), false);
  } finally {
    await bot.stop();
  }
});

test("WeCom lifecycle shares concurrent starts and stops and reports reconnect health", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"));
  const transport = (bot as unknown as { client: { emit: (name: string, value?: unknown) => boolean } }).client;
  let connected = false;
  let connects = 0;
  let disconnects = 0;
  Object.defineProperty(transport, "isConnected", { configurable: true, get: () => connected });
  Object.assign(transport, {
    connect() { connects++; queueMicrotask(() => { connected = true; transport.emit("authenticated"); }); },
    disconnect() { disconnects++; connected = false; },
  });
  const unsubscribe = bot.onInbound(async () => undefined);
  assert.throws(() => bot.onInbound(async () => undefined), /one authoritative/);
  try {
    await Promise.all([bot.start(), bot.start()]);
    await bot.start();
    assert.equal(connects, 1);
    assert.equal(bot.health().state, "READY");
    connected = false;
    transport.emit("disconnected", "fixture");
    assert.equal(bot.health().state, "DISCONNECTED");
    connected = true;
    transport.emit("authenticated");
    assert.equal(bot.health().state, "READY");
    await Promise.all([bot.stop(), bot.stop()]);
    assert.equal(disconnects, 1);
    assert.equal(bot.health().state, "STOPPED");
  } finally {
    unsubscribe();
  }
});

test("response_url delivery is endpoint-locked, acknowledged, and never retried", async () => {
  let calls = 0;
  let requestBody = "";
  const fakeFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls += 1;
    requestBody = String(init?.body ?? "");
    return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), { status: 200 });
  };
  await postResponseUrl(
    "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=secret",
    "**可靠回复**",
    fakeFetch,
  );
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(requestBody), { msgtype: "markdown", markdown: { content: "**可靠回复**" } });

  await assert.rejects(
    postResponseUrl("https://example.com/cgi-bin/aibot/response?token=secret", "blocked", fakeFetch),
    (error: unknown) => error instanceof DeliveryFailure && error.kind === "not-sent",
  );
  assert.equal(calls, 1);

  const channel = new WeComReplyChannel(
    "fallback-stream",
    {} as never,
    frame() as never,
    18_000,
    createLogger("silent"),
    "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=secret",
    new Date(Date.now() + 60_000).toISOString(),
    async () => { calls += 1; },
  );
  assert.equal(channel.hasFallback, true);
  await channel.sendFallback("完成");
  assert.equal(channel.hasFallback, false);
  await assert.rejects(channel.sendFallback("不能重试"), (error: unknown) => error instanceof DeliveryFailure && error.kind === "not-sent");
  assert.equal(calls, 2);
});

test("response_url transport ambiguity is classified without exposing the URL", async () => {
  await assert.rejects(
    postResponseUrl(
      "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=do-not-expose",
      "content",
      async () => { throw new Error("socket reset"); },
    ),
    (error: unknown) => error instanceof DeliveryFailure
      && error.kind === "uncertain"
      && !error.message.includes("do-not-expose"),
  );
});

test("response_url requires an explicit numeric success ACK and treats 5xx as uncertain", async () => {
  for (const body of ["", "null", "{}", "[]", '"ok"', '{"errcode":"0"}', '{"errcode":0.5}', "not-json"]) {
    await assert.rejects(postResponseUrl("https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=secret", "test",
      async () => new Response(body)), (error: unknown) => error instanceof DeliveryFailure && error.kind === "uncertain");
  }
  for (const status of [500, 502, 503]) {
    await assert.rejects(postResponseUrl("https://qyapi.weixin.qq.com/cgi-bin/aibot/response", "test",
      async () => new Response("server error", { status })), (error: unknown) => error instanceof DeliveryFailure && error.kind === "uncertain");
  }
  await assert.rejects(postResponseUrl("https://qyapi.weixin.qq.com/cgi-bin/aibot/response", "test",
    async () => new Response('{"errcode":42045}')), (error: unknown) => error instanceof DeliveryFailure && error.kind === "rejected");
});

test("pure stream drops obsolete intermediate frames but never its urgent or final frame", async () => {
  const sent: string[] = [];
  const client = {
    async replyStreamNonBlocking() { return "skipped"; },
    async replyStream(_frame: unknown, _id: string, content: string) { sent.push(content); },
  };
  const channel = new WeComReplyChannel("backpressure", client as never, frame() as never, 18_000, createLogger("silent"));
  await channel.update("first", false, true);
  assert.equal(await channel.update("obsolete", false, false), "skipped");
  assert.equal(await channel.update("question", false, true), "sent");
  assert.equal(await channel.update("final", true, false), "sent");
  assert.deepEqual(sent, ["first", "question", "final"]);
});

test("a plain reply uses response_url only after a definite stream failure", async () => {
  const fallbacks: string[] = [];
  const rejectedChannel = {
    streamId: "rejected",
    hasFallback: true,
    async update() { throw new DeliveryFailure("rejected", "rejected"); },
    async sendFallback(content: string) { fallbacks.push(content); },
    async sendFile() {},
  };
  await sendReplyWithFallback(rejectedChannel, "完整回复");
  assert.deepEqual(fallbacks, ["完整回复"]);

  const uncertainChannel = {
    ...rejectedChannel,
    streamId: "uncertain",
    async update() { throw new DeliveryFailure("ACK timeout", "uncertain"); },
  };
  await assert.rejects(
    sendReplyWithFallback(uncertainChannel, "不得复制"),
    (error: unknown) => error instanceof DeliveryFailure && error.kind === "uncertain",
  );
  assert.deepEqual(fallbacks, ["完整回复"]);
});

test("普通用户补发在企微发送前再次核对多人开关、任务号及原收件人", async () => {
  const config = testConfig(process.cwd(), "/unused-state");
  config.wecom.proactiveSend = true;
  config.members.enabled = true;
  const bot = new WeComBotClient(config, "bot", "fixture-secret", createLogger("silent"),
    (task, user) => task === "T-A" && user === "a");
  const transport = (bot as unknown as { client: { emit: (name: string) => boolean } }).client;
  const sent: string[] = [];
  Object.defineProperty(transport, "isConnected", { configurable: true, get: () => true });
  Object.assign(transport, {
    connect() { queueMicrotask(() => transport.emit("authenticated")); }, disconnect() {},
    async sendMessage(id: string) { sent.push(id); },
  });
  const send = (sender: string, taskId: string) => bot.send({
    kind: "proactive-markdown", markdown: "模拟结果",
    target: { version: 1, mode: "proactive", identity: { channelKind: "wecom",
      installationId: config.installationId, channelAccountId: "bot", senderIdentityId: sender,
      conversation: { kind: "direct", id: sender } } },
    tracking: { kind: "durable", taskId, intentId: taskId + ":final", artifactId: null },
  });
  try {
    await bot.start();
    assert.equal((await send("b", "T-A")).outcome, "NOT_SENT");
    assert.equal((await send("a", "T-B")).outcome, "NOT_SENT");
    assert.equal((await send("a", "T-A")).outcome, "ACKED");
    config.members.enabled = false;
    assert.equal((await send("a", "T-A")).outcome, "NOT_SENT");
    assert.equal((await send("user-1", "T-OWNER")).outcome, "NOT_SENT");
    assert.deepEqual(sent, ["a"]);
  } finally { await bot.stop(); }
});
