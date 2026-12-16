import path from "node:path";
import type { Logger } from "pino";
import type { BridgeConfig } from "../config.js";
import type { ProjectRegistry } from "../domain/projects.js";
import type { SessionRecord, SessionWorkspace } from "../../../src/domain/types.js";
import { assertExistingPathInside } from "../../../src/security/paths.js";
import { safeError } from "../../../src/security/redaction.js";
import type { HistoricalDatabase as BridgeDatabase } from "../storage/database.js";
import { opaqueId, sha256 } from "../../../src/utils/ids.js";
import type { WorktreeManager } from "./manager.js";

export interface WorkspaceCleanupPreview {
  token: string;
  expiresAt: string;
  workspace: SessionWorkspace;
  patchDelivered: boolean;
}

export interface SessionWorkspaceCleanupResult {
  examined: number;
  removed: number;
  reconciled: number;
  skipped: Array<{ workspaceId: string; reason: string }>;
}

export interface WorkspaceRestartRecoveryResult {
  examined: number;
  restored: number;
  reconciled: number;
  needsReview: number;
}

function pathIsMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    || /(?:已丢失|not found|does not exist)/iu.test(safeError(error));
}

/** Two-step, session-bound cleanup for the one persistent edit workspace. */
export class SessionWorkspaceCleanupService {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
    private readonly manager: WorktreeManager,
    private readonly logger: Logger,
  ) {}

  current(session: SessionRecord): SessionWorkspace | null {
    return this.database.activeWorkspace(session.id);
  }

  async reconcileAfterRestart(): Promise<WorkspaceRestartRecoveryResult> {
    const workspaces = this.database.interruptedWorkspaces().filter((workspace) => workspace.scope === "SESSION");
    const result: WorkspaceRestartRecoveryResult = {
      examined: workspaces.length,
      restored: 0,
      reconciled: 0,
      needsReview: 0,
    };
    for (const workspace of workspaces) {
      if (workspace.state === "CREATING") {
        try {
          const project = this.projects.get(workspace.projectAlias);
          await this.manager.inspect(project, workspace);
          const outcome = await this.manager.remove(project, workspace, null);
          this.database.closeSessionWorkspace(
            workspace.id,
            outcome === "removed" ? "CLEANED" : "MISSING",
            outcome === "removed" ? "create-interrupted-rolled-back" : "create-interrupted-missing",
          );
          result.reconciled += 1;
          this.database.audit("workspace.creation.recovered", null, workspace.lastTaskId, {
            workspaceId: workspace.id,
            outcome,
          });
        } catch (error) {
          if (pathIsMissing(error)) {
            this.database.closeSessionWorkspace(workspace.id, "MISSING", "create-interrupted-missing");
            result.reconciled += 1;
            continue;
          }
          this.database.updateSessionWorkspace(workspace.id, {
            state: "NEEDS_REVIEW",
            dirtyState: "UNKNOWN",
            cleanupReason: "create-interrupted-validation-failed",
          });
          result.needsReview += 1;
          this.logger.warn({ workspaceId: workspace.id, error: safeError(error) }, "Interrupted workspace creation requires manual review");
        }
        continue;
      }
      try {
        await this.manager.inspect(this.projects.get(workspace.projectAlias), workspace);
        const state = workspace.dirtyState === "CLEAN"
          ? "ACTIVE"
          : workspace.dirtyState === "CHANGED" ? "REVIEWABLE" : "NEEDS_REVIEW";
        this.database.updateSessionWorkspace(workspace.id, {
          state,
          cleanupReason: "cleanup-interrupted-restored",
        });
        if (state === "NEEDS_REVIEW") result.needsReview += 1;
        else result.restored += 1;
        this.database.audit("workspace.cleanup.recovered", null, workspace.lastTaskId, {
          workspaceId: workspace.id,
          outcome: state,
        });
      } catch (error) {
        if (pathIsMissing(error)) {
          this.database.closeSessionWorkspace(workspace.id, "MISSING", "cleanup-interrupted-missing");
          result.reconciled += 1;
          this.database.audit("workspace.cleanup.recovered", null, workspace.lastTaskId, {
            workspaceId: workspace.id,
            outcome: "MISSING",
          });
          continue;
        }
        this.database.updateSessionWorkspace(workspace.id, {
          state: "NEEDS_REVIEW",
          dirtyState: "UNKNOWN",
          cleanupReason: "cleanup-interrupted-validation-failed",
        });
        result.needsReview += 1;
        this.logger.warn({ workspaceId: workspace.id, error: safeError(error) }, "Interrupted workspace cleanup requires manual review");
      }
    }
    return result;
  }

  async preview(session: SessionRecord): Promise<WorkspaceCleanupPreview> {
    const workspace = this.database.activeWorkspace(session.id);
    if (!workspace || workspace.scope !== "SESSION") throw new Error("当前会话没有可清理的编辑工作区。");
    if (path.basename(workspace.path) !== workspace.id) throw new Error("工作区路径与资源编号不一致，需要人工检查。");
    if (!["ACTIVE", "REVIEWABLE"].includes(workspace.state)) {
      throw new Error("当前会话工作区需要人工检查，不能直接清理。");
    }
    if (this.database.workspaceHasActiveTask(workspace.id)) throw new Error("工作区正被活动任务使用，暂不能清理。");
    await this.manager.inspect(this.projects.get(workspace.projectAlias), workspace);
    const patchDelivered = await this.expectedPatch(workspace) !== null;
    const token = opaqueId();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    this.database.createWorkspaceCleanupConfirmation(sha256(token), session, [workspace.id], expiresAt);
    this.database.audit("workspace.cleanup.previewed", session.senderId, workspace.lastTaskId, {
      workspaceId: workspace.id,
      dirtyState: workspace.dirtyState,
      patchDelivered,
    });
    return { token, expiresAt, workspace, patchDelivered };
  }

  confirm(session: SessionRecord, token: string): Promise<SessionWorkspaceCleanupResult> {
    return this.enqueue(async () => {
      const workspaces = this.database.claimWorkspaceCleanup(sha256(token), session.senderId, session.id);
      const result: SessionWorkspaceCleanupResult = { examined: workspaces.length, removed: 0, reconciled: 0, skipped: [] };
      for (const workspace of workspaces) {
        try {
          if (path.basename(workspace.path) !== workspace.id) throw new Error("工作区路径与资源编号不一致，需要人工检查。");
          const expectedPatch = await this.expectedPatch(workspace);
          const outcome = await this.manager.remove(
            this.projects.get(workspace.projectAlias),
            workspace,
            expectedPatch,
          );
          this.database.closeSessionWorkspace(
            workspace.id,
            outcome === "removed" ? "CLEANED" : "MISSING",
            outcome === "removed" ? "user-confirmed" : "already-missing",
          );
          if (outcome === "removed") result.removed += 1;
          else result.reconciled += 1;
          this.database.audit("workspace.cleaned", session.senderId, workspace.lastTaskId, {
            workspaceId: workspace.id,
            outcome,
          });
        } catch (error) {
          const reason = safeError(error);
          this.database.updateSessionWorkspace(workspace.id, { state: "NEEDS_REVIEW", dirtyState: "UNKNOWN" });
          result.skipped.push({ workspaceId: workspace.id, reason });
          this.logger.warn({ workspaceId: workspace.id, error: reason }, "Session workspace was preserved during cleanup");
        }
      }
      return result;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async expectedPatch(workspace: SessionWorkspace): Promise<string | null> {
    if (workspace.dirtyState === "CLEAN") return null;
    if (workspace.dirtyState !== "CHANGED" || !workspace.lastPatchArtifactId) {
      throw new Error("工作区内容状态未知或缺少补丁快照，需要人工检查。");
    }
    const artifact = this.database.getArtifact(workspace.lastPatchArtifactId);
    if (!artifact || artifact.mimeType !== "text/x-diff") throw new Error("工作区补丁快照不存在，需要人工检查。");
    if (artifact.deliveryStatus !== "DELIVERED") {
      throw new Error(`最新补丁尚未确认交付；请先发送 /artifacts ${artifact.taskId} 获取，再重试清理。`);
    }
    return assertExistingPathInside(path.join(this.config.stateDir, "tasks"), artifact.safePath);
  }
}
