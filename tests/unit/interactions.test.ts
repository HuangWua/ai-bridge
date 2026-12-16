import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { InboundCardAction, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { InteractionService } from "../legacy/interactions/service.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { testConfig } from "../legacy/config.js";
import { attachmentListView } from "../legacy/presentation/attachments.js";

function inbound(cardInstanceId: string, actionKey: string, senderId = "user-1"): InboundCardAction {
  return {
    installationId: "test-installation",
    botId: "bot",
    eventId: `event-${Math.random()}`,
    requestId: "request",
    senderId,
    chatType: "single",
    channelKey: senderId,
    cardInstanceId,
    actionKey,
    rawReplyContext: {},
  };
}

test("card actions are opaque, identity-bound and single-use", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-cards-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.controlCards = true;
  config.wecom.approvalCards = true;
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-CARD", sessionKey: "card-key", installationId: config.installationId, botId: "bot", senderId: "user-1",
    channelKey: "user-1", projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  const task: TaskRecord = {
    id: "T-CARD", sessionId: session.id, senderId: session.senderId, projectAlias: "test", prompt: "test", mode: "analyze",
    status: "RUNNING", phase: "Codex 正在执行", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
    configRevision: 1, policyDigest: "test-policy",
    worktreePath: null, worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: null,
  };
  try {
    database.createSession(session);
    database.createTask(task);
    const interactions = new InteractionService(config, database);
    const entry = interactions.taskAcknowledgement(task, session);
    assert.equal(entry.tone, "neutral");
    assert.match(entry.subtitle, /操作入口/);
    assert.match(entry.description, /不自动刷新/);
    assert.deepEqual(entry.actions?.map((action) => action.text), ["状态", "停止"]);
    assert.match(entry.description, /状态=刷新任务状态；停止=请求停止任务/u);
    const card = interactions.taskStatus(task, session);
    assert.match(card.subtitle, /\d{2}:\d{2}:\d{2} 快照/);
    assert.equal(card.cardId?.startsWith("C-"), true);
    assert.equal(card.actions?.length, 2);
    assert.deepEqual(card.actions?.map((action) => action.style), [1, 2]);
    assert.ok(card.actions?.every((action) => action.key.startsWith("K_") && !action.key.includes(task.id)));

    const statusAction = card.actions!.find((action) => action.text === "状态")!;
    const forbidden = interactions.claim(inbound(card.cardId!, statusAction.key, "intruder"));
    assert.equal(forbidden.ok, false);
    if (!forbidden.ok) assert.equal(forbidden.reason, "FORBIDDEN");

    const accepted = interactions.claim(inbound(card.cardId!, statusAction.key));
    assert.equal(accepted.ok, true);
    if (accepted.ok) interactions.complete(accepted.action.id, true);

    const replayed = interactions.claim(inbound(card.cardId!, statusAction.key));
    assert.equal(replayed.ok, false);
    if (!replayed.ok) assert.equal(replayed.reason, "CONSUMED");

    if (accepted.ok) {
      const refreshed = interactions.refreshTaskStatus(task, accepted.instance);
      const keys = refreshed.actions;
      assert.deepEqual(interactions.recoverStatusSnapshot(inbound(card.cardId!, statusAction.key))?.actions, keys);
      assert.deepEqual(interactions.recoverStatusSnapshot(inbound(card.cardId!, statusAction.key))?.actions, keys);
      assert.equal(interactions.recoverStatusSnapshot(inbound(card.cardId!, statusAction.key, "intruder")), null);
      assert.equal(interactions.recoverStatusSnapshot({ ...inbound(card.cardId!, statusAction.key), botId: "another-bot" }), null);
      assert.equal(interactions.recoverStatusSnapshot({ ...inbound(card.cardId!, statusAction.key), chatType: "group" }), null);
      assert.equal(interactions.recoverStatusSnapshot(inbound(card.cardId!, "K_UNKNOWN")), null);
      const oldCancel = card.actions!.find((action) => action.text === "停止")!;
      assert.equal(interactions.recoverStatusSnapshot(inbound(card.cardId!, oldCancel.key)), null);
      const staleStop = interactions.claim(inbound(card.cardId!, oldCancel.key));
      assert.equal(staleStop.ok, false, "a superseded stop key cannot cancel after status rotation");
      if (!staleStop.ok) assert.equal(staleStop.reason, "CONSUMED");
      assert.equal(card.actions!.some((action) => action.text === "文件"), false);
      assert.equal(database.getTask(task.id)?.status, "RUNNING");
    }

    const expiring = interactions.taskStatus(task, session);
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    const expiredRead = expiring.actions!.find((action) => action.text === "状态")!;
    const expiredStop = expiring.actions!.find((action) => action.text === "停止")!;
    database.db.prepare("UPDATE card_actions SET expires_at=? WHERE action_key=?").run(expiredAt, expiredRead.key);
    const readClaim = interactions.claim(inbound(expiring.cardId!, expiredRead.key));
    assert.equal(readClaim.ok, false);
    if (!readClaim.ok) assert.equal(readClaim.reason, "EXPIRED");
    assert.equal(interactions.recoverStatusSnapshot(inbound(expiring.cardId!, expiredRead.key)), null);
    database.db.prepare("UPDATE card_instances SET expires_at=? WHERE id=?").run(expiredAt, expiring.cardId!);
    const stopClaim = interactions.claim(inbound(expiring.cardId!, expiredStop.key));
    assert.equal(stopClaim.ok, false);
    if (!stopClaim.ok) assert.equal(stopClaim.reason, "EXPIRED");
    assert.equal(database.getTask(task.id)?.status, "RUNNING", "expired task controls must not change the task");

    const completed: TaskRecord = {
      ...task,
      id: "T-CARD-DONE",
      status: "SUCCEEDED",
      phase: "执行完成",
      resultText: "成果已生成",
      finishedAt: timestamp,
    };
    database.createTask(completed);
    const completedCard = interactions.taskStatus(completed, session);
    assert.deepEqual(completedCard.actions?.map((action) => action.text), ["详情", "文件"]);
    assert.match(completedCard.description, /详情=查看任务详情；文件=获取任务产物/u);

    const approval = interactions.approval({
      id: "A-CARD",
      taskId: task.id,
      senderId: session.senderId,
      serverRequestId: "request-approval",
      requestType: "command",
      summary: "运行只读查询",
      summaryHash: "summary",
      tokenHash: "token",
      status: "PENDING",
      createdAt: timestamp,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      resolvedAt: null,
    }, session, "运行只读查询");
    assert.deepEqual(approval?.actions?.map((action) => action.text), ["允许", "拒绝"]);
    assert.deepEqual(approval?.fields, [
      { key: "操作", value: "命令执行" },
      { key: "影响", value: "仅授权本次请求" },
      { key: "范围", value: "test · 当前任务" },
    ]);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("new setting selections are strict while legacy button targets remain compatible", () => {
  assert.equal(InteractionService.decodeSettingTarget("gpt-test", "set-model"), "gpt-test");
  assert.equal(InteractionService.decodeSettingTarget("__inherit__", "set-model"), null);
  assert.equal(InteractionService.decodeSettingTarget(
    "__selected_model__",
    "set-model",
    [{ questionKey: "model", optionIds: ["gpt-test"] }],
  ), "gpt-test");
  assert.equal(InteractionService.decodeSettingTarget(
    "__selected_effort__",
    "set-effort",
    [{ questionKey: "effort", optionIds: ["__inherit__"] }],
  ), null);
  assert.throws(() => InteractionService.decodeSettingTarget("__selected_model__", "set-model"), /选择无效/u);
  assert.throws(() => InteractionService.decodeSettingTarget(
    "__selected_model__",
    "set-model",
    [{ questionKey: "effort", optionIds: ["high"] }],
  ), /选择无效/u);
  assert.throws(() => InteractionService.decodeSettingTarget(
    "__selected_model__",
    "set-model",
    [{ questionKey: "model", optionIds: ["gpt-test", "gpt-other"] }],
  ), /选择无效/u);
});

test("attachment rotation supersedes siblings and preserves history; expiry equality rejects only the expired capability", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-claims-"));
  const config = testConfig(directory, path.join(directory, "state"));
  const db = new BridgeDatabase(path.join(config.stateDir, "test.sqlite"));
  try {
    db.initialize();
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    const timestamp = new Date().toISOString();
    const session: SessionRecord = { id: "S-CLAIMS", sessionKey: "claims", installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1",
      projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null,
      selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp };
    db.createSession(session);
    const interactions = new InteractionService(config, db);
    const view = attachmentListView({ page: 1, pages: 2, total: 4, ready: 4, receiving: 0, failed: 0, at: timestamp, items: [] });
    const card = interactions.attachmentManagement(session, view);
    const keys = card.actions!.map((item) => item.key);
    const claimed = interactions.claim(inbound(card.cardId!, keys[0]!));
    assert.ok(claimed.ok);
    assert.deepEqual(keys.map((key) => db.getCardAction(card.cardId!, key)?.status), ["CLAIMED", "SUPERSEDED"]);
    const rotated = interactions.attachmentManagement(session, view, claimed.instance);
    interactions.complete(claimed.action.id, true);
    assert.ok(rotated.actions!.every((item) => !keys.includes(item.key)));
    assert.equal(db.getCardAction(card.cardId!, keys[0]!)?.status, "SUCCEEDED");
    assert.equal(interactions.claim(inbound(card.cardId!, keys[0]!)).ok, false);
    assert.equal(interactions.recoverStatusSnapshot(inbound(card.cardId!, keys[0]!)), null, "task recovery must not revive attachment actions");
    const expiredKey = rotated.actions![0]!.key;
    db.db.prepare("UPDATE card_actions SET expires_at=? WHERE action_key=?").run(timestamp, expiredKey);
    const expiredAction = interactions.claim(inbound(card.cardId!, expiredKey));
    assert.equal(expiredAction.ok, false);
    assert.equal(db.getCardAction(card.cardId!, expiredKey)?.status, "EXPIRED");
    assert.equal(db.getCardInstance(card.cardId!)?.status, "ACTIVE");
    assert.equal(interactions.claim(inbound(card.cardId!, rotated.actions![1]!.key)).ok, true, "a non-expired sibling remains claimable");
    const next = interactions.attachmentManagement(session, view);
    db.db.prepare("UPDATE card_instances SET expires_at=? WHERE id=?").run(timestamp, next.cardId!);
    assert.equal(interactions.claim(inbound(next.cardId!, next.actions![0]!.key)).ok, false);
    assert.equal(db.getCardInstance(next.cardId!)?.status, "EXPIRED");
    assert.ok(next.actions!.every((item) => db.getCardAction(next.cardId!, item.key)?.status === "EXPIRED"));
    assert.throws(() => interactions.attachmentManagement(session, view, db.getCardInstance(next.cardId!)!), /未领取/u);
  } finally { t.mock.timers.reset(); db.close(); await rm(directory, { recursive: true, force: true }); }
});
