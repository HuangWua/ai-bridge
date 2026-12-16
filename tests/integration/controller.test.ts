import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { SessionArchiveService } from "../legacy/context/session-archive-service.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundCardAction, InboundEnvelope, SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { InteractionService } from "../legacy/interactions/service.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { DeliveryFailure } from "../../src/adapters/wecom/types.js";
import { diagnosticRef } from "../../src/diagnostics/error.js";
import { captureLogger, FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

function envelope(id: string, senderId = "user-1"): InboundEnvelope {
  return {
    installationId: "test-installation", botId: "bot", messageId: id, requestId: `request-${id}`,
    senderId, chatType: "single", channelKey: senderId, text: "/help", attachments: [], rawReplyContext: {},
  };
}

test("controller authorizes, deduplicates and never executes group messages", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-controller-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const { logger, records } = captureLogger();
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"),
  );
  const controller = new BridgeController(
    config, "bot", database, projects, new SessionService(config, database, projects),
    new AttachmentService(config, database), orchestrator, wecom, logger,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", envelope("m-1"));
    wecom.emit("inbound", envelope("m-1"));
    await waitFor(() => wecom.replies.length === 1);
    assert.match(wecom.replies[0]!.content, /Codex 助手/);
    assert.match(wecom.replies[0]!.content, /\/help all/);
    assert.match(wecom.replies[0]!.content, /\*\*开始任务\*\*  \n/);

    wecom.emit("inbound", envelope("m-2", "intruder"));
    await waitFor(() => wecom.replies.length === 2);
    assert.match(wecom.replies[1]!.content, /账号未授权/);

    const group = { ...envelope("m-3"), chatType: "group" as const, channelKey: "group-1" };
    wecom.emit("inbound", group);
    await waitFor(() => wecom.replies.length === 3);
    assert.match(wecom.replies[2]!.content, /仅支持单聊/);
    assert.equal(codex.turnOptions.length, 0);

    await waitFor(() => records.filter((entry) => entry.event === "wecom.inbound.completed").length === 3);
    const completions = records.filter((entry) => entry.event === "wecom.inbound.completed");
    assert.deepEqual(completions.map((entry) => entry.inboundStatus), ["PROCESSED", "REJECTED_USER", "REJECTED_CHAT"]);
    assert.equal(completions[0]!.messageRef, diagnosticRef("message", "m-1", config.installationId));
    assert.equal(completions[1]!.outcome, "discarded");
    assert.ok(completions.every((entry) => Number(entry.durationMs) >= 0));
    assert.equal(records.filter((entry) => entry.event === "wecom.inbound.duplicate").length, 1);
    wecom.emit("inbound", { ...envelope("m-failure"), text: "/edit private-canary-text" });
    await waitFor(() => records.some((entry) => entry.event === "wecom.inbound.completed" && entry.inboundStatus === "FAILED"));
    assert.doesNotMatch(JSON.stringify(records.filter((entry) => entry.event === "wecom.inbound.completed")), /private-canary-text|intruder|m-failure/u);

    wecom.emit("inbound", { ...envelope("m-video"), text: null, unsupportedType: "video" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("暂不直接接收视频附件")));
    assert.equal(codex.turnOptions.length, 0);

    const session = database.listSessions("user-1")[0]!;
    const timestamp = new Date().toISOString();
    database.createTask({
      id: "T-REPLAY", sessionId: session.id, senderId: "user-1", projectAlias: "test", prompt: "test", mode: "analyze",
      status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
      model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
      resultText: "done", errorText: null, deliveryStatus: "UNCERTAIN", createdAt: timestamp, updatedAt: timestamp,
      startedAt: timestamp, finishedAt: timestamp,
    });
    const artifactPath = path.join(state, "tasks", "T-REPLAY", "output", "result.md");
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, "result");
    database.createArtifact({
      id: "R-REPLAY", taskId: "T-REPLAY", safePath: artifactPath, sha256: "hash", sizeBytes: 6,
      mimeType: "text/markdown", deliveryStatus: "NOT_STARTED", createdAt: timestamp,
    });
    wecom.emit("inbound", { ...envelope("m-4"), text: "/artifacts t-replay" });
    await waitFor(() => wecom.channels[0]?.files.length === 1);
    assert.equal(wecom.channels[0]!.files[0]!.filename, "result.md");
    assert.equal(database.getTask("T-REPLAY")?.deliveryStatus, "DELIVERED");

    const uncertainTask: TaskRecord = {
      ...database.getTask("T-REPLAY")!,
      id: "T-REPLAY-UNCERTAIN",
      deliveryStatus: "FAILED",
    };
    database.createTask(uncertainTask);
    const uncertainArtifactPath = path.join(state, "tasks", uncertainTask.id, "output", "result.md");
    await mkdir(path.dirname(uncertainArtifactPath), { recursive: true });
    await writeFile(uncertainArtifactPath, "uncertain result");
    database.createArtifact({
      id: "R-REPLAY-UNCERTAIN", taskId: uncertainTask.id, safePath: uncertainArtifactPath, sha256: "uncertain-hash", sizeBytes: 16,
      mimeType: "text/markdown", deliveryStatus: "FAILED", createdAt: timestamp,
    });
    config.wecom.proactiveSend = true;
    wecom.replyChannelFileError = new DeliveryFailure("file ACK timed out", "uncertain");
    wecom.emit("inbound", { ...envelope("m-4-uncertain"), text: "/artifacts T-REPLAY-UNCERTAIN" });
    await waitFor(() => database.getTask(uncertainTask.id)?.deliveryStatus === "UNCERTAIN");
    assert.equal(database.listArtifacts(uncertainTask.id)[0]?.deliveryStatus, "UNCERTAIN");
    assert.equal(wecom.proactiveFiles.length, 0);
    wecom.replyChannelFileError = null;
    config.wecom.proactiveSend = false;

    const attachmentPath = path.join(state, "attachments", session.id, "pending.txt");
    await mkdir(path.dirname(attachmentPath), { recursive: true });
    await writeFile(attachmentPath, "pending");
    database.createAttachment({
      id: "F-PENDING", senderId: "user-1", sessionId: session.id, taskId: null, originalName: "pending.txt",
      safePath: attachmentPath, sha256: "hash", sizeBytes: 7, mimeType: "text/plain", kind: "text", status: "PENDING",
      createdAt: timestamp, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    wecom.emit("inbound", { ...envelope("m-5"), text: "/attachments clear" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("尚未删除")));
    await access(attachmentPath);
    const preview = wecom.replies.find((reply) => reply.content.includes("尚未删除"))!;
    const token = preview.content.match(/\/attachments clear ([a-f0-9-]{36})/u)![1]!;
    wecom.emit("inbound", { ...envelope("m-5-confirm"), text: `/attachments clear ${token}` });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("移除 1 个暂存文件")));
    await assert.rejects(access(attachmentPath));
    assert.equal(database.pendingAttachments("user-1", session.id).length, 0);

    wecom.emit("inbound", { ...envelope("m-6"), text: "/models" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("gpt-test")));
    wecom.emit("inbound", { ...envelope("m-7"), text: "/model gpt-test" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("模型已切换为") && reply.content.includes("gpt-test")));
    wecom.emit("inbound", { ...envelope("m-8"), text: "/effort high" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("推理强度已切换为") && reply.content.includes("high")));
    const configuredSession = database.getSession(session.id)!;
    assert.equal(configuredSession.selectedModel, "gpt-test");
    assert.equal(configuredSession.selectedReasoningEffort, "high");

    wecom.emit("inbound", { ...envelope("m-9"), text: "/worktrees" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("当前会话没有编辑工作区")));

    wecom.emit("inbound", { ...envelope("m-10"), text: "/projects" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("已启用项目")));
    const projectsReply = [...wecom.replies].reverse().find((reply) => reply.content.includes("已启用项目"))!.content;
    assert.match(projectsReply, /`test`/);
    assert.doesNotMatch(projectsReply, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));

    wecom.emit("inbound", { ...envelope("m-11"), text: "/models all" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("全部可用模型")));
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("archive command uses a separate confirmation, rejects mixed attachments, and leaves management available while fenced", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-controller-archive-"));
  const projectRoot = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(projectRoot);
  const config = testConfig(projectRoot, stateDir);
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const { logger } = captureLogger();
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"),
  );
  const archive = new SessionArchiveService(config, database, projects, codex, logger);
  const controller = new BridgeController(
    config, "bot", database, projects, sessions, new AttachmentService(config, database),
    orchestrator, wecom, logger, undefined, undefined, archive,
  );
  orchestrator.start();
  controller.start();
  try {
    const selected = sessions.current(envelope("archive-current"));
    const now = new Date().toISOString();
    database.createThreadBinding({
      id: "B-CONTROLLER-ARCHIVE", sessionId: selected.id, generation: 1, codexThreadId: "thread-controller-archive",
      state: "CURRENT", subscriptionState: "LOADED", createdByTaskId: null, runtimeDigest: "test",
      initialCwd: projectRoot, lastCwd: projectRoot, supersedeReason: null,
      createdAt: now, lastUsedAt: now, releasedAt: null, endedAt: null,
    }, "test");
    codex.threadStatuses.set("thread-controller-archive", "active");
    wecom.emit("inbound", { ...envelope("archive-mixed"), text: `/archive ${selected.id}`, attachments: [{
      type: "file", originalName: "probe.txt", url: "https://example.invalid/probe.txt",
    }] });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("归档指令未执行")));
    assert.equal(database.pendingAttachmentReceipts("user-1", selected.id).length, 0);

    wecom.emit("inbound", { ...envelope("archive-preview"), text: `/archive ${selected.id}` });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("会话归档预览")));
    const preview = wecom.replies.find((reply) => reply.content.includes("会话归档预览"))!.content;
    const token = preview.match(new RegExp(`/archive ${selected.id} ([a-f0-9-]{36})`, "u"))?.[1];
    assert.ok(token);
    wecom.emit("inbound", { ...envelope("archive-confirm"), text: `/archive ${selected.id} ${token}` });
    await waitFor(() => database.getSession(selected.id)?.lifecycleState === "ARCHIVING");
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("会话归档待核对")));

    wecom.emit("inbound", { ...envelope("archive-list"), text: "/sessions" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("ARCHIVING")));
    wecom.emit("inbound", { ...envelope("archive-new"), text: "/new" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("新会话已创建")));
    assert.notEqual(sessions.current(envelope("after-archive")).id, selected.id);
    assert.equal(codex.archivedThreads.length, 0);

    codex.threadStatuses.set("thread-controller-archive", "notLoaded");
    assert.deepEqual(await archive.recoverPending(), { examined: 1, archived: 1, pending: 0 });
    wecom.emit("inbound", { ...envelope("archive-list-complete"), text: "/sessions" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("上下文 历史 Thread 第 1 代")));
    assert.equal(database.getSession(selected.id)?.lifecycleState, "ARCHIVED");
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("task history, status, stop, and artifacts stay inside the exact channel scope", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-controller-task-scope-"));
  const projectRoot = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(projectRoot);
  const config = testConfig(projectRoot, stateDir);
  config.projects.test!.allowWrite = false;
  config.wecom.statusCards = false;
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
    orchestrator, wecom, captureLogger().logger,
  );
  orchestrator.start();
  controller.start();
  try {
    const first = { ...envelope("scope-a"), channelKey: "scope-a" };
    const second = { ...envelope("scope-b"), channelKey: "scope-b" };
    const sessionA = sessions.current(first);
    const sessionB = sessions.current(second);
    const createdAt = new Date().toISOString();
    for (const [id, session, prompt, offset] of [
      ["T-SCOPE-A", sessionA, "scope a task", 0],
      ["T-SCOPE-B", sessionB, "scope b private task", 1],
    ] as const) {
      const at = new Date(Date.parse(createdAt) + offset * 1_000).toISOString();
      database.createTask({
        id, sessionId: session.id, senderId: "user-1", projectAlias: "test", prompt,
        mode: "analyze", status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
        model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test", worktreePath: null,
        worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "DELIVERED",
        createdAt: at, updatedAt: at, startedAt: at, finishedAt: at,
      });
    }
    database.createTask({ ...database.getTask("T-SCOPE-B")!, id: "T-SCOPE-B-APPROVAL", status: "WAITING_APPROVAL" });
    database.createApproval({
      id: "A-SCOPE-B", taskId: "T-SCOPE-B-APPROVAL", senderId: "user-1", serverRequestId: "request-scope-b",
      requestType: "command", summary: "private approval", summaryHash: "fixture", tokenHash: "fixture",
      status: "PENDING", createdAt, expiresAt: new Date(Date.now() + 60_000).toISOString(), resolvedAt: null,
    });
    assert.equal(database.pendingApprovalForScope({
      installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: first.channelKey,
    }), null);
    assert.equal(database.pendingApprovalForScope({
      installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: second.channelKey,
    })?.id, "A-SCOPE-B");
    async function ask(id: string, text: string): Promise<string> {
      const before = wecom.replies.length;
      wecom.emit("inbound", { ...first, messageId: id, requestId: `request-${id}`, text });
      await waitFor(() => wecom.replies.length > before);
      return wecom.replies.at(-1)!.content;
    }
    const history = await ask("scope-list", "/tasks");
    assert.match(history, /scope a task/u);
    assert.doesNotMatch(history, /scope b private task|T-SCOPE-B/u);
    const status = await ask("scope-status", "/status");
    assert.match(status, /T-SCOPE-A/u);
    assert.doesNotMatch(status, /T-SCOPE-B/u);
    for (const command of ["/status T-SCOPE-B", "/cancel T-SCOPE-B", "/artifacts T-SCOPE-B",
      "/approve A-SCOPE-B 123456", "/deny A-SCOPE-B 123456", "/answer A-SCOPE-B 123456 answer"]) {
      const reply = await ask(`scope-deny-${command.split(" ")[0]}`, command);
      assert.match(reply, /处理失败/u);
      assert.doesNotMatch(reply, /scope b private task/u);
    }
    assert.equal(database.getTask("T-SCOPE-B")?.status, "SUCCEEDED");
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a disabled saved project requires explicit selection and never silently falls back", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-disabled-project-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.projects.test!.allowWrite = false;
  config.projects.archived = {
    displayName: "Archived project",
    root: path.join(directory, "path-may-be-offline"),
    enabled: false,
    allowWrite: false,
    requireWorktreeForWrite: true,
    networkAccess: false,
    extensions: { skills: [], mcpServers: {}, plugins: {} },
  };
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  database.setPreference("user-1", "archived", "default");
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"),
  );
  const controller = new BridgeController(
    config, "bot", database, projects, sessions, new AttachmentService(config, database), orchestrator, wecom,
    createLogger("silent"),
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope("disabled-1"), text: "/run inspect" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("当前项目已停用")));
    assert.equal(database.listTasks("user-1", 5).length, 0);
    assert.equal(codex.turnOptions.length, 0);

    wecom.emit("inbound", { ...envelope("disabled-2"), text: "/projects" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("已启用项目")));
    const listing = [...wecom.replies].reverse().find((reply) => reply.content.includes("已启用项目"))!.content;
    assert.match(listing, /`test`/);
    assert.doesNotMatch(listing, /archived/iu);

    wecom.emit("inbound", { ...envelope("disabled-3"), text: "/project test" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("项目已切换")));
    assert.deepEqual(database.getPreference("user-1"), { projectAlias: "test", sessionAlias: "default" });
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("approval-like plain text is not queued and default status/cancel prefer the active task", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-active-task-selection-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.wecom.approvalCards = true;
  config.wecom.controlCards = true;
  config.wecom.statusCards = true;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  projects.get("test").mcpServers.mysql = {
    pluginId: null,
    enabled: true,
    approvalMode: "inherit",
    required: false,
    tools: { mysql_query: { enabled: true, approvalMode: "task" } },
  };
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
  );
  const controller = new BridgeController(
    config, "bot", database, projects, new SessionService(config, database, projects),
    new AttachmentService(config, database), orchestrator, wecom, createLogger("silent"), interactions,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope("active-first"), text: "/run 查询需授权的数据" });
    await waitFor(() => database.listTasks("user-1", 5)[0]?.status === "WAITING_APPROVAL");
    const active = database.listTasks("user-1", 5)[0]!;

    wecom.emit("inbound", { ...envelope("bare-allow"), text: "允许" });
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes("本条消息也没有创建新任务")));
    assert.equal(database.listTasks("user-1", 5).length, 1);
    assert.equal(database.getTask(active.id)?.status, "WAITING_APPROVAL");
    assert.equal(codex.turnOptions.length, 0);

    wecom.emit("inbound", { ...envelope("queued-second"), text: "/run 明确创建后续任务" });
    await waitFor(() => database.listTasks("user-1", 5).length === 2);
    const queued = database.listTasks("user-1", 5)[0]!;
    assert.equal(queued.status, "QUEUED");

    let channelCount = wecom.channels.length;
    wecom.emit("inbound", { ...envelope("queued-explicit-status"), text: `/status ${queued.id}` });
    await waitFor(() => wecom.channels.length === channelCount + 1 && Boolean(wecom.channels.at(-1)?.cards.length));
    const queuedCard = wecom.channels.at(-1)!.cards[0]!;
    assert.equal(queuedCard.taskId, queued.id);
    assert.match(queuedCard.fields.find((field) => field.key === "调度")?.value ?? "", /队列第 1 位.*等待审批\/回答/u);

    channelCount = wecom.channels.length;
    wecom.emit("inbound", { ...envelope("active-default-status"), text: "/status" });
    await waitFor(() => wecom.channels.length === channelCount + 1 && Boolean(wecom.channels.at(-1)?.cards.length));
    const activeCard = wecom.channels.at(-1)!.cards[0]!;
    assert.equal(activeCard.taskId, active.id);
    assert.match(activeCard.fields.find((field) => field.key === "调度")?.value ?? "", /当前活动任务.*后方 1 项/u);

    wecom.emit("inbound", { ...envelope("cancel-default-active"), text: "/cancel" });
    await waitFor(() => database.getTask(active.id)?.status === "CANCELLED");
    assert.notEqual(database.getTask(queued.id)?.status, "CANCELLED");
    await waitFor(() => wecom.replies.some((reply) => reply.content.includes(active.id) && reply.content.includes("调度")));

    await waitFor(() => database.getTask(queued.id)?.status === "WAITING_APPROVAL");
    await orchestrator.cancel("user-1", queued.id);
    await waitFor(() => database.getTask(queued.id)?.status === "CANCELLED");
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function cardAction(eventId: string, cardInstanceId: string, actionKey: string, responseUrl?: string): InboundCardAction {
  return {
    installationId: "test-installation",
    botId: "bot",
    eventId,
    requestId: `request-${eventId}`,
    senderId: "user-1",
    chatType: "single",
    channelKey: "user-1",
    cardInstanceId,
    actionKey,
    ...(responseUrl ? {
      responseUrl,
      responseUrlExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    } : {}),
    rawReplyContext: {},
  };
}

test("controller routes task card controls through the existing task controller exactly once", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-card-controller-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.wecom.controlCards = true;
  config.wecom.statusCards = true;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-CONTROL", sessionKey: "control-session", installationId: config.installationId, botId: "bot", senderId: "user-1",
    channelKey: "user-1", projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
    selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  const task: TaskRecord = {
    id: "T-CONTROL", sessionId: session.id, senderId: session.senderId, projectAlias: "test", prompt: "test", mode: "analyze",
    status: "RUNNING", phase: "Codex 正在执行", codexThreadId: "thread", codexTurnId: "turn", model: "gpt-test", reasoningEffort: "high",
    configRevision: 1, policyDigest: "test-policy",
    worktreePath: null, worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: null,
  };
  database.createSession(session);
  database.createTask(task);
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
  );
  const controller = new BridgeController(
    config, "bot", database, projects, new SessionService(config, database, projects),
    new AttachmentService(config, database), orchestrator, wecom, createLogger("silent"), interactions,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope("card-status"), text: "/status T-CONTROL" });
    await waitFor(() => wecom.channels[0]?.cards.length === 1);
    const statusChannel = wecom.channels[0]!;
    assert.equal(statusChannel.updates.length, 0);
    const card = statusChannel.cards[0]!;
    assert.match(card.subtitle, /快照/);
    assert.equal(card.cardId?.startsWith("C-"), true);
    assert.deepEqual(card.actions?.map((item) => item.text), ["状态", "停止"]);
    const refresh = card.actions!.find((item) => item.text === "状态")!;

    wecom.emit("interaction", cardAction("card-event-1", card.cardId!, refresh.key));
    await waitFor(() => wecom.cardUpdates.length === 1);
    const refreshedCard = wecom.cardUpdates[0]!.card;
    assert.deepEqual(refreshedCard.actions?.map((item) => item.text), ["状态", "停止"]);
    assert.notDeepEqual(refreshedCard.actions?.map((item) => item.key), card.actions?.map((item) => item.key));

    // A previous READ key recovers the current generation, never rotates back.
    wecom.emit("interaction", cardAction("card-event-obsolete", card.cardId!, refresh.key));
    await waitFor(() => wecom.cardUpdates.length === 2);
    assert.deepEqual(wecom.cardUpdates[1]!.card.actions, refreshedCard.actions);

    // A failed replacement leaves the visible old key usable for read recovery.
    wecom.cardUpdateFailuresRemaining = 1;
    wecom.emit("interaction", cardAction("card-event-update-failure", card.cardId!, refreshedCard.actions![0]!.key));
    await waitFor(() => wecom.cardUpdateFailuresRemaining === 0);
    wecom.emit("interaction", cardAction("card-event-recover-failure", card.cardId!, refreshedCard.actions![0]!.key));
    await waitFor(() => wecom.cardUpdates.length === 3);
    const recoveredCard = wecom.cardUpdates[2]!.card;
    assert.notDeepEqual(recoveredCard.actions, refreshedCard.actions);

    const cancel = recoveredCard.actions!.find((item) => item.text === "停止")!;
    wecom.emit("interaction", cardAction("card-event-2", card.cardId!, cancel.key));
    await waitFor(() => database.getTask(task.id)?.status === "CANCEL_REQUESTED");
    await waitFor(() => wecom.cardUpdates.length === 4);
    assert.match(wecom.cardUpdates[3]!.card.title, /停止请求已接收/);

    wecom.emit("interaction", cardAction("card-event-3", card.cardId!, cancel.key));
    await waitFor(() => wecom.cardUpdates.length === 5);
    assert.match(wecom.cardUpdates[4]!.card.title, /操作不可用/);
    wecom.emit("interaction", cardAction("card-event-3", card.cardId!, cancel.key));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(wecom.cardUpdates.length, 5);

    const completedTask: TaskRecord = {
      ...task,
      id: "T-COMPLETED",
      prompt: "整理模块职责",
      status: "SUCCEEDED",
      phase: "执行完成",
      codexTurnId: "turn-completed",
      resultText: "已整理完成。",
      deliveryStatus: "DELIVERED",
      finishedAt: timestamp,
    };
    database.createTask(completedTask);
    wecom.emit("inbound", { ...envelope("card-status-completed"), text: "/status T-COMPLETED" });
    await waitFor(() => wecom.channels[1]?.cards.length === 1);
    const completedCard = wecom.channels[1]!.cards[0]!;
    assert.equal(completedCard.tone, "success");
    assert.deepEqual(completedCard.actions?.map((item) => item.text), ["详情", "文件"]);

    assert.equal(wecom.channels[1]!.updates.length, 0);
    assert.equal(completedCard.taskId, "T-COMPLETED");

    wecom.cardSendError = new DeliveryFailure("native card rejected", "rejected");
    wecom.replyChannelUpdateError = new DeliveryFailure("combined reply rejected", "rejected");
    wecom.replyChannelHasFallback = true;
    wecom.emit("inbound", { ...envelope("card-status-fallback"), text: "/status T-COMPLETED" });
    await waitFor(() => wecom.channels[2]?.fallbacks.length === 1);
    assert.match(wecom.channels[2]!.fallbacks[0]!.content, /本轮回复已完成/);
    assert.equal(wecom.channels[2]!.fallbacks[0]!.card, undefined);
    wecom.cardSendError = new DeliveryFailure("card ACK timeout", "uncertain");
    wecom.emit("inbound", { ...envelope("card-status-uncertain"), text: "/status T-COMPLETED" });
    await waitFor(() => wecom.channels.length === 4);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(wecom.channels[3]!.updates.length, 0);
    assert.equal(wecom.channels[3]!.fallbacks.length, 0);
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a live task stopped through its card reaches CANCELLED and ignores a replay", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-card-live-cancel-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.wecom.controlCards = true;
  config.wecom.statusCards = true;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const codex = new HistoricalCodex(() => undefined);
  const wecom = new FakeWeCom();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
  );
  const controller = new BridgeController(
    config, "bot", database, projects, new SessionService(config, database, projects),
    new AttachmentService(config, database), orchestrator, wecom, createLogger("silent"), interactions,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope("card-live-run"), text: "/run bounded read-only canary" });
    await waitFor(() => database.listTasks("user-1", 1)[0]?.status === "RUNNING");
    const task = database.listTasks("user-1", 1)[0]!;
    wecom.emit("inbound", { ...envelope("card-live-status"), text: `/status ${task.id}` });
    await waitFor(() => wecom.channels.some((channel) => channel.cards.some((card) => card.taskId === task.id
      && card.actions?.some((action) => action.text === "停止"))));
    const card = wecom.channels.flatMap((channel) => channel.cards).find((item) => item.taskId === task.id
      && item.actions?.some((action) => action.text === "停止"))!;
    const stop = card.actions!.find((action) => action.text === "停止")!;

    wecom.emit("interaction", { ...cardAction("card-live-wrong-user", card.cardId!, stop.key), senderId: "intruder" });
    await waitFor(() => Boolean(database.db.prepare("SELECT 1 FROM inbound_messages WHERE message_id=? AND status!='RECEIVED'")
      .get("card-live-wrong-user")));
    assert.equal(database.getCardAction(card.cardId!, stop.key)?.status, "PENDING");
    assert.equal(database.getTask(task.id)?.status, "RUNNING");

    wecom.emit("interaction", cardAction("card-live-stop", card.cardId!, stop.key));
    await waitFor(() => database.getTask(task.id)?.status === "CANCELLED");
    await waitFor(() => wecom.cardUpdates.some((update) => update.card.title.includes("停止请求已接收")));
    assert.equal(codex.interrupted, true);
    assert.equal(database.getCardAction(card.cardId!, stop.key)?.status, "SUCCEEDED");
    const cancelled = database.getTask(task.id)!;
    assert.equal(cancelled.sessionId, task.sessionId);
    assert.equal(cancelled.codexThreadId, task.codexThreadId);
    assert.equal(cancelled.codexTurnId, task.codexTurnId);
    assert.ok(cancelled.finishedAt);
    assert.equal(cancelled.deliveryStatus, "DELIVERED");
    assert.match(cancelled.resultText ?? "", /任务已停止/u);
    const cancelEvents = () => Number((database.db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id=? AND status='CANCEL_REQUESTED'")
      .get(task.id) as { n: number }).n);
    assert.equal(cancelEvents(), 1);

    wecom.emit("interaction", cardAction("card-live-stop-replay", card.cardId!, stop.key));
    await waitFor(() => Boolean(database.db.prepare("SELECT 1 FROM inbound_messages WHERE message_id=? AND status!='RECEIVED'")
      .get("card-live-stop-replay")));
    assert.equal(cancelEvents(), 1, "a fresh event with a consumed stop key cannot cancel again");
    assert.equal(database.getTask(task.id)?.status, "CANCELLED");
    assert.equal(database.getCardAction(card.cardId!, stop.key)?.status, "SUCCEEDED");
    assert.equal((database.db.prepare("SELECT status FROM inbound_messages WHERE message_id=?").get("card-live-stop-replay") as {status:string}).status, "REJECTED_CONSUMED");
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const receiptFailure of ["rejected", "uncertain"] as const) {
test(`task-card stop applies once when its native receipt is ${receiptFailure}`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), `bridge-card-stop-${receiptFailure}-`));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.wecom.controlCards = true;
  config.wecom.statusCards = true;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const codex = new HistoricalCodex(() => undefined);
  class ReceiptWeCom extends FakeWeCom {
    attempts = 0;
    override async updateCard(action: InboundCardAction, card: Parameters<FakeWeCom["updateCard"]>[1]): Promise<void> {
      this.attempts += 1;
      return super.updateCard(action, card);
    }
  }
  const wecom = new ReceiptWeCom();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
  );
  const controller = new BridgeController(
    config, "bot", database, projects, new SessionService(config, database, projects),
    new AttachmentService(config, database), orchestrator, wecom, createLogger("silent"), interactions,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope(`card-${receiptFailure}-run`), text: "/run bounded read-only canary" });
    await waitFor(() => database.listTasks("user-1", 1)[0]?.status === "RUNNING");
    const task = database.listTasks("user-1", 1)[0]!;
    wecom.emit("inbound", { ...envelope(`card-${receiptFailure}-status`), text: `/status ${task.id}` });
    await waitFor(() => wecom.channels.some((channel) => channel.cards.some((card) => card.taskId === task.id
      && card.actions?.some((item) => item.text === "停止"))));
    const card = wecom.channels.flatMap((channel) => channel.cards).find((item) => item.taskId === task.id
      && item.actions?.some((action) => action.text === "停止"))!;
    const stop = card.actions!.find((item) => item.text === "停止")!;
    wecom.cardUpdateError = new DeliveryFailure("offline native receipt failure", receiptFailure);
    wecom.cardUpdateFailuresRemaining = receiptFailure === "rejected" ? 2 : 1;
    const eventId = `card-${receiptFailure}-stop`;
    wecom.emit("interaction", cardAction(eventId, card.cardId!, stop.key,
      "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=offline-fixture"));
    await waitFor(() => database.getTask(task.id)?.status === "CANCELLED");
    await waitFor(() => database.getCardAction(card.cardId!, stop.key)?.status === "SUCCEEDED");
    const attempts = database.db.prepare("SELECT channel_kind AS channelKind, outcome FROM delivery_attempts WHERE intent_id=? ORDER BY started_at")
      .all(`callback:${eventId}:${card.cardId}`) as Array<{channelKind:string;outcome:string}>;
    assert.deepEqual(attempts.filter((item) => item.channelKind === "native-card-update").map((item) => item.outcome),
      receiptFailure === "rejected" ? ["REJECTED", "REJECTED"] : ["UNCERTAIN"]);
    assert.deepEqual(attempts.filter((item) => item.channelKind === "response-url-card-receipt").map((item) => item.outcome),
      receiptFailure === "rejected" ? ["ACKED"] : []);
    assert.equal(wecom.attempts, receiptFailure === "rejected" ? 2 : 1);
    assert.equal(wecom.responseUrlReplies.length, receiptFailure === "rejected" ? 1 : 0);
    assert.equal(wecom.cardUpdates.length, 0);
    assert.equal(wecom.proactive.length, 0);
    assert.equal(database.getTask(task.id)?.deliveryStatus, "DELIVERED");
    assert.equal(Number((database.db.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id=? AND status='CANCEL_REQUESTED'")
      .get(task.id) as {n:number}).n), 1);
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
}

for (const receiptFailure of [null, "uncertain", "rejected"] as const) {
test(`approval card decision is single-use even with ${receiptFailure ?? "successful"} receipt`, async () => {
  for (const decision of ["approve", "deny"] as const) {
    const directory = await mkdtemp(path.join(os.tmpdir(), `bridge-approval-card-${decision}-`));
    const project = path.join(directory, "project");
    const state = path.join(directory, "state");
    await mkdir(project);
    const config = testConfig(project, state);
    config.wecom.approvalCards = true;
    config.projects.test!.allowWrite = false;
    const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
    database.initialize();
    const projects = await ProjectRegistry.create(config);
    projects.get("test").mcpServers.mysql = {
      pluginId: null,
      enabled: true,
      approvalMode: "inherit",
      required: false,
      tools: {
        mysql_query: { enabled: true, approvalMode: "task" },
      },
    };
    const sessions = new SessionService(config, database, projects);
    const codex = new HistoricalCodex();
    class ReceiptWeCom extends FakeWeCom {
      readonly attempts: Parameters<FakeWeCom["updateCard"]>[1][] = [];
      override async updateCard(action: InboundCardAction, card: Parameters<FakeWeCom["updateCard"]>[1]): Promise<void> {
        this.attempts.push(card);
        return super.updateCard(action, card);
      }
    }
    const wecom = new ReceiptWeCom();
    const interactions = new InteractionService(config, database);
    const orchestrator = new TaskOrchestrator(
      config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
      new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
    );
    const controller = new BridgeController(
      config, "bot", database, projects, sessions, new AttachmentService(config, database), orchestrator, wecom,
      createLogger("silent"), interactions,
    );
    orchestrator.start();
    controller.start();
    try {
      wecom.emit("inbound", { ...envelope(`approval-${decision}`), text: "/run 查询测试数据" });
      await waitFor(() => database.listTasks("user-1", 1)[0]?.status === "WAITING_APPROVAL");
      await waitFor(() => Boolean(wecom.channels[0]?.cards.some((card) => card.tone === "approval")));
      const approvalCard = wecom.channels[0]!.cards.find((card) => card.tone === "approval")!;
      const action = approvalCard.actions!.find((item) => item.text === (decision === "approve" ? "允许" : "拒绝"))!;

      if (receiptFailure) {
        wecom.cardUpdateError = new DeliveryFailure("offline receipt failure", receiptFailure);
        wecom.cardUpdateFailuresRemaining = 1;
      }
      const event = cardAction(`approval-card-${decision}`, approvalCard.cardId!, action.key, "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=offline-fixture");
      wecom.emit("interaction", event);
      await waitFor(() => database.getCardAction(approvalCard.cardId!, action.key)?.status === "SUCCEEDED");

      const terminalCard = wecom.attempts[0]!;
      assert.match(terminalCard.title, /决定已记录/);
      assert.equal(terminalCard.status, decision === "approve" ? "允许本次" : "拒绝本次");
      assert.equal(terminalCard.actions?.length, 1);
      assert.equal(terminalCard.actions?.[0]?.text, "状态");

      const task = database.listTasks("user-1", 1)[0]!;
      await waitFor(() => database.getTask(task.id)?.status === (decision === "approve" ? "SUCCEEDED" : "CANCELLED"));
      assert.equal(database.pendingApprovalsForTask(task.id).length, 0);
      assert.equal(codex.turnOptions.length, decision === "approve" ? 1 : 0);
      assert.equal(wecom.attempts.length, 1);
      assert.equal(wecom.cardUpdates.length, receiptFailure ? 0 : 1);
      assert.equal(wecom.responseUrlReplies.length, receiptFailure === "rejected" ? 1 : 0);
      if (receiptFailure === "rejected") assert.match(wecom.responseUrlReplies[0]!.content, /决定已记录/);
      assert.equal(wecom.proactive.length, 0);
      assert.equal(database.latestApprovalApplication(task.id), "APPLIED");
      wecom.emit("interaction", cardAction(`approval-status-${decision}`, approvalCard.cardId!, terminalCard.actions![0]!.key));
      await waitFor(() => wecom.attempts.length === 2);
      assert.equal(wecom.attempts[1]?.fields.find((field) => field.key === "审批")?.value, "任务授权已应用");
      // Duplicate event and a fresh event carrying the old one-time key may
      // produce read-only notices, but must never apply the decision again.
      wecom.emit("interaction", event);
      const replay = { ...event, eventId: `approval-replay-${decision}`, requestId: `replay-${decision}` };
      wecom.emit("interaction", replay);
      await waitFor(() => Boolean(database.db.prepare("SELECT status FROM inbound_messages WHERE message_id=? AND status != 'RECEIVED'").get(replay.eventId)));
      assert.equal(codex.turnOptions.length, decision === "approve" ? 1 : 0);
      assert.equal(database.latestApprovalApplication(task.id), "APPLIED");
    } finally {
      controller.stop();
      await orchestrator.stop();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});
}

test("settings cards use session compare-and-set and only affect future tasks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-settings-controller-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  const config = testConfig(project, state);
  config.wecom.settingsCards = true;
  config.projects.test!.allowWrite = false;
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, database, projects);
  const current = sessions.current(envelope("settings-bootstrap"));
  const codex = new HistoricalCodex();
  const wecom = new FakeWeCom();
  const interactions = new InteractionService(config, database);
  const orchestrator = new TaskOrchestrator(
    config, database, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config),
    new ArtifactService(config, database), createLogger("silent"), undefined, interactions,
  );
  const controller = new BridgeController(
    config, "bot", database, projects, sessions, new AttachmentService(config, database), orchestrator, wecom,
    createLogger("silent"), interactions,
  );
  orchestrator.start();
  controller.start();
  try {
    wecom.emit("inbound", { ...envelope("settings-1"), text: "/models" });
    await waitFor(() => Boolean(wecom.channels[0]?.updates[0]?.card?.selection && wecom.channels[0]?.updates[0]?.card?.submitAction));
    const staleCard = wecom.channels[0]!.updates[0]!.card!;
    const staleModelAction = staleCard.submitAction!;
    database.setSessionSkill(current.id, "changed-after-card");
    wecom.emit("interaction", {
      ...cardAction("settings-event-stale", staleCard.cardId!, staleModelAction.key),
      selectedItems: [{ questionKey: "model", optionIds: ["gpt-test"] }],
    });
    await waitFor(() => wecom.cardUpdates.length === 1);
    assert.match(wecom.cardUpdates[0]!.card.title, /操作未执行/);
    assert.equal(database.getSession(current.id)?.selectedModel, null);

    wecom.emit("inbound", { ...envelope("settings-2"), text: "/models" });
    await waitFor(() => Boolean(wecom.channels[1]?.updates[0]?.card?.selection && wecom.channels[1]?.updates[0]?.card?.submitAction));
    const freshCard = wecom.channels[1]!.updates[0]!.card!;
    const modelAction = freshCard.submitAction!;
    wecom.emit("interaction", {
      ...cardAction("settings-event-fresh", freshCard.cardId!, modelAction.key),
      selectedItems: [{ questionKey: "model", optionIds: ["gpt-test"] }],
    });
    await waitFor(() => database.getSession(current.id)?.selectedModel === "gpt-test");
    await waitFor(() => wecom.cardUpdates.length === 2);
    assert.match(wecom.cardUpdates[1]!.card.title, /设置请求已接收/);

    wecom.emit("inbound", { ...envelope("settings-3"), text: "/effort" });
    await waitFor(() => Boolean(wecom.channels[2]?.updates[0]?.card?.selection && wecom.channels[2]?.updates[0]?.card?.submitAction));
    const effortCard = wecom.channels[2]!.updates[0]!.card!;
    const effortAction = effortCard.submitAction!;
    const selectedEffort = effortCard.selection!.options.find((item) => item.id !== "__inherit__")!.id;
    wecom.cardUpdateError = new DeliveryFailure("template card rejected", "rejected");
    wecom.cardUpdateFailuresRemaining = 2;
    wecom.emit("interaction", {
      ...cardAction(
        "settings-event-update-fails",
        effortCard.cardId!,
        effortAction.key,
        "https://qyapi.weixin.qq.com/cgi-bin/aibot/response?token=test",
      ),
      selectedItems: [{ questionKey: "effort", optionIds: [selectedEffort] }],
    });
    await waitFor(() => database.getSession(current.id)?.selectedReasoningEffort === selectedEffort);
    assert.equal(wecom.cardUpdates.length, 2);
    assert.equal(wecom.cardUpdateFailuresRemaining, 0);
    assert.equal(wecom.responseUrlReplies.length, 1);
    assert.match(wecom.responseUrlReplies[0]?.content ?? "", /设置请求已接收/u);
  } finally {
    controller.stop();
    await orchestrator.stop();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
