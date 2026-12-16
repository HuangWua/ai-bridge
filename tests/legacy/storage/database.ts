// Write helpers for historical fixtures only. All schema, migration, read and
// recovery operations use the production database and its transaction rules.
import type { SQLInputValue } from "node:sqlite";
import type { MessageCapabilityRecord } from "../presentation/capabilities.js";
import type { ApprovalRecord, CardActionRecord, CardInstanceRecord,
  SessionRecord, SessionWorkspace, TaskRecord } from "../../../src/domain/types.js";
import { BridgeDatabase, type ApprovalApplicationStatus } from "../../../src/storage/database.js";

type Row = Record<string, SQLInputValue>;
const text = (row: Row, key: string) => String(row[key]);

function nextIsoTimestamp(previous: string | null) {
  return new Date(Math.max(Date.now(), (Date.parse(previous ?? "") || 0) + 1)).toISOString();
}

export type CardActionClaimResult =
  | { ok: true; instance: CardInstanceRecord; action: CardActionRecord }
  | { ok: false; reason: "UNKNOWN" | "FORBIDDEN" | "EXPIRED" | "CONSUMED" | "INACTIVE"; instance: CardInstanceRecord | null };

export class HistoricalDatabase extends BridgeDatabase {
  setSessionThread(id: string, threadId: string): void {
    const existing = this.getSession(id);
    this.db.prepare("UPDATE sessions SET codex_thread_id = ?, updated_at = ? WHERE id = ?").run(threadId, nextIsoTimestamp(existing?.updatedAt ?? null), id);
  }

  setSessionModelSelection(id: string, model: string | null, reasoningEffort: string | null): SessionRecord {
    const existing = this.getSession(id);
    this.db.prepare(`
      UPDATE sessions
      SET selected_model=?, selected_reasoning_effort=?, updated_at=?
      WHERE id=?
    `).run(model, reasoningEffort, nextIsoTimestamp(existing?.updatedAt ?? null), id);
    const session = this.getSession(id);
    if (!session) throw new Error(`Session ${id} not found`);
    return session;
  }

  setSessionReasoningEffort(id: string, reasoningEffort: string | null): SessionRecord {
    const existing = this.getSession(id);
    this.db.prepare(`
      UPDATE sessions SET selected_reasoning_effort=?, updated_at=? WHERE id=?
    `).run(reasoningEffort, nextIsoTimestamp(existing?.updatedAt ?? null), id);
    const session = this.getSession(id);
    if (!session) throw new Error(`Session ${id} not found`);
    return session;
  }

  interruptedWorkspaces(): SessionWorkspace[] {
    return (this.db.prepare(`
      SELECT * FROM session_workspaces
      WHERE state IN ('CREATING','CLEANING')
      ORDER BY updated_at, rowid
    `).all() as Row[]).map(row => this.getSessionWorkspace(String(row.id))!);
  }

  createSessionWorkspace(record: SessionWorkspace): SessionWorkspace {
    return this.transaction(() => {
      const session = this.assertSessionActive(record.sessionId);
      const current = this.activeWorkspace(record.sessionId);
      if (current && current.id !== record.id) throw new Error("当前 Bridge 会话已有一个活动编辑工作区。");
      this.db.prepare(`
        INSERT INTO session_workspaces(
          id,session_id,project_alias,path,base_commit,state,scope,creator_task_id,last_task_id,last_patch_artifact_id,
          dirty_state,source_dirty_at_create,created_at,updated_at,closed_at,cleanup_reason
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        record.id, record.sessionId, record.projectAlias, record.path, record.baseCommit, record.state,
        record.scope, record.creatorTaskId, record.lastTaskId, record.lastPatchArtifactId,
        record.dirtyState, record.sourceDirtyAtCreate ? 1 : 0, record.createdAt, record.updatedAt,
        record.closedAt, record.cleanupReason,
      );
      this.db.prepare("UPDATE sessions SET active_workspace_id=?, updated_at=? WHERE id=?")
        .run(record.id, nextIsoTimestamp(session.updatedAt), record.sessionId);
      return this.getSessionWorkspace(record.id)!;
    });
  }

  updateSessionWorkspace(
    id: string,
    patch: Partial<Pick<SessionWorkspace,
      "state" | "lastTaskId" | "lastPatchArtifactId" | "dirtyState" | "closedAt" | "cleanupReason"
    >>,
  ): SessionWorkspace {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    const columns: Record<string, string> = {
      state: "state", lastTaskId: "last_task_id", lastPatchArtifactId: "last_patch_artifact_id",
      dirtyState: "dirty_state", closedAt: "closed_at", cleanupReason: "cleanup_reason",
    };
    if (entries.length > 0) {
      const assignments = entries.map(([key]) => `${columns[key]}=?`).join(", ");
      this.db.prepare(`UPDATE session_workspaces SET ${assignments}, updated_at=? WHERE id=?`)
        .run(...entries.map(([, value]) => value as SQLInputValue), new Date().toISOString(), id);
    }
    const workspace = this.getSessionWorkspace(id);
    if (!workspace) throw new Error(`Workspace ${id} not found`);
    return workspace;
  }

  bindTaskWorkspace(taskId: string, workspaceId: string, cwd: string, creating = false): TaskRecord {
    return this.transaction(() => {
      const workspace = this.getSessionWorkspace(workspaceId);
      if (!workspace || (creating ? workspace.state !== "CREATING" : !["ACTIVE", "REVIEWABLE"].includes(workspace.state))) {
        throw new Error("会话编辑工作区不可用。");
      }
      const now = new Date().toISOString();
      const bound = this.db.prepare(`
        UPDATE tasks SET workspace_id=?, execution_cwd=?, worktree_path=?, worktree_base_commit=?, updated_at=?
        WHERE id=? AND session_id=?
      `).run(workspace.id, cwd, workspace.path, workspace.baseCommit, now, taskId, workspace.sessionId);
      if (bound.changes !== 1) throw new Error("任务与编辑工作区不属于同一会话。");
      const state = creating ? "ACTIVE" : workspace.dirtyState === "CHANGED" ? "REVIEWABLE" : workspace.state;
      this.db.prepare("UPDATE session_workspaces SET state=?, last_task_id=?, updated_at=? WHERE id=?")
        .run(state, taskId, now, workspace.id);
      const task = this.getTask(taskId);
      if (!task) throw new Error(`Task ${taskId} not found`);
      return task;
    });
  }

  workspaceHasActiveTask(workspaceId: string): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM tasks t JOIN session_workspaces w ON w.id=?
      WHERE (t.workspace_id=w.id OR (w.scope='SESSION' AND w.state IN ('ACTIVE','REVIEWABLE')
        AND t.session_id=w.session_id))
        AND t.status IN ('PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED') LIMIT 1
    `).get(workspaceId);
  }

  closeSessionWorkspace(id: string, finalState: Extract<SessionWorkspace["state"], "CLEANED" | "MISSING">, reason: string): SessionWorkspace {
    return this.transaction(() => {
      const workspace = this.getSessionWorkspace(id);
      if (!workspace) throw new Error(`Workspace ${id} not found`);
      if (this.workspaceHasActiveTask(id)) throw new Error("工作区正被活动任务使用，暂不能清理。");
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE session_workspaces SET state=?, dirty_state='CLEAN', closed_at=?, cleanup_reason=?, updated_at=?
        WHERE id=?
      `).run(finalState, now, reason, now, id);
      const session = this.getSession(workspace.sessionId);
      const note = finalState === "MISSING"
        ? "上一个编辑工作区已丢失；Bridge 已停止复用。后续任务将回到项目根目录，下次 /edit 会创建新工作区。"
        : "上一个编辑工作区已清理；后续任务将回到项目根目录，下次 /edit 会创建新工作区。";
      this.db.prepare(`
        UPDATE sessions SET active_workspace_id=NULL, pending_workspace_note=?, updated_at=?
        WHERE id=? AND active_workspace_id=?
      `).run(note, nextIsoTimestamp(session?.updatedAt ?? null), workspace.sessionId, id);
      return this.getSessionWorkspace(id)!;
    });
  }

  peekWorkspaceNote(sessionId: string): string | null {
    return this.getSession(sessionId)?.pendingWorkspaceNote ?? null;
  }

  acknowledgeWorkspaceNote(sessionId: string, expectedNote: string): boolean {
    const result = this.db.prepare(`
      UPDATE sessions SET pending_workspace_note=NULL
      WHERE id=? AND pending_workspace_note=?
    `).run(sessionId, expectedNote);
    return result.changes === 1;
  }

  createWorkspaceCleanupConfirmation(
    tokenHash: string,
    session: SessionRecord,
    workspaceIds: string[],
    expiresAt: string,
  ): void {
    this.transaction(() => {
      this.db.prepare("UPDATE workspace_cleanup_confirmations SET status='EXPIRED' WHERE session_id=? AND kind='SESSION' AND status='PENDING'")
        .run(session.id);
      this.db.prepare(`
        INSERT INTO workspace_cleanup_confirmations(
          token_hash,sender_id,session_id,workspace_ids,kind,status,created_at,expires_at
        ) VALUES(?,?,?,?,'SESSION','PENDING',?,?)
      `).run(tokenHash, session.senderId, session.id, JSON.stringify(workspaceIds), new Date().toISOString(), expiresAt);
    });
  }

  createLegacyWorkspaceCleanupConfirmation(
    tokenHash: string,
    session: SessionRecord,
    workspaceIds: string[],
    expiresAt: string,
  ): void {
    this.transaction(() => {
      this.db.prepare("UPDATE workspace_cleanup_confirmations SET status='EXPIRED' WHERE session_id=? AND kind='LEGACY' AND status='PENDING'")
        .run(session.id);
      this.db.prepare(`
        INSERT INTO workspace_cleanup_confirmations(
          token_hash,sender_id,session_id,workspace_ids,kind,status,created_at,expires_at
        ) VALUES(?,?,?,?,'LEGACY','PENDING',?,?)
      `).run(tokenHash, session.senderId, session.id, JSON.stringify(workspaceIds), new Date().toISOString(), expiresAt);
    });
  }

  claimWorkspaceCleanup(tokenHash: string, senderId: string, sessionId: string): SessionWorkspace[] {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT * FROM workspace_cleanup_confirmations
        WHERE token_hash=? AND sender_id=? AND session_id=? AND kind='SESSION' AND status='PENDING' AND expires_at>?
      `).get(tokenHash, senderId, sessionId, new Date().toISOString()) as Row | undefined;
      if (!row) {
        throw new Error("工作区清理确认已过期、已使用或不属于当前会话；没有执行清理。请重新发送 /cleanup-worktrees。");
      }
      const ids = JSON.parse(text(row, "workspace_ids")) as string[];
      const workspaces = ids.map((id) => {
        const workspace = this.getSessionWorkspace(id);
        if (!workspace || workspace.sessionId !== sessionId || workspace.scope !== "SESSION") {
          throw new Error("待清理工作区已经变化；没有执行清理。请重新查看 /worktrees。");
        }
        if (!["ACTIVE", "REVIEWABLE"].includes(workspace.state)) {
          throw new Error("待清理工作区当前不可安全清理；没有执行清理。");
        }
        if (this.workspaceHasActiveTask(workspace.id)) throw new Error("工作区正被活动任务使用，暂不能清理。");
        return workspace;
      });
      this.db.prepare("UPDATE workspace_cleanup_confirmations SET status='USED' WHERE token_hash=?").run(tokenHash);
      for (const workspace of workspaces) {
        this.db.prepare("UPDATE session_workspaces SET state='CLEANING', updated_at=? WHERE id=?")
          .run(new Date().toISOString(), workspace.id);
      }
      return workspaces.map((workspace) => this.getSessionWorkspace(workspace.id)!);
    });
  }

  claimLegacyWorkspaceCleanup(tokenHash: string, senderId: string, sessionId: string): TaskRecord[] {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT * FROM workspace_cleanup_confirmations
        WHERE token_hash=? AND sender_id=? AND session_id=? AND kind='LEGACY' AND status='PENDING' AND expires_at>?
      `).get(tokenHash, senderId, sessionId, new Date().toISOString()) as Row | undefined;
      if (!row) {
        throw new Error("遗留工作树清理确认已过期、已使用或不属于当前会话；没有执行清理。请重新发送 /cleanup-worktrees legacy。");
      }
      const ids = JSON.parse(text(row, "workspace_ids")) as string[];
      if (ids.length === 0 || ids.length > 20 || new Set(ids).size !== ids.length) {
        throw new Error("遗留工作树清理清单无效；没有执行清理。");
      }
      const tasks = ids.map((id) => {
        const workspace = this.getSessionWorkspace(id);
        if (!workspace || workspace.scope !== "LEGACY_TASK" || ["CLEANED", "MISSING"].includes(workspace.state)) {
          throw new Error("遗留工作树已经变化；没有执行清理。请重新发送 /worktrees。");
        }
        const ownerSession = this.getSession(workspace.sessionId);
        if (!ownerSession || ownerSession.senderId !== senderId) {
          throw new Error("遗留工作树不属于当前用户；没有执行清理。");
        }
        const taskRow = this.db.prepare(`
          SELECT * FROM tasks
          WHERE workspace_id=? AND session_id=? AND sender_id=?
            AND worktree_path=? AND worktree_base_commit IS NOT NULL
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(id, workspace.sessionId, senderId, workspace.path) as Row | undefined;
        if (!taskRow) throw new Error("遗留工作树不属于当前用户或记录不完整；没有执行清理。");
        const task = this.getTask(String(taskRow.id))!;
        if (!["SUCCEEDED", "FAILED", "CANCELLED", "NEEDS_RECONCILIATION"].includes(task.status)) {
          throw new Error("遗留工作树所属任务尚未终结；没有执行清理。");
        }
        return task;
      });
      this.db.prepare("UPDATE workspace_cleanup_confirmations SET status='USED' WHERE token_hash=?").run(tokenHash);
      return tasks;
    });
  }

  retainedWorktreeCount(): number {
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM session_workspaces
        WHERE (scope='SESSION' AND state IN ('CREATING','ACTIVE','REVIEWABLE','NEEDS_REVIEW','CLEANING'))
           OR (scope='LEGACY_TASK' AND state='REVIEWABLE'))
      +
      (SELECT COUNT(*) FROM tasks
        WHERE worktree_path IS NOT NULL AND workspace_id IS NULL
          AND status='SUCCEEDED' AND delivery_status='DELIVERED')
      AS count`).get() as Row;
    return Number(row.count);
  }

  retainedWorktrees(senderId: string, limit = 20): TaskRecord[] {
    return (this.db.prepare(`
      SELECT * FROM tasks
      WHERE sender_id=? AND worktree_path IS NOT NULL
        AND (workspace_id IS NULL OR workspace_id IN (
          SELECT id FROM session_workspaces WHERE scope='LEGACY_TASK'
        ))
      ORDER BY COALESCE(finished_at, created_at) DESC
      LIMIT ?
    `).all(senderId, limit) as Row[]).map(row => this.getTask(String(row.id))!);
  }

  removableWorktrees(senderId: string | null, before: string | null): TaskRecord[] {
    return (this.db.prepare(`
      SELECT * FROM tasks
      WHERE worktree_path IS NOT NULL
        AND worktree_base_commit IS NOT NULL
        AND (workspace_id IS NULL OR workspace_id IN (
          SELECT id FROM session_workspaces WHERE scope='LEGACY_TASK'
        ))
        AND status='SUCCEEDED'
        AND delivery_status='DELIVERED'
        AND finished_at IS NOT NULL
        AND (? IS NULL OR sender_id=?)
        AND (? IS NULL OR finished_at<?)
      ORDER BY finished_at
    `).all(senderId, senderId, before, before) as Row[]).map(row => this.getTask(String(row.id))!);
  }

  clearTaskWorktree(id: string, expectedPath: string): boolean {
    return this.transaction(() => {
      const task = this.getTask(id);
      if (!task || task.worktreePath !== expectedPath) return false;
      const now = new Date().toISOString();
      if (task.workspaceId) {
        this.db.prepare(`
          UPDATE session_workspaces
          SET state='CLEANED', dirty_state='CLEAN', closed_at=?, cleanup_reason='legacy-retention', updated_at=?
          WHERE id=? AND scope='LEGACY_TASK'
        `).run(now, now, task.workspaceId);
      }
      const result = this.db.prepare(`
        UPDATE tasks SET worktree_path=NULL, worktree_base_commit=NULL, updated_at=?
        WHERE id=? AND worktree_path=?
      `).run(now, id, expectedPath);
      return result.changes === 1;
    });
  }

  createApproval(record: ApprovalRecord): void {
    this.db.prepare(`
      INSERT INTO approvals(id, task_id, sender_id, server_request_id, request_type, summary, summary_hash, token_hash, status, created_at, expires_at, resolved_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.taskId, record.senderId, record.serverRequestId, record.requestType, record.summary, record.summaryHash, record.tokenHash, record.status, record.createdAt, record.expiresAt, record.resolvedAt);
  }

  resolveApproval(id: string, senderId: string, expectedHash: string, decision: "APPROVED" | "DENIED"): boolean {
    const now = new Date().toISOString();
    return this.transaction(() => {
      const result = this.db.prepare(`
        UPDATE approvals SET status=?, resolved_at=?
        WHERE id=? AND sender_id=? AND token_hash=? AND status='PENDING' AND expires_at>?
      `).run(decision, now, id, senderId, expectedHash, now);
      if (result.changes !== 1) return false;
      this.db.prepare("INSERT INTO approval_applications(approval_id,status,updated_at) VALUES(?,'PENDING',?)").run(id, now);
      return true;
    });
  }

  claimApprovalApplication(id: string): boolean {
    return this.db.prepare("UPDATE approval_applications SET status='APPLYING',updated_at=? WHERE approval_id=? AND status='PENDING'")
      .run(new Date().toISOString(), id).changes === 1;
  }

  finishApprovalApplication(id: string, status: Exclude<ApprovalApplicationStatus, "PENDING" | "APPLYING">): void {
    this.db.prepare("UPDATE approval_applications SET status=?,updated_at=? WHERE approval_id=? AND status='APPLYING'")
      .run(status, new Date().toISOString(), id);
  }

  expireApproval(id: string): boolean {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE approvals SET status='EXPIRED', resolved_at=?
      WHERE id=? AND status='PENDING'
    `).run(now, id);
    return result.changes === 1;
  }

  orphanPendingApprovals(taskId: string): number {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE approvals SET status='ORPHANED', resolved_at=?
      WHERE task_id=? AND status='PENDING'
    `).run(now, taskId);
    return Number(result.changes);
  }

  createCardInstance(instance: CardInstanceRecord, actions: CardActionRecord[]): void {
    if (actions.length === 0) throw new Error("Interactive card requires at least one action");
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO card_instances(id, bot_id, sender_id, channel_key, session_id, task_id, kind, status, expected_session_updated_at, created_at, expires_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        instance.id, instance.botId, instance.senderId, instance.channelKey, instance.sessionId, instance.taskId,
        instance.kind, instance.status, instance.expectedSessionUpdatedAt, instance.createdAt, instance.expiresAt, instance.updatedAt,
      );
      const insert = this.db.prepare(`
        INSERT INTO card_actions(id, card_instance_id, action_key, sender_id, task_id, kind, target_id, status, created_at, expires_at, resolved_at, last_error)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const action of actions) {
        if (action.cardInstanceId !== instance.id || action.senderId !== instance.senderId || action.taskId !== instance.taskId) {
          throw new Error("Card action does not match its card instance");
        }
        insert.run(
          action.id, action.cardInstanceId, action.actionKey, action.senderId, action.taskId, action.kind,
          action.targetId, action.status, action.createdAt, action.expiresAt, action.resolvedAt, action.lastError,
        );
      }
    });
  }

  claimCardAction(
    cardInstanceId: string,
    actionKey: string,
    senderId: string,
    botId: string,
    channelKey: string,
  ): CardActionClaimResult {
    return this.transaction(() => {
      const instance = this.getCardInstance(cardInstanceId);
      if (!instance) return { ok: false, reason: "UNKNOWN", instance: null };
      if (instance.senderId !== senderId || instance.botId !== botId || instance.channelKey !== channelKey) {
        return { ok: false, reason: "FORBIDDEN", instance };
      }
      const now = new Date().toISOString();
      if (instance.expiresAt <= now) {
        this.db.prepare("UPDATE card_instances SET status='EXPIRED', updated_at=? WHERE id=? AND status='ACTIVE'").run(now, instance.id);
        this.db.prepare("UPDATE card_actions SET status='EXPIRED', resolved_at=? WHERE card_instance_id=? AND status='PENDING'").run(now, instance.id);
        return { ok: false, reason: "EXPIRED", instance: { ...instance, status: "EXPIRED", updatedAt: now } };
      }
      if (instance.status === "CONSUMED") return { ok: false, reason: "CONSUMED", instance };
      if (instance.status !== "ACTIVE") return { ok: false, reason: "INACTIVE", instance };
      const action = this.getCardAction(instance.id, actionKey);
      if (!action) return { ok: false, reason: "UNKNOWN", instance };
      if (action.senderId !== senderId) return { ok: false, reason: "FORBIDDEN", instance };
      if (action.expiresAt <= now) {
        this.db.prepare("UPDATE card_actions SET status='EXPIRED', resolved_at=? WHERE id=? AND status='PENDING'").run(now, action.id);
        return { ok: false, reason: "EXPIRED", instance };
      }
      if (action.status !== "PENDING") return { ok: false, reason: "CONSUMED", instance };
      const claimed = this.db.prepare("UPDATE card_actions SET status='CLAIMED', resolved_at=? WHERE id=? AND status='PENDING'").run(now, action.id);
      if (claimed.changes !== 1) return { ok: false, reason: "CONSUMED", instance };
      this.db.prepare("UPDATE card_actions SET status='SUPERSEDED', resolved_at=? WHERE card_instance_id=? AND id!=? AND status='PENDING'").run(now, instance.id, action.id);
      this.db.prepare("UPDATE card_instances SET status='CONSUMED', updated_at=? WHERE id=? AND status='ACTIVE'").run(now, instance.id);
      return {
        ok: true,
        instance: { ...instance, status: "CONSUMED", updatedAt: now },
        action: { ...action, status: "CLAIMED", resolvedAt: now },
      };
    });
  }

  completeCardAction(id: string, success: boolean, error?: string): void {
    this.db.prepare(`
      UPDATE card_actions SET status=?, resolved_at=?, last_error=? WHERE id=? AND status='CLAIMED'
    `).run(success ? "SUCCEEDED" : "FAILED", new Date().toISOString(), error ?? null, id);
  }

  rotateCardActions(cardInstanceId: string, actions: CardActionRecord[], expiresAt: string): CardInstanceRecord {
    if (actions.length === 0) throw new Error("Refreshed interactive card requires at least one action");
    return this.transaction(() => {
      const instance = this.getCardInstance(cardInstanceId);
      if (!instance) throw new Error("Card instance does not exist");
      const updatedAt = nextIsoTimestamp(instance.updatedAt);
      const insert = this.db.prepare(`
        INSERT INTO card_actions(id, card_instance_id, action_key, sender_id, task_id, kind, target_id, status, created_at, expires_at, resolved_at, last_error)
        VALUES(?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, NULL, NULL)
      `);
      for (const action of actions) {
        if (action.cardInstanceId !== instance.id || action.senderId !== instance.senderId || action.taskId !== instance.taskId) {
          throw new Error("Rotated card action does not match its card instance");
        }
        insert.run(
          action.id, action.cardInstanceId, action.actionKey, action.senderId, action.taskId,
          action.kind, action.targetId, action.createdAt, action.expiresAt,
        );
      }
      this.db.prepare("UPDATE card_instances SET status='ACTIVE', expires_at=?, updated_at=? WHERE id=?")
        .run(expiresAt, updatedAt, instance.id);
      return { ...instance, status: "ACTIVE", expiresAt, updatedAt };
    });
  }

  getMessageCapability(capability: MessageCapabilityRecord["capability"]): MessageCapabilityRecord | null {
    const row = this.db.prepare("SELECT * FROM message_capabilities WHERE capability=?").get(capability) as Row | undefined;
    if (!row) return null;
    return {
      capability,
      status: text(row, "status") as MessageCapabilityRecord["status"],
      source: text(row, "source") as MessageCapabilityRecord["source"],
      observedAt: text(row, "observed_at"),
      expiresAt: text(row, "expires_at"),
      updatedAt: text(row, "updated_at"),
    };
  }

  recordMessageCapability(record: MessageCapabilityRecord): void {
    this.db.prepare(`
      INSERT INTO message_capabilities(capability,status,source,observed_at,expires_at,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(capability) DO UPDATE SET
        status=excluded.status, source=excluded.source, observed_at=excluded.observed_at,
        expires_at=excluded.expires_at, updated_at=excluded.updated_at
    `).run(record.capability, record.status, record.source, record.observedAt, record.expiresAt, record.updatedAt);
  }

  assertPreflightRetryable(task: TaskRecord, session: SessionRecord): void {
    if (task.sessionId !== session.id || task.senderId !== session.senderId || task.projectAlias !== session.projectAlias
      || task.status !== "FAILED" || task.codexTurnId !== null
      || this.taskAuditDetail(task.id, "task.preflight.blocked")?.turnStartAttempted !== false
      || this.taskAuditDetail(task.id, "task.turn.start_intent")) {
      throw new Error("只支持重试当前会话中明确尚未启动模型的受阻任务；已执行、状态不明及历史缺少证据的任务不会自动重做。");
    }
    const claimed = this.taskAuditDetail(task.id, "task.retry.claimed");
    if (claimed) throw new Error(`本条已创建恢复任务 ${String(claimed.retryTaskId)}；请查看该任务，重复命令不会再次执行。`);
    const binding = this.currentThreadBinding(session.id);
    if ((task.threadBindingId ?? null) !== (binding?.id ?? null)) throw new Error("会话上下文已改变，请核对原任务后重新提出请求。");
  }

  createPreflightRetry(original: TaskRecord, record: TaskRecord, session: SessionRecord, freshConversation: boolean): void {
    this.transaction(() => {
      const current = this.getTask(original.id);
      if (!current) throw new Error("原任务不存在");
      this.assertPreflightRetryable(current, session);
      const attachments = this.taskAttachments(current.id);
      for (const file of attachments) {
        if (file.senderId !== session.senderId || file.sessionId !== session.id || file.status !== "AVAILABLE" || file.expiresAt <= new Date().toISOString()) {
          throw new Error("原任务附件已失效，请重新上传后提交；不会混入当前待用附件。");
        }
      }
      this.createTask(record);
      for (const file of attachments) this.db.prepare("INSERT INTO task_attachment_refs(task_id,attachment_id,source,injected,referenced_at) VALUES(?,?,'CONTEXT_REOPEN',1,?)")
        .run(record.id, file.id, new Date().toISOString());
      this.audit("task.retry.claimed", session.senderId, original.id, { retryTaskId: record.id });
      this.audit("task.retry.requested", session.senderId, record.id, { originalTaskId: original.id, freshConversation });
    });
  }
}
