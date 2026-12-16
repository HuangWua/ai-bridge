import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { createLogger } from "../../src/utils/logger.js";
import { FakeCodex, FakeWeCom, FakeReplyChannel, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

// Extra offline acceptance sample. Set TMPDIR to an isolated scratch directory.
// No Git repository, real bridge state, user settings, model or network required.
for (const mode of ["notification", "readback", "retry-then-success"] as const) {
  test("owner synthetic " + mode, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codex-owner-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const project = path.join(dir, "project"), state = path.join(dir, "state");
    await mkdir(project);
    const config = testConfig(project, state);
    config.projects.test!.allowWrite = false;
    const projects = await ProjectRegistry.create(config);
    const database = new BridgeDatabase(path.join(state, "local-fixture.sqlite"));
    database.initialize();
    const now = new Date().toISOString();
    const session = {
      id: "synthetic", sessionKey: "fixture", installationId: config.installationId, botId: "bot", senderId: "user-1",
      channelKey: "user-1", projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null,
      selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null, createdAt: now, updatedAt: now,
    };
    database.createSession(session);
    const fake = new HistoricalCodex((adapter, options, turnId) => {
      const error = { message: "synthetic-private-detail", codexErrorInfo: "unauthorized", additionalDetails: null, misalignment: null };
      const threadId = options.threadId;
      const turn = adapter.turns.get(turnId)!;
      if (mode === "readback") {
        adapter.turns.set(turnId, { ...turn, status: "failed", error: {
          ...error, codexErrorInfo: "other", message: "workspace routing discovery unauthorized (401)",
        } });
        adapter.threadStatuses.set(threadId, "idle");
        return;
      }
      const willRetry = mode === "retry-then-success";
      adapter.emitNotification({ method: "error", params: { threadId, turnId, error, willRetry } });
      if (willRetry) {
        adapter.emitNotification({ method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(),
          item: { type: "agentMessage", id: "answer", text: "已回复", phase: "final_answer", moderation: null,
            memoryCitation: null, delivery: null, questions: null } } });
      }
      adapter.emitNotification({ method: "turn/completed", params: { threadId,
        turn: { ...turn, status: willRetry ? "completed" : "failed", error: willRetry ? null : error } } });
    });
    const channel = new FakeReplyChannel();
    const runner = new TaskOrchestrator(config, database, projects, fake, new FakeWeCom(), new AttachmentExtractor(config),
      new WorktreeManager(config), new ArtifactService(config, database), createLogger("silent"),
      undefined, undefined, { turnReconciliationIntervalMs: 20 });
    runner.start();
    try {
      const task = await runner.submit(session, "offline fixture", "analyze", channel);
      await waitFor(() => database.getTask(task.id)?.deliveryStatus === "DELIVERED");
      const result = database.getTask(task.id)!;
      const output = channel.updates.map(x => x.content).join("\n");
      assert.doesNotMatch(output, /synthetic-private|workspace routing/);
      assert.doesNotMatch(result.resultText ?? "", /synthetic-private/);
      if (mode === "retry-then-success") {
        assert.equal(result.status, "SUCCEEDED");
        assert.doesNotMatch(output, /身份验证失败/);
        assert.match(output, /已回复/);
      } else {
        assert.equal(result.status, "FAILED");
        assert.match(result.errorText ?? "", /身份验证失败/);
        assert.match(output, /身份验证失败/);
        await assert.rejects(runner.retryPreflight(database.getSession(session.id)!, task.id, false, new FakeReplyChannel()),
          /明确尚未启动模型/);
      }
      assert.equal(fake.turnOptions.length, 1);
      assert.equal(fake.restarts, 0);
      assert.equal(fake.mcpReloads, 0);
    } finally {
      await runner.stop();
      database.close();
    }
  });
}
