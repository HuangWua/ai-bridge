import assert from "node:assert/strict";
import test from "node:test";
import { codexNotificationToAgent } from "../../src/adapters/codex/agent-adapter.js";
import { MemberTurnUsage, zeroTokenUsage } from "../../src/tasks/member-usage.js";

function sample(inputTokens: number, cachedInputTokens: number, outputTokens: number) {
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

test("usage notifications map cumulative counts and reject context-window sentinels as measurements", () => {
  const total = { ...sample(50, 10, 12), cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
  const last = { ...sample(10, 5, 2), cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
  const notice = { method: "thread/tokenUsage/updated" as const,
    params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { total, last, modelContextWindow: null } } };
  const expected = { type: "tokenUsageUpdated", conversationId: "thread-1", turnId: "turn-1", total: sample(50, 10, 12) };
  assert.deepEqual(codexNotificationToAgent(notice), expected);
  assert.deepEqual(codexNotificationToAgent({ ...notice, params: { ...notice.params, tokenUsage: {
    ...notice.params.tokenUsage, total: { ...total, ...sample(0, 0, 0), totalTokens: 200_000 },
  } } }), { ...expected, total: null });
});

test("unknown resume checkpoints keep history out of usage and report only observed deltas", () => {
  const usage = new MemberTurnUsage(null);
  const history = sample(10_000, 8_000, 500);
  usage.observe(history);
  usage.observe(history);
  assert.equal(usage.finish(true).measured, null);
  assert.deepEqual(usage.finish(true).checkpoint, history);
  usage.observe(sample(10_100, 8_060, 520));
  assert.deepEqual(usage.finish(true).measured, sample(100, 60, 20));
  assert.equal(usage.finish(true).isPartial, true);
});

test("missed terminal events and regressed counters cannot seed a later turn", () => {
  const missing = new MemberTurnUsage(zeroTokenUsage);
  assert.equal(missing.finish(true).checkpoint, null);
  assert.equal(missing.finish(true).isPartial, true);
  const usage = new MemberTurnUsage(zeroTokenUsage);
  usage.observe(sample(40, 20, 10));
  assert.equal(usage.finish(false).checkpoint, null);
  usage.observe(sample(30, 10, 5));
  usage.observe(sample(40, 20, 10));
  assert.deepEqual(usage.finish(true).measured, sample(40, 20, 10));
  assert.equal(usage.finish(true).checkpoint, null);
  assert.equal(usage.finish(true).isPartial, true);
});
