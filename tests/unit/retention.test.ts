import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, truncate, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AttachmentRecord, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { SqliteInputBatchStore, type AcceptInboundCommand } from "../../src/input-batches/store.js";
import type { InputBatchConfigSnapshot, InputBatchScope } from "../../src/input-batches/types.js";
import { RetentionService } from "../../src/retention/service.js";
import { BridgeDatabase, type ArtifactRecord } from "../../src/storage/database.js";
import { createLogger } from "../../src/utils/logger.js";
import { testConfig } from "../helpers.js";

test("retention removes expired attachments and only delivered personal artifacts", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-retention-"));
  const state = path.join(directory, "state");
  const attachmentPath = path.join(state, "attachments", "session", "old.txt");
  const activeAttachmentPath = path.join(state, "attachments", "session", "active.txt");
  const deliveredPath = path.join(state, "tasks", "T-1", "output", "delivered.md");
  const pendingPath = path.join(state, "tasks", "T-1", "output", "pending.patch");
  await mkdir(path.dirname(attachmentPath), { recursive: true });
  await mkdir(path.dirname(deliveredPath), { recursive: true });
  await Promise.all([
    writeFile(attachmentPath, "old"),
    writeFile(activeAttachmentPath, "active"),
    writeFile(deliveredPath, "delivered"),
    writeFile(pendingPath, "pending"),
  ]);
  const config = testConfig(directory, state);
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const session: SessionRecord = {
    id: "S-1", sessionKey: "key", installationId: "i", botId: "b", senderId: "u", channelKey: "u",
    projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: old, updatedAt: old,
  };
  const task: TaskRecord = {
    id: "T-1", sessionId: session.id, senderId: "u", projectAlias: "test", prompt: "test", mode: "analyze",
    status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
    resultText: "done", errorText: null, deliveryStatus: "DELIVERED", createdAt: old, updatedAt: old,
    startedAt: old, finishedAt: old,
  };
  const attachment: AttachmentRecord = {
    id: "A-1", senderId: "u", sessionId: session.id, taskId: task.id, originalName: "old.txt", safePath: attachmentPath,
    sha256: "hash", sizeBytes: 3, mimeType: "text/plain", kind: "text", status: "CLAIMED", createdAt: old, expiresAt: old,
  };
  const activeTask: TaskRecord = {
    ...task, id: "T-2", status: "RUNNING", phase: "running", finishedAt: null, deliveryStatus: "NOT_STARTED",
  };
  const activeAttachment: AttachmentRecord = {
    ...attachment, id: "A-2", taskId: activeTask.id, originalName: "active.txt", safePath: activeAttachmentPath,
  };
  const artifact = (id: string, safePath: string, deliveryStatus: ArtifactRecord["deliveryStatus"]): ArtifactRecord => ({
    id, taskId: task.id, safePath, sha256: "hash", sizeBytes: 1, mimeType: "text/plain", deliveryStatus, createdAt: old,
  });
  try {
    database.createSession(session);
    database.createTask(task);
    database.createTask(activeTask);
    database.createAttachment(attachment);
    database.createAttachment(activeAttachment);
    database.createArtifact(artifact("R-1", deliveredPath, "DELIVERED"));
    database.createArtifact(artifact("R-2", pendingPath, "NOT_STARTED"));
    const member = { ...session, id: "S-member", sessionKey: "member", sessionAlias: "member-default" };
    database.createSession(member);
    const failed = { ...task, id: "T-member", sessionId: member.id, status: "FAILED" as const, deliveryStatus: "NOT_STARTED" as const };
    database.createTask(failed);
    const memberDir = path.join(state, "tasks", failed.id, "output");
    await mkdir(memberDir, { recursive: true });
    for (const name of ["unattempted", "in-flight", "unknown", "pending"]) {
      const file = path.join(memberDir, name + ".txt");
      await writeFile(file, "synthetic");
      database.createArtifact({ ...artifact(name, file, "NOT_STARTED"), taskId: failed.id });
    }
    for (const name of ["in-flight", "unknown"]) {
      database.beginSend({ id: name, taskId: failed.id, artifactId: name, intentId: name, channelKind: "reply-file" });
    }
    database.finishSend("unknown", "UNCERTAIN", 1);
    // Even a stale file summary cannot erase evidence of an uncertain send.
    database.updateArtifactDelivery("unknown", "NOT_STARTED");
    database.enqueueOutbox({ id: "pending", taskId: failed.id, artifactId: "pending", senderId: failed.senderId,
      kind: "file", payload: "test", nextAttemptAt: old });
    await new RetentionService(config, database, createLogger("silent")).run();

    await assert.rejects(access(attachmentPath));
    await assert.rejects(access(deliveredPath));
    await access(activeAttachmentPath);
    await access(pendingPath);
    assert.equal(Number((database.db.prepare("SELECT COUNT(*) AS count FROM attachments").get() as { count: number }).count), 1);
    assert.deepEqual(database.listArtifacts(task.id).map((item) => item.id), ["R-2"]);
    await assert.rejects(access(path.join(memberDir, "unattempted.txt")), { code: "ENOENT" });
    assert.deepEqual(database.listArtifacts(failed.id).map(item => item.id).sort(), ["in-flight", "pending", "unknown"]);
    for (const item of database.listArtifacts(failed.id)) await access(item.safePath);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retention bounds nested diagnostic logs while preserving each source's newest file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-log-retention-"));
  const state = path.join(directory, "state");
  const bridgeRoot = path.join(state, "logs", "bridge");
  const cliRoot = path.join(state, "logs", "wecom-cli");
  const bridgeFiles = [1, 2, 3].map((index) => path.join(bridgeRoot, `bridge.2026-01-01.${index}.jsonl`));
  const cliOld = path.join(cliRoot, "ww.log.001");
  const cliNewest = path.join(cliRoot, "ww.log.002");
  await Promise.all([mkdir(bridgeRoot, { recursive: true }), mkdir(cliRoot, { recursive: true })]);
  await Promise.all([...bridgeFiles, cliOld, cliNewest].map((file) => writeFile(file, "")));
  await Promise.all(bridgeFiles.map((file) => truncate(file, 6 * 1024 * 1024)));
  const now = Date.now();
  await Promise.all([
    utimes(bridgeFiles[0]!, new Date(now - 180_000), new Date(now - 180_000)),
    utimes(bridgeFiles[1]!, new Date(now - 120_000), new Date(now - 120_000)),
    utimes(bridgeFiles[2]!, new Date(now - 60_000), new Date(now - 60_000)),
    utimes(cliOld, new Date(now - 20 * 86_400_000), new Date(now - 20 * 86_400_000)),
    utimes(cliNewest, new Date(now - 19 * 86_400_000), new Date(now - 19 * 86_400_000)),
  ]);
  const config = testConfig(directory, state, {
    logging: { level: "silent", maxFileMiB: 8, maxTotalMiB: 16, diagnosticBundleDays: 7, wecomCliCapture: true },
  });
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  try {
    await new RetentionService(config, database, createLogger("silent")).run();

    await assert.rejects(access(bridgeFiles[0]!));
    await access(bridgeFiles[1]!);
    await access(bridgeFiles[2]!);
    await assert.rejects(access(cliOld));
    await access(cliNewest);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retention removes only unreferenced terminal Input Batches in foreign-key-safe order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-input-batch-retention-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state, {
    retention: { attachmentDays: 7, artifactDays: 14, redactedLogDays: 14 },
  });
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const store = new SqliteInputBatchStore(database);
  const old = "2026-01-01T00:00:00.000Z";
  const scope: InputBatchScope = {
    installationId: "installation",
    channelAccountId: "bot",
    conversationScopeId: "conversation",
    senderIdentityId: "sender",
    projectAlias: "project",
    bridgeSessionId: "S-BATCH-RETENTION",
  };
  const batchConfig: InputBatchConfigSnapshot = {
    quietWindowMs: 5_000,
    hardWindowMs: 20_000,
    mediaWaitMs: 30_000,
    maxItems: 20,
    configRevision: 15,
  };
  const session: SessionRecord = {
    id: scope.bridgeSessionId, sessionKey: "retention", installationId: scope.installationId,
    botId: scope.channelAccountId, senderId: scope.senderIdentityId, channelKey: scope.conversationScopeId,
    projectAlias: scope.projectAlias, sessionAlias: "default", codexThreadId: null, selectedSkill: null,
    selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
    createdAt: old, updatedAt: old,
  };
  const command = (id: string): AcceptInboundCommand => ({
    batch: {
      id: `B-${id}`, scope, scopeKeyHash: "scope-retention", intentKind: "EXECUTION", mode: "analyze",
      configSnapshot: batchConfig,
    },
    inbound: {
      uniqueKey: `M-${id}`, senderId: scope.senderIdentityId, messageId: `M-${id}`,
      messageType: "text", receivedAt: old,
    },
    items: [{ id: `I-${id}`, partIndex: 0, kind: "TEXT", textContent: `private-${id}`, receivedAt: old }],
    acceptedAt: old,
  });
  try {
    database.createSession(session);
    const cancelledCommand = command("OLD");
    assert.equal(store.acceptInbound(cancelledCommand).kind, "ACCEPTED");
    assert.equal(store.finalize({
      batchId: cancelledCommand.batch.id,
      expectedRevision: 1,
      targetStatus: "CANCELLED",
      terminalReason: null,
      terminalAt: old,
    }).kind, "FINALIZED");

    const linkedCommand = command("LINKED");
    assert.equal(store.acceptInbound(linkedCommand).kind, "ACCEPTED");
    assert.equal(store.trySeal({
      batchId: linkedCommand.batch.id,
      expectedRevision: 1,
      reason: "MANUAL_SEND",
      targetStatus: "SEALED",
      promptText: "private-LINKED",
      mode: "analyze",
      mediaDeadlineAt: null,
      sealedAt: old,
    }).kind, "SEALED");
    const linkedTask: TaskRecord = {
      id: "T-LINKED", inputBatchId: linkedCommand.batch.id, sessionId: session.id, senderId: session.senderId,
      projectAlias: session.projectAlias, prompt: "private-LINKED", mode: "analyze", status: "QUEUED",
      phase: "queued", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 15, policyDigest: "policy", worktreePath: null, worktreeBaseCommit: null,
      resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: old, updatedAt: old,
      startedAt: null, finishedAt: null,
    };
    assert.equal(store.dispatch({
      batchId: linkedCommand.batch.id,
      expectedRevision: 2,
      task: linkedTask,
      dispatchedAt: old,
      admission: {
        maxQueuedTasks: 5,
        maxAttachmentsPerTask: 5,
        maxTotalAttachmentBytes: 2_000_000,

      },
    }).kind, "DISPATCHED");

    await new RetentionService(config, database, createLogger("silent")).run();

    assert.equal(store.getById(cancelledCommand.batch.id), null);
    assert.equal(store.getById(linkedCommand.batch.id)?.taskId, linkedTask.id);
    assert.equal(database.getTask(linkedTask.id)?.inputBatchId, linkedCommand.batch.id);
    assert.deepEqual(
      database.db.prepare("SELECT unique_key,input_batch_id FROM inbound_messages ORDER BY unique_key").all()
        .map((row) => ({ ...row })),
      [
        { unique_key: "M-LINKED", input_batch_id: linkedCommand.batch.id },
        { unique_key: "M-OLD", input_batch_id: null },
      ],
    );
    assert.deepEqual(database.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
