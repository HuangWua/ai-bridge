import assert from "node:assert/strict";
import test from "node:test";
import { classifyInboundIntent, resolveInputBatchMode } from "../legacy/input-batches/intent.js";
import {
  canTransitionInputBatch,
  createInputBatchDeadlines,
  dueInputBatchSealReason,
  evaluateInputArrival,
  evaluateInputBatchCapacity,
  isInputBatchTerminal,
  nextInputBatchDeadline,
  transitionInputBatchState,
  validateInputBatchConfig,
} from "../../src/input-batches/policy.js";
import {
  assembleInputBatchPrompt,
  inputBatchTextLength,
} from "../../src/input-batches/prompt.js";
import { INPUT_BATCH_STATUSES } from "../../src/input-batches/types.js";
import type { InputBatchConfigSnapshot, InputBatchStatus } from "../../src/input-batches/types.js";
import { FakeInputBatchClock } from "../fakes/input-batch-clock.js";

const CONFIG: InputBatchConfigSnapshot = {
  quietWindowMs: 5_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
  configRevision: 1,
};

const noContext = { hasAttachments: false, hasPendingApproval: false } as const;

test("classifies batch input without weakening command and approval boundaries", () => {
  assert.deepEqual(classifyInboundIntent("分析项目", noContext), {
    kind: "BATCH_INPUT", execution: "default", promptPart: "分析项目",
  });
  assert.deepEqual(classifyInboundIntent("   ", { ...noContext, hasAttachments: true }), {
    kind: "BATCH_INPUT", execution: "default", promptPart: null,
  });
  assert.deepEqual(classifyInboundIntent("/run 第一行\n  第二行", noContext), {
    kind: "BATCH_INPUT", execution: "run", promptPart: "第一行\n  第二行",
  });
  assert.deepEqual(classifyInboundIntent("/EDIT  修复问题", noContext), {
    kind: "BATCH_INPUT", execution: "edit", promptPart: "修复问题",
  });
  assert.equal(classifyInboundIntent("/unknown", noContext).kind, "INVALID_COMMAND");
  assert.equal(classifyInboundIntent("   ", noContext).kind, "INVALID_COMMAND");

  const explicit = classifyInboundIntent("/approve A-1 123456", noContext);
  assert.equal(explicit.kind, "DIRECT_APPROVAL");
  if (explicit.kind === "DIRECT_APPROVAL") assert.equal(explicit.source, "EXPLICIT");

  assert.deepEqual(classifyInboundIntent("允许", { ...noContext, hasPendingApproval: true }), {
    kind: "DIRECT_APPROVAL", source: "BARE_DECISION", command: null,
  });
  assert.equal(classifyInboundIntent("允许", noContext).kind, "BATCH_INPUT");
  assert.equal(classifyInboundIntent("/run 允许", { ...noContext, hasPendingApproval: true }).kind, "BATCH_INPUT");
});

test("classifies queries, controls and context mutations exhaustively", () => {
  for (const command of ["/help", "/projects", "/session", "/sessions", "/status", "/tasks", "/skills", "/tools", "/models", "/attachments", "/artifacts T-1", "/worktrees"]) {
    assert.equal(classifyInboundIntent(command, noContext).kind, "DIRECT_QUERY", command);
  }
  assert.equal(classifyInboundIntent("/cancel", noContext).kind, "DIRECT_CONTROL");
  assert.equal(classifyInboundIntent("/input", noContext).kind, "DIRECT_QUERY");
  assert.equal(classifyInboundIntent("/input send", noContext).kind, "DIRECT_CONTROL");
  assert.equal(classifyInboundIntent("/input cancel", noContext).kind, "DIRECT_CONTROL");
  for (const command of ["/project bridge", "/new", "/resume S-1", "/model gpt-test", "/effort high", "/use-skill test", "/attachments use F-1", "/attachments clear", "/cleanup-worktrees"]) {
    assert.equal(classifyInboundIntent(command, noContext).kind, "CONTEXT_MUTATION", command);
  }
});

test("validates the frozen configuration ranges", () => {
  assert.deepEqual(validateInputBatchConfig(CONFIG), { valid: true });
  const invalid = validateInputBatchConfig({ ...CONFIG, quietWindowMs: 20_000, hardWindowMs: 20_000, maxItems: 1 });
  assert.equal(invalid.valid, false);
  if (!invalid.valid) {
    assert.deepEqual(new Set(invalid.issues.map((issue) => issue.field)), new Set(["quietWindowMs", "maxItems"]));
  }
});

test("quiet deadline moves while hard deadline remains frozen", () => {
  const initial = createInputBatchDeadlines(1_000, CONFIG);
  assert.deepEqual(initial, {
    firstReceivedAtMs: 1_000,
    lastReceivedAtMs: 1_000,
    quietDeadlineAtMs: 6_000,
    hardDeadlineAtMs: 21_000,
  });
  const appended = evaluateInputArrival(initial, 5_000, CONFIG);
  assert.equal(appended.kind, "ACCEPT");
  if (appended.kind !== "ACCEPT") return;
  assert.equal(appended.deadlines.quietDeadlineAtMs, 10_000);
  assert.equal(appended.deadlines.hardDeadlineAtMs, 21_000);
  assert.equal(nextInputBatchDeadline(appended.deadlines), 10_000);
});

test("deadline boundaries seal at equality with hard deadline precedence", () => {
  const initial = createInputBatchDeadlines(0, CONFIG);
  assert.equal(dueInputBatchSealReason(initial, 4_999), null);
  assert.equal(dueInputBatchSealReason(initial, 5_000), "QUIET_TIMEOUT");
  assert.equal(evaluateInputArrival(initial, 5_000, CONFIG).kind, "SEAL");

  const rolling = { ...initial, lastReceivedAtMs: 19_000, quietDeadlineAtMs: 24_000 };
  assert.equal(dueInputBatchSealReason(rolling, 19_999), null);
  assert.equal(dueInputBatchSealReason(rolling, 20_000), "HARD_TIMEOUT");
  assert.deepEqual(evaluateInputArrival(rolling, 20_000, CONFIG), { kind: "SEAL", reason: "HARD_TIMEOUT" });
  assert.throws(() => evaluateInputArrival(initial, -1, CONFIG), /acceptedAtMs/);
  assert.throws(() => evaluateInputArrival({ ...initial, lastReceivedAtMs: 20_000 }, 20_000, CONFIG), /lastReceivedAtMs/);
});

test("state transitions are explicit and terminal records are immutable", () => {
  const allowed: Array<[InputBatchStatus, InputBatchStatus]> = [
    ["OPEN", "OPEN"], ["OPEN", "WAITING_MEDIA"], ["OPEN", "SEALED"], ["OPEN", "CANCELLED"],
    ["OPEN", "INTERRUPTED"], ["WAITING_MEDIA", "SEALED"], ["WAITING_MEDIA", "STORED"],
    ["WAITING_MEDIA", "FAILED"], ["WAITING_MEDIA", "CANCELLED"], ["WAITING_MEDIA", "INTERRUPTED"],
    ["SEALED", "DISPATCHED"], ["SEALED", "STORED"], ["SEALED", "FAILED"], ["SEALED", "INTERRUPTED"],
  ];
  const expected = new Set(allowed.map(([from, to]) => `${from}->${to}`));
  for (const from of INPUT_BATCH_STATUSES) {
    for (const to of INPUT_BATCH_STATUSES) {
      assert.equal(canTransitionInputBatch(from, to), expected.has(`${from}->${to}`), `${from} -> ${to}`);
    }
  }

  const current = { status: "SEALED", revision: 7 } as const;
  const invalid = transitionInputBatchState(current, "OPEN");
  assert.deepEqual(invalid, { ok: false, state: current, reason: "ILLEGAL_TRANSITION" });
  assert.equal(current.revision, 7);

  const dispatched = transitionInputBatchState(current, "DISPATCHED");
  assert.deepEqual(dispatched, { ok: true, state: { status: "DISPATCHED", revision: 8 } });
  for (const terminal of ["DISPATCHED", "STORED", "FAILED", "CANCELLED", "INTERRUPTED"] as const) {
    assert.equal(isInputBatchTerminal(terminal), true);
    assert.equal(transitionInputBatchState({ status: terminal, revision: 1 }, terminal).ok, false);
    assert.equal(transitionInputBatchState({ status: terminal, revision: 1 }, "OPEN").ok, false);
  }
});

test("capacity decisions preserve the incoming event as one unit", () => {
  assert.deepEqual(evaluateInputBatchCapacity({
    currentEventCount: 2, currentPromptChars: 8, incomingPromptChars: 4, maxItems: 3, maxPromptChars: 20,
  }), { kind: "ACCEPT", nextEventCount: 3, nextPromptChars: 14 });
  assert.deepEqual(evaluateInputBatchCapacity({
    currentEventCount: 3, currentPromptChars: 8, incomingPromptChars: 4, maxItems: 3, maxPromptChars: 20,
  }), { kind: "SEAL_CURRENT", reason: "CAPACITY" });
  assert.deepEqual(evaluateInputBatchCapacity({
    currentEventCount: 0, currentPromptChars: 0, incomingEventCount: 4, incomingPromptChars: 4, maxItems: 3, maxPromptChars: 20,
  }), { kind: "REJECT_INCOMING", reason: "ITEM_LIMIT" });
  assert.deepEqual(evaluateInputBatchCapacity({
    currentEventCount: 0, currentPromptChars: 0, incomingPromptChars: 21, maxItems: 3, maxPromptChars: 20,
  }), { kind: "REJECT_INCOMING", reason: "PROMPT_TOO_LARGE" });
});

test("prompt assembly is ordinal-stable, preserves internal content and never truncates", () => {
  assert.deepEqual(assembleInputBatchPrompt([], 20), { ok: true, prompt: null, charCount: 0, ordinals: [] });
  assert.deepEqual(assembleInputBatchPrompt([
    { ordinal: 2, text: " 第二段\n  缩进 " },
    { ordinal: 1, text: " 第一段 " },
  ], 30), {
    ok: true,
    prompt: "第一段\n\n第二段\n  缩进",
    charCount: 13,
    ordinals: [1, 2],
  });
  assert.deepEqual(assembleInputBatchPrompt([{ ordinal: 1, text: "12345" }], 4), {
    ok: false, reason: "PROMPT_TOO_LARGE",
  });
  assert.deepEqual(assembleInputBatchPrompt([{ ordinal: 1, text: "a" }, { ordinal: 1, text: "b" }], 10), {
    ok: false, reason: "DUPLICATE_ORDINAL",
  });
  assert.equal(inputBatchTextLength("😀"), 2);
  assert.equal(resolveInputBatchMode("analyze", "edit"), "edit");
  assert.equal(resolveInputBatchMode("edit", "run"), "analyze");
  assert.equal(resolveInputBatchMode("edit", "default"), "edit");
});

test("fake clock is deterministic and supports cancellation without sleeping", () => {
  const clock = new FakeInputBatchClock(1_000);
  const calls: string[] = [];
  const cancelled = clock.setTimeout(() => calls.push("cancelled"), 5_000);
  clock.setTimeout(() => {
    calls.push("first");
    clock.setTimeout(() => calls.push("nested"), 0);
  }, 5_000);
  clock.setTimeout(() => calls.push("second"), 5_000);
  clock.clearTimeout(cancelled);
  assert.equal(clock.pendingTimerCount(), 2);
  clock.advanceBy(4_999);
  assert.deepEqual(calls, []);
  clock.advanceBy(1);
  assert.deepEqual(calls, ["first", "second", "nested"]);
  assert.equal(clock.now().getTime(), 6_000);
  assert.equal(clock.pendingTimerCount(), 0);
});
