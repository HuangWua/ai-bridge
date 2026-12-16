import type { SessionRecord, TaskRecord } from "../domain/types.js";
import type { BridgeDatabase } from "./database.js";
import { sha256 } from "../utils/ids.js";

export type Question = { question: string; asked: number; expires: number };
export type Choice = { id: string; revision: number; label: string; taskId?: string };
export type ChoiceKind = "status" | "cancel" | "continue" | "file" | "collect" | "attachment" | "skill" | "session";
type Selection = { kind: ChoiceKind; entries: Choice[]; input?: string };

// Waiting protects the original material until the follow-up window closes.
// Expired questions can still be resumed explicitly, after checking the files.
export const protectsTaskInput = `(t.status IN ('QUEUED','PREPARING','RUNNING','WAITING_APPROVAL','CANCEL_REQUESTED')
  OR (t.status='WAITING_INPUT' AND NOT EXISTS (SELECT 1 FROM member_replies mr
    WHERE mr.task_id=t.id AND mr.revision=t.input_revision AND mr.expires_ms<=unixepoch('subsec')*1000)))`;

export class ConversationStore {
  constructor(private readonly database: BridgeDatabase) {}
  private get db() { return this.database.db; }

  begin(task: TaskRecord, userText: string, received = Date.now()) {
    this.db.prepare(`INSERT INTO member_replies(task_id,revision,input_key,user_text,supplement,received_ms,state)
      VALUES(?,0,?,?,'',?,'APPLIED') ON CONFLICT(task_id,revision) DO NOTHING`)
      .run(task.id, sha256(task.inputBatchId ?? task.id), userText, received);
  }

  lastReceived(task: TaskRecord) {
    return Number(this.db.prepare("SELECT received_ms FROM member_replies WHERE task_id=? AND revision=?")
      .get(task.id, task.inputRevision ?? 0)?.received_ms ?? 0);
  }

  latest(session: SessionRecord) {
    // Use the user's latest request, not the time a background delivery was updated.
    const row = this.db.prepare(`SELECT t.id FROM tasks t LEFT JOIN member_replies r
      ON r.task_id=t.id AND r.revision=t.input_revision WHERE t.session_id=? AND t.sender_id=? AND t.project_alias=?
      AND t.mode='analyze' ORDER BY coalesce(r.received_ms,unixepoch(t.created_at,'subsec')*1000) DESC,
      t.created_at DESC,t.rowid DESC LIMIT 1`).get(session.id, session.senderId, session.projectAlias);
    return row ? this.database.getTask(String(row.id)) : null;
  }

  open(session: SessionRecord, includeFinished = false) {
    const ids = this.db.prepare(`SELECT id FROM tasks WHERE session_id=? AND sender_id=? AND project_alias=? AND mode='analyze'
      AND (status IN ('QUEUED','PREPARING','RUNNING','WAITING_INPUT','CANCEL_REQUESTED','NEEDS_RECONCILIATION')
      OR (? AND status='SUCCEEDED')) ORDER BY created_at DESC,rowid DESC`)
      .all(session.id, session.senderId, session.projectAlias, Number(includeFinished));
    return ids.map(row => this.database.getTask(String(row.id))!);
  }

  previousFiles(taskId: string, revision: number) {
    if (!revision) return null;
    const row = this.db.prepare(`SELECT max(outcome='UNCERTAIN') AS uncertain, max(outcome='ACKED') AS sent
      FROM delivery_attempts WHERE task_id=? AND input_revision<? AND artifact_id IS NOT NULL`).get(taskId, revision);
    return row?.uncertain ? "上一版有文件的发送结果还未确认。如收到多个版本，请以本次为准。"
      : row?.sent ? "上一版已有文件发出，请以本次为准。" : null;
  }

  materials(task: TaskRecord) {
    const records = this.database.taskAttachments(task.id);
    const required = Number(this.db.prepare(`SELECT max(material_count) AS n FROM member_replies
      WHERE task_id=? AND revision<?`).get(task.id, task.inputRevision ?? 0)?.n ?? 0);
    const available = required ? records.filter(file => file.status === "AVAILABLE" && Date.parse(file.expiresAt) > Date.now()) : records;
    return { available, missing: Math.max(0, required - available.length), replaced: available.length !== records.length };
  }

  effective(task: TaskRecord) {
    const rows = this.db.prepare(`SELECT user_text,supplement,question,consumed_ms FROM member_replies
      WHERE task_id=? AND revision<=? ORDER BY revision`).all(task.id, task.inputRevision ?? 0);
    const prompt = [task.prompt];
    for (const r of rows) {
      if (r.supplement) prompt.push("用户补充\n" + r.supplement);
      if (r.question && r.consumed_ms !== null) prompt.push("此前待补充的问题\n" + r.question);
    }
    const messages = rows.map(r => String(r.user_text)).filter(Boolean);
    // An interrupted native question may not be in the rollout. Keep its
    // public labels next to the reply, without replaying the entire exchange.
    const reply = rows.at(-2)?.consumed_ms && rows.at(-1)?.supplement ? prompt.slice(-2).join("\n\n") : undefined;
    return { prompt: prompt.join("\n\n"), userText: messages.join("\n\n"), reply };
  }

  /** Only resume if the parked writer is still this session's current binding.
   * A side topic, scope revision or expired question must rebuild from task input. */
  isolate(task: TaskRecord, session: SessionRecord) {
    if (!session.codexThreadId) return false;
    if (this.open(session).some(t => t.id !== task.id && t.status === "WAITING_INPUT" && t.codexThreadId === session.codexThreadId))
      return true;
    if (!task.inputRevision) return false;
    if (task.codexThreadId !== session.codexThreadId || task.threadBindingId !== session.activeThreadBindingId) return true;
    const prior = this.db.prepare('SELECT expires_ms,consumed_ms FROM member_replies WHERE task_id=? AND revision=?')
      .get(task.id, task.inputRevision - 1);
    return !prior?.consumed_ms || Number(prior.expires_ms) <= Number(prior.consumed_ms);
  }

  question(task: TaskRecord): Question | null {
    const row = this.db.prepare(`SELECT question,asked_ms,expires_ms FROM member_replies
      WHERE task_id=? AND revision=? AND question IS NOT NULL AND consumed_ms IS NULL`).get(task.id, task.inputRevision ?? 0);
    return row ? { question: String(row.question), asked: Number(row.asked_ms), expires: Number(row.expires_ms) } : null;
  }

  /** Store only public, validated question text. No request handle survives. */
  park(task: TaskRecord, question: string, ttl: number) {
    return this.database.transaction(() => {
      const asked = Date.now();
      const { available, missing } = this.materials(task);
      const saved = this.db.prepare(`UPDATE member_replies SET question=?,asked_ms=?,expires_ms=?,material_count=?
        WHERE task_id=? AND revision=? AND question IS NULL AND EXISTS
          (SELECT 1 FROM tasks WHERE id=? AND input_revision=? AND status='RUNNING')`)
        .run(question, asked, asked + ttl, available.length + missing, task.id, task.inputRevision ?? 0, task.id, task.inputRevision ?? 0);
      if (!saved.changes) throw new Error("Question superseded");
      return this.database.updateTask(task.id, { status: "WAITING_INPUT", phase: "等待补充" });
    });
  }

  append(task: TaskRecord, key: string, userText: string, supplement: string, received: number,
    maxLength: number, explicit: boolean) {
    const revision = task.inputRevision ?? 0;
    return this.database.transaction(() => {
      const current = this.database.getTask(task.id);
      if (!current || current.inputRevision !== revision || current.status !== task.status
        || !["WAITING_INPUT","QUEUED","PREPARING","RUNNING","SUCCEEDED"].includes(current.status)) throw new Error("Task changed");
      this.database.assertSessionActive(current.sessionId);
      if (current.status === "WAITING_INPUT") {
        const updated = this.db.prepare(`UPDATE member_replies SET consumed_ms=? WHERE task_id=? AND revision=?
          AND question IS NOT NULL AND consumed_ms IS NULL AND (expires_ms>? OR ?)`)
          .run(Date.now(), task.id, revision, Date.now(), Number(explicit));
        if (!updated.changes) throw new Error("Question expired");
      }
      this.db.prepare(`UPDATE member_replies SET state='SUPERSEDED' WHERE task_id=? AND revision=? AND state='PENDING'`)
        .run(task.id, revision);
      this.db.prepare(`INSERT INTO member_replies(task_id,revision,input_key,user_text,supplement,received_ms,state)
        VALUES(?,?,?,?,?,?,'PENDING')`).run(task.id, revision + 1, sha256(key), userText, supplement, received);
      this.db.prepare("UPDATE tasks SET input_revision=input_revision+1,updated_at=? WHERE id=? AND input_revision=?")
        .run(new Date().toISOString(), task.id, revision);
      const next = this.database.getTask(task.id)!;
      if (this.effective(next).prompt.length > maxLength) throw new Error("Supplement too long");
      this.db.prepare(`UPDATE outbox SET status='FAILED',attempts=8,last_error='superseded'
        WHERE task_id=? AND input_revision=? AND (status='PENDING' OR (status='FAILED' AND attempts<8))`).run(task.id, revision);
      return next;
    });
  }

  queue(task: TaskRecord, configRevision: number, policy: string) {
    return this.database.transaction(() => {
      const changed = this.db.prepare(`UPDATE tasks SET config_revision=?,policy_digest=?,result_text=NULL,error_text=NULL,
        delivery_status='NOT_STARTED',finished_at=NULL WHERE id=? AND input_revision=?
        AND status IN ('WAITING_INPUT','QUEUED','RUNNING','PREPARING','SUCCEEDED')`)
        .run(configRevision, policy, task.id, task.inputRevision ?? 0);
      if (!changed.changes) throw new Error("Supplement superseded");
      return this.database.updateTask(task.id, { status: "QUEUED", phase: "等待继续处理" });
    });
  }

  recordEngine(task: TaskRecord, value?: string | null) {
    const version = /^(?:codex-cli )?(\d+\.\d+\.\d+)$/u.exec(value ?? "")?.[1];
    if (!version) return;
    this.db.prepare("UPDATE member_replies SET cli_version=? WHERE task_id=? AND revision=? AND cli_version IS NULL")
      .run(version, task.id, task.inputRevision ?? 0);
  }

  mark(task: TaskRecord, state: "VERIFY" | "APPLIED") {
    this.db.prepare("UPDATE member_replies SET state=? WHERE task_id=? AND revision=? AND state='PENDING'")
      .run(state, task.id, task.inputRevision ?? 0);
  }

  addTime(taskId: string, elapsed: number) {
    this.db.prepare("UPDATE tasks SET execution_ms=execution_ms+? WHERE id=?").run(Math.max(0, Math.round(elapsed)), taskId);
  }

  used(taskId: string, kind: string) {
    return Number(this.db.prepare("SELECT used FROM member_work_budget WHERE task_id=? AND kind=?").get(taskId, kind)?.used ?? 0);
  }

  charge(taskId: string, kind: string, amount: number) {
    if (!amount) return;
    // SQLite validates CHECK before deciding whether an insert conflicts.
    if (amount < 0) {
      if (kind !== "stalled" || !this.db.prepare("UPDATE member_work_budget SET used=used+? WHERE task_id=? AND kind=?")
        .run(amount, taskId, kind).changes) throw new Error("Invalid work budget adjustment");
      return;
    }
    this.db.prepare(`INSERT INTO member_work_budget(task_id,kind,used) VALUES(?,?,?)
      ON CONFLICT(task_id,kind) DO UPDATE SET used=used+excluded.used`).run(taskId, kind, amount);
  }

  setSelection(session: SessionRecord, value: Selection) {
    const now = Date.now();
    this.db.prepare(`INSERT INTO member_choices(session_id,sender_id,kind,choices,created_ms,expires_ms) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET kind=excluded.kind,choices=excluded.choices,
      created_ms=excluded.created_ms,expires_ms=excluded.expires_ms`)
      .run(session.id, session.senderId, value.kind, JSON.stringify(value), now, now + 300_000);
  }
  selection(session: SessionRecord, observed: number) {
    const row = this.db.prepare(`SELECT choices,expires_ms,created_ms FROM member_choices
      WHERE session_id=? AND sender_id=?`).get(session.id, session.senderId);
    if (!row) return {};
    if (Number(row.expires_ms) <= Date.now()) {
      this.clearSelection(session);
      return { stale: true };
    }
    if (Number(row.created_ms) >= observed) return { stale: true };
    return { current: JSON.parse(String(row.choices)) as Selection };
  }
  clearSelection(session: SessionRecord) {
    this.db.prepare("DELETE FROM member_choices WHERE session_id=? AND sender_id=?").run(session.id, session.senderId);
  }
}
