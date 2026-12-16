import type { Logger } from "pino";
import type { ProjectRecord, SessionRecord, SessionWorkspace, TaskRecord } from "../../../src/domain/types.js";
import { diagnosticError } from "../../../src/diagnostics/error.js";
import { safeError } from "../../../src/security/redaction.js";
import type { HistoricalDatabase as BridgeDatabase } from "../storage/database.js";
import { opaqueId } from "../../../src/utils/ids.js";
import type { WorktreeManager, WorktreeResult } from "../worktree/manager.js";

export interface AcquiredWorkspace {
  cwd: string;
  workspace: SessionWorkspace | null;
  worktree: WorktreeResult | null;
  created: boolean;
}

/** Keeps one reusable edit worktree attached to one Bridge session. */
export class SessionWorkspaceService {
  constructor(
    private readonly database: BridgeDatabase,
    private readonly worktrees: WorktreeManager,
    private readonly logger: Logger,
  ) {}

  async acquire(task: TaskRecord, session: SessionRecord, project: ProjectRecord): Promise<AcquiredWorkspace> {
    const current = this.database.activeWorkspace(session.id);
    if (current) {
      if (current.projectAlias !== project.alias) throw new Error("会话工作区与当前项目不匹配，请先人工检查。");
      if (current.state === "NEEDS_REVIEW") {
        throw new Error("会话编辑工作区需要人工检查；Bridge 已停止复用，避免覆盖尚未确认的内容。");
      }
      if (current.state === "CREATING" || current.state === "CLEANING") {
        throw new Error("会话编辑工作区存在未完成的生命周期操作，请先查看工作区状态。");
      }
      let inspected: WorktreeResult;
      try {
        inspected = await this.worktrees.inspect(project, { path: current.path, baseCommit: current.baseCommit });
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT"
          || /(?:已丢失|not found|does not exist)/iu.test(safeError(error));
        if (missing) this.database.closeSessionWorkspace(current.id, "MISSING", "validation-missing");
        else this.database.updateSessionWorkspace(current.id, {
          state: "NEEDS_REVIEW",
          dirtyState: "UNKNOWN",
        });
        this.logger.error({
          event: "workspace.reuse_failed",
          taskId: task.id,
          workspaceId: current.id,
          error: diagnosticError(error),
        }, "Session workspace failed validation and was preserved for review");
        throw error;
      }
      this.database.bindTaskWorkspace(task.id, current.id, inspected.path);
      const workspace = this.database.getSessionWorkspace(current.id)!;
      return { cwd: inspected.path, workspace, worktree: inspected, created: false };
    }

    if (task.mode !== "edit") {
      this.database.updateTask(task.id, { executionCwd: project.root });
      return { cwd: project.root, workspace: null, worktree: null, created: false };
    }
    if (!project.allowWrite) throw new Error(`项目 ${project.alias} 未允许写入；请先在本机配置中明确开启 allowWrite`);

    const workspaceId = `W-${opaqueId()}`;
    const plan = await this.worktrees.planCreate(project, workspaceId);
    const now = new Date().toISOString();
    const record: SessionWorkspace = {
      id: workspaceId,
      sessionId: session.id,
      projectAlias: project.alias,
      path: plan.path,
      baseCommit: plan.baseCommit,
      state: "CREATING",
      scope: "SESSION",
      creatorTaskId: task.id,
      lastTaskId: task.id,
      lastPatchArtifactId: null,
      dirtyState: "CLEAN",
      sourceDirtyAtCreate: plan.sourceDirty,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      cleanupReason: null,
    };
    this.database.createSessionWorkspace(record);
    let created: WorktreeResult;
    let workspace: SessionWorkspace;
    try {
      created = await this.worktrees.createFromPlan(project, plan);
      this.database.bindTaskWorkspace(task.id, record.id, created.path, true);
      workspace = this.database.getSessionWorkspace(record.id)!;
    } catch (error) {
      await this.worktrees.remove(project, plan, null).then((outcome) => {
        this.database.closeSessionWorkspace(
          record.id,
          outcome === "removed" ? "CLEANED" : "MISSING",
          outcome === "removed" ? "create-rollback" : "create-failed-missing",
        );
      }).catch((cleanupError) => {
        this.database.updateSessionWorkspace(record.id, {
          state: "NEEDS_REVIEW",
          dirtyState: "UNKNOWN",
          cleanupReason: "create-rollback-failed",
        });
        this.logger.error({
          event: "workspace.create_rollback_failed",
          taskId: task.id,
          workspaceId,
          error: diagnosticError(cleanupError),
        }, "A newly created unbound worktree requires manual cleanup");
      });
      throw error;
    }
    try {
      this.database.audit("workspace.created", task.senderId, task.id, {
        workspaceId: workspace.id,
        sourceDirtyAtCreate: workspace.sourceDirtyAtCreate,
      });
    } catch (error) {
      this.logger.warn({
        event: "workspace.created_audit_failed",
        taskId: task.id,
        workspaceId,
        error: diagnosticError(error),
      }, "Session workspace was created but its audit event could not be persisted");
    }
    return { cwd: created.path, workspace, worktree: created, created: true };
  }

  markSnapshot(workspaceId: string, taskId: string, patchArtifactId: string | null, changed: boolean): SessionWorkspace {
    return this.database.updateSessionWorkspace(workspaceId, {
      state: changed ? "REVIEWABLE" : "ACTIVE",
      dirtyState: changed ? "CHANGED" : "CLEAN",
      lastTaskId: taskId,
      lastPatchArtifactId: patchArtifactId,
    });
  }

  markNeedsReview(workspaceId: string, taskId: string): SessionWorkspace {
    return this.database.updateSessionWorkspace(workspaceId, {
      state: "NEEDS_REVIEW",
      dirtyState: "UNKNOWN",
      lastTaskId: taskId,
    });
  }
}
