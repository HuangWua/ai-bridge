import assert from "node:assert/strict";
import test from "node:test";
import { ProgressReporter } from "../legacy/progress/reporter.js";
import { DeliveryFailure, type ReplyChannel, type TaskCard } from "../legacy/channel.js";
import { resolveTaskMessageSnapshot } from "../legacy/presentation/message-routing.js";
import { renderStreamingAnswer } from "../legacy/presentation/markdown.js";
import type { BridgeDatabase } from "../../src/storage/database.js";
import { FakeReplyChannel } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

const progress = { taskId: "T-TEST", projectAlias: "test", status: "WAITING_APPROVAL" as const, phase: "等待审批", mode: "analyze" as const, model: null, reasoningEffort: null };
const card: TaskCard = { taskId: "T-TEST", title: "审批", subtitle: "样例", status: "等待审批", description: "仅测试", fields: [] };

const running = { ...progress, status: "RUNNING" as const, phase: "准备执行" };
const done = { ...running, status: "SUCCEEDED" as const, phase: "完成" };
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function designerConfig(heartbeatMs = 0) {
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { updateIntervalMs: 500, heartbeatMs, contentBudgetBytes: 4_096 } },
  });
  config.messageDesign.mode = "designer-v1";
  config.wecom.taskCards = false;
  return config;
}

test("default mode emits only first/final text despite many progress and heartbeat intervals", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { heartbeatMs: 5_000, maxLifetimeMs: 120_000 } },
  });
  const reporter = new ProgressReporter(config, channel, running, card);
  await Promise.all([reporter.open(), reporter.open()]);
  for (let index = 0; index < 50; index++) {
    reporter.update({ ...running, phase: `内部阶段 ${index}` });
    t.mock.timers.tick(1_000);
    await drain();
  }
  assert.equal(channel.updates.length, 1);
  const firstFinish = reporter.finish(done, "唯一结果");
  assert.equal(reporter.finish(done, "不能替换首个终帧"), firstFinish);
  await firstFinish;
  reporter.update(running);
  await reporter.open();
  t.mock.timers.tick(120_000);
  await drain();
  assert.deepEqual(channel.updates.map((item) => item.finish), [false, true]);
  assert.equal(channel.updates.filter((item) => item.card).length, 0);
  assert.equal(channel.cards.length, 1);
  assert.match(channel.updates[1]!.content, /唯一结果/u);
});

test("two-frame policy preserves urgent approval text and independent card as an explicit exception", async () => {
  const channel = new FakeReplyChannel();
  const reporter = new ProgressReporter(testConfig(process.cwd(), process.cwd()), channel, running);
  await reporter.open();
  reporter.update(running);
  assert.deepEqual(await reporter.urgent(progress, card), { textAcked: true, card: "acked" });
  await reporter.finish(done, "结束");
  assert.deepEqual(channel.updates.map((item) => item.finish), [false, false, true]);
  assert.match(channel.updates[1]!.content, /等待审批/u);
  assert.equal(channel.cards.length, 2);
  assert.deepEqual(await reporter.urgent(progress, card), { textAcked: false, card: "not-sent" });
});

test("stage-summary coalesces progress and retains optional textual heartbeat", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    progress: { mode: "stage-summary", coalesceMs: 250 },
    messageDesign: { stream: { heartbeatMs: 5_000 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  reporter.update({ ...running, phase: "旧阶段" });
  reporter.update({ ...running, phase: "新阶段" });
  t.mock.timers.tick(250);
  await drain();
  assert.equal(channel.updates.length, 2);
  assert.match(channel.updates[1]!.content, /新阶段/u);
  assert.doesNotMatch(channel.updates[1]!.content, /旧阶段/u);
  t.mock.timers.tick(5_000);
  await drain();
  assert.match(channel.updates[2]!.content, /任务仍在运行。$/u);
  await reporter.finish(done, "结束");
});

test("designer heartbeats report actual stream age without changing the interval or the full-frame byte limit", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  const config = designerConfig(5_000);
  const channel = new FakeReplyChannel();
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  t.mock.timers.tick(4_999);
  await drain();
  assert.equal(channel.updates.length, 1);
  t.mock.timers.tick(1);
  await drain();
  assert.match(channel.updates.at(-1)!.content, /任务仍在运行 · 已用 5 秒。$/u);
  const stream = config.messageDesign.stream;
  const overhead = Buffer.byteLength(renderStreamingAnswer(running, "x", false, config.wecom.statusSymbols, stream)) - 1;
  const answer = "x".repeat(stream.contentBudgetBytes - overhead);
  assert.equal(reporter.updateAnswerSnapshot(answer + "\n"), false);
  t.mock.timers.tick(500);
  await drain();
  assert.equal(Buffer.byteLength(channel.updates.at(-1)!.content), stream.contentBudgetBytes);
  t.mock.timers.tick(4_500);
  await drain();
  const frame = channel.updates.at(-1)!.content;
  assert.match(frame, /任务仍在运行 · 已用 10 秒。$/u);
  assert.match(frame, /result\.md/u);
  assert.equal(reporter.documentPlanned, true);
  assert.ok(Buffer.byteLength(frame) <= stream.contentBudgetBytes);
  await reporter.finish(done, "结束");
});

test("an explicit SDK skip is NOT_SENT, then a single throttled retry may ACK the same revision", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel: ReplyChannel = new FakeReplyChannel();
  const attempts: string[] = [];
  const outcomes: string[] = [];
  const receipts: string[] = [];
  const database = {
    beginSend: () => true,
    finishSend: (_id: string, outcome: string) => outcomes.push(outcome),
    audit: (event: string, _actor: null, _taskId: string, detail: { deliveryOutcome?: string }) => {
      if (detail.deliveryOutcome) receipts.push(event + ":" + detail.deliveryOutcome);
    },
  } as unknown as BridgeDatabase;
  channel.update = async (content, _finish, guaranteed) => {
    if (guaranteed) return "sent";
    attempts.push(content);
    return attempts.length === 1 ? "skipped" : "sent";
  };
  const reporter = new ProgressReporter(designerConfig(), channel, running, undefined, database);
  await reporter.open();
  reporter.updateAnswerSnapshot("需要被看见的片段\n");
  t.mock.timers.tick(500);
  await drain();
  assert.deepEqual(outcomes, ["ACKED", "NOT_SENT"]);
  assert.deepEqual(receipts, ["task.stream.snapshot_skipped:NOT_SENT"]);
  t.mock.timers.tick(499);
  await drain();
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(1);
  await drain();
  assert.deepEqual(outcomes, ["ACKED", "NOT_SENT", "ACKED"]);
  assert.deepEqual(receipts, ["task.stream.snapshot_skipped:NOT_SENT", "task.stream.snapshot_acked:ACKED"]);
  assert.equal(attempts[0], attempts[1]);
  assert.match(attempts[1]!, /需要被看见的片段/u);
  await reporter.finish(done, "结束");
});

test("a newer stage replaces a skipped frame and gets its own one-retry budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel: ReplyChannel = new FakeReplyChannel();
  const attempts: string[] = [];
  channel.update = async (content, _finish, guaranteed) => {
    if (guaranteed) return "sent";
    attempts.push(content);
    return "skipped";
  };
  const reporter = new ProgressReporter(designerConfig(), channel, running);
  await reporter.open();
  reporter.update({ ...running, phase: "旧阶段" });
  t.mock.timers.tick(500);
  await drain();
  reporter.update({ ...running, phase: "新阶段" });
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(500);
    await drain();
  }
  assert.equal(attempts.length, 3);
  assert.match(attempts[0]!, /旧阶段/u);
  assert.match(attempts[1]!, /新阶段/u);
  assert.equal(attempts[1], attempts[2]);
  assert.equal(reporter.isLive, true);
  await reporter.finish(done, "结束");
});

for (const action of ["cancel", "drain", "finish"] as const) {
  test(`a late SDK skip cannot revive stale progress after ${action}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const channel: ReplyChannel = new FakeReplyChannel();
    const pending = barrier();
    const attempts: string[] = [];
    let finals = 0;
    channel.update = async (content, finish, guaranteed) => {
      if (finish) finals++;
      if (guaranteed) return "sent";
      attempts.push(content);
      await pending.promise;
      return "skipped";
    };
    const reporter = new ProgressReporter(designerConfig(), channel, running);
    await reporter.open();
    reporter.update({ ...running, phase: "阻塞阶段" });
    t.mock.timers.tick(500);
    await drain();
    assert.equal(attempts.length, 1);
    if (action === "cancel") reporter.update({ ...running, status: "CANCEL_REQUESTED", phase: "正在取消" });
    const closing = action === "finish" ? reporter.finish(done, "结束")
      : action === "drain" ? reporter.drainProgress() : undefined;
    pending.release();
    await closing;
    if (action === "drain") reporter.updateAnswerSnapshot("排空后迟到的片段\n");
    await drain();
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(500);
      await drain();
    }
    assert.equal(attempts.length, action === "cancel" ? 2 : 1);
    if (action === "cancel") assert.doesNotMatch(attempts[1]!, /阻塞阶段/u);
    await reporter.finish(done, "结束");
    assert.equal(finals, 1);
  });
}

test("skips on guaranteed frames never report success or replay a terminal frame", async () => {
  for (const kind of ["open", "urgent", "finish"] as const) {
    const channel: ReplyChannel = new FakeReplyChannel();
    let attempts = 0;
    channel.update = async () => ++attempts === 1 && kind !== "open" ? "sent" : "skipped";
    const reporter = new ProgressReporter(designerConfig(), channel, running);
    if (kind === "open") await assert.rejects(reporter.open(), DeliveryFailure);
    else await reporter.open();
    if (kind === "urgent") assert.equal((await reporter.urgent(progress)).textAcked, false);
    await assert.rejects(reporter.finish(done, "结束"), DeliveryFailure);
    await assert.rejects(reporter.finish(done, "结束"), DeliveryFailure);
    assert.equal(attempts, kind === "open" ? 1 : 2);
    assert.ok(reporter.fallbackSafe);
  }
});

test("adaptive answer snapshots coalesce to the latest stable cumulative Markdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { updateIntervalMs: 500, heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();

  reporter.updateAnswerSnapshot("第一段已完成。\n");
  reporter.updateAnswerSnapshot("第一段已完成。\n第二段已完成。\n");
  t.mock.timers.tick(500);
  await drain();

  assert.equal(channel.updates.length, 2);
  assert.match(channel.updates[1]!.content, /阶段性结果/u);
  assert.match(channel.updates[1]!.content, /第一段已完成/u);
  assert.match(channel.updates[1]!.content, /第二段已完成/u);
  await reporter.finish(done, "最终结果");
});

test("a planned document hides the partial body and never switches back to inline preview", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { updateIntervalMs: 500, heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();

  reporter.updateAnswerSnapshot("不应出现在消息里的超长正文\n", true);
  reporter.updateAnswerSnapshot("即使后续正文变短也不能恢复内联\n", false);
  t.mock.timers.tick(500);
  await drain();

  assert.equal(channel.updates.length, 2);
  assert.match(channel.updates[1]!.content, /result\.md/u);
  assert.doesNotMatch(channel.updates[1]!.content, /不应出现在|后续正文变短/u);
  await reporter.finish(done, "最终文档摘要");
});

test("size-only streaming measures the complete rendered frame and switches to a document monotonically", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { contentBudgetBytes: 4_096, updateIntervalMs: 500, heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();

  assert.equal(reporter.updateAnswerSnapshot("可见短结果。\n"), false);
  assert.equal(reporter.updateAnswerSnapshot(`${"你".repeat(1_400)}\n`), true);
  assert.equal(reporter.updateAnswerSnapshot("后续又变短。\n"), true);
  t.mock.timers.tick(500);
  await drain();

  assert.equal(channel.updates.length, 2);
  assert.match(channel.updates[1]!.content, /result\.md/u);
  assert.doesNotMatch(channel.updates[1]!.content, /可见短结果|后续又变短/u);
  await reporter.finish(done, "最终文档通知");
});

test("size-only streaming rechecks the whole frame when progress metadata grows", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { contentBudgetBytes: 4_096, updateIntervalMs: 500, heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();

  assert.equal(reporter.updateAnswerSnapshot(`${"你".repeat(1_100)}\n`), false);
  reporter.update({ ...running, phase: `较长进度${"阶段".repeat(400)}` });
  assert.equal(reporter.documentPlanned, true);
  t.mock.timers.tick(500);
  await drain();

  assert.match(channel.updates[1]!.content, /result\.md/u);
  assert.ok(Buffer.byteLength(channel.updates[1]!.content, "utf8") <= 4_096);
  await reporter.finish(done, "最终文档通知");
});

test("claiming the final frame cancels queued answer snapshots and drops late deltas", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    messageDesign: { stream: { updateIntervalMs: 500, heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  reporter.updateAnswerSnapshot("排队但尚未发送的片段\n");

  const finishing = reporter.finish(done, "权威最终结果");
  reporter.updateAnswerSnapshot("终帧之后到达的片段\n");
  t.mock.timers.tick(500);
  await finishing;
  await drain();

  assert.deepEqual(channel.updates.map((update) => update.finish), [false, true]);
  assert.match(channel.updates[1]!.content, /权威最终结果/u);
  assert.doesNotMatch(JSON.stringify(channel.updates), /排队但尚未发送|终帧之后到达/u);
});

test("a zero heartbeat interval disables idle status frames without disabling stage updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd(), {
    progress: { mode: "stage-summary", coalesceMs: 250 },
    messageDesign: { stream: { heartbeatMs: 0 } },
  });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  reporter.update({ ...running, phase: "可见阶段" });
  t.mock.timers.tick(250);
  await drain();
  assert.equal(channel.updates.length, 2);
  t.mock.timers.tick(120_000);
  await drain();
  assert.equal(channel.updates.length, 2);
  await reporter.finish(done, "结束");
});

test("designer activity mode emits coalesced execution dynamics while classic progress remains two-frame", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const channel = new FakeReplyChannel();
  const config = testConfig(process.cwd(), process.cwd());
  config.messageDesign.mode = "designer-v1";
  config.messageDesign.stream.updateIntervalMs = 500;
  const snapshot = resolveTaskMessageSnapshot(config);
  const reporter = new ProgressReporter(config, channel, running, undefined, undefined, snapshot);
  await reporter.open();
  reporter.update({ ...running, phase: "正在调用工具", activity: ["正在读取 config.ts", "已调用 mysql · query"] });
  t.mock.timers.tick(500);
  await drain();

  assert.equal(config.progress.mode, "two-frame");
  assert.equal(channel.updates.length, 2);
  assert.match(channel.updates[1]!.content, /执行动态/u);
  assert.match(channel.updates[1]!.content, /正在读取 config\.ts/u);
  assert.match(channel.updates[1]!.content, /已调用 mysql · query/u);
  await reporter.finish(done, "结束");
});

for (const intervalMs of [1_000, 2_000, 5_000]) {
  test(`designer activity preset waits ${intervalMs}ms before flushing`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const channel = new FakeReplyChannel();
    const config = testConfig(process.cwd(), process.cwd());
    config.messageDesign.mode = "designer-v1";
    config.messageDesign.stream.updateIntervalMs = intervalMs;
    const reporter = new ProgressReporter(config, channel, running, undefined, undefined, resolveTaskMessageSnapshot(config));
    await reporter.open();
    reporter.update({ ...running, phase: "等待刷新" });
    t.mock.timers.tick(intervalMs - 1);
    await drain();
    assert.equal(channel.updates.length, 1);
    t.mock.timers.tick(1);
    await drain();
    assert.equal(channel.updates.length, 2);
    await reporter.finish(done, "结束");
  });
}

test("designer route controls whether the entry card is combined, independent, or suppressed", async () => {
  for (const expected of [
    { route: "combined-stream-card" as const, combined: 1, independent: 0 },
    { route: "stream-plus-card" as const, combined: 0, independent: 1 },
    { route: "stream-only" as const, combined: 0, independent: 0 },
  ]) {
    const channel = new FakeReplyChannel();
    const config = testConfig(process.cwd(), process.cwd());
    config.messageDesign.mode = "designer-v1";
    const snapshot = { ...resolveTaskMessageSnapshot(config), route: expected.route };
    const reporter = new ProgressReporter(config, channel, running, card, undefined, snapshot);
    await reporter.open();
    assert.equal(channel.updates.filter((update) => update.card).length, expected.combined);
    assert.equal(channel.cards.length, expected.independent);
    await reporter.finish(done, "结束");
  }
});

test("final waits for an in-flight stage and discards pending/late updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const pending = barrier();
  const channel = new FakeReplyChannel();
  const original = channel.update.bind(channel);
  const order: string[] = [];
  channel.update = async (content, finish, guaranteed, taskCard) => {
    if (content.includes("阻塞阶段")) {
      order.push("stage-start");
      await pending.promise;
      order.push("stage-ack");
    }
    if (finish) order.push("final");
    return original(content, finish, guaranteed, taskCard);
  };
  const config = testConfig(process.cwd(), process.cwd(), { progress: { mode: "stage-summary", coalesceMs: 250 } });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  reporter.update({ ...running, phase: "阻塞阶段" });
  t.mock.timers.tick(250);
  await drain();
  reporter.update({ ...running, phase: "丢弃的阶段" });
  const final = reporter.finish(done, "结束");
  t.mock.timers.tick(60_000);
  await drain();
  assert.deepEqual(order, ["stage-start"]);
  pending.release();
  await final;
  assert.deepEqual(order, ["stage-start", "stage-ack", "final"]);
  assert.equal(channel.updates.filter((item) => item.finish).length, 1);
  assert.doesNotMatch(JSON.stringify(channel.updates), /丢弃的阶段/u);
});

test("uncertain first/final ACK is not retried by repeated open/finish", async () => {
  for (const failFirst of [true, false]) {
    const channel = new FakeReplyChannel();
    const original = channel.update.bind(channel);
    let attempts = 0;
    channel.update = async (content, finish, guaranteed, taskCard) => {
      attempts++;
      if (failFirst || finish) throw new DeliveryFailure("ACK timeout", "uncertain");
      return original(content, finish, guaranteed, taskCard);
    };
    const reporter = new ProgressReporter(testConfig(process.cwd(), process.cwd()), channel, running);
    if (failFirst) {
      await assert.rejects(reporter.open());
      await assert.rejects(reporter.open());
    } else await reporter.open();
    await assert.rejects(reporter.finish(done, "结束"), (error) => error instanceof DeliveryFailure && error.kind === "uncertain");
    await assert.rejects(reporter.finish(done, "结束"));
    assert.equal(attempts, failFirst ? 1 : 2);
    assert.equal(reporter.fallbackSafe, false);
  }
});

test("an in-flight stage failure cannot be overwritten by a queued terminal send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const pending = barrier();
  const channel = new FakeReplyChannel();
  const original = channel.update.bind(channel);
  let terminalAttempts = 0;
  channel.update = async (content, finish, guaranteed, taskCard) => {
    if (content.includes("失败阶段")) {
      await pending.promise;
      throw new DeliveryFailure("stage ACK lost", "uncertain");
    }
    if (finish) terminalAttempts++;
    return original(content, finish, guaranteed, taskCard);
  };
  const config = testConfig(process.cwd(), process.cwd(), { progress: { mode: "stage-summary", coalesceMs: 250 } });
  const reporter = new ProgressReporter(config, channel, running);
  await reporter.open();
  reporter.update({ ...running, phase: "失败阶段" });
  t.mock.timers.tick(250);
  await drain();
  const rejected = assert.rejects(reporter.finish(done, "结束"), (error) => error instanceof DeliveryFailure && error.kind === "uncertain");
  pending.release();
  await rejected;
  assert.equal(terminalAttempts, 0);
  assert.equal(reporter.fallbackSafe, false);
});

test("an urgent approval supersedes a queued ordinary stage before it reaches the wire", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const pending = barrier();
  const channel = new FakeReplyChannel();
  const original = channel.update.bind(channel);
  channel.update = async (content, finish, guaranteed, taskCard) => {
    if (channel.updates.length === 0) await pending.promise;
    return original(content, finish, guaranteed, taskCard);
  };
  const config = testConfig(process.cwd(), process.cwd(), { progress: { mode: "stage-summary", coalesceMs: 250 } });
  const reporter = new ProgressReporter(config, channel, running);
  const open = reporter.open();
  reporter.update({ ...running, phase: "过时阶段" });
  t.mock.timers.tick(250);
  const urgent = reporter.urgent(progress, card);
  pending.release();
  await open;
  assert.deepEqual(await urgent, { textAcked: true, card: "acked" });
  await reporter.finish(done, "完成");
  assert.doesNotMatch(JSON.stringify(channel.updates), /过时阶段/u);
  assert.deepEqual(channel.updates.map((item) => item.finish), [false, false, true]);
});

for (const closeFailure of [null, "uncertain", "not-sent", "rejected"] as const) {
  test(`soft deadline and final race emits at most one terminal attempt; close=${closeFailure}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const pending = barrier();
    const channel = new FakeReplyChannel();
    const original = channel.update.bind(channel);
    let terminalAttempts = 0;
    channel.update = async (content, finish, guaranteed, taskCard) => {
      if (finish) {
        terminalAttempts++;
        await pending.promise;
        if (closeFailure) throw new DeliveryFailure("soft close failed", closeFailure);
      }
      return original(content, finish, guaranteed, taskCard);
    };
    const config = testConfig(process.cwd(), process.cwd(), {
      messageDesign: { stream: { maxLifetimeMs: 60_000 } },
    });
    const reporter = new ProgressReporter(config, channel, running);
    await reporter.open();
    reporter.update({ ...running, phase: "后台阶段" });
    t.mock.timers.tick(60_000);
    await drain();
    assert.equal(reporter.isLive, false);
    assert.equal(reporter.fallbackSafe, false);
    const finish = reporter.finish(done, "业务结果");
    const rejected = assert.rejects(finish, (error) => error instanceof DeliveryFailure
      && error.kind === (closeFailure === "uncertain" ? "uncertain" : "not-sent"));
    pending.release();
    await rejected;
    assert.equal(terminalAttempts, 1);
    assert.equal(reporter.fallbackSafe, closeFailure !== "uncertain");
    if (!closeFailure) {
      assert.match(channel.updates.at(-1)!.content, /未开启主动通知/u);
      assert.match(channel.updates.at(-1)!.content, /\/artifacts T-TEST/u);
    }
  });
}

test("urgent delivery separates text ACK from rejected or uncertain card and preserves the stream", async () => {
  for (const kind of ["rejected", "uncertain"] as const) {
    const channel = new FakeReplyChannel(new DeliveryFailure("card failed", kind));
    const reporter = new ProgressReporter(testConfig(process.cwd(), process.cwd()), channel, progress);
    assert.deepEqual(await reporter.urgent(progress, card), { textAcked: true, card: kind });
    assert.equal(reporter.isLive, true);
    assert.equal(channel.updates.length, 1);
    assert.equal(channel.fallbacks.length, 0);
    await reporter.finish(progress, "测试结束");
  }
});

test("urgent text ambiguity does not attempt a card and prevents duplicate fallback", async () => {
  const channel = new FakeReplyChannel(undefined, new DeliveryFailure("text timeout", "uncertain"));
  const reporter = new ProgressReporter(testConfig(process.cwd(), process.cwd()), channel, progress);
  assert.deepEqual(await reporter.urgent(progress, card), { textAcked: false, card: "not-sent" });
  assert.equal(channel.cards.length, 0);
  assert.equal(reporter.fallbackSafe, false);
  assert.equal(reporter.isLive, false);
});
