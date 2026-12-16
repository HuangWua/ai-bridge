import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundEnvelope } from "../../src/domain/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { testConfig } from "../legacy/config.js";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-sessions-"));
  const primaryRoot = path.join(directory, "primary");
  const secondaryRoot = path.join(directory, "secondary");
  const stateDir = path.join(directory, "state");
  await mkdir(primaryRoot);
  await mkdir(secondaryRoot);
  const config = testConfig(primaryRoot, stateDir);
  config.projects.test!.allowWrite = false;
  config.projects.secondary = {
    displayName: "Secondary project",
    root: secondaryRoot,
    enabled: true,
    allowWrite: false,
    requireWorktreeForWrite: true,
    networkAccess: false,
    extensions: { skills: [], mcpServers: {}, plugins: {} },
  };
  const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  return { directory, primaryRoot, config, database, projects, sessions };
}

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  return {
    installationId: "test-installation",
    botId: "bot",
    messageId: "message-1",
    requestId: "request-1",
    senderId: "user-1",
    chatType: "single",
    channelKey: "channel-1",
    text: "/session",
    attachments: [],
    rawReplyContext: {},
    ...overrides,
  };
}

test("session identity reuses only the same installation, bot, sender, channel, project and alias", async () => {
  const env = await fixture();
  try {
    const first = env.sessions.current(envelope());
    assert.equal(env.sessions.current(envelope({ messageId: "message-2" })).id, first.id);

    const anotherBot = env.sessions.current(envelope({ botId: "bot-2", messageId: "message-3" }));
    const anotherChannel = env.sessions.current(envelope({ channelKey: "channel-2", messageId: "message-4" }));
    const anotherSender = env.sessions.current(envelope({ senderId: "user-2", channelKey: "channel-1", messageId: "message-5" }));
    const anotherInstallation = new SessionService(
      { ...env.config, installationId: "another-installation" },
      env.database,
      env.projects,
    ).current(envelope({ messageId: "message-6" }));

    assert.notEqual(anotherBot.id, first.id);
    assert.notEqual(anotherChannel.id, first.id);
    assert.notEqual(anotherSender.id, first.id);
    assert.notEqual(anotherInstallation.id, first.id);
    assert.equal(env.database.listSessions("user-1", 10).length, 4);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("G-002 baseline is recorded while channel-scoped selection stays isolated", async () => {
  const env = await fixture();
  try {
    const firstChannel = env.sessions.current(envelope());
    env.sessions.switchProject(envelope(), "secondary");
    const secondChannel = env.sessions.current(envelope({ channelKey: "channel-2" }));

    assert.equal(firstChannel.projectAlias, "test");
    assert.equal(secondChannel.projectAlias, "test");
    assert.equal(env.sessions.current(envelope()).projectAlias, "secondary");
    assert.deepEqual(env.database.getChannelPreference({
      installationId: env.config.installationId, botId: "bot", senderId: "user-1", channelKey: "channel-2",
    }), { projectAlias: "test", sessionAlias: "default" });
    assert.deepEqual(env.database.getPreference("user-1"), {
      projectAlias: "test",
      sessionAlias: "default",
    });
    assert.notEqual(secondChannel.id, firstChannel.id);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("project and new-session selections do not cross bot or installation boundaries", async () => {
  const env = await fixture();
  try {
    const first = env.sessions.current(envelope());
    const newSession = env.sessions.newSession(envelope());
    const otherBot = env.sessions.current(envelope({ botId: "bot-2" }));
    const otherInstallation = new SessionService(
      { ...env.config, installationId: "another-installation" }, env.database, env.projects,
    ).current(envelope());
    assert.notEqual(newSession.id, first.id);
    assert.equal(otherBot.sessionAlias, "default");
    assert.equal(otherInstallation.sessionAlias, "default");
    assert.equal(env.sessions.current(envelope()).id, newSession.id);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("switching projects selects each project's default session and restores it when switching back", async () => {
  const env = await fixture();
  try {
    const primary = env.sessions.current(envelope());
    const secondary = env.sessions.switchProject(envelope(), "secondary");

    assert.equal(secondary.projectAlias, "secondary");
    assert.equal(secondary.sessionAlias, "default");
    assert.notEqual(secondary.id, primary.id);

    const restored = env.sessions.switchProject(envelope(), "test");
    assert.equal(restored.id, primary.id);
    assert.deepEqual(env.database.getPreference("user-1"), {
      projectAlias: "test",
      sessionAlias: "default",
    });
    assert.equal(env.database.listSessions("user-1", 10).length, 2);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("new session changes the active context without deleting the previous thread, workspace or attachment", async () => {
  const env = await fixture();
  try {
    const previous = env.sessions.current(envelope());
    const timestamp = new Date().toISOString();
    env.database.createThreadBinding({
      id: "B-PREVIOUS",
      sessionId: previous.id,
      generation: 1,
      codexThreadId: "thread-previous",
      state: "CURRENT",
      subscriptionState: "RELEASED",
      createdByTaskId: null,
      runtimeDigest: "runtime-v3:test",
      initialCwd: env.primaryRoot,
      lastCwd: env.primaryRoot,
      supersedeReason: null,
      createdAt: timestamp,
      lastUsedAt: timestamp,
      releasedAt: timestamp,
      endedAt: null,
    });
    env.database.createSessionWorkspace({
      id: "W-PREVIOUS",
      sessionId: previous.id,
      projectAlias: previous.projectAlias,
      path: path.join(env.directory, "worktree-previous"),
      baseCommit: "base-commit",
      state: "ACTIVE",
      scope: "SESSION",
      creatorTaskId: null,
      lastTaskId: null,
      lastPatchArtifactId: null,
      dirtyState: "CLEAN",
      sourceDirtyAtCreate: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      closedAt: null,
      cleanupReason: null,
    });
    env.database.createAttachment({
      id: "F-PREVIOUS",
      senderId: previous.senderId,
      sessionId: previous.id,
      taskId: null,
      originalName: "context.txt",
      safePath: path.join(env.directory, "context.txt"),
      sha256: "fixture-hash",
      sizeBytes: 7,
      mimeType: "text/plain",
      kind: "text",
      status: "AVAILABLE",
      createdAt: timestamp,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const next = env.sessions.newSession(envelope());

    assert.notEqual(next.id, previous.id);
    assert.equal(next.projectAlias, previous.projectAlias);
    assert.equal(env.database.currentThreadBinding(previous.id)?.codexThreadId, "thread-previous");
    assert.equal(env.database.activeWorkspace(previous.id)?.id, "W-PREVIOUS");
    assert.equal(env.database.getAttachment("F-PREVIOUS")?.sessionId, previous.id);
    assert.equal(env.database.currentThreadBinding(next.id), null);
    assert.equal(env.database.activeWorkspace(next.id), null);
    assert.equal(env.database.sessionAttachmentSummary(next.id).available, 0);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("resume is limited to the configured installation, bot, sender and channel", async () => {
  const env = await fixture();
  try {
    const target = env.sessions.current(envelope());
    env.sessions.switchProject(envelope(), "secondary");

    assert.equal(env.sessions.resume(envelope(), target.id).id, target.id);
    assert.deepEqual(env.database.getPreference("user-1"), {
      projectAlias: "test",
      sessionAlias: "default",
    });

    for (const foreign of [
      envelope({ senderId: "user-2" }),
      envelope({ botId: "bot-2" }),
      envelope({ channelKey: "channel-2" }),
    ]) {
      assert.throws(() => env.sessions.resume(foreign, target.id), /会话不存在或不属于当前用户与会话通道/u);
    }

    const foreignInstallation = new SessionService(
      { ...env.config, installationId: "another-installation" },
      env.database,
      env.projects,
    );
    assert.throws(
      () => foreignInstallation.resume(envelope(), target.id),
      /会话不存在或不属于当前用户与会话通道/u,
    );
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("an explicit selection reconciles a legacy rollback write without replacing another scope", async () => {
  const env = await fixture();
  try {
    const first = envelope();
    const second = envelope({ channelKey: "channel-2" });
    env.sessions.current(first);
    const secondary = env.sessions.switchProject(first, "secondary");
    const otherScope = env.sessions.current(second);
    const firstScope = {
      installationId: env.config.installationId, botId: first.botId,
      senderId: first.senderId, channelKey: first.channelKey,
    };
    const secondScope = { ...firstScope, channelKey: second.channelKey };

    const legacyWrite = (updatedAt: string) => env.database.db.prepare(`
      UPDATE user_preferences SET project_alias='test',session_alias='default',updated_at=?
      WHERE sender_id=?
    `).run(updatedAt, first.senderId);
    legacyWrite("2099-01-01T00:00:00.000Z");
    assert.throws(() => env.sessions.current(first), /旧版本运行期间发生变化/u);
    assert.throws(() => env.sessions.current(second), /旧版本运行期间发生变化/u);

    assert.equal(env.sessions.switchProject(first, "test").projectAlias, "test");
    assert.equal(env.database.hasPreferenceRollbackConflict(first.senderId), false);
    assert.deepEqual(env.database.getChannelPreference(secondScope), {
      projectAlias: otherScope.projectAlias, sessionAlias: otherScope.sessionAlias,
    });

    legacyWrite("2100-01-01T00:00:00.000Z");
    assert.throws(() => env.sessions.current(first), /旧版本运行期间发生变化/u);
    assert.equal(env.sessions.resume(first, secondary.id).id, secondary.id);
    assert.equal(env.database.hasPreferenceRollbackConflict(first.senderId), false);
    assert.deepEqual(env.database.getChannelPreference(firstScope), {
      projectAlias: secondary.projectAlias, sessionAlias: secondary.sessionAlias,
    });
    assert.deepEqual(env.database.getChannelPreference(secondScope), {
      projectAlias: otherScope.projectAlias, sessionAlias: otherScope.sessionAlias,
    });
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});
