import path from "node:path";
import type { Logger } from "pino";
import type { BridgeConfig } from "../config.js";
import type { ProjectRegistry } from "../domain/projects.js";
import type { SessionRecord, TaskRecord } from "../../../src/domain/types.js";
import { assertExistingPathInside } from "../../../src/security/paths.js";
import { safeError } from "../../../src/security/redaction.js";
import type { HistoricalDatabase as BridgeDatabase } from "../storage/database.js";
import { opaqueId, sha256 } from "../../../src/utils/ids.js";
import type { WorktreeManager } from "./manager.js";

export interface WorktreeCleanupResult {
  examined: number;
  removed: number;
  reconciled: number;
  skipped: Array<{ taskId: string; reason: string }>;
}

export interface LegacyWorktreeCleanupPreview {
  token: string;
  expiresAt: string;
  tasks: TaskRecord[];
  remaining: number;
}

export class WorktreeCleanupService {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
    private readonly manager: WorktreeManager,
    private readonly logger: Logger,
  ) {}

  list(senderId: string, limit = 20): TaskRecord[] {
    return this.database.retainedWorktrees(senderId, limit);
  }

  cleanupForUser(senderId: string): Promise<WorktreeCleanupResult> {
    return this.enqueue(senderId, null);
  }

  previewLegacy(session: SessionRecord): LegacyWorktreeCleanupPreview {
    const all = this.database.retainedWorktrees(session.senderId, 100)
      .filter((task) => task.workspaceId && task.worktreePath && task.worktreeBaseCommit)
      .filter((task) => ["SUCCEEDED", "FAILED", "CANCELLED", "NEEDS_RECONCILIATION"].includes(task.status));
    const tasks = all.slice(0, 20);
    if (tasks.length === 0) throw new Error("当前用户没有可由 Bridge 核验清理的升级前遗留工作树。");
    const token = opaqueId();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    this.database.createLegacyWorkspaceCleanupConfirmation(
      sha256(token),
      session,
      tasks.map((task) => task.workspaceId!),
      expiresAt,
    );
    this.database.audit("worktree.legacy_cleanup.previewed", session.senderId, null, {
      workspaceIds: tasks.map((task) => task.workspaceId),
      remaining: Math.max(0, all.length - tasks.length),
    });
    return { token, expiresAt, tasks, remaining: Math.max(0, all.length - tasks.length) };
  }

  confirmLegacy(session: SessionRecord, token: string): Promise<WorktreeCleanupResult> {
    const operation = this.queue.then(() => this.runTasks(
      this.database.claimLegacyWorkspaceCleanup(sha256(token), session.senderId, session.id),
      session.senderId,
    ));
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  cleanupBefore(before: string): Promise<WorktreeCleanupResult> {
    return this.enqueue(null, before);
  }

  private enqueue(senderId: string | null, before: string | null): Promise<WorktreeCleanupResult> {
    const operation = this.queue.then(() => this.runOnce(senderId, before));
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async runOnce(senderId: string | null, before: string | null): Promise<WorktreeCleanupResult> {
    const candidates = this.database.removableWorktrees(senderId, before);
    return this.runTasks(candidates, senderId);
  }

  private async runTasks(candidates: TaskRecord[], actorId: string | null): Promise<WorktreeCleanupResult> {
    const result: WorktreeCleanupResult = { examined: candidates.length, removed: 0, reconciled: 0, skipped: [] };
    for (const task of candidates) {
      try {
        if (!task.worktreePath || !task.worktreeBaseCommit) throw new Error("Worktree record is incomplete");
        const patches = this.database.listArtifacts(task.id).filter((artifact) => artifact.mimeType === "text/x-diff");
        if (patches.length > 1) throw new Error("Task has more than one patch artifact");
        const patch = patches[0] ?? null;
        if (patch && patch.deliveryStatus !== "DELIVERED") throw new Error("Patch artifact has not been delivered");
        const expectedPatchPath = patch
          ? await assertExistingPathInside(path.join(this.config.stateDir, "tasks"), patch.safePath)
          : null;
        const outcome = await this.manager.remove(
          this.projects.get(task.projectAlias),
          { path: task.worktreePath, baseCommit: task.worktreeBaseCommit },
          expectedPatchPath,
        );
        if (!this.database.clearTaskWorktree(task.id, task.worktreePath)) {
          throw new Error("Worktree record changed during cleanup");
        }
        if (outcome === "removed") result.removed += 1;
        else result.reconciled += 1;
        this.database.audit("worktree.cleaned", actorId, task.id, { outcome });
      } catch (error) {
        const reason = safeError(error);
        if (task.workspaceId) {
          this.database.updateSessionWorkspace(task.workspaceId, {
            state: "NEEDS_REVIEW",
            dirtyState: "UNKNOWN",
            cleanupReason: "legacy-cleanup-validation-failed",
          });
        }
        result.skipped.push({ taskId: task.id, reason });
        this.logger.warn({ taskId: task.id, error: reason }, "Retained worktree was preserved during cleanup");
      }
    }
    return result;
  }
}
