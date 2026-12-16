import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import type { ChannelIdentity, InboundChannelEvent } from "../../src/channels/types.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { SqliteInputBatchMediaGate } from "../../src/input-batches/attachment-media.js";
import { InputBatchCoordinator } from "../../src/input-batches/coordinator.js";
import { InputBatchReplyBindings, InputBatchTaskDispatcher } from "../legacy/input-batches/dispatcher.js";
import { SqliteInputBatchStore } from "../../src/input-batches/store.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeChannelAdapter } from "../fakes/channel.js";
import { FakeInputBatchClock } from "../fakes/input-batch-clock.js";
import { captureLogger, FakeCodex, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

for (const batchEnabled of [false, true]) test(`generic Channel event runs attachment and global Task once with Input Batch ${batchEnabled ? "on" : "off"}`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-channel-journey-"));
  const project = path.join(directory, "project");
  await mkdir(project);
  const config = testConfig(project, path.join(directory, "state"));
  config.projects.test!.allowWrite = false;
  config.wecom.taskCards = true;
  config.wecom.statusCards = true;
  config.wecom.controlCards = true;
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const channel = new FakeChannelAdapter();
  const codex = new HistoricalCodex();
  const { logger, records } = captureLogger();
  const attachments = new AttachmentService(config, database, undefined, logger, channel);
  const orchestrator = new TaskOrchestrator(config, database, projects, codex, channel,
    new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, database), logger);
  const store = batchEnabled ? new SqliteInputBatchStore(database) : null;
  const clock = batchEnabled ? new FakeInputBatchClock(Date.now()) : null;
  const replyBindings = batchEnabled ? new InputBatchReplyBindings() : null;
  const coordinator = store && clock && replyBindings
    ? new InputBatchCoordinator(store, { maxPromptChars: config.limits.maxPromptChars, clock,
      mediaGate: new SqliteInputBatchMediaGate(database),
      dispatcher: new InputBatchTaskDispatcher(orchestrator, store, replyBindings) }) : null;
  const controller = new BridgeController(config, "bot", database, projects, sessions, attachments,
    orchestrator, channel, logger, undefined, coordinator && clock && replyBindings
      ? { coordinator, clock, replyBindings, feedbackDelayMs: 0,
        configSnapshot: { quietWindowMs: 5_000, hardWindowMs: 20_000,
          mediaWaitMs: 30_000, maxItems: 20, configRevision: config.revision } } : undefined);
  const identity: ChannelIdentity = { installationId: config.installationId, channelKind: "wecom",
    channelAccountId: "bot", conversation: { kind: "direct", id: "user-1" }, senderIdentityId: "user-1" };
  const event = (id: string, parts: Extract<InboundChannelEvent, { kind: "message" }>["parts"],
    withReply = true): Extract<InboundChannelEvent, { kind: "message" }> => ({
    kind: "message", identity, providerMessageId: id, occurredAt: new Date().toISOString(), timeSource: "provider",
    parts, ...(withReply ? { reply: { handle: `reply-${id}`, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      actions: ["text", "stream", "card", "file"] as const } } : {}), eventRef: `ref-${id}`,
  });
  orchestrator.start();
  controller.start();
  await channel.start();
  try {
    const helpParts = [{ kind: "text" as const, text: "/help", source: "typed" as const, ordinal: 0 }];
    await channel.publish(event("M-HELP", helpParts));
    assert.equal(channel.deliveries.filter((delivery) => delivery.kind === "reply-text").length, 1);
    assert.ok(records.some((record) => record.event === "channel.reply.acknowledged"
      && record.messageRef && record.transport === "reply-text"));
    await channel.publish({ ...event("M-HELP", helpParts), identity: { ...identity,
      conversation: { kind: "direct", id: "intruder" }, senderIdentityId: "intruder" } });
    assert.equal(channel.deliveries.filter((delivery) => delivery.kind === "reply-text").length, 1);
    assert.equal(database.listSessions("intruder").length, 0);
    assert.ok(records.some((record) => record.event === "wecom.inbound.duplicate"));

    await channel.publish(event("M-NO-REPLY", helpParts, false));
    assert.equal(channel.deliveries.filter((delivery) => delivery.kind === "reply-text").length, 1);
    assert.ok(records.some((record) => record.event === "channel.reply.skipped"
      && record.reason === "reply-capability-unavailable"));
    assert.equal(database.db.prepare("SELECT status FROM inbound_messages WHERE message_id = ?").get("M-NO-REPLY")?.status,
      "PROCESSED");

    channel.nextReceipt = { outcome: "UNCERTAIN", reasonCode: "ack-uncertain" };
    await channel.publish(event("M-UNCERTAIN-REPLY", helpParts));
    assert.equal(channel.deliveries.filter((delivery) => delivery.kind === "reply-text").length, 2);
    assert.ok(records.some((record) => record.event === "channel.reply.failed" && record.outcome === "failed"));
    assert.equal(records.filter((record) => record.event === "channel.reply.acknowledged").length, 1);

    const media = { handle: "media-1", expiresAt: new Date(Date.now() + 60_000).toISOString(), mediaKind: "file" as const };
    channel.addMedia(media.handle, identity, Buffer.from("CHANNEL-CONTRACT-CONTENT"));
    await channel.publish(event("M-FILE", [{ kind: "media", media, origin: "body", name: "notes.txt", ordinal: 0 }]));
    await waitFor(() => database.db.prepare("SELECT count(*) AS n FROM attachment_receipts WHERE status='READY'").get()?.n === 1);
    const submit = event("M-TEXT", [{ kind: "text", text: batchEnabled ? "summarize the file" : "/run summarize the file",
      source: "typed", ordinal: 0 }]);
    await channel.publish(submit);
    if (batchEnabled) {
      await waitFor(() => database.db.prepare("SELECT count(*) AS n FROM input_batch_items").get()?.n === 2);
      clock!.advanceBy(5_000);
    }
    await waitFor(() => codex.turnOptions.length === 1);
    const task = database.latestTask("user-1")!;
    if (batchEnabled) {
      const inbound = records.find((record) => record.event === "wecom.inbound.completed" && record.inboundStatus === "BATCHED");
      const submitted = records.find((record) => record.event === "task.submitted" && record.taskId === task.id);
      assert.match(inbound?.batchRef as string, /^[a-f0-9]{24}$/u);
      assert.equal(submitted?.batchRef, inbound?.batchRef);
    }
    assert.equal(database.taskAttachments(task.id).length, 1);
    assert.match(JSON.stringify(codex.turnOptions[0]!.inputs), /CHANNEL-CONTRACT-CONTENT/u);
    await channel.publish(submit);
    assert.equal(database.listTasks("user-1", 10).length, 1);
    await channel.publish(event("M-BROKEN", [
      { kind: "text", text: "/run must not execute", source: "mixed", ordinal: 0 },
      { kind: "unsupported", providerType: "incomplete-media", ordinal: 1 },
    ]));
    assert.equal(database.listTasks("user-1", 10).length, 1);

    await channel.publish(event("M-STATUS", [
      { kind: "text", text: `/status ${task.id}`, source: "typed", ordinal: 0 },
    ]));
    await waitFor(() => channel.deliveries.some((delivery) => delivery.kind === "reply-card"));
    const cardDelivery = channel.deliveries.find((delivery) => delivery.kind === "reply-card");
    assert.equal(cardDelivery?.kind, "reply-card");
    if (cardDelivery?.kind === "reply-card") {
      const card = cardDelivery.card;
      const interaction: InboundChannelEvent = { kind: "interaction", identity,
        providerEventId: "E-STATUS", cardInstanceId: card.cardId!, actionKey: card.actions![0]!.key,
        selectedItems: [], occurredAt: new Date().toISOString(), timeSource: "provider",
        eventRef: "ref-E-STATUS", reply: { handle: "reply-E-STATUS",
          expiresAt: new Date(Date.now() + 60_000).toISOString(), actions: ["card-update", "text"] } };
      await channel.publish(interaction);
      await channel.publish(interaction);
      assert.equal(channel.deliveries.filter((delivery) => delivery.kind === "interaction-update").length, 1);
      assert.equal(database.getCardAction(card.cardId!, card.actions![0]!.key)?.status, "SUCCEEDED");
    }
  } finally {
    controller.stop();
    await controller.drain();
    await coordinator?.stop();
    await orchestrator.stop();
    await channel.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
