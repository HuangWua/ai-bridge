import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DeliveryFailure } from "../../src/channels/types.js";
import type { TaskRecord } from "../../src/domain/types.js";
import { conversationResult } from "../../src/presentation/conversation.js";
import { ConversationStream } from "../../src/progress/conversation.js";
import type { BridgeDatabase } from "../../src/storage/database.js";
import { FakeReplyChannel } from "../helpers.js";

function segment(t: TestContext, expiresIn = 600_000, proactive = false, error?: Error, streamMaxLifetimeMs = 300_000, inlineMaxBytes = 20_480) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const task = { id: "task", senderId: "member", inputRevision: 0, status: "RUNNING" } as TaskRecord;
  const current = { ...task };
  const receipts: string[] = [];
  const audits: string[] = [];
  const db = {
    getTask: () => current,
    beginSend: () => true,
    finishSend: (_id: string, status: string) => receipts.push(status),
    audit: (event: string) => audits.push(event),
    db: { prepare: () => ({ run() {} }) },
  } as unknown as BridgeDatabase;
  const channel = new FakeReplyChannel(undefined, error);
  const stream = new ConversationStream({ task, channel, db, expires: Date.now() + expiresIn,
    output: { proactiveSend: proactive, streamMaxLifetimeMs, inlineMaxBytes } }, "正在核对。");
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  return { stream, current, channel, receipts, audits, advance };
}

for (const proactive of [true, false]) test("五分钟收口保留已核实内容且不再更新，主动发送 " + proactive, async t => {
  const { stream, channel, advance, receipts } = segment(t, 600_000, proactive);
  stream.update("正在读取。");
  stream.update("在核对合计。", "已读取两份文件。");
  await advance(849);
  assert.equal(channel.updates.length, 0);
  await advance(1);
  assert.deepEqual(channel.updates, [{ content: "在核对合计。", finish: false }]);
  await advance(299_149);
  assert.equal(stream.isLive, true);
  await advance(1);
  const last = channel.updates.at(-1)!;
  assert.equal(last.finish, true);
  assert.match(last.content, /^已读取两份文件。/u);
  assert.match(last.content, proactive ? /会发到这个私聊/u : /查看结果/u);
  stream.update("迟到的进展");
  await advance(10_000);
  await assert.rejects(stream.finishPayload("迟到结果"), /unavailable/);
  assert.equal(stream.passiveUnavailable, true);
  assert.deepEqual(receipts, ["ACKED", "ACKED"]);
});

test("原回调早于五分钟到期则提前收口，已过期的回调不写入", async t => {
  const { stream, advance, channel } = segment(t, 12_000);
  await advance(850);
  await advance(5_150);
  assert.equal(channel.updates.at(-1)?.finish, true);
  assert.equal(stream.passiveUnavailable, true);
  await advance(60_000);
  await stream.freeze();
  assert.equal(channel.updates.length, 2);
});

test("快速回答没有占位消息，最终帧只发一次", async t => {
  const { stream, channel, advance } = segment(t);
  await stream.finishPayload("共 3 项。");
  await assert.rejects(stream.finishPayload("重复回复"), /unavailable/);
  await advance(350_000);
  assert.deepEqual(channel.updates, [{ content: "共 3 项。", finish: true }]);
});

test("累计正文合并、不倒退，最终核对有变化明确更正", async t => {
  const { stream, channel, audits, advance } = segment(t);
  stream.publish("第一段。");
  await advance(0);
  stream.publish("第一段。\n\n第二段。");
  stream.publish("第一段。");
  stream.update("已进入下一步。");
  await advance(300);
  assert.equal(channel.updates[1]?.content, "第一段。\n\n第二段。");
  await stream.finishPayload("最终核对。");
  assert.match(channel.updates.at(-1)!.content, /^更正，.*\n\n最终核对。$/u);
  assert.deepEqual(audits, ["member.reply.corrected"]);
});

test("补充后旧回复只能原位关闭一次，未发出的旧正文作废", async t => {
  const { stream, current, channel, advance } = segment(t);
  await advance(850);
  stream.publish("未发出的旧正文");
  current.inputRevision = 1;
  await stream.freeze();
  await stream.freeze();
  await advance(600_000);
  assert.equal(channel.updates.length, 2);
  assert.equal(channel.updates[1]?.finish, true);
  assert.doesNotMatch(JSON.stringify(channel.updates), /旧正文/u);
  await assert.rejects(stream.finishPayload("旧回复"), /unavailable/);
});

for (const error of [new Error("socket lost"), new DeliveryFailure("timeout", "uncertain")]) {
  test("中间帧回执不明后不能复用回调 " + error.message, async t => {
    const { stream, receipts, advance } = segment(t, 90_000, true, error);
    await advance(850);
    assert.equal(stream.passiveUnavailable, true);
    await assert.rejects(stream.finishPayload("不会重发"), /unavailable/);
    await advance(90_000);
    assert.deepEqual(receipts, ["UNCERTAIN"]);
  });
}

test("自定义 61 秒收口，途中不提前发出已经超过自定义上限的段落", async t => {
  const { stream, advance, channel } = segment(t, 600_000, false, undefined, 61_000, 4096);
  stream.publish("合计金额。");
  await advance(0);
  stream.publish("合计金额。\n\n" + "表格".repeat(1000));
  await advance(60_999);
  assert.deepEqual(channel.updates, [{ finish: false, content: "合计金额。" }]);
  await advance(1);
  assert.match(channel.updates.at(-1)!.content, /合计金额。.*查看结果/su);
  assert.equal(channel.updates.at(-1)!.finish, true);
});

test("正文结束时只说明文件数量和交付方式，不留下长期发送中或提前宣称成功", () => {
  assert.equal(conversationResult("已核对。", 0).payload, "已核对。");
  assert.equal(conversationResult("已核对。", 1).payload, "已核对。\n\n文件单独发送。");
  assert.equal(conversationResult("已核对。", 2).payload, "已核对。\n\n共 2 份文件，分别发送。");
});

test("完整渲染的 UTF-8 字节包含提示，等于直接显示，超一字节才另发全文", () => {
  for (const inlineMaxBytes of [4096, 12000, 20400, 20480]) for (const fileCount of [0, 1, 6]) {
    const prefix = "中文🙂\n\n| 单号 | 金额 |\n|---|---|\n| 0001 | 3 |\n\n```ts\n1\n```\n\n";
    const base = conversationResult(prefix.trim(), fileCount, { inlineMaxBytes });
    const source = prefix.trim() + "\n\n" + "x".repeat(inlineMaxBytes - Buffer.byteLength(base.payload) - 2);
    const exact = conversationResult(source, fileCount, { inlineMaxBytes });
    assert.equal(Buffer.byteLength(exact.payload), inlineMaxBytes);
    assert.equal(exact.resultNeedsFile, false);
    const over = conversationResult(source + "x", fileCount, { inlineMaxBytes });
    assert.equal(over.resultNeedsFile, true);
    assert.match(over.payload, /result\.md/u);
    assert.ok(Buffer.byteLength(over.payload) < inlineMaxBytes);
  }
});
