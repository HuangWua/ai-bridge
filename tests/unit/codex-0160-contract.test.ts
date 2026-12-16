import assert from "node:assert/strict";
import test from "node:test";
import { codexNotificationToAgent } from "../../src/adapters/codex/agent-adapter.js";
import { validateModelSelection } from "../../src/domain/models.js";
import type { ServerNotification } from "../../src/generated/codex/ServerNotification.js";
import type { CodexErrorInfo } from "../../src/generated/codex/v2/CodexErrorInfo.js";
import { TEST_MODELS } from "../helpers.js";

test("a newly discovered GPT-6.1 Sol model is selectable without a Bridge allowlist", () => {
  const model = { ...TEST_MODELS[0]!, id: "gpt-6.1-sol", model: "gpt-6.1-sol", hidden: false, isDefault: true };
  assert.equal(validateModelSelection([model], { model: "gpt-6.1-sol", reasoningEffort: "high" }), model);
  assert.throws(() => validateModelSelection([{ ...model, hidden: true }], { model: model.model, reasoningEffort: "high" }), /当前不可用/u);
});

test("0.160 interrupted turns retain their error and new error types preserve upstream retry intent", () => {
  const completed = codexNotificationToAgent({
    method: "turn/completed", params: { threadId: "thread-fixture", turn: {
      id: "turn-fixture", status: "interrupted", error: { message: "too many denials", codexErrorInfo: "tooManyDenials" },
    } },
  } as unknown as ServerNotification);
  assert.deepEqual(completed, {
    type: "turnCompleted", conversationId: "thread-fixture", turnId: "turn-fixture", status: "interrupted", error: "too many denials",
  });
  for (const codexErrorInfo of ["flexUnavailable", "tooManyDenials"] satisfies CodexErrorInfo[]) {
    const failure = codexNotificationToAgent({ method: "error", params: {
      threadId: "thread-fixture", turnId: "turn-fixture", willRetry: false,
      error: { message: codexErrorInfo, codexErrorInfo },
    } } as unknown as ServerNotification);
    assert.equal(failure?.type, "error");
    if (failure?.type === "error") assert.equal(failure.willRetry, false);
  }
});
