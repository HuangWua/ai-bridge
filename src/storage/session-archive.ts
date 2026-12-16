import type { ChannelPreferenceScope, BridgeDatabase } from "./database.js";
import type { SessionRecord } from "../domain/types.js";
import { protectsTaskInput } from "./conversation.js";
import { opaqueId, sessionId, sha256 } from "../utils/ids.js";

type Row = Record<string, string | number | null>;

export interface SessionArchivePreview {
  session: SessionRecord;
  blockers: string[];
  failedDeliveries: number;
  token: string | null;
  expiresAt: string | null;
}

export class SessionArchiveRepository {
  constructor(private readonly database: BridgeDatabase) {}

  private scoped(scope: ChannelPreferenceScope, id: string): SessionRecord {
    const session = this.database.getSession(id);
    if (!session || session.installationId !== scope.installationId || session.botId !== scope.botId
      || session.senderId !== scope.senderId || session.channelKey !== scope.channelKey) {
      throw new Error("会话不存在或不属于当前用户与会话通道。");
    }
    return session;
  }

  private count(sql: string, id: string): number {
    const row = this.database.db.prepare(sql).get(id) as Row;
    return Number(row.n);
  }

  blockers(id: string): { reasons: string[]; failedDeliveries: number } {
    const reasons: string[] = [];
    const checks: Array<[string, string]> = [
      ["任务尚未静止", `SELECT count(*) n FROM tasks t WHERE t.session_id=?
        AND (t.status IN ('RECEIVED','NEEDS_RECONCILIATION') OR ${protectsTaskInput})`],
      ["审批或输入申请尚未完成", `SELECT count(*) n FROM approvals a JOIN tasks t ON t.id=a.task_id
        LEFT JOIN approval_applications p ON p.approval_id=a.id
        WHERE t.session_id=? AND (a.status='PENDING' OR p.status IN ('PENDING','APPLYING','UNCERTAIN'))`],
      ["输入批次尚未封口或派发未对账", `SELECT count(*) n FROM input_batches b WHERE b.session_id=?
        AND (b.status IN ('OPEN','WAITING_MEDIA','SEALED') OR
          (b.status='DISPATCHED' AND NOT EXISTS (SELECT 1 FROM tasks t
            WHERE t.input_batch_id=b.id AND t.session_id=b.session_id)))`],
      ["附件仍在接收", `SELECT count(*) n FROM attachment_receipts WHERE session_id=? AND status IN ('RECEIVING','VALIDATING')`],
      ["附件输入快照尚未处理", `SELECT count(*) n FROM attachment_input_snapshots WHERE session_id=? AND status='WAITING'`],
      ["任务交付仍未确定", `SELECT count(*) n FROM tasks WHERE session_id=? AND delivery_status IN ('PENDING','UNCERTAIN')`],
      ["成果交付仍未确定", `SELECT count(*) n FROM artifacts a JOIN tasks t ON t.id=a.task_id
        WHERE t.session_id=? AND a.delivery_status IN ('PENDING','UNCERTAIN')`],
      ["消息发送或回执仍未确定", `SELECT count(*) n FROM outbox o
        LEFT JOIN artifacts a ON a.id=o.artifact_id JOIN tasks t ON t.id=COALESCE(o.task_id,a.task_id)
        WHERE t.session_id=? AND (o.status IN ('PENDING','SENDING','UNCERTAIN') OR (o.status='FAILED' AND o.attempts<8))`],
      ["消息发送尝试仍未确定", `SELECT count(*) n FROM delivery_attempts d
        LEFT JOIN artifacts a ON a.id=d.artifact_id JOIN tasks t ON t.id=COALESCE(d.task_id,a.task_id)
        WHERE t.session_id=? AND d.outcome IN ('SENDING','UNCERTAIN')`],
      ["编辑工作区正在创建或清理", `SELECT count(*) n FROM session_workspaces WHERE session_id=? AND state IN ('CREATING','CLEANING')`],
    ];
    for (const [reason, sql] of checks) if (this.count(sql, id) > 0) reasons.push(reason);
    const session = this.database.getSession(id);
    if (session && this.database.hasPreferenceRollbackConflict(session.senderId)) reasons.push("旧版选择偏好待核对");
    if (session?.activeThreadBindingId) {
      const binding = this.database.getThreadBinding(session.activeThreadBindingId);
      if (!binding || binding.sessionId !== id || binding.state !== "CURRENT") reasons.push("当前 Thread 绑定待核对");
    }
    const failedDeliveries = this.count(`SELECT count(*) n FROM tasks WHERE session_id=? AND delivery_status='FAILED'`, id)
      + this.count(`SELECT count(*) n FROM artifacts a JOIN tasks t ON t.id=a.task_id
        WHERE t.session_id=? AND a.delivery_status='FAILED'`, id)
      + this.count(`SELECT count(*) n FROM outbox o
        LEFT JOIN artifacts a ON a.id=o.artifact_id JOIN tasks t ON t.id=COALESCE(o.task_id,a.task_id)
        WHERE t.session_id=? AND o.status='FAILED' AND o.attempts>=8`, id);
    return { reasons, failedDeliveries };
  }

  private digest(scope: ChannelPreferenceScope, session: SessionRecord): string {
    const db = this.database.db;
    const evidence = [
      [session.lifecycleState, session.updatedAt, session.activeThreadBindingId, session.activeWorkspaceId],
      this.database.getChannelPreference(scope),
      this.database.hasPreferenceRollbackConflict(scope.senderId),
      ...[
        "SELECT id,status,updated_at,delivery_status FROM tasks WHERE session_id=? ORDER BY id",
        "SELECT id,status,updated_at FROM input_batches WHERE session_id=? ORDER BY id",
        "SELECT id,status,attachment_id FROM attachment_receipts WHERE session_id=? ORDER BY id",
        "SELECT id,status,task_id FROM attachment_input_snapshots WHERE session_id=? ORDER BY id",
        "SELECT id,state,updated_at FROM session_workspaces WHERE session_id=? ORDER BY id",
        "SELECT id,state,subscription_state,last_used_at FROM session_thread_bindings WHERE session_id=? ORDER BY id",
        `SELECT a.id,a.status,p.status application_status FROM approvals a JOIN tasks t ON t.id=a.task_id
          LEFT JOIN approval_applications p ON p.approval_id=a.id WHERE t.session_id=? ORDER BY a.id`,
        `SELECT o.id,o.status,o.attempts,o.updated_at FROM outbox o
          LEFT JOIN artifacts a ON a.id=o.artifact_id JOIN tasks t ON t.id=COALESCE(o.task_id,a.task_id)
          WHERE t.session_id=? ORDER BY o.id`,
        `SELECT d.id,d.outcome,d.finished_at FROM delivery_attempts d
          LEFT JOIN artifacts a ON a.id=d.artifact_id JOIN tasks t ON t.id=COALESCE(d.task_id,a.task_id)
          WHERE t.session_id=? ORDER BY d.id`,
        `SELECT a.id,a.delivery_status FROM artifacts a JOIN tasks t ON t.id=a.task_id
          WHERE t.session_id=? ORDER BY a.id`,
      ].map((sql) => db.prepare(sql).all(session.id)),
    ];
    return sha256(JSON.stringify(evidence));
  }

  preview(scope: ChannelPreferenceScope, id: string): SessionArchivePreview {
    return this.database.transaction(() => {
      const session = this.scoped(scope, id);
      if (session.lifecycleState !== "ACTIVE") throw new Error("会话已归档或正在归档；可用原确认码查询进度。");
      const { reasons, failedDeliveries } = this.blockers(id);
      if (reasons.length > 0) return { session, blockers: reasons, failedDeliveries, token: null, expiresAt: null };
      const token = opaqueId();
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      this.database.db.prepare(`UPDATE session_archive_confirmations SET status='EXPIRED'
        WHERE session_id=? AND status='PENDING'`).run(id);
      this.database.db.prepare(`INSERT INTO session_archive_confirmations(
        token_hash,session_id,installation_id,bot_id,sender_id,channel_key,preview_digest,status,
        operation_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?,'PENDING',NULL,?,?)`).run(
        sha256(token), id, scope.installationId, scope.botId, scope.senderId, scope.channelKey,
        this.digest(scope, session), now, expiresAt,
      );
      return { session, blockers: [], failedDeliveries, token, expiresAt };
    });
  }

  begin(scope: ChannelPreferenceScope, id: string, token: string): string {
    return this.database.transaction(() => {
      const session = this.scoped(scope, id);
      const row = this.database.db.prepare(`SELECT * FROM session_archive_confirmations
        WHERE token_hash=? AND session_id=? AND installation_id=? AND bot_id=? AND sender_id=? AND channel_key=?`)
        .get(sha256(token), id, scope.installationId, scope.botId, scope.senderId, scope.channelKey) as Row | undefined;
      if (!row || (row.status !== "PENDING" && row.status !== "USED")) {
        throw new Error("归档确认码无效、已过期或不属于当前会话；请重新预览。");
      }
      if (row.status === "USED") {
        if (row.operation_id && session.archiveOperationId === row.operation_id
          && session.lifecycleState !== "ACTIVE") return String(row.operation_id);
        throw new Error("归档确认码已使用；请重新预览。");
      }
      if (String(row.expires_at) <= new Date().toISOString()) throw new Error("归档确认码已过期；请重新预览。");
      if (session.lifecycleState !== "ACTIVE" || String(row.preview_digest) !== this.digest(scope, session)) {
        throw new Error("会话状态在预览后发生变化；请重新预览归档。");
      }
      const blockers = this.blockers(id).reasons;
      if (blockers.length > 0) throw new Error(`暂不能归档：${blockers.join("、")}。`);
      const operationId = `AR-${opaqueId()}`;
      const now = new Date().toISOString();
      this.database.db.prepare(`UPDATE sessions SET lifecycle_state='ARCHIVING',archive_requested_at=?,
        archive_operation_id=?,archive_error_kind=NULL,updated_at=? WHERE id=? AND lifecycle_state='ACTIVE'`)
        .run(now, operationId, now, id);
      this.database.db.prepare(`UPDATE session_archive_confirmations SET status='USED',operation_id=? WHERE token_hash=?`)
        .run(operationId, sha256(token));
      this.database.audit("session.archive.started", null, null, { sessionId: id, operationId });
      return operationId;
    });
  }

  listArchiving(): SessionRecord[] {
    return (this.database.db.prepare("SELECT id FROM sessions WHERE lifecycle_state='ARCHIVING' ORDER BY archive_requested_at,id")
      .all() as Row[]).flatMap((row) => this.database.getSession(String(row.id)) ?? []);
  }

  markError(id: string, operationId: string, kind: string): void {
    this.database.db.prepare(`UPDATE sessions SET archive_error_kind=?
      WHERE id=? AND archive_operation_id=? AND lifecycle_state='ARCHIVING'`).run(kind, id, operationId);
  }

  finish(id: string, operationId: string, enabledProjectAlias: string): SessionRecord {
    return this.database.transaction(() => {
      const session = this.database.getSession(id);
      if (!session || session.archiveOperationId !== operationId) throw new Error("归档操作编号与会话不匹配。");
      if (session.lifecycleState === "ARCHIVED") return session;
      if (session.lifecycleState !== "ARCHIVING") throw new Error("会话不处于归档中。");
      const blockers = this.blockers(id).reasons;
      if (blockers.length > 0) throw new Error(`归档完成前仍有阻断：${blockers.join("、")}。`);
      const binding = this.database.currentThreadBinding(id);
      if (session.activeThreadBindingId && (!binding || binding.id !== session.activeThreadBindingId)) {
        throw new Error("当前 Thread 绑定待核对，归档保持围栏。");
      }
      if (binding && binding.subscriptionState !== "RELEASED") throw new Error("Codex Thread 订阅尚未确认释放。");
      const scope: ChannelPreferenceScope = {
        installationId: session.installationId, botId: session.botId,
        senderId: session.senderId, channelKey: session.channelKey,
      };
      const preference = this.database.getChannelPreference(scope);
      const isSelected = preference?.projectAlias === session.projectAlias && preference.sessionAlias === session.sessionAlias;
      if (isSelected) {
        const active = this.database.latestActiveSession(scope, enabledProjectAlias, id);
        let fallback = active;
        if (!fallback) {
          const now = new Date().toISOString();
          const newId = sessionId();
          const alias = `session-${newId.slice(2).toLowerCase()}`;
          fallback = {
            id: newId,
            sessionKey: [scope.installationId, scope.botId, scope.senderId, scope.channelKey, enabledProjectAlias, alias].join("|"),
            ...scope, projectAlias: enabledProjectAlias, sessionAlias: alias, codexThreadId: null,
            selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
            lifecycleState: "ACTIVE", createdAt: now, updatedAt: now,
          };
          this.database.createSession(fallback);
        }
        this.database.setChannelPreference(scope, fallback.projectAlias, fallback.sessionAlias);
        this.database.audit("session.archive.fallback", null, null, { sessionId: id, fallbackSessionId: fallback.id });
      }
      if (binding) this.database.endThreadBinding(binding.id, "ARCHIVED", "session-archive");
      const now = new Date().toISOString();
      this.database.db.prepare(`UPDATE sessions SET lifecycle_state='ARCHIVED',archived_at=?,archive_error_kind=NULL,
        active_thread_binding_id=NULL,codex_thread_id=NULL,updated_at=? WHERE id=? AND archive_operation_id=?`)
        .run(now, now, id, operationId);
      this.database.db.prepare(`UPDATE workspace_cleanup_confirmations SET status='EXPIRED'
        WHERE session_id=? AND status='PENDING'`).run(id);
      this.database.db.prepare(`UPDATE attachment_clear_confirmations SET status='EXPIRED'
        WHERE session_id=? AND status='PENDING'`).run(id);
      this.database.audit("session.archive.completed", null, null, { sessionId: id, operationId });
      return this.database.getSession(id)!;
    });
  }

  abort(id: string, operationId: string): SessionRecord {
    return this.database.transaction(() => {
      const session = this.database.getSession(id);
      if (!session || session.lifecycleState !== "ARCHIVING" || session.archiveOperationId !== operationId) {
        throw new Error("归档操作编号或会话状态不匹配；没有解除围栏。");
      }
      const blockers = this.blockers(id).reasons;
      if (blockers.length > 0) throw new Error(`会话仍有未决事项：${blockers.join("、")}。`);
      if (session.activeThreadBindingId) {
        const binding = this.database.getThreadBinding(session.activeThreadBindingId);
        if (!binding || binding.sessionId !== id || binding.state !== "CURRENT") {
          throw new Error("当前 Thread 绑定待核对；没有解除围栏。");
        }
      }
      this.database.db.prepare(`UPDATE sessions SET lifecycle_state='ACTIVE',archive_requested_at=NULL,
        archive_operation_id=NULL,archive_error_kind=NULL,updated_at=? WHERE id=?`)
        .run(new Date().toISOString(), id);
      this.database.audit("session.archive.aborted", null, null, { sessionId: id, operationId });
      return this.database.getSession(id)!;
    });
  }
}
