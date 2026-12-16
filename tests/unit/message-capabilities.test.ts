import assert from "node:assert/strict";
import test from "node:test";
import { assessMessageCapabilities } from "../legacy/config/message-capabilities.js";
import { formatBridgeStatus, type BridgeStatusSnapshot } from "../../src/runtime/status.js";

test("message capabilities expose configured cards that cannot actually be delivered", () => {
  const blocked = assessMessageCapabilities({
    proactiveSend: false,
    taskCards: true,
    approvalCards: true,
    completionCards: true,
  });

  assert.equal(blocked.taskCardsEffective, false);
  assert.equal(blocked.approvalCardsEffective, false);
  assert.equal(blocked.completionCardsEffective, false);
  assert.equal(blocked.warnings.length, 3);
  assert.match(blocked.warnings.join("\n"), /\/approve、\/deny 或 \/answer/u);

  const taskAndApprovalReady = assessMessageCapabilities({
    proactiveSend: true,
    taskCards: true,
    approvalCards: true,
    completionCards: true,
  });
  assert.equal(taskAndApprovalReady.taskCardsEffective, true);
  assert.equal(taskAndApprovalReady.approvalCardsEffective, true);
  assert.equal(taskAndApprovalReady.completionCardsEffective, false);
  assert.deepEqual(taskAndApprovalReady.warnings, [
    "完成结果卡片仅在任务入口卡片关闭时生效；当前由任务入口卡与终态消息接管，不会单独发送完成结果卡片。",
  ]);

  const compatibilityReady = assessMessageCapabilities({
    proactiveSend: true,
    taskCards: false,
    approvalCards: false,
    completionCards: true,
  });
  assert.equal(compatibilityReady.completionCardsEffective, true);
  assert.deepEqual(compatibilityReady.warnings, []);
});

test("designer task-card readiness follows verified combined capability before proactive delivery", () => {
  const combinedReady = assessMessageCapabilities({
    proactiveSend: false,
    taskCards: true,
    approvalCards: false,
    completionCards: false,
  }, {
    mode: "designer-v1",
    combinedStreamCardVerified: true,
  });
  assert.equal(combinedReady.taskCardsEffective, true);
  assert.deepEqual(combinedReady.warnings, []);

  const independentFallback = assessMessageCapabilities({
    proactiveSend: true,
    taskCards: true,
    approvalCards: false,
    completionCards: false,
  }, {
    mode: "designer-v1",
    combinedStreamCardVerified: false,
  });
  assert.equal(independentFallback.taskCardsEffective, true);
  assert.match(independentFallback.warnings.join("\n"), /流式消息加独立任务卡片/u);

  const unknownAtConfigCheck = assessMessageCapabilities({
    proactiveSend: false,
    taskCards: true,
    approvalCards: false,
    completionCards: false,
  }, { mode: "designer-v1" });
  assert.match(unknownAtConfigCheck.warnings.join("\n"), /运行时仅在有效实机门禁/u);
});

test("formatted runtime status distinguishes configuration from effective delivery", () => {
  const status: BridgeStatusSnapshot = {
    running: true,
    ready: true,
    pid: 42,
    startedAt: "2026-09-12T00:00:00.000Z",
    readyAt: "2026-09-12T00:00:01.000Z",
    runtimeVersion: "2.3.0",
    configRevision: 8,
    sharing: { skills: 0, tools: 0, readOnlyRoots: 0, readAttachments: false, createFiles: false, publicSearch: false },
    defaultModel: "gpt-test",
    defaultReasoningEffort: "high",
    wecomEnabled: true,
    proactiveSend: false,

    tasks: {
      totalTasks: 1,
      queuedTasks: 0,
      activeTasks: 0,
      pendingOutbox: 0,

      waitingInput: 0,
    },
    inputBatches: {
      enabled: false,
      quietWindowMs: 5_000,
      hardWindowMs: 20_000,
      mediaWaitMs: 30_000,
      maxItems: 20,
      open: 0,
      waitingMedia: 0,
      sealed: 0,
      failedLast24Hours: 0,
      interruptedLast24Hours: 0,
      healthIssues: 0,
    },
    messageOutput: {
      fileAckTimeoutMs: 30_000, activeFileAckTimeoutMs: 15_000, activeFileAckAdapter: "1.0.7-1",
        followUpTtlMs: 86_400_000, streamMaxLifetimeMs: 300_000,
        inlineMaxBytes: 20_480, activeStreamMaxLifetimeMs: 300_000, activeInlineMaxBytes: 20_480,
    },
  };

  const output = formatBridgeStatus(status);
  assert.match(output, /独立消息发送：关闭/u);
  assert.match(output, /输入合并：关闭/u);
  assert.match(output, /长正文阈值 20480 B/u);
  assert.match(output, /设置 30 秒，生效 15 秒/u);
  assert.doesNotMatch(output, /审批卡片|任务入口|组合流|兼容完成/u);
});
