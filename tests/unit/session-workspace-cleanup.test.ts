import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { SessionWorkspaceService } from "../legacy/context/workspace-service.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import type { SessionRecord, SessionWorkspace, TaskRecord } from "../../src/domain/types.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { WorktreeCleanupService } from "../legacy/worktree/cleanup.js";
import { SessionWorkspaceCleanupService } from "../legacy/worktree/session-cleanup.js";
import { captureLogger } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

const execFileAsync = promisify(execFile);

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-workspace-recovery-"));
  const projectRoot = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(projectRoot);
  await execFileAsync("git", ["init", "-q", projectRoot]);
  await execFileAsync("git", ["-C", projectRoot, "config", "user.email", "test@example.invalid"]);
  await execFileAsync("git", ["-C", projectRoot, "config", "user.name", "Bridge Test"]);
  await writeFile(path.join(projectRoot, "README.md"), "source\n");
  await execFileAsync("git", ["-C", projectRoot, "add", "README.md"]);
  await execFileAsync("git", ["-C", projectRoot, "commit", "-qm", "initial"]);
  const config = testConfig(projectRoot, stateDir);
  const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
  database.initialize();
  const timestamp = new Date().toISOString();
  const session: SessionRecord = {
    id: "S-RECOVERY", sessionKey: "recovery", installationId: config.installationId, botId: "bot",
    senderId: "user-1", channelKey: "user-1", projectAlias: "test", sessionAlias: "default",
    codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null, selectedModel: null,
    selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
  };
  database.createSession(session);
  const projects = await ProjectRegistry.create(config);
  const manager = new WorktreeManager(config);
  const captured = captureLogger();
  const cleanup = new SessionWorkspaceCleanupService(config, database, projects, manager, captured.logger);
  return { directory, config, database, session, projects, manager, cleanup, records: captured.records };
}

function workspace(
  session: SessionRecord,
  id: string,
  worktreePath: string,
  baseCommit: string,
  state: SessionWorkspace["state"] = "CLEANING",
): SessionWorkspace {
  const timestamp = new Date().toISOString();
  return {
    id, sessionId: session.id, projectAlias: session.projectAlias, path: worktreePath, baseCommit,
    state, scope: "SESSION", creatorTaskId: null, lastTaskId: null,
    lastPatchArtifactId: null, dirtyState: "CLEAN", sourceDirtyAtCreate: false,
    createdAt: timestamp, updatedAt: timestamp, closedAt: null, cleanupReason: null,
  };
}

function preparingTask(session: SessionRecord, id: string): TaskRecord {
  const timestamp = new Date().toISOString();
  return {
    id, sessionId: session.id, senderId: session.senderId, projectAlias: session.projectAlias,
    prompt: "fixture", mode: "edit", status: "PREPARING", phase: "preparing",
    codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
    configRevision: 1, policyDigest: "fixture", worktreePath: null, worktreeBaseCommit: null,
    resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: timestamp,
    updatedAt: timestamp, startedAt: timestamp, finishedAt: null,
  };
}

test("session cleanup rechecks unbound preparing tasks and keeps the worktree", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-UNBOUND");
    env.database.createSessionWorkspace(workspace(env.session, "W-UNBOUND", created.path, created.baseCommit, "ACTIVE"));
    env.database.createTask(preparingTask(env.session, "T-BEFORE-PREVIEW"));
    await assert.rejects(env.cleanup.preview(env.session), /活动任务/u);
    env.database.updateTask("T-BEFORE-PREVIEW", { status: "FAILED" });

    const preview = await env.cleanup.preview(env.session);
    env.database.createTask(preparingTask(env.session, "T-BEFORE-CONFIRM"));
    await assert.rejects(env.cleanup.confirm(env.session, preview.token), /活动任务/u);
    assert.equal(env.database.getSessionWorkspace("W-UNBOUND")?.state, "ACTIVE");
    await access(created.path);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("session cleanup blocks approval and cancellation states without deleting the worktree", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-APPROVAL");
    env.database.createSessionWorkspace(workspace(env.session, "W-APPROVAL", created.path, created.baseCommit, "ACTIVE"));
    env.database.createTask({ ...preparingTask(env.session, "T-APPROVAL"), status: "WAITING_APPROVAL" });
    await assert.rejects(env.cleanup.preview(env.session), /活动任务/u);
    env.database.updateTask("T-APPROVAL", { status: "FAILED" });
    const preview = await env.cleanup.preview(env.session);
    env.database.createTask({ ...preparingTask(env.session, "T-CANCELLING"), status: "CANCEL_REQUESTED" });
    await assert.rejects(env.cleanup.confirm(env.session, preview.token), /活动任务/u);
    assert.equal(env.database.getSessionWorkspace("W-APPROVAL")?.state, "ACTIVE");
    await access(created.path);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("session cleanup preserves an undelivered patch and a changed workspace path", async () => {
  const env = await fixture();
  try {
    const first = await env.manager.create(env.projects.get("test"), "W-ORIGINAL");
    const second = await env.manager.create(env.projects.get("test"), "W-OTHER");
    env.database.createSessionWorkspace(workspace(env.session, "W-ORIGINAL", first.path, first.baseCommit, "ACTIVE"));
    env.database.createTask({ ...preparingTask(env.session, "T-PATCH"), status: "SUCCEEDED" });
    env.database.createArtifact({
      id: "A-PATCH", taskId: "T-PATCH", safePath: path.join(env.directory, "patch.diff"),
      sha256: "fixture", sizeBytes: 1, mimeType: "text/x-diff", deliveryStatus: "PENDING",
      createdAt: new Date().toISOString(),
    });
    env.database.updateSessionWorkspace("W-ORIGINAL", { dirtyState: "CHANGED", lastPatchArtifactId: "A-PATCH" });
    await assert.rejects(env.cleanup.preview(env.session), /尚未确认交付/u);
    await access(first.path);
    await access(second.path);

    env.database.updateSessionWorkspace("W-ORIGINAL", { dirtyState: "CLEAN", lastPatchArtifactId: null });
    const preview = await env.cleanup.preview(env.session);
    env.database.db.prepare("UPDATE session_workspaces SET path=? WHERE id='W-ORIGINAL'").run(second.path);
    const result = await env.cleanup.confirm(env.session, preview.token);
    assert.equal(result.removed, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(env.database.getSessionWorkspace("W-ORIGINAL")?.state, "NEEDS_REVIEW");
    await access(first.path);
    await access(second.path);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("session cleanup rejects another Session token and preserves resources after remove failure", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-REMOVE-FAIL");
    env.database.createSessionWorkspace(workspace(env.session, "W-REMOVE-FAIL", created.path, created.baseCommit, "ACTIVE"));
    const anotherSession = { ...env.session, id: "S-OTHER", sessionKey: "other" };
    env.database.createSession(anotherSession);
    const preview = await env.cleanup.preview(env.session);
    await assert.rejects(env.cleanup.confirm(anotherSession, preview.token), /不属于当前会话/u);

    class FailingRemoveManager extends WorktreeManager {
      override async remove(): ReturnType<WorktreeManager["remove"]> {
        throw new Error("simulated removal failure");
      }
    }
    const cleanup = new SessionWorkspaceCleanupService(
      env.config, env.database, env.projects, new FailingRemoveManager(env.config), captureLogger().logger,
    );
    const result = await cleanup.confirm(env.session, preview.token);
    assert.equal(result.removed, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(env.database.getSessionWorkspace("W-REMOVE-FAIL")?.state, "NEEDS_REVIEW");
    await access(created.path);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("workspace reuse cannot bind a Task after cleanup claims the Workspace", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-REUSE-RACE");
    env.database.createSessionWorkspace(workspace(env.session, "W-REUSE-RACE", created.path, created.baseCommit, "ACTIVE"));
    const task = preparingTask(env.session, "T-REUSE-RACE");
    env.database.createTask(task);
    class RacingManager extends WorktreeManager {
      override async inspect(
        project: Parameters<WorktreeManager["inspect"]>[0],
        candidate: Parameters<WorktreeManager["inspect"]>[1],
      ): ReturnType<WorktreeManager["inspect"]> {
        const inspected = await super.inspect(project, candidate);
        env.database.updateSessionWorkspace("W-REUSE-RACE", { state: "CLEANING" });
        return inspected;
      }
    }
    const service = new SessionWorkspaceService(
      env.database, new RacingManager(env.config), captureLogger().logger,
    );
    await assert.rejects(service.acquire(task, env.session, env.projects.get("test")), /工作区不可用/u);
    assert.equal(env.database.getTask(task.id)?.workspaceId, null);
    assert.equal(env.database.getSessionWorkspace("W-REUSE-RACE")?.state, "CLEANING");
    await access(created.path);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("restart restores an interrupted cleanup when the worktree is still valid", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-RECOVERY");
    env.database.createSessionWorkspace(workspace(env.session, "W-RECOVERY", created.path, created.baseCommit));

    const result = await env.cleanup.reconcileAfterRestart();

    assert.deepEqual(result, { examined: 1, restored: 1, reconciled: 0, needsReview: 0 });
    assert.equal(env.database.getSessionWorkspace("W-RECOVERY")?.state, "ACTIVE");
    assert.equal(env.database.activeWorkspace(env.session.id)?.id, "W-RECOVERY");
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("restart reconciles an interrupted cleanup when the worktree disappeared", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-MISSING");
    await env.manager.remove(env.projects.get("test"), created, null);
    env.database.createSessionWorkspace(workspace(
      env.session,
      "W-MISSING",
      created.path,
      created.baseCommit,
    ));

    const result = await env.cleanup.reconcileAfterRestart();

    assert.deepEqual(result, { examined: 1, restored: 0, reconciled: 1, needsReview: 0 }, JSON.stringify(env.records));
    assert.equal(env.database.getSessionWorkspace("W-MISSING")?.state, "MISSING");
    assert.equal(env.database.activeWorkspace(env.session.id), null);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("workspace creation intent is durable before Git starts and a failed creation is rolled back", async () => {
  const env = await fixture();
  let observedCreating = false;
  class FailingWorktreeManager extends WorktreeManager {
    override async createFromPlan(
      _project: Parameters<WorktreeManager["createFromPlan"]>[0],
      plan: Parameters<WorktreeManager["createFromPlan"]>[1],
    ): ReturnType<WorktreeManager["createFromPlan"]> {
      const active = env.database.activeWorkspace(env.session.id);
      observedCreating = active?.state === "CREATING" && active.path === plan.path;
      throw new Error("simulated worktree creation failure");
    }
  }
  const timestamp = new Date().toISOString();
  const task: TaskRecord = {
    id: "T-CREATE-ROLLBACK", sessionId: env.session.id, senderId: env.session.senderId,
    projectAlias: "test", prompt: "edit", mode: "edit", status: "PREPARING", phase: "preparing",
    codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
    configRevision: 1, policyDigest: "test", worktreePath: null, worktreeBaseCommit: null,
    resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: timestamp,
    updatedAt: timestamp, startedAt: timestamp, finishedAt: null,
  };
  env.database.createTask(task);
  const service = new SessionWorkspaceService(
    env.database,
    new FailingWorktreeManager(env.config),
    captureLogger().logger,
  );
  try {
    await assert.rejects(
      service.acquire(task, env.session, env.projects.get("test")),
      /simulated worktree creation failure/u,
    );
    assert.equal(observedCreating, true);
    assert.equal(env.database.activeWorkspace(env.session.id), null);
    const retained = env.database.listSessionWorkspaces(env.session.id, 5);
    assert.equal(retained.length, 1);
    assert.equal(retained[0]?.state, "MISSING");
    assert.equal(retained[0]?.cleanupReason, "create-failed-missing");
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("restart rolls back a worktree left in CREATING after Git succeeded", async () => {
  const env = await fixture();
  try {
    const plan = await env.manager.planCreate(env.projects.get("test"), "W-CREATE-INTERRUPTED");
    env.database.createSessionWorkspace(workspace(
      env.session,
      "W-CREATE-INTERRUPTED",
      plan.path,
      plan.baseCommit,
      "CREATING",
    ));
    const created = await env.manager.createFromPlan(env.projects.get("test"), plan);

    const result = await env.cleanup.reconcileAfterRestart();

    assert.deepEqual(result, { examined: 1, restored: 0, reconciled: 1, needsReview: 0 }, JSON.stringify(env.records));
    assert.equal(env.database.getSessionWorkspace("W-CREATE-INTERRUPTED")?.state, "CLEANED");
    assert.equal(env.database.activeWorkspace(env.session.id), null);
    await assert.rejects(access(created.path));
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("legacy cleanup is sender-bound, single-use, and safely removes a clean failed-task worktree", async () => {
  const env = await fixture();
  try {
    const created = await env.manager.create(env.projects.get("test"), "W-LEGACY-FAILED");
    const timestamp = new Date().toISOString();
    const task: TaskRecord = {
      id: "T-LEGACY-FAILED", sessionId: env.session.id, senderId: env.session.senderId,
      projectAlias: "test", prompt: "legacy", mode: "edit", status: "FAILED", phase: "failed",
      codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
      configRevision: 1, policyDigest: "legacy", worktreePath: created.path, worktreeBaseCommit: created.baseCommit,
      resultText: null, errorText: "failed", deliveryStatus: "NOT_STARTED", createdAt: timestamp,
      updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
    };
    env.database.createTask(task);
    env.database.db.prepare(`
      INSERT INTO session_workspaces(
        id,session_id,project_alias,path,base_commit,state,scope,creator_task_id,last_task_id,last_patch_artifact_id,
        dirty_state,source_dirty_at_create,created_at,updated_at,closed_at,cleanup_reason
      ) VALUES(?,?,?,?,?,'NEEDS_REVIEW','LEGACY_TASK',?,?,NULL,'UNKNOWN',0,?,?,NULL,NULL)
    `).run(
      "W-LEGACY-FAILED", env.session.id, "test", created.path, created.baseCommit,
      task.id, task.id, timestamp, timestamp,
    );
    env.database.db.prepare("UPDATE tasks SET workspace_id=?, execution_cwd=? WHERE id=?")
      .run("W-LEGACY-FAILED", created.path, task.id);
    const cleanup = new WorktreeCleanupService(
      env.config, env.database, env.projects, env.manager, captureLogger().logger,
    );

    const preview = cleanup.previewLegacy(env.session);
    assert.deepEqual(preview.tasks.map((item) => item.id), [task.id]);
    await assert.rejects(
      cleanup.confirmLegacy({ ...env.session, senderId: "another-user" }, preview.token),
      /不属于当前会话/u,
    );
    const secondPreview = cleanup.previewLegacy(env.session);
    const result = await cleanup.confirmLegacy(env.session, secondPreview.token);

    assert.deepEqual(result, { examined: 1, removed: 1, reconciled: 0, skipped: [] });
    await assert.rejects(access(created.path));
    assert.equal(env.database.getTask(task.id)?.worktreePath, null);
    assert.equal(env.database.getSessionWorkspace("W-LEGACY-FAILED")?.state, "CLEANED");
    await assert.rejects(cleanup.confirmLegacy(env.session, secondPreview.token), /已过期、已使用/u);
  } finally {
    env.database.close();
    await rm(env.directory, { recursive: true, force: true });
  }
});
