import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeliveryFailure, type TaskCard } from "../legacy/channel.js";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundCardAction, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { InteractionService } from "../legacy/interactions/service.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

async function fixture(proactiveSend = true) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-artifact-card-"));
  const project = path.join(directory, "project");
  await mkdir(project);
  const config = testConfig(project, path.join(directory, "state"));
  config.wecom.controlCards = true;
  config.wecom.proactiveSend = proactiveSend;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-FILES", sessionKey: "file-key", installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1",
    projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  const task: TaskRecord = {
    id: "T-FILES", sessionId: session.id, senderId: session.senderId, projectAlias: "test", prompt: "fixed fixture", mode: "analyze",
    status: "SUCCEEDED", phase: "完成", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
    configRevision: 1, policyDigest: "fixture", worktreePath: null, worktreeBaseCommit: null, resultText: "完成", errorText: null,
    deliveryStatus: "NOT_STARTED", createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
  };
  database.createSession(session);
  database.createTask(task);
  const projects = await ProjectRegistry.create(config);
  const wecom = new FakeWeCom();
  const codex = new HistoricalCodex();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, database), createLogger("silent"));
  const controller = new BridgeController(config, "bot", database, projects, new SessionService(config, database, projects), new AttachmentService(config, database), orchestrator, wecom, createLogger("silent"), interactions);
  controller.start(); // No task drain, external connection, or Codex process.
  let count = 0;
  function event(card: TaskCard, button = "文件"): InboundCardAction {
    return { installationId: config.installationId, botId: "bot", eventId: `event-${++count}`, requestId: `req-${count}`,
      senderId: session.senderId, chatType: "single", channelKey: session.channelKey,
      cardInstanceId: card.cardId!, actionKey: card.actions!.find((item) => item.text === button)!.key, rawReplyContext: {} };
  }
  async function click(action: InboundCardAction) {
    wecom.emit("interaction", action);
    await waitFor(() => {
      const row = database.db.prepare("SELECT status FROM inbound_messages WHERE message_id=?").get(action.eventId);
      return !!row && row.status !== "RECEIVED";
    });
  }
  async function artifact(filename = "result.md", customPath?: string) {
    const safePath = customPath ?? path.join(config.stateDir, "tasks", task.id, "output", filename);
    if (!customPath) {
      await mkdir(path.dirname(safePath), { recursive: true });
      await writeFile(safePath, "fixture\n");
    }
    const record = { id: `R-${filename}`, taskId: task.id, safePath,
      sha256: createHash("sha256").update("fixture\n").digest("hex"), sizeBytes: 8,
      mimeType: "text/markdown", deliveryStatus: "NOT_STARTED" as const, createdAt: timestamp };
    database.createArtifact(record);
    return record;
  }
  return { directory, config, task, session, database, wecom, codex, interactions, event, click, artifact,
    entry: () => interactions.taskAcknowledgement(database.getTask(task.id)!, session),
    async close() { controller.stop(); database.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

test("artifact button without proactive permission offers the full command without changing delivery facts", async () => {
  const env = await fixture(false);
  try {
    await env.artifact();
    await env.click(env.event(env.entry()));
    const receipt = env.wecom.cardUpdates[0]!.card;
    assert.match(receipt.description, /未开启主动发送/u);
    assert.ok(receipt.description.includes(`/artifacts ${env.task.id}`));
    assert.deepEqual(receipt.actions?.map((item) => item.text), ["详情", "文件"]);
    assert.equal(env.wecom.channels.length, 0);
    assert.equal(env.wecom.proactiveFiles.length, 0);
    assert.equal(env.database.getTask(env.task.id)?.deliveryStatus, "NOT_STARTED");
    assert.equal(env.database.listArtifacts(env.task.id)[0]?.deliveryStatus, "NOT_STARTED");
    assert.equal(env.codex.turnOptions.length, 0);
  } finally { await env.close(); }
});

test("empty artifacts acknowledge not-yet-generated and retain a usable status entry", async () => {
  const env = await fixture();
  try {
    await env.click(env.event(env.entry()));
    assert.match(env.wecom.cardUpdates[0]!.card.title, /尚未生成/u);
    assert.deepEqual(env.wecom.cardUpdates[0]!.card.actions?.map((item) => item.text), ["详情", "文件"]);
    assert.equal(env.wecom.proactiveFiles.length, 0);
  } finally { await env.close(); }
});

test("native receipt precedes file work; duplicates and concurrent fresh cards do not double-send", async () => {
  const env = await fixture();
  let release!: () => void;
  const pendingReceipt = new Promise<void>((resolve) => { release = resolve; });
  try {
    await env.artifact();
    const entry = env.entry();
    const originalAction = env.event(entry);
    const update = env.wecom.updateCard.bind(env.wecom);
    env.wecom.updateCard = async (action, card) => {
      await update(action, card);
      if (action.eventId === originalAction.eventId) await pendingReceipt;
    };
    const first = env.click(originalAction);
    await waitFor(() => env.wecom.cardUpdates.length === 1);
    assert.equal(env.wecom.proactiveFiles.length, 0);
    await env.click(env.event(env.entry()));
    assert.match(env.wecom.cardUpdates[1]!.card.description, /未重复发送/u);
    env.wecom.emit("interaction", originalAction); // same event dedupe
    await env.click({ ...originalAction, eventId: "different-event-same-key" });
    assert.equal(env.wecom.proactiveFiles.length, 0);
    release();
    await first;
    assert.equal(env.wecom.proactiveFiles.length, 1);
    assert.equal(env.wecom.proactiveFiles[0]!.senderId, "user-1");
    assert.equal(env.wecom.channels.length, 0); // no fabricated callback stream
    assert.equal(env.database.getTask(env.task.id)?.deliveryStatus, "DELIVERED");
    // Old read key can recover a snapshot, not replay the artifact side effect.
    await env.click(env.event(entry, "详情"));
    assert.equal(env.wecom.proactiveFiles.length, 1);
    assert.match(env.wecom.cardUpdates.at(-1)!.card.subtitle, /快照/u);
    assert.equal(env.codex.turnOptions.length, 0);
  } finally { release?.(); await env.close(); }
});

test("uncertain card receipt does not send media, use response URL, or enqueue retries", async () => {
  const env = await fixture();
  try {
    await env.artifact();
    env.wecom.cardUpdateError = new DeliveryFailure("ambiguous card ACK", "uncertain");
    env.wecom.cardUpdateFailuresRemaining = 1;
    const action = env.event(env.entry());
    action.responseUrl = "https://example.invalid/fixture";
    action.responseUrlExpiresAt = new Date(Date.now() + 60_000).toISOString();
    await env.click(action);
    assert.equal(env.wecom.proactiveFiles.length, 0);
    assert.equal(env.wecom.responseUrlReplies.length, 0);
    assert.equal(env.database.pendingOutbox().length, 0);
    assert.equal(env.database.getCardAction(action.cardInstanceId, action.actionKey)?.status, "FAILED");
    assert.equal(env.database.getTask(env.task.id)?.deliveryStatus, "NOT_STARTED");
  } finally { await env.close(); }
});

for (const kind of ["uncertain", "not-sent", "rejected"] as const) {
  test(`artifact media ${kind} preserves classification without unsafe automatic retry`, async () => {
    const env = await fixture();
    try {
      await env.artifact();
      let attempts = 0;
      env.wecom.sendProactiveFile = async () => { attempts++; throw new DeliveryFailure("fixture media failure", kind); };
      const action = env.event(env.entry());
      await env.click(action);
      await env.click({ ...action, eventId: "replay-file-key" });
      assert.equal(attempts, 1);
      assert.equal(env.database.listArtifacts(env.task.id)[0]?.deliveryStatus, kind === "uncertain" ? "UNCERTAIN" : kind === "not-sent" ? "PENDING" : "FAILED");
      assert.equal(env.database.pendingOutbox().length, kind === "not-sent" ? 1 : 0);
    } finally { await env.close(); }
  });
}

test("missing and cross-task/symlink artifact paths cannot be sent", async () => {
  const env = await fixture();
  try {
    await env.artifact("missing.md", path.join(env.config.stateDir, "tasks", env.task.id, "output", "missing.md"));
    const otherPath = path.join(env.config.stateDir, "tasks", "T-OTHER", "output", "other.md");
    await mkdir(path.dirname(otherPath), { recursive: true });
    await writeFile(otherPath, "not this task");
    await env.artifact("cross.md", otherPath);
    const linkPath = path.join(env.config.stateDir, "tasks", env.task.id, "output", "link.md");
    await mkdir(path.dirname(linkPath), { recursive: true });
    await symlink(otherPath, linkPath);
    await env.artifact("link.md", linkPath);
    await env.click(env.event(env.entry()));
    assert.equal(env.wecom.proactiveFiles.length, 0);
    assert.equal(env.database.pendingOutbox().length, 0);
    assert.ok(env.database.listArtifacts(env.task.id).every((item) => item.deliveryStatus === "FAILED"));
  } finally { await env.close(); }
});

test("artifact action revalidates owner, bot, chat, expiry and bound task target", async () => {
  const env = await fixture();
  try {
    await env.artifact();
    const action = env.event(env.entry());
    await env.click({ ...action, eventId: "intruder", senderId: "intruder" });
    await env.click({ ...action, eventId: "other-bot", botId: "other-bot" });
    await env.click({ ...action, eventId: "group", chatType: "group" });
    env.database.db.prepare("UPDATE card_actions SET target_id='T-OTHER' WHERE action_key=?").run(action.actionKey);
    await env.click(action);
    assert.equal(env.database.getCardAction(action.cardInstanceId, action.actionKey)?.status, "FAILED");
    const expired = env.event(env.entry());
    env.database.db.prepare("UPDATE card_instances SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(expired.cardInstanceId);
    await env.click(expired);
    assert.equal(env.wecom.proactiveFiles.length, 0);
    assert.equal(env.wecom.channels.length, 0);
    assert.equal(env.codex.turnOptions.length, 0);
  } finally { await env.close(); }
});

test("symlinked output root cannot redefine the artifact trust boundary", async () => {
  const env = await fixture();
  try {
    const outside = path.join(env.directory, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "result.md"), "not an artifact");
    const taskRoot = path.join(env.config.stateDir, "tasks", env.task.id);
    await mkdir(taskRoot, { recursive: true });
    await symlink(outside, path.join(taskRoot, "output"));
    await env.artifact("root-link.md", path.join(taskRoot, "output", "result.md"));
    await env.click(env.event(env.entry()));
    assert.equal(env.wecom.proactiveFiles.length, 0);
    assert.equal(env.database.listArtifacts(env.task.id)[0]?.deliveryStatus, "FAILED");
  } finally { await env.close(); }
});

test("fresh artifact clicks do not bypass a delayed outbox retry", async () => {
  const env = await fixture();
  try {
    const artifact = await env.artifact();
    env.database.enqueueOutbox({ id: "O-FILES", taskId: env.task.id, artifactId: artifact.id, senderId: "user-1", kind: "file",
      payload: JSON.stringify({ path: artifact.safePath, filename: "result.md" }), nextAttemptAt: new Date(Date.now() + 60_000).toISOString() });
    assert.equal(env.database.pendingOutbox().length, 0); // Not due yet.
    assert.equal(env.database.hasRetryableArtifactDelivery(env.task.id), true);
    await env.click(env.event(env.entry()));
    assert.match(env.wecom.cardUpdates[0]!.card.description, /等待补发/u);
    assert.equal(env.wecom.proactiveFiles.length, 0);
    env.database.updateOutbox("O-FILES", "UNCERTAIN", 1, new Date().toISOString());
    assert.equal(env.database.hasRetryableArtifactDelivery(env.task.id), false);
    // Terminal ambiguity stops automatic retry; a NEW explicit request may
    // still deliberately ask for a copy, but an old key must never replay.
    await env.click(env.event(env.entry()));
    assert.equal(env.wecom.proactiveFiles.length, 1);
  } finally { await env.close(); }
});
