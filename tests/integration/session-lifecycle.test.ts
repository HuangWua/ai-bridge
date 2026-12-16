import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundEnvelope } from "../../src/domain/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

test("controller switches Bridge Sessions without moving or starting Agent Conversations early", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-session-lifecycle-"));
  const projectRoot = path.join(directory, "project");
  const secondaryRoot = path.join(directory, "secondary");
  const stateDir = path.join(directory, "state");
  await mkdir(projectRoot);
  await mkdir(secondaryRoot);
  const config = testConfig(projectRoot, stateDir);
  config.projects.test!.allowWrite = false;
  config.projects.secondary = {
    displayName: "Secondary", root: secondaryRoot, enabled: true, allowWrite: false,
    requireWorktreeForWrite: true, networkAccess: false,
    extensions: { skills: [], mcpServers: {}, plugins: {} },
  };
  const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"),
  );
  const controller = new BridgeController(
    config, "bot", database, projects, sessions, new AttachmentService(config, database),
    orchestrator, wecom, createLogger("silent"),
  );
  let messageNumber = 0;
  const send = (text: string): void => {
    const id = `lifecycle-${++messageNumber}`;
    const envelope: InboundEnvelope = {
      installationId: config.installationId, botId: "bot", messageId: id, requestId: `request-${id}`,
      senderId: "user-1", chatType: "single", channelKey: "user-1", text,
      attachments: [], rawReplyContext: {},
    };
    wecom.emit("inbound", envelope);
  };
  orchestrator.start();
  controller.start();
  try {
    send("/run first");
    await waitFor(() => codex.startedThreads.length === 1 && database.listTasks("user-1", 10)[0]?.status === "SUCCEEDED");
    const original = sessions.current({
      installationId: config.installationId, botId: "bot", messageId: "inspect", requestId: "inspect",
      senderId: "user-1", chatType: "single", channelKey: "user-1", text: null,
      attachments: [], rawReplyContext: {},
    });
    const originalThread = database.currentThreadBinding(original.id)?.codexThreadId;
    assert.equal(originalThread, codex.startedThreads[0]);

    send("/new");
    await waitFor(() => database.listSessions("user-1", 10).length === 2);
    const next = database.listSessions("user-1", 10).find((session) => session.id !== original.id)!;
    assert.equal(codex.startedThreads.length, 1);
    assert.equal(database.currentThreadBinding(original.id)?.codexThreadId, originalThread);
    assert.equal(database.currentThreadBinding(next.id), null);

    send("/run second");
    await waitFor(() => codex.startedThreads.length === 2 && database.listTasks("user-1", 10).length === 2);
    assert.notEqual(database.currentThreadBinding(next.id)?.codexThreadId, originalThread);

    send(`/resume ${original.id}`);
    await waitFor(() => database.getChannelPreference({
      installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1",
    })?.sessionAlias === original.sessionAlias);
    assert.equal(codex.startedThreads.length, 2);
    send("/run third");
    await waitFor(() => codex.resumedThreads.includes(originalThread!) && database.listTasks("user-1", 10).length === 3);
    assert.equal(database.currentThreadBinding(original.id)?.codexThreadId, originalThread);

    send("/project secondary");
    await waitFor(() => database.listSessions("user-1", 10).some((session) => session.projectAlias === "secondary"));
    assert.equal(database.currentThreadBinding(original.id)?.codexThreadId, originalThread);
    assert.equal(database.currentThreadBinding(next.id)?.codexThreadId, codex.startedThreads[1]);
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
