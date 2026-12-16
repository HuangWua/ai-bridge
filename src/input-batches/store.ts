import type { SQLInputValue } from "node:sqlite";
import type { AttachmentReceipt, TaskMode, TaskRecord } from "../domain/types.js";
import { BridgeDatabase } from "../storage/database.js";
import { sha256 } from "../utils/ids.js";
import { diagnosticRef } from "../diagnostics/error.js";
import { transitionInputBatchState, validateInputBatchConfig } from "./policy.js";
import type {
  InputBatchAggregate,
  InputBatchConfigSnapshot,
  InputBatchIntentKind,
  InputBatchItemRecord,
  InputBatchRecord,
  InputBatchScope,
  InputBatchSealReason,
  InputBatchStatus,
  InputBatchTerminalReason,
} from "./types.js";

type Row = Record<string, SQLInputValue>;

function text(row: Row, key: string): string {
  return String(row[key]);
}

function nullableText(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function timestampMs(value: string, field: string): number {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new RangeError(`${field} must be a valid ISO timestamp`);
  return result;
}

function nonEmpty(value: string, field: string): void {
  if (!value.trim()) throw new TypeError(`${field} must not be empty`);
}

function sameScope(left: InputBatchScope, right: InputBatchScope): boolean {
  return left.installationId === right.installationId
    && left.channelAccountId === right.channelAccountId
    && left.conversationScopeId === right.conversationScopeId
    && left.senderIdentityId === right.senderIdentityId
    && left.projectAlias === right.projectAlias
    && left.bridgeSessionId === right.bridgeSessionId;
}

function batchFromRow(row: Row): InputBatchRecord {
  return {
    id: text(row, "id"),
    scope: {
      installationId: text(row, "installation_id"),
      channelAccountId: text(row, "bot_id"),
      conversationScopeId: text(row, "channel_key"),
      senderIdentityId: text(row, "sender_id"),
      projectAlias: text(row, "project_alias"),
      bridgeSessionId: text(row, "session_id"),
    },
    scopeKeyHash: text(row, "scope_key_hash"),
    status: text(row, "status") as InputBatchStatus,
    revision: Number(row.revision),
    intentKind: text(row, "intent_kind") as InputBatchIntentKind,
    mode: nullableText(row, "mode") as TaskMode | null,
    promptText: nullableText(row, "prompt_text"),
    firstReceivedAt: text(row, "first_received_at"),
    lastReceivedAt: text(row, "last_received_at"),
    quietDeadlineAt: text(row, "quiet_deadline_at"),
    hardDeadlineAt: text(row, "hard_deadline_at"),
    mediaDeadlineAt: nullableText(row, "media_deadline_at"),
    sealReason: nullableText(row, "seal_reason") as InputBatchSealReason | null,
    terminalReason: nullableText(row, "terminal_reason") as InputBatchTerminalReason | null,
    configSnapshot: {
      quietWindowMs: Number(row.quiet_window_ms),
      hardWindowMs: Number(row.hard_window_ms),
      mediaWaitMs: Number(row.media_wait_ms),
      maxItems: Number(row.max_items),
      configRevision: Number(row.config_revision),
    },
  };
}

function itemFromRow(row: Row): InputBatchItemRecord {
  return {
    id: text(row, "id"),
    batchId: text(row, "batch_id"),
    ordinal: Number(row.ordinal),
    inboundUniqueKey: text(row, "inbound_unique_key"),
    partIndex: Number(row.part_index),
    kind: text(row, "kind") as InputBatchItemRecord["kind"],
    textContent: nullableText(row, "text_content"),
    textDigest: nullableText(row, "text_digest"),
    receiptId: nullableText(row, "receipt_id"),
    receivedAt: text(row, "received_at"),
    createdAt: text(row, "created_at"),
  };
}

export interface OpenInputBatchDraft {
  readonly id: string;
  readonly scope: InputBatchScope;
  readonly scopeKeyHash: string;
  readonly intentKind: InputBatchIntentKind;
  readonly mode: TaskMode | null;
  readonly configSnapshot: InputBatchConfigSnapshot;
}

export interface InputBatchInboundClaim {
  readonly uniqueKey: string;
  readonly compatibilityKey?: string;
  readonly senderId: string;
  readonly messageId: string;
  readonly messageType: string;
  /** Platform receipt time retained for diagnostics; acceptedAt drives deadlines. */
  readonly receivedAt: string;
}

export type InputBatchItemDraft =
  | {
      readonly id: string;
      readonly partIndex: number;
      readonly kind: "TEXT";
      readonly textContent: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly partIndex: number;
      readonly kind: "ATTACHMENT";
      readonly receiptId: string;
      readonly receivedAt: string;
    };

export interface SealInputBatchCommand {
  readonly batchId: string;
  readonly expectedRevision: number;
  readonly reason: InputBatchSealReason;
  readonly targetStatus: "WAITING_MEDIA" | "SEALED";
  readonly promptText: string | null;
  readonly mode: TaskMode | null;
  readonly mediaDeadlineAt: string | null;
  readonly sealedAt: string;
}

export interface AcceptInboundCommand {
  readonly batch: OpenInputBatchDraft;
  readonly inbound: InputBatchInboundClaim;
  readonly items: readonly InputBatchItemDraft[];
  readonly receipts?: readonly AttachmentReceipt[];
  /** Bridge clock time used for ordering and deadline calculation. */
  readonly acceptedAt: string;
  /** Required only when this event atomically rolls an expired/full OPEN batch. */
  readonly rollover?: SealInputBatchCommand;
}

export type AcceptInboundResult =
  | { readonly kind: "ACCEPTED"; readonly aggregate: InputBatchAggregate; readonly created: boolean; readonly rolledBatchId: string | null }
  | { readonly kind: "DUPLICATE"; readonly inboundUniqueKey: string; readonly batchId: string | null }
  | { readonly kind: "REQUIRES_SEAL"; readonly aggregate: InputBatchAggregate; readonly reason: InputBatchSealReason };

export type SealInputBatchResult =
  | { readonly kind: "SEALED"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "CONFLICT"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "NOT_FOUND" };

export interface ResolveInputBatchMediaCommand {
  readonly batchId: string;
  readonly expectedRevision: number;
  readonly resolvedAt: string;
}

export type ResolveInputBatchMediaResult =
  | { readonly kind: "SEALED"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "CONFLICT"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "NOT_FOUND" };

export interface FinalizeInputBatchCommand {
  readonly batchId: string;
  readonly expectedRevision: number;
  readonly targetStatus: "STORED" | "FAILED" | "CANCELLED" | "INTERRUPTED";
  readonly terminalReason: InputBatchTerminalReason | null;
  readonly terminalAt: string;
}

export type FinalizeInputBatchResult =
  | { readonly kind: "FINALIZED"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "CONFLICT"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "NOT_FOUND" };

export interface DispatchInputBatchCommand {
  readonly canStartImmediately?: boolean;
  readonly batchId: string;
  readonly expectedRevision: number;
  readonly task: TaskRecord;
  readonly dispatchedAt: string;
  readonly admission: {
    readonly maxQueuedTasks: number;
    readonly maxAttachmentsPerTask: number;
    readonly maxTotalAttachmentBytes: number;
  };
}

export type DispatchInputBatchResult =
  | { readonly kind: "DISPATCHED"; readonly task: TaskRecord; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "EXISTING"; readonly task: TaskRecord; readonly aggregate: InputBatchAggregate }
  | {
      readonly kind: "REJECTED";
      readonly reason: Extract<InputBatchTerminalReason, "QUEUE_CAPACITY" | "POLICY_CHANGED">;
      readonly aggregate: InputBatchAggregate;
    }
  | { readonly kind: "CONFLICT"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "NOT_EXECUTABLE"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "NOT_FOUND" };

export interface InputBatchRecoverySummary {
  readonly examined: number;
  readonly interrupted: number;
  readonly repairedDispatched: number;
  readonly failedInconsistent: number;
}

export interface InputBatchRetentionSummary {
  readonly examined: number;
  readonly deleted: number;
  readonly retainedByReference: number;
}

class InputBatchDispatchRejected extends Error {
  constructor(readonly reason: Extract<InputBatchTerminalReason, "QUEUE_CAPACITY" | "POLICY_CHANGED">) {
    super(reason);
    this.name = "InputBatchDispatchRejected";
  }
}

export interface InputBatchStore {
  findInboundClaim(uniqueKey: string): { readonly batchId: string | null } | null;
  acceptInbound(command: AcceptInboundCommand): AcceptInboundResult;
  getOpenByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchRecord | null;
  getCurrentByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchAggregate | null;
  getLatestByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchAggregate | null;
  getById(batchId: string): InputBatchAggregate | null;
  trySeal(command: SealInputBatchCommand): SealInputBatchResult;
  resolveMedia(command: ResolveInputBatchMediaCommand): ResolveInputBatchMediaResult;
  finalize(command: FinalizeInputBatchCommand): FinalizeInputBatchResult;
  dispatch(command: DispatchInputBatchCommand): DispatchInputBatchResult;
  recoverOnStartup(recoveredAt: string): InputBatchRecoverySummary;
  interruptForShutdown(stoppedAt: string): InputBatchRecoverySummary;
  deleteTerminalBefore(cutoffAt: string): InputBatchRetentionSummary;
}

export class SqliteInputBatchStore implements InputBatchStore {
  constructor(private readonly database: BridgeDatabase) {}

  findInboundClaim(uniqueKey: string): { readonly batchId: string | null } | null {
    const row = this.database.db.prepare(
      "SELECT input_batch_id FROM inbound_messages WHERE unique_key=?",
    ).get(uniqueKey) as Row | undefined;
    return row ? { batchId: nullableText(row, "input_batch_id") } : null;
  }

  getOpenByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchRecord | null {
    const row = this.database.db.prepare(
      "SELECT * FROM input_batches WHERE scope_key_hash=? AND status='OPEN'",
    ).get(scopeKeyHash) as Row | undefined;
    if (!row) return null;
    const batch = batchFromRow(row);
    this.assertScope(batch, scope, scopeKeyHash);
    return batch;
  }

  getCurrentByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchAggregate | null {
    const rows = this.database.db.prepare(`
      SELECT id FROM input_batches
      WHERE scope_key_hash=? AND status IN ('OPEN','WAITING_MEDIA','SEALED')
      ORDER BY CASE status WHEN 'OPEN' THEN 0 WHEN 'WAITING_MEDIA' THEN 1 ELSE 2 END,
               first_received_at DESC, rowid DESC
    `).all(scopeKeyHash) as Row[];
    for (const row of rows) {
      const aggregate = this.getById(text(row, "id"));
      if (aggregate && sameScope(aggregate.batch.scope, scope)) return aggregate;
    }
    return null;
  }

  getLatestByScope(scope: InputBatchScope, scopeKeyHash: string): InputBatchAggregate | null {
    const row = this.database.db.prepare(`
      SELECT id FROM input_batches
      WHERE scope_key_hash=?
        AND installation_id=?
        AND bot_id=?
        AND channel_key=?
        AND sender_id=?
        AND project_alias=?
        AND session_id=?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(
      scopeKeyHash,
      scope.installationId,
      scope.channelAccountId,
      scope.conversationScopeId,
      scope.senderIdentityId,
      scope.projectAlias,
      scope.bridgeSessionId,
    ) as Row | undefined;
    if (!row) return null;
    const aggregate = this.getById(text(row, "id"));
    if (aggregate) this.assertScope(aggregate.batch, scope, scopeKeyHash);
    return aggregate;
  }

  getById(batchId: string): InputBatchAggregate | null {
    const row = this.database.db.prepare("SELECT * FROM input_batches WHERE id=?").get(batchId) as Row | undefined;
    if (!row) return null;
    const items = (this.database.db.prepare(
      "SELECT * FROM input_batch_items WHERE batch_id=? ORDER BY ordinal",
    ).all(batchId) as Row[]).map(itemFromRow);
    const task = this.database.db.prepare("SELECT id FROM tasks WHERE input_batch_id=?").get(batchId) as Row | undefined;
    return {
      batch: batchFromRow(row),
      items,
      eventCount: new Set(items.map((item) => item.inboundUniqueKey)).size,
      taskId: task ? text(task, "id") : null,
      createdAt: text(row, "created_at"),
      updatedAt: text(row, "updated_at"),
      sealedAt: nullableText(row, "sealed_at"),
      terminalAt: nullableText(row, "terminal_at"),
    };
  }

  acceptInbound(command: AcceptInboundCommand): AcceptInboundResult {
    this.validateAcceptCommand(command);
    return this.database.transaction(() => {
      const priorInbound = this.findInboundClaim(command.inbound.uniqueKey)
        ?? (command.inbound.compatibilityKey && this.findInboundClaim(command.inbound.compatibilityKey));
      if (priorInbound) {
        return {
          kind: "DUPLICATE",
          inboundUniqueKey: command.inbound.uniqueKey,
          batchId: priorInbound.batchId,
        };
      }

      this.assertSessionScope(command.batch.scope);
      this.database.assertSessionActive(command.batch.scope.bridgeSessionId);
      let open = this.openAggregate(command.batch.scopeKeyHash);
      if (open) this.assertScope(open.batch, command.batch.scope, command.batch.scopeKeyHash);

      const acceptedAtMs = timestampMs(command.acceptedAt, "acceptedAt");
      let requiredReason: InputBatchSealReason | null = null;
      if (open) {
        if (acceptedAtMs >= timestampMs(open.batch.hardDeadlineAt, "hardDeadlineAt")) requiredReason = "HARD_TIMEOUT";
        else if (open.batch.intentKind === "EXECUTION"
          && acceptedAtMs >= timestampMs(open.batch.quietDeadlineAt, "quietDeadlineAt")) requiredReason = "QUIET_TIMEOUT";
        else if (open.eventCount + 1 > open.batch.configSnapshot.maxItems) requiredReason = "CAPACITY";
        // maxPromptChars is a runtime-wide invariant until config schema V6 is
        // introduced. The Coordinator supplies this CAS-protected capacity
        // rollover after measuring persisted and incoming prompt segments.
        else if (command.rollover?.reason === "CAPACITY") requiredReason = "CAPACITY";
      }

      let rolledBatchId: string | null = null;
      if (open && requiredReason) {
        if (!command.rollover) return { kind: "REQUIRES_SEAL", aggregate: open, reason: requiredReason };
        if (command.rollover.batchId !== open.batch.id
          || command.rollover.expectedRevision !== open.batch.revision
          || command.rollover.reason !== requiredReason) {
          throw new Error("Input Batch rollover does not match the current OPEN batch");
        }
        const sealed = this.sealWithinTransaction(command.rollover, open);
        if (!sealed) throw new Error("Input Batch rollover lost its compare-and-swap");
        rolledBatchId = open.batch.id;
        open = null;
      } else if (command.rollover) {
        throw new Error("Input Batch rollover was supplied when no rollover is required");
      }

      let batchId: string;
      let created: boolean;
      let ordinal = 0;
      if (open) {
        if (acceptedAtMs < timestampMs(open.batch.lastReceivedAt, "lastReceivedAt")) {
          throw new RangeError("acceptedAt must not precede the last accepted input");
        }
        const nextIntent: InputBatchIntentKind = open.batch.intentKind === "EXECUTION" || command.batch.intentKind === "EXECUTION"
          ? "EXECUTION"
          : "ATTACHMENT_ONLY";
        const nextMode = command.batch.mode ?? open.batch.mode;
        const quietDeadlineAt = new Date(acceptedAtMs + open.batch.configSnapshot.quietWindowMs).toISOString();
        const changed = this.database.db.prepare(`
          UPDATE input_batches
          SET last_received_at=?,quiet_deadline_at=?,intent_kind=?,mode=?,revision=revision+1,updated_at=?
          WHERE id=? AND status='OPEN' AND revision=?
        `).run(
          command.acceptedAt, quietDeadlineAt, nextIntent, nextMode, command.acceptedAt,
          open.batch.id, open.batch.revision,
        );
        if (changed.changes !== 1) throw new Error("Input Batch append lost its compare-and-swap");
        batchId = open.batch.id;
        created = false;
        ordinal = open.items.length;
      } else {
        const config = command.batch.configSnapshot;
        const quietDeadlineAt = new Date(acceptedAtMs + config.quietWindowMs).toISOString();
        const hardDeadlineAt = new Date(acceptedAtMs + config.hardWindowMs).toISOString();
        this.database.db.prepare(`
          INSERT INTO input_batches(
            id,scope_key_hash,installation_id,bot_id,sender_id,channel_key,project_alias,session_id,
            status,revision,intent_kind,mode,prompt_text,seal_reason,terminal_reason,
            first_received_at,last_received_at,quiet_deadline_at,hard_deadline_at,media_deadline_at,
            quiet_window_ms,hard_window_ms,media_wait_ms,max_items,config_revision,
            created_at,updated_at,sealed_at,terminal_at
          ) VALUES(?,?,?,?,?,?,?,?,'OPEN',1,?,?,NULL,NULL,NULL,?,?,?,?,NULL,?,?,?,?,?,?,?,NULL,NULL)
        `).run(
          command.batch.id, command.batch.scopeKeyHash,
          command.batch.scope.installationId, command.batch.scope.channelAccountId,
          command.batch.scope.senderIdentityId, command.batch.scope.conversationScopeId,
          command.batch.scope.projectAlias, command.batch.scope.bridgeSessionId,
          command.batch.intentKind, command.batch.mode,
          command.acceptedAt, command.acceptedAt, quietDeadlineAt, hardDeadlineAt,
          config.quietWindowMs, config.hardWindowMs, config.mediaWaitMs, config.maxItems, config.configRevision,
          command.acceptedAt, command.acceptedAt,
        );
        batchId = command.batch.id;
        created = true;
      }

      this.database.db.prepare(`
        INSERT INTO inbound_messages(
          unique_key,sender_id,message_id,message_type,received_at,status,input_batch_id,processed_at
        ) VALUES(?,?,?,?,?,'BATCHED',?,?)
      `).run(
        command.inbound.uniqueKey, command.inbound.senderId, command.inbound.messageId,
        command.inbound.messageType, command.inbound.receivedAt, batchId, command.acceptedAt,
      );
      if (command.inbound.compatibilityKey) {
        this.database.reserveInboundCompatibilityKey(command.inbound.compatibilityKey, command.inbound.senderId);
      }
      this.persistReceipts(command, acceptedAtMs);
      const orderedItems = [...command.items].sort((left, right) => left.partIndex - right.partIndex);
      for (const [index, item] of orderedItems.entries()) {
        const textContent = item.kind === "TEXT" ? item.textContent : null;
        this.database.db.prepare(`
          INSERT INTO input_batch_items(
            id,batch_id,ordinal,inbound_unique_key,part_index,kind,text_content,text_digest,receipt_id,received_at,created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          item.id, batchId, ordinal + index + 1, command.inbound.uniqueKey, item.partIndex, item.kind,
          textContent, textContent === null ? null : sha256(textContent), item.kind === "ATTACHMENT" ? item.receiptId : null,
          item.receivedAt, command.acceptedAt,
        );
      }
      const aggregate = this.getById(batchId);
      if (!aggregate) throw new Error("Accepted Input Batch disappeared before commit");
      return { kind: "ACCEPTED", aggregate, created, rolledBatchId };
    });
  }

  trySeal(command: SealInputBatchCommand): SealInputBatchResult {
    this.validateSealCommand(command);
    return this.database.transaction(() => {
      const aggregate = this.getById(command.batchId);
      if (!aggregate) return { kind: "NOT_FOUND" };
      if (aggregate.batch.status !== "OPEN" || aggregate.batch.revision !== command.expectedRevision) {
        return { kind: "CONFLICT", aggregate };
      }
      if (!this.sealWithinTransaction(command, aggregate)) {
        const current = this.getById(command.batchId);
        if (!current) return { kind: "NOT_FOUND" };
        return { kind: "CONFLICT", aggregate: current };
      }
      const sealed = this.getById(command.batchId);
      if (!sealed) throw new Error("Sealed Input Batch disappeared before commit");
      return { kind: "SEALED", aggregate: sealed };
    });
  }

  resolveMedia(command: ResolveInputBatchMediaCommand): ResolveInputBatchMediaResult {
    timestampMs(command.resolvedAt, "resolvedAt");
    return this.database.transaction(() => {
      const aggregate = this.getById(command.batchId);
      if (!aggregate) return { kind: "NOT_FOUND" };
      if (aggregate.batch.status !== "WAITING_MEDIA" || aggregate.batch.revision !== command.expectedRevision) {
        return { kind: "CONFLICT", aggregate };
      }
      const transition = transitionInputBatchState(
        { status: aggregate.batch.status, revision: aggregate.batch.revision },
        "SEALED",
      );
      if (!transition.ok) return { kind: "CONFLICT", aggregate };
      const changed = this.database.db.prepare(`
        UPDATE input_batches
        SET status='SEALED',revision=?,media_deadline_at=NULL,updated_at=?
        WHERE id=? AND status='WAITING_MEDIA' AND revision=?
      `).run(
        transition.state.revision, command.resolvedAt, command.batchId, command.expectedRevision,
      );
      if (changed.changes !== 1) {
        const current = this.getById(command.batchId);
        if (!current) return { kind: "NOT_FOUND" };
        return { kind: "CONFLICT", aggregate: current };
      }
      const sealed = this.getById(command.batchId);
      if (!sealed) throw new Error("Media-ready Input Batch disappeared before commit");
      return { kind: "SEALED", aggregate: sealed };
    });
  }

  finalize(command: FinalizeInputBatchCommand): FinalizeInputBatchResult {
    timestampMs(command.terminalAt, "terminalAt");
    if (["FAILED", "INTERRUPTED"].includes(command.targetStatus) && !command.terminalReason) {
      throw new TypeError(`${command.targetStatus} requires a public terminalReason`);
    }
    if (command.targetStatus === "STORED"
      && command.terminalReason !== null
      && command.terminalReason !== "PARTIAL_ATTACHMENT_FAILURE") {
      throw new TypeError("STORED only permits PARTIAL_ATTACHMENT_FAILURE as terminalReason");
    }
    if (command.targetStatus === "CANCELLED" && command.terminalReason) {
      throw new TypeError("CANCELLED must not carry a failure terminalReason");
    }
    return this.database.transaction(() => {
      const aggregate = this.getById(command.batchId);
      if (!aggregate) return { kind: "NOT_FOUND" };
      if (aggregate.batch.revision !== command.expectedRevision) return { kind: "CONFLICT", aggregate };
      const transition = transitionInputBatchState(
        { status: aggregate.batch.status, revision: aggregate.batch.revision },
        command.targetStatus,
      );
      if (!transition.ok) return { kind: "CONFLICT", aggregate };
      const changed = this.database.db.prepare(`
        UPDATE input_batches
        SET status=?,revision=?,terminal_reason=?,prompt_text=NULL,media_deadline_at=NULL,
            updated_at=?,terminal_at=?
        WHERE id=? AND status=? AND revision=?
      `).run(
        command.targetStatus, transition.state.revision, command.terminalReason,
        command.terminalAt, command.terminalAt,
        command.batchId, aggregate.batch.status, command.expectedRevision,
      );
      if (changed.changes !== 1) {
        const current = this.getById(command.batchId);
        if (!current) return { kind: "NOT_FOUND" };
        return { kind: "CONFLICT", aggregate: current };
      }
      this.scrubText(command.batchId);
      const finalized = this.getById(command.batchId);
      if (!finalized) throw new Error("Finalized Input Batch disappeared before commit");
      return { kind: "FINALIZED", aggregate: finalized };
    });
  }

  dispatch(command: DispatchInputBatchCommand): DispatchInputBatchResult {
    timestampMs(command.dispatchedAt, "dispatchedAt");
    this.validateDispatchAdmission(command.admission);
    try {
      return this.database.transaction(() => {
        const existingRow = this.database.db.prepare("SELECT id FROM tasks WHERE input_batch_id=?")
          .get(command.batchId) as Row | undefined;
        if (existingRow) {
          const existing = this.database.getTask(text(existingRow, "id"));
          const aggregate = this.getById(command.batchId);
          if (!existing || !aggregate) throw new Error("Input Batch task linkage is inconsistent");
          return { kind: "EXISTING", task: existing, aggregate };
        }

        const aggregate = this.getById(command.batchId);
        if (!aggregate) return { kind: "NOT_FOUND" };
        if (aggregate.batch.status !== "SEALED" || aggregate.batch.revision !== command.expectedRevision) {
          return { kind: "CONFLICT", aggregate };
        }
        const session = this.database.assertSessionActive(aggregate.batch.scope.bridgeSessionId);
        if (!aggregate.batch.promptText || !aggregate.batch.mode) return { kind: "NOT_EXECUTABLE", aggregate };
        this.assertTaskMatchesBatch(command.task, aggregate.batch);
        const member = session.sessionAlias.startsWith("member-");
        // Same-task supplements are resolved before dispatch. Independent
        // questions share the queue, including when the sender already has work.
        // A queue full of one sender's later questions cannot consume a free execution slot.
        const queued = member ? this.database.queuedCount("member", session) : this.database.queuedCount();
        if (queued >= command.admission.maxQueuedTasks && !(member && command.canStartImmediately)) {
          throw new InputBatchDispatchRejected("QUEUE_CAPACITY");
        }
        if (command.task.mode !== "analyze") throw new InputBatchDispatchRejected("POLICY_CHANGED");

        const snapshot = this.database.captureAttachmentInputForBatch(
          command.batchId,
          aggregate.batch.scope.senderIdentityId,
          aggregate.batch.scope.bridgeSessionId,
          command.dispatchedAt,
        );
        const inputs = this.database.snapshotAttachments(
          snapshot.id,
          aggregate.batch.scope.senderIdentityId,
          aggregate.batch.scope.bridgeSessionId,
        );
        if (inputs.length > command.admission.maxAttachmentsPerTask
          || inputs.reduce((sum, item) => sum + item.sizeBytes, 0) > command.admission.maxTotalAttachmentBytes) {
          throw new InputBatchDispatchRejected("POLICY_CHANGED");
        }

        const task: TaskRecord = { ...command.task, inputBatchId: command.batchId };
        this.database.createTask(task, snapshot.id);
        const changed = this.database.db.prepare(`
          UPDATE input_batches
          SET status='DISPATCHED',revision=revision+1,prompt_text=NULL,media_deadline_at=NULL,
              updated_at=?,terminal_at=?
          WHERE id=? AND status='SEALED' AND revision=?
        `).run(command.dispatchedAt, command.dispatchedAt, command.batchId, command.expectedRevision);
        if (changed.changes !== 1) throw new Error("Input Batch dispatch lost its compare-and-swap");
        this.scrubText(command.batchId);

        const storedTask = this.database.getTask(task.id);
        const dispatched = this.getById(command.batchId);
        if (!storedTask || !dispatched) throw new Error("Dispatched Input Batch linkage is incomplete");
        return { kind: "DISPATCHED", task: storedTask, aggregate: dispatched };
      });
    } catch (error) {
      if (!(error instanceof InputBatchDispatchRejected)) throw error;
      const aggregate = this.getById(command.batchId);
      if (!aggregate) return { kind: "NOT_FOUND" };
      return { kind: "REJECTED", reason: error.reason, aggregate };
    }
  }

  recoverOnStartup(recoveredAt: string): InputBatchRecoverySummary {
    return this.reconcileUnfinished(recoveredAt, "RECOVERY_INTERRUPTED", true);
  }

  interruptForShutdown(stoppedAt: string): InputBatchRecoverySummary {
    return this.reconcileUnfinished(stoppedAt, "SERVICE_STOPPED", false);
  }

  deleteTerminalBefore(cutoffAt: string): InputBatchRetentionSummary {
    timestampMs(cutoffAt, "cutoffAt");
    return this.database.transaction(() => {
      const rows = this.database.db.prepare(`
        SELECT b.id,
               CASE WHEN EXISTS(SELECT 1 FROM tasks t WHERE t.input_batch_id=b.id)
                       OR EXISTS(
                         SELECT 1 FROM attachment_input_snapshots s
                         WHERE s.input_batch_id=b.id AND s.task_id IS NOT NULL
                       )
                    THEN 1 ELSE 0 END AS retained_by_reference
        FROM input_batches b
        WHERE b.status IN ('DISPATCHED','STORED','FAILED','CANCELLED','INTERRUPTED')
          AND b.updated_at<?
        ORDER BY b.updated_at,b.rowid
      `).all(cutoffAt) as Row[];
      let deleted = 0;
      let retainedByReference = 0;
      for (const row of rows) {
        const batchId = text(row, "id");
        if (Number(row.retained_by_reference) === 1) {
          retainedByReference += 1;
          continue;
        }
        this.database.db.prepare(
          "DELETE FROM attachment_input_snapshots WHERE input_batch_id=?",
        ).run(batchId);
        this.database.db.prepare("DELETE FROM input_batch_items WHERE batch_id=?").run(batchId);
        this.database.db.prepare(
          "UPDATE inbound_messages SET input_batch_id=NULL WHERE input_batch_id=?",
        ).run(batchId);
        const removed = this.database.db.prepare(
          `DELETE FROM input_batches
           WHERE id=? AND status IN ('DISPATCHED','STORED','FAILED','CANCELLED','INTERRUPTED')`,
        ).run(batchId);
        deleted += Number(removed.changes);
      }
      return { examined: rows.length, deleted, retainedByReference };
    });
  }

  private validateDispatchAdmission(admission: DispatchInputBatchCommand["admission"]): void {
    for (const [field, value] of Object.entries(admission)) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`admission.${field} must be a positive safe integer`);
      }
    }
  }

  private reconcileUnfinished(
    at: string,
    terminalReason: Extract<InputBatchTerminalReason, "RECOVERY_INTERRUPTED" | "SERVICE_STOPPED">,
    includeDispatchedIntegrityCheck: boolean,
  ): InputBatchRecoverySummary {
    timestampMs(at, "reconciledAt");
    return this.database.transaction(() => {
      const statuses = includeDispatchedIntegrityCheck
        ? "('OPEN','WAITING_MEDIA','SEALED','DISPATCHED')"
        : "('OPEN','WAITING_MEDIA','SEALED')";
      const rows = this.database.db.prepare(`
        SELECT b.id,b.installation_id,b.scope_key_hash,b.status,t.id AS task_id
        FROM input_batches b
        LEFT JOIN tasks t ON t.input_batch_id=b.id
        WHERE b.status IN ${statuses}
          AND (b.status<>'DISPATCHED' OR t.id IS NULL)
        ORDER BY b.created_at,b.rowid
      `).all() as Row[];
      let interrupted = 0;
      let repairedDispatched = 0;
      let failedInconsistent = 0;
      for (const row of rows) {
        const batchId = text(row, "id");
        const priorStatus = text(row, "status") as InputBatchStatus;
        const taskId = nullableText(row, "task_id");
        let nextStatus: Extract<InputBatchStatus, "DISPATCHED" | "FAILED" | "INTERRUPTED">;
        let reason: InputBatchTerminalReason | null;
        if (taskId) {
          nextStatus = "DISPATCHED";
          reason = null;
          repairedDispatched += 1;
        } else if (priorStatus === "DISPATCHED") {
          nextStatus = "FAILED";
          reason = "RECOVERY_INTERRUPTED";
          failedInconsistent += 1;
        } else {
          nextStatus = "INTERRUPTED";
          reason = terminalReason;
          interrupted += 1;
        }
        const changed = this.database.db.prepare(`
          UPDATE input_batches
          SET status=?,revision=revision+1,terminal_reason=?,prompt_text=NULL,
              media_deadline_at=NULL,updated_at=?,terminal_at=?
          WHERE id=? AND status=?
        `).run(nextStatus, reason, at, at, batchId, priorStatus);
        if (changed.changes !== 1) throw new Error("Input Batch recovery lost its persisted state");
        this.scrubText(batchId);
        this.database.audit("input_batch.reconciled", null, taskId, {
          batchRef: diagnosticRef("input-batch", batchId, text(row, "installation_id")),
          scopeRef: diagnosticRef("input-batch-scope", text(row, "scope_key_hash"), text(row, "installation_id")),
          priorStatus,
          nextStatus,
          reason,
        });
      }
      return {
        examined: rows.length,
        interrupted,
        repairedDispatched,
        failedInconsistent,
      };
    });
  }

  private openAggregate(scopeKeyHash: string): InputBatchAggregate | null {
    const row = this.database.db.prepare(
      "SELECT id FROM input_batches WHERE scope_key_hash=? AND status='OPEN'",
    ).get(scopeKeyHash) as Row | undefined;
    return row ? this.getById(text(row, "id")) : null;
  }

  private validateAcceptCommand(command: AcceptInboundCommand): void {
    const validation = validateInputBatchConfig(command.batch.configSnapshot);
    if (!validation.valid) throw new RangeError(validation.issues.map((issue) => issue.message).join("; "));
    for (const [field, value] of Object.entries(command.batch.scope)) nonEmpty(value, `scope.${field}`);
    nonEmpty(command.batch.id, "batch.id");
    nonEmpty(command.batch.scopeKeyHash, "batch.scopeKeyHash");
    nonEmpty(command.inbound.uniqueKey, "inbound.uniqueKey");
    nonEmpty(command.inbound.messageId, "inbound.messageId");
    nonEmpty(command.inbound.messageType, "inbound.messageType");
    timestampMs(command.acceptedAt, "acceptedAt");
    timestampMs(command.inbound.receivedAt, "inbound.receivedAt");
    if (command.inbound.senderId !== command.batch.scope.senderIdentityId) {
      throw new Error("Inbound sender does not match the Input Batch scope");
    }
    if (command.items.length === 0) throw new TypeError("An Input Batch event must contain at least one item");
    const itemIds = new Set<string>();
    const partIndexes = new Set<number>();
    const receiptIds = new Set<string>();
    for (const item of command.items) {
      nonEmpty(item.id, "item.id");
      timestampMs(item.receivedAt, "item.receivedAt");
      if (!Number.isSafeInteger(item.partIndex) || item.partIndex < 0) throw new RangeError("item.partIndex must be a non-negative safe integer");
      if (itemIds.has(item.id)) throw new Error("Input Batch event contains a duplicate item id");
      if (partIndexes.has(item.partIndex)) throw new Error("Input Batch event contains a duplicate part index");
      itemIds.add(item.id);
      partIndexes.add(item.partIndex);
      if (item.kind === "TEXT") {
        if (!item.textContent.trim()) throw new TypeError("Input Batch text item must not be empty");
      } else {
        nonEmpty(item.receiptId, "item.receiptId");
        if (receiptIds.has(item.receiptId)) throw new Error("Input Batch event contains a duplicate receipt id");
        receiptIds.add(item.receiptId);
      }
    }
    if (command.batch.intentKind === "EXECUTION" && command.batch.mode === null) {
      throw new TypeError("Execution Input Batch requires a mode");
    }
    if (command.batch.intentKind === "ATTACHMENT_ONLY" && command.batch.mode !== null) {
      throw new TypeError("Attachment-only Input Batch must not set a mode");
    }
    const suppliedReceiptIds = new Set<string>();
    for (const receipt of command.receipts ?? []) {
      if (!receiptIds.has(receipt.id)) throw new Error("Unreferenced attachment receipt cannot be created by Input Batch accept");
      if (suppliedReceiptIds.has(receipt.id)) throw new Error("Input Batch accept contains a duplicate attachment receipt");
      suppliedReceiptIds.add(receipt.id);
    }
    for (const receiptId of receiptIds) {
      if (!suppliedReceiptIds.has(receiptId)) {
        throw new Error("Every Input Batch attachment item requires an atomically supplied receipt");
      }
    }
  }

  private validateSealCommand(command: SealInputBatchCommand): void {
    timestampMs(command.sealedAt, "sealedAt");
    if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 1) {
      throw new RangeError("expectedRevision must be a positive safe integer");
    }
    if (command.targetStatus === "WAITING_MEDIA") {
      if (!command.mediaDeadlineAt) throw new TypeError("WAITING_MEDIA requires mediaDeadlineAt");
      if (timestampMs(command.mediaDeadlineAt, "mediaDeadlineAt") <= timestampMs(command.sealedAt, "sealedAt")) {
        throw new RangeError("mediaDeadlineAt must be later than sealedAt");
      }
    } else if (command.mediaDeadlineAt !== null) {
      throw new TypeError("SEALED must not carry mediaDeadlineAt");
    }
  }

  private sealWithinTransaction(command: SealInputBatchCommand, aggregate: InputBatchAggregate): boolean {
    this.validateSealCommand(command);
    const transition = transitionInputBatchState(
      { status: aggregate.batch.status, revision: aggregate.batch.revision },
      command.targetStatus,
    );
    if (!transition.ok || aggregate.batch.status !== "OPEN" || aggregate.batch.revision !== command.expectedRevision) return false;
    const prompt = aggregate.items
      .filter((item) => item.kind === "TEXT")
      .map((item) => {
        if (item.textContent === null) throw new Error("OPEN Input Batch text was scrubbed before sealing");
        return item.textContent.trim();
      })
      .join("\n\n") || null;
    if (prompt !== command.promptText) throw new Error("Sealed prompt does not match persisted Input Batch items");
    if (command.mode !== aggregate.batch.mode) throw new Error("Sealed mode does not match the Input Batch mode");
    return this.database.db.prepare(`
      UPDATE input_batches
      SET status=?,revision=?,prompt_text=?,mode=?,seal_reason=?,media_deadline_at=?,
          updated_at=?,sealed_at=?
      WHERE id=? AND status='OPEN' AND revision=?
    `).run(
      command.targetStatus, transition.state.revision, command.promptText, command.mode, command.reason,
      command.mediaDeadlineAt, command.sealedAt, command.sealedAt, command.batchId, command.expectedRevision,
    ).changes === 1;
  }

  private assertScope(batch: InputBatchRecord, scope: InputBatchScope, scopeKeyHash: string): void {
    if (batch.scopeKeyHash !== scopeKeyHash || !sameScope(batch.scope, scope)) {
      throw new Error("Input Batch scope hash collision or scope mismatch");
    }
  }

  private assertSessionScope(scope: InputBatchScope): void {
    const row = this.database.db.prepare(`
      SELECT installation_id,bot_id,sender_id,channel_key,project_alias
      FROM sessions WHERE id=?
    `).get(scope.bridgeSessionId) as Row | undefined;
    if (!row
      || text(row, "installation_id") !== scope.installationId
      || text(row, "bot_id") !== scope.channelAccountId
      || text(row, "sender_id") !== scope.senderIdentityId
      || text(row, "channel_key") !== scope.conversationScopeId
      || text(row, "project_alias") !== scope.projectAlias) {
      throw new Error("Input Batch scope does not match the persisted Bridge Session");
    }
  }

  private persistReceipts(command: AcceptInboundCommand, acceptedAtMs: number): void {
    for (const receipt of command.receipts ?? []) {
      if (receipt.senderId !== command.batch.scope.senderIdentityId
        || receipt.sessionId !== command.batch.scope.bridgeSessionId) {
        throw new Error("Attachment receipt does not match the Input Batch scope");
      }
      timestampMs(receipt.createdAt, "receipt.createdAt");
      if (timestampMs(receipt.expiresAt, "receipt.expiresAt") <= acceptedAtMs) {
        throw new Error("Attachment receipt is already expired");
      }
      this.database.db.prepare(`
        INSERT INTO attachment_receipts(
          id,sender_id,session_id,original_name,status,attachment_id,created_at,expires_at
        ) VALUES(?,?,?,?,?,?,?,?)
      `).run(
        receipt.id, receipt.senderId, receipt.sessionId, receipt.originalName, receipt.status,
        receipt.attachmentId, receipt.createdAt, receipt.expiresAt,
      );
    }
    const receiptIds = command.items.flatMap((item) => item.kind === "ATTACHMENT" ? [item.receiptId] : []);
    for (const receiptId of receiptIds) {
      const receipt = this.database.getAttachmentReceipt(receiptId);
      if (!receipt
        || receipt.senderId !== command.batch.scope.senderIdentityId
        || receipt.sessionId !== command.batch.scope.bridgeSessionId
        || ["CLAIMED", "REJECTED", "EXPIRED", "CLEARED"].includes(receipt.status)
        || timestampMs(receipt.expiresAt, "receipt.expiresAt") <= acceptedAtMs) {
        throw new Error("Attachment receipt is missing, terminal, expired, or outside the Input Batch scope");
      }
    }
  }

  private assertTaskMatchesBatch(task: TaskRecord, batch: InputBatchRecord): void {
    if ((task.inputBatchId !== undefined && task.inputBatchId !== null && task.inputBatchId !== batch.id)
      || task.sessionId !== batch.scope.bridgeSessionId
      || task.senderId !== batch.scope.senderIdentityId
      || task.projectAlias !== batch.scope.projectAlias
      || task.prompt !== batch.promptText
      || task.mode !== batch.mode) {
      throw new Error("Task does not match the sealed Input Batch");
    }
  }

  private scrubText(batchId: string): void {
    this.database.db.prepare(
      "UPDATE input_batch_items SET text_content=NULL WHERE batch_id=? AND kind='TEXT'",
    ).run(batchId);
  }
}
