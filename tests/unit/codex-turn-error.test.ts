import assert from "node:assert/strict";
import test from "node:test";
import { codexItemToAgent, codexNotificationToAgent } from "../../src/adapters/codex/agent-adapter.js";
import type { Turn } from "../../src/generated/codex/v2/Turn.js";
import type { TurnError } from "../../src/generated/codex/v2/TurnError.js";
import { publicErrorMessage } from "../legacy/presentation/errors.js";
import { FakeCodex } from "../helpers.js";

function failure(info: TurnError["codexErrorInfo"], message = "synthetic-private-detail"): TurnError {
  return { codexErrorInfo: info, message, additionalDetails: "synthetic-private-extra", misalignment: null };
}

function failedTurn(error: TurnError): Turn {
  return { id: "synthetic-turn", clientTurnId: null, rootTurnId: null, status: "failed", items: [], itemsView: "full",
    error, startedAt: null, completedAt: null, durationMs: null };
}

const threadId = "synthetic-thread";
const cases: [string, TurnError, RegExp][] = [
  ["unauthorized", failure("unauthorized"), /身份验证失败/],
  ["typed HTTP 401", failure({ httpConnectionFailed: { httpStatusCode: 401 } }), /身份验证失败/],
  ["stream HTTP 401", failure({ responseStreamConnectionFailed: { httpStatusCode: 401 } }), /身份验证失败/],
  ["disconnected HTTP 401", failure({ responseStreamDisconnected: { httpStatusCode: 401 } }), /身份验证失败/],
  ["attempts HTTP 401", failure({ responseTooManyFailedAttempts: { httpStatusCode: 401 } }), /身份验证失败/],
  ["workspace routing authentication", failure("other", "workspace routing discovery unauthorized (401)"), /身份验证失败/],
  ["other with status", failure("other", "401 Unauthorized"), /身份验证失败/],
  ["other with HTTP header", failure("other", "HTTP/1.1 401 Unauthorized"), /身份验证失败/],
  ["other with status and detail", failure("other", "unexpected status 401 Unauthorized: synthetic-private-detail"), /身份验证失败/],
  ["session budget", failure("sessionBudgetExceeded"), /预算上限/],
  ["usage limit", failure("usageLimitExceeded"), /额度/],
  ["API budget", failure("apiKeySpendLimitExceeded"), /额度/],
  ["project budget", failure("projectSpendLimitExceeded"), /额度/],
  ["organization budget", failure("organizationSpendLimitExceeded"), /额度/],
  ["rate limit", failure("rateLimitExceeded"), /限流/],
  ["typed HTTP 429", failure({ responseStreamDisconnected: { httpStatusCode: 429 } }), /限流/],
  ["missing model", failure("modelNotFound"), /模型不可用/],
  ["overload", failure("serverOverloaded"), /暂时无法/],
  ["flex unavailable", failure("flexUnavailable"), /暂时无法/],
  ["capacity unavailable", failure("policyCapacityUnavailable"), /暂时无法/],
];

for (const [name, error, match] of cases) {
  test(name + " is safe and consistent across live events and both turn readers", async () => {
    const turn = failedTurn(error);
    const end = codexNotificationToAgent({ method: "turn/completed", params: { threadId, turn } });
    assert.ok(end?.type === "turnCompleted" && end.status === "failed" && end.error);
    assert.match(end.error, match);
    assert.equal(publicErrorMessage(end.error), end.error);
    assert.doesNotMatch(end.error, /synthetic-private|Unauthorized/iu);

    for (const willRetry of [true, false]) {
      const notice = codexNotificationToAgent({ method: "error", params: { threadId, turnId: turn.id, error, willRetry } });
      assert.deepEqual(notice, { type: "error", conversationId: threadId, turnId: turn.id, message: end.error, willRetry });
    }
    const fake = new FakeCodex();
    fake.turns.set(turn.id, turn);
    fake.persistedTurns.set(turn.id, turn);
    for (const current of [await fake.inspectTurn(threadId, turn.id), await fake.inspectPersistedTurn(threadId, turn.id)]) {
      assert.equal(current?.status, "failed");
      assert.deepEqual(current?.error, { message: end.error });
    }
    assert.equal(fake.turnOptions.length, 0);
    assert.equal(fake.restarts, 0);
    assert.equal(fake.mcpReloads, 0);
  });
}

test("external 401 and unknown error shapes do not become Codex authentication advice", () => {
  const tool = codexItemToAgent({
    type: "mcpToolCall", id: "fixture", environmentId: null, server: "mock", tool: "read", status: "failed",
    arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: true, result: null,
    durationMs: 0, error: { message: "401 Unauthorized" },
  });
  assert.ok(tool.type === "mcpToolCall");
  assert.equal(tool.error?.message, "401 Unauthorized");
  assert.doesNotMatch(publicErrorMessage(tool.error?.message), /Codex/);
  for (const error of [
    failure("other", "log: workspace routing discovery unauthorized (401)"),
    failure("other", "workspace routing discovery unauthorized (401) in plugin"),
    failure("other", "workspace routing discovery unauthorized (401)\nlog"),
    failure("other", "workspace routing discovery unauthorized (403)"),
    failure("badRequest", "workspace routing discovery unauthorized (401)"),
    failure("other", "MCP request failed: 401 Unauthorized"),
    failure("other", "401 Unauthorized: plugin rejected the request"),
    failure("other", "401 Unauthorized: GitLab"),
    failure("other", "1401 Unauthorized"),
    failure("other", "401 UnauthorizedExtra"),
    failure("other", "401"),
    failure("other", "403 Forbidden"),
    failure("badRequest", "401 Unauthorized"),
    failure({ toolCallFailed: { httpStatusCode: 401 } }),
    failure({ httpConnectionFailed: { httpStatusCode: 403 } }),
    failure({ httpConnectionFailed: { httpStatusCode: "401" } }),
    failure({ httpConnectionFailed: { httpStatusCode: 401 }, unknown: {} }),
  ]) {
    const notice = codexNotificationToAgent({ method: "error", params: { threadId, turnId: "fixture", error, willRetry: false } });
    assert.ok(notice?.type === "error");
    assert.equal(notice.message, error.message);
  }
});

test("an upstream retry remains non-terminal and a subsequent success has no stale error", () => {
  const turn = failedTurn(failure("rateLimitExceeded"));
  const event = codexNotificationToAgent({ method: "error", params: { threadId, turnId: turn.id, error: turn.error!, willRetry: true } });
  assert.ok(event?.type === "error" && event.willRetry);
  const end = codexNotificationToAgent({ method: "turn/completed", params: {
    threadId, turn: { ...turn, status: "completed", error: null },
  } });
  assert.ok(end?.type === "turnCompleted" && end.status === "completed" && end.error === null);
});
