import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assistantScope } from "../../src/domain/assistant.js";
import { buildSessionContextSnapshot } from "../../src/context/snapshot.js";
import type { AttachmentRecord, AttachmentReceipt, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { testConfig } from "../helpers.js";

test("session context snapshot is installation-scoped, relational and identity-safe", async (t) => {
  const snapshotAt = "2026-09-13T04:00:00.000Z";
  // Attachment selection and expiration use the wall clock before the snapshot is built.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(snapshotAt) });
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-context-snapshot-"));
  const config = testConfig(directory, path.join(directory, "state"));
  const database = new BridgeDatabase(path.join(directory, "context.sqlite"));
  database.initialize();
  const createdAt = "2026-09-13T02:00:00.000Z";
  const updatedAt = "2026-09-13T03:00:00.000Z";
  const expiresAt = "2026-10-13T02:00:00.000Z";
  const senderId = "private-user-fixture";
  const channelKey = "private-channel-fixture";
  const session: SessionRecord = {
    id: "S-CONTEXT",
    sessionKey: "private-session-key",
    installationId: config.installationId,
    botId: "bot",
    senderId,
    channelKey,
    projectAlias: "test",
    sessionAlias: "default",
    codexThreadId: null,
    selectedSkill: "visualize",
    selectedSkillPluginId: "fixture-plugin",
    selectedModel: "gpt-test",
    selectedReasoningEffort: "high",
    createdAt,
    updatedAt,
  };
  database.createSession(session);
  database.setChannelPreference({
    installationId: session.installationId, botId: session.botId, senderId, channelKey,
  }, session.projectAlias, session.sessionAlias);

  const usedAttachment: AttachmentRecord = {
    id: "F-USED", senderId, sessionId: session.id, taskId: null, originalName: "used.txt",
    safePath: path.join(directory, "used.txt"), sha256: "used", sizeBytes: 4, mimeType: "text/plain", kind: "text",
    status: "AVAILABLE", createdAt, expiresAt,
  };
  database.createAttachment(usedAttachment);
  const input = database.captureAttachmentInput(senderId, session.id);
  const task: TaskRecord = {
    id: "T-CONTEXT", sessionId: session.id, senderId, projectAlias: "test", prompt: "inspect", mode: "edit",
    status: "SUCCEEDED", phase: "执行完成", codexThreadId: null, codexTurnId: "turn-context",
    threadBindingId: null, workspaceId: null, executionCwd: null, runtimePolicyDigest: "runtime-v3:test",
    extensionRuntimeDigest: "extension-v1:test", threadResolution: "NONE", model: "gpt-test", reasoningEffort: "high",
    configRevision: 12, policyDigest: "runtime-v3:test", worktreePath: null, worktreeBaseCommit: null,
    resultText: "done", errorText: null, deliveryStatus: "DELIVERED", createdAt, updatedAt,
    startedAt: createdAt, finishedAt: updatedAt,
  };
  database.createTask(task, input.id);
  const selectedAttachment: AttachmentRecord = {
    ...usedAttachment,
    id: "F-SELECTED",
    originalName: "selected.png",
    safePath: path.join(directory, "selected.png"),
    sha256: "selected",
    sizeBytes: 8,
    mimeType: "image/png",
    kind: "image",
    createdAt: "2026-09-13T02:10:00.000Z",
  };
  database.createAttachment(selectedAttachment);
  database.selectAttachmentForNextTask(senderId, session.id, selectedAttachment.id);
  const receiving: AttachmentReceipt = {
    id: "F-RECEIVING", senderId, sessionId: session.id, originalName: "receiving.pdf", status: "RECEIVING",
    attachmentId: null, createdAt: "2026-09-13T02:20:00.000Z", expiresAt,
  };
  const rejected: AttachmentReceipt = {
    ...receiving,
    id: "F-REJECTED",
    originalName: "rejected.pdf",
    status: "REJECTED",
  };
  database.createAttachmentReceipt(receiving);
  database.createAttachmentReceipt(rejected);

  database.createThreadBinding({
    id: "B-CONTEXT", sessionId: session.id, generation: 1, codexThreadId: "thread-context", state: "CURRENT",
    subscriptionState: "RELEASED", createdByTaskId: task.id, runtimeDigest: "runtime-v3:test",
    initialCwd: directory, lastCwd: path.join(directory, "workspace"), supersedeReason: null,
    createdAt, lastUsedAt: updatedAt, releasedAt: updatedAt, endedAt: null,
  });
  database.createSessionWorkspace({
    id: "W-CONTEXT", sessionId: session.id, projectAlias: "test", path: path.join(directory, "workspace"),
    baseCommit: "0123456789abcdef", state: "REVIEWABLE", scope: "SESSION", creatorTaskId: task.id,
    lastTaskId: task.id, lastPatchArtifactId: null, dirtyState: "CHANGED", sourceDirtyAtCreate: false,
    createdAt, updatedAt, closedAt: null, cleanupReason: null,
  });

  database.createSession({
    ...session,
    id: "S-OTHER-INSTALLATION",
    sessionKey: "other-installation-session",
    installationId: "other-installation",
    senderId: "other-user",
    channelKey: "other-channel",
    createdAt: "2026-09-14T02:00:00.000Z",
    updatedAt: "2026-09-14T03:00:00.000Z",
  });

  try {
    const snapshot = buildSessionContextSnapshot(database, config, snapshotAt, 1);
    assert.equal(snapshot.sessions.length, 1, "the limit must apply after installation scoping");
    const context = snapshot.sessions[0]!;
    assert.equal(context.id, session.id);
    assert.equal(context.projectDisplayName, session.projectAlias);
    assert.equal(context.isCurrentSelection, true);
    assert.equal(context.selectionConflict, false);
    assert.equal(context.selectionSource, "EXPLICIT");
    assert.equal(context.senderRef.length, 24);
    assert.equal(context.channelRef.length, 24);
    assert.equal(context.currentThread?.threadId, "thread-context");
    assert.equal(context.currentThread?.generation, 1);
    assert.equal(context.threadHistory.length, 1);
    assert.equal(context.currentWorkspace?.id, "W-CONTEXT");
    assert.equal(context.nextExecutionLocation, "BLOCKED");
    assert.equal(context.workspaceHistory.length, 1);
    assert.deepEqual(context.tasks, {
      total: 1, queued: 0, active: 0, needsAttention: 0,
      latestTaskId: task.id, latestStatus: "SUCCEEDED", latestMode: "edit", latestPhase: "执行完成", latestAt: updatedAt,
    });
    assert.deepEqual(context.attachments, {
      available: 2, selected: 1, referenced: 1, receiving: 1, failedReceipts: 1, expiredFiles: 0,
    });
    const serialized = JSON.stringify(snapshot);
    assert.doesNotMatch(serialized, new RegExp(senderId, "u"));
    assert.doesNotMatch(serialized, new RegExp(channelKey, "u"));
    assert.doesNotMatch(serialized, /private-session-key/u);
    assert.doesNotMatch(serialized, /S-OTHER-INSTALLATION|other-installation/u);

    database.db.prepare("UPDATE user_preferences SET project_alias=?, updated_at=? WHERE sender_id=?")
      .run("rollback-project", "2099-01-01T00:00:00.000Z", senderId);
    const conflicted = buildSessionContextSnapshot(database, config, snapshotAt, 1).sessions[0]!;
    assert.equal(conflicted.selectionConflict, true);
    assert.equal(conflicted.selectionSource, "ROLLBACK_CONFLICT");
    assert.equal(conflicted.isCurrentSelection, false);
    assert.equal(buildSessionContextSnapshot(database, config).sessions[0]?.nextExecutionLocation, "BLOCKED");
    database.closeSessionWorkspace("W-CONTEXT", "CLEANED", "test-cleanup");
    const afterCleanup = buildSessionContextSnapshot(database, config, snapshotAt, 1).sessions[0]!;
    assert.equal(afterCleanup.nextExecutionLocation, "BLOCKED");
    assert.equal(afterCleanup.currentThread?.lastCwd, path.join(directory, "workspace"));
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("private chat details remain outside the local legacy session history across data scopes", () => {
  const config = testConfig("/tmp", "/tmp/fixture", { members: { enabled: true } });
  const database = new BridgeDatabase(":memory:");
  database.initialize();
  try {
    const alias = assistantScope(config);
    const session: SessionRecord = {
      id: "S-CHAT", sessionKey: "session-key", installationId: config.installationId,
      botId: "bot", senderId: "fixture-user", channelKey: "fixture-user",
      projectAlias: alias, sessionAlias: "member-default", lifecycleState: "ACTIVE", codexThreadId: null,
      selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
      createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:00:00.000Z",
    };
    database.createSession(session);
    database.setChannelPreference(session, alias, session.sessionAlias);
    assert.deepEqual(buildSessionContextSnapshot(database, config).sessions, []);
    config.members.sharing.tools = { "mysql/mysql_query": "a".repeat(64) };
    assert.notEqual(alias, assistantScope(config));
    assert.deepEqual(buildSessionContextSnapshot(database, config).sessions, []);
  } finally {
    database.close();
  }
});
