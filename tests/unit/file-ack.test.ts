import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { WeComBotClient } from "../../src/adapters/wecom/client.js";
import { fileAckTimeoutSchema } from "../../src/config/schema.js";
import type { ChannelIdentity, DeliveryReceipt, PreparedArtifactFile, ReplyCapability } from "../../src/channels/types.js";
import { createLogger } from "../../src/utils/logger.js";
import { testConfig } from "../helpers.js";

type Stage = "init" | "chunk" | "finish" | "message" | "text";
type Event = { stage: Stage; id: string; time: number; index?: number };
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function fixture(t: TestContext, wait: number, delay: (event: Event) => number) {
  const config = testConfig(process.cwd(), "/unused");
  config.members.enabled = true;
  config.wecom.proactiveSend = true;
  config.wecom.fileAckTimeoutMs = fileAckTimeoutSchema.parse(wait);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const bot = new WeComBotClient(config, "bot", "offline", createLogger("silent"), () => true);
  const inner = bot as unknown as {
    isAuthenticated: boolean;
    identity(botId: string, senderId: string, type: string, id: string): ChannelIdentity;
    replyCapability(identity: ChannelIdentity, at: number, envelope: object): ReplyCapability;
    client: { wsManager: { ws: object; handleFrame(frame: object): void } };
  };
  inner.isAuthenticated = true;
  const identity = inner.identity("bot", "user-1", "single", "user-1");
  const capability = inner.replyCapability(identity, Date.now(), { rawReplyContext: { headers: { req_id: "same" } } });
  const events: Event[] = [];
  const parts = new Map<string, Buffer[]>();
  const assembled: string[] = [];
  const socket = inner.client.wsManager;
  socket.ws = { readyState: 1, send(raw: string) {
    const {cmd, headers, body} = JSON.parse(raw);
    const stage: Stage = cmd.endsWith("_init") ? "init" : cmd.endsWith("_chunk") ? "chunk"
      : cmd.endsWith("_finish") ? "finish" : body.msgtype === "file" ? "message" : "text";
    const event = { stage, id: headers.req_id, time: Date.now(), index: body.chunk_index };
    events.push(event);
    const result: Record<string, string> = {};
    if (stage === "init") {
      result.upload_id = "upload" + parts.size;
      parts.set(result.upload_id, []);
    }
    if (stage === "chunk") parts.get(body.upload_id)![body.chunk_index] = Buffer.from(body.base64_data, "base64");
    if (stage === "finish") {
      assembled.push(sha(Buffer.concat(parts.get(body.upload_id)!)));
      result.media_id = "media" + assembled.length;
    }
    const ms = delay(event);
    const reply = () => socket.handleFrame({ headers, errcode: ms === -2 ? 42045 : 0, body: result });
    if (ms === 0 || ms === -2) queueMicrotask(reply);
    else if (ms > 0) setTimeout(reply, ms);
  } };
  let sequence = 0;
  const send = (mode: "reply" | "proactive" | "text" = "reply", size = 201_345, hooks: Partial<PreparedArtifactFile> = {}) => {
    const id = String(++sequence);
    const bytes = Buffer.alloc(size, sequence);
    const tracking = { kind: "durable" as const, taskId: "task", intentId: id, artifactId: id };
    const file = { safeFilename: id + ".xlsx", artifactId: id, sizeBytes: size, sha256: sha(bytes), readValidated: async () => bytes, ...hooks };
    if (mode === "text") return bot.send({ kind: "reply-text", target: { mode: "reply", identity, capability }, tracking, markdown: "test" });
    return mode === "reply" ? bot.send({ kind: "reply-file", target: { mode, identity, capability }, tracking, file })
      : bot.send({ kind: "proactive-file", target: { mode, version: 1, identity }, tracking, file });
  };
  async function advance(promise: Promise<DeliveryReceipt>) {
    let result: DeliveryReceipt | undefined;
    void promise.then(receipt => result = receipt);
    await setImmediate();
    for (let i = 0; i < 400 && !result; i++) { t.mock.timers.tick(1000); await setImmediate(); }
    assert.ok(result);
    return result;
  }
  return { send, advance, events, assembled };
}

test("file ACK configuration uses whole seconds and rejects malformed edits", () => {
  assert.equal(fileAckTimeoutSchema.parse(undefined), 30_000);
  for (const ms of [5_000, 15_000, 30_000, 37_000, 60_000, 120_000]) assert.equal(fileAckTimeoutSchema.parse(ms), ms);
  for (const value of [-1, 0, 5, 30, 4_999, 5_001, 30_000.1, 120_001, 121_000, null, "30000", false, {}, []])
    assert.equal(fileAckTimeoutSchema.safeParse(value).success, false);
});
for (const mode of ["reply", "proactive"] as const) {
  for (const stage of ["init", "chunk", "finish", "message"] as const) {
    for (const [wait, ms] of [[5000, 8000], [30000, 8000], [30000, 31000], [37000, 31000], [120000, 119000]] as const) {
      test(mode + " " + stage + " wait " + wait + " ACK at " + ms, async t => {
        const { advance, send, events, assembled } = fixture(t, wait, e => e.stage === stage ? ms : 0);
        const result = await advance(send(mode));
        if (ms < wait) {
          assert.deepEqual(result, { outcome: "ACKED" });
          assert.deepEqual(assembled, [sha(Buffer.alloc(201345, 1))]);
        } else if (stage === "message") assert.equal(result.outcome, "UNCERTAIN");
        else {
          assert.deepEqual(result, { outcome: "NOT_SENT", reasonCode: "upload-" + stage + "-timeout" });
          assert.ok(!events.some(e => e.stage === "message"));
        }
        assert.equal(Date.now(), 10000 + Math.min(ms, wait));
        assert.equal(events.filter(e => e.stage === stage).length, 1);
      });
    }
  }
}
test("a late passive ACK cannot satisfy queued files or text on the same request", async t => {
  const { advance, send, events } = fixture(t, 30000, e => e.stage === "message" ? 31000 : 0);
  const first = send();
  await setImmediate();
  const queued = send();
  assert.equal((await advance(first)).outcome, "UNCERTAIN");
  assert.deepEqual(await advance(queued), { outcome: "NOT_SENT", reasonCode: "callback-uncertain" });
  assert.equal((await advance(send("text"))).outcome, "NOT_SENT");
  assert.equal(events.filter(e => e.stage === "message").length, 1);
  t.mock.timers.tick(2000);
  assert.equal((await advance(send())).outcome, "NOT_SENT");
});
test("text stays at five seconds, and a new proactive ID still works", async t => {
  const { advance, send } = fixture(t, 30000, e => e.stage === "text" ? 8000 : 0);
  assert.equal((await advance(send("text"))).outcome, "UNCERTAIN");
  assert.equal(Date.now(), 15000);
  assert.equal((await advance(send())).outcome, "NOT_SENT");
  assert.equal((await advance(send("proactive"))).outcome, "ACKED");
});
test("stop assigning chunks after a failure, drain in-flight requests and bound elapsed time", async t => {
  const { advance, send, events } = fixture(t, 30000, e => e.stage === "chunk" ? e.index === 0 ? -2 : 5000 : 0);
  assert.deepEqual(await advance(send("reply", 8_000_000)), { outcome: "NOT_SENT", reasonCode: "upload-chunk-rejected" });
  assert.equal(events.filter(e => e.stage === "chunk").length, 2);
  assert.equal(Date.now(), 15000);
});
test("version gate, byte identity and whole-file deadline are checked before media send", async t => {
  const { advance, send, events } = fixture(t, 30000, e => e.stage === "chunk" ? 8000 : 0);
  assert.equal((await advance(send("reply", 100, { deadline: Date.now() + 2000 }))).outcome, "NOT_SENT");
  assert.equal(Date.now(), 12000);
  assert.equal((await advance(send("proactive", 100, { beforeTransfer: stage => stage !== "message" }))).outcome, "NOT_SENT");
  let reads = 0;
  assert.equal((await advance(send("reply", 100, { readValidated: async () => Buffer.alloc(100, 3 + reads++) }))).outcome, "NOT_SENT");
  assert.equal(reads, 2);
  assert.ok(!events.some(e => e.stage === "message"));
});
