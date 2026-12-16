import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { BridgeConfig } from "../config/schema.js";
import { diagnosticRef } from "../diagnostics/error.js";
import { BridgeDatabase } from "../storage/database.js";
import type { InputBatchSealReason, InputBatchStatus, InputBatchTerminalReason } from "./types.js";

type Row = Record<string, SQLInputValue>;

export const INPUT_BATCH_SEALED_STALE_MS = 30_000;

export const INPUT_BATCH_DIAGNOSTIC_ISSUES = [
  "OPEN_OVERDUE",
  "MEDIA_OVERDUE",
  "SEALED_STALE",
  "TASK_LINK_MISSING",
  "TASK_LINK_DUPLICATE",
  "TASK_STATUS_MISMATCH",
  "INBOUND_MULTI_BATCH",
] as const;

export type InputBatchDiagnosticIssue = typeof INPUT_BATCH_DIAGNOSTIC_ISSUES[number];

export interface InputBatchStatusSummary {
  readonly open: number;
  readonly waitingMedia: number;
  readonly sealed: number;
  readonly failedLast24Hours: number;
  readonly interruptedLast24Hours: number;
  readonly healthIssues: number;
}

export interface InputBatchDiagnosticEntry {
  readonly batchRef: string;
  readonly scopeRef: string;
  readonly status: InputBatchStatus;
  readonly eventCount: number;
  readonly textPartCount: number;
  readonly attachmentCount: number;
  readonly ageMs: number;
  readonly statusAgeMs: number;
  readonly sealReason: InputBatchSealReason | null;
  readonly terminalReason: InputBatchTerminalReason | null;
  readonly taskLinkCount: number;
  readonly issues: readonly InputBatchDiagnosticIssue[];
}

export interface InputBatchDiagnosticsSnapshot {
  readonly capturedAt: string;
  readonly summary: InputBatchStatusSummary;
  readonly healthy: boolean;
  readonly issueCounts: Readonly<Record<InputBatchDiagnosticIssue, number>>;
  readonly entries: readonly InputBatchDiagnosticEntry[];
}

export interface InputBatchDiagnosticsOptions {
  readonly now?: Date;
  readonly limit?: number;
  readonly recentHours?: number;
}

function number(row: Row | undefined, key: string): number {
  return Number(row?.[key] ?? 0);
}

function nullableText(row: Row, key: string): string | null {
  const value = row[key];
  return value === null || value === undefined ? null : String(value);
}

function timestampMs(value: SQLInputValue | undefined, fallback: number): number {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function emptyIssueCounts(): Record<InputBatchDiagnosticIssue, number> {
  return Object.fromEntries(INPUT_BATCH_DIAGNOSTIC_ISSUES.map((issue) => [issue, 0])) as Record<InputBatchDiagnosticIssue, number>;
}

export function emptyInputBatchStatusSummary(): InputBatchStatusSummary {
  return {
    open: 0,
    waitingMedia: 0,
    sealed: 0,
    failedLast24Hours: 0,
    interruptedLast24Hours: 0,
    healthIssues: 0,
  };
}

export function emptyInputBatchDiagnostics(capturedAt = new Date().toISOString()): InputBatchDiagnosticsSnapshot {
  return {
    capturedAt,
    summary: emptyInputBatchStatusSummary(),
    healthy: true,
    issueCounts: emptyIssueCounts(),
    entries: [],
  };
}

function validateOptions(options: InputBatchDiagnosticsOptions): { now: Date; nowMs: number; limit: number; recentHours: number } {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError("Input Batch diagnostic time must be valid");
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100) {
    throw new RangeError("Input Batch diagnostic limit must be an integer between 0 and 100");
  }
  const recentHours = options.recentHours ?? 24;
  if (!Number.isSafeInteger(recentHours) || recentHours < 1 || recentHours > 168) {
    throw new RangeError("Input Batch diagnostic recentHours must be an integer between 1 and 168");
  }
  return { now, nowMs, limit, recentHours };
}

export function inspectInputBatches(
  database: BridgeDatabase,
  installationId: string,
  options: InputBatchDiagnosticsOptions = {},
): InputBatchDiagnosticsSnapshot {
  const { now, nowMs, limit, recentHours } = validateOptions(options);
  const recentCutoff = new Date(nowMs - recentHours * 60 * 60 * 1_000).toISOString();
  const sealedCutoff = new Date(nowMs - INPUT_BATCH_SEALED_STALE_MS).toISOString();
  const issueCounts = emptyIssueCounts();
  const issuesByBatch = new Map<string, Set<InputBatchDiagnosticIssue>>();
  const addIssue = (batchId: string, issue: InputBatchDiagnosticIssue): void => {
    const issues = issuesByBatch.get(batchId) ?? new Set<InputBatchDiagnosticIssue>();
    if (!issues.has(issue)) {
      issues.add(issue);
      issueCounts[issue] += 1;
    }
    issuesByBatch.set(batchId, issues);
  };

  const statusRow = database.db.prepare(`
    SELECT
      SUM(CASE WHEN status='OPEN' THEN 1 ELSE 0 END) AS open_count,
      SUM(CASE WHEN status='WAITING_MEDIA' THEN 1 ELSE 0 END) AS waiting_media_count,
      SUM(CASE WHEN status='SEALED' THEN 1 ELSE 0 END) AS sealed_count,
      SUM(CASE WHEN status='FAILED' AND COALESCE(terminal_at,updated_at)>=? THEN 1 ELSE 0 END) AS failed_recent,
      SUM(CASE WHEN status='INTERRUPTED' AND COALESCE(terminal_at,updated_at)>=? THEN 1 ELSE 0 END) AS interrupted_recent
    FROM input_batches
  `).get(recentCutoff, recentCutoff) as Row | undefined;

  const healthRows = database.db.prepare(`
    WITH task_counts AS (
      SELECT input_batch_id AS batch_id,COUNT(*) AS task_count
      FROM tasks WHERE input_batch_id IS NOT NULL GROUP BY input_batch_id
    )
    SELECT b.id,b.status,b.hard_deadline_at,b.media_deadline_at,b.sealed_at,b.updated_at,
           COALESCE(t.task_count,0) AS task_count
    FROM input_batches b
    LEFT JOIN task_counts t ON t.batch_id=b.id
    WHERE (b.status='OPEN' AND b.hard_deadline_at<=?)
       OR (b.status='WAITING_MEDIA' AND (b.media_deadline_at IS NULL OR b.media_deadline_at<=?))
       OR (b.status='SEALED' AND COALESCE(b.sealed_at,b.updated_at)<=?)
       OR (b.status='DISPATCHED' AND COALESCE(t.task_count,0)<>1)
       OR (b.status<>'DISPATCHED' AND COALESCE(t.task_count,0)>0)
       OR COALESCE(t.task_count,0)>1
  `).all(now.toISOString(), now.toISOString(), sealedCutoff) as Row[];

  for (const row of healthRows) {
    const batchId = String(row.id);
    const status = String(row.status) as InputBatchStatus;
    const taskCount = Number(row.task_count);
    if (status === "OPEN" && String(row.hard_deadline_at) <= now.toISOString()) addIssue(batchId, "OPEN_OVERDUE");
    if (status === "WAITING_MEDIA"
      && (row.media_deadline_at === null || row.media_deadline_at === undefined || String(row.media_deadline_at) <= now.toISOString())) {
      addIssue(batchId, "MEDIA_OVERDUE");
    }
    if (status === "SEALED" && String(row.sealed_at ?? row.updated_at) <= sealedCutoff) addIssue(batchId, "SEALED_STALE");
    if (status === "DISPATCHED" && taskCount === 0) addIssue(batchId, "TASK_LINK_MISSING");
    if (taskCount > 1) addIssue(batchId, "TASK_LINK_DUPLICATE");
    if (status !== "DISPATCHED" && taskCount > 0) addIssue(batchId, "TASK_STATUS_MISMATCH");
  }

  const multiBatchRows = database.db.prepare(`
    SELECT DISTINCT i.batch_id
    FROM input_batch_items i
    JOIN (
      SELECT inbound_unique_key
      FROM input_batch_items
      GROUP BY inbound_unique_key
      HAVING COUNT(DISTINCT batch_id)>1
    ) duplicate_inbound ON duplicate_inbound.inbound_unique_key=i.inbound_unique_key
  `).all() as Row[];
  for (const row of multiBatchRows) addIssue(String(row.batch_id), "INBOUND_MULTI_BATCH");

  const issueTotal = Object.values(issueCounts).reduce((sum, count) => sum + count, 0);
  const summary: InputBatchStatusSummary = {
    open: number(statusRow, "open_count"),
    waitingMedia: number(statusRow, "waiting_media_count"),
    sealed: number(statusRow, "sealed_count"),
    failedLast24Hours: number(statusRow, "failed_recent"),
    interruptedLast24Hours: number(statusRow, "interrupted_recent"),
    healthIssues: issueTotal,
  };

  if (limit === 0) {
    return { capturedAt: now.toISOString(), summary, healthy: issueTotal === 0, issueCounts, entries: [] };
  }

  const issueBatchIds = [...issuesByBatch.keys()];
  const issueClause = issueBatchIds.length > 0
    ? ` OR b.id IN (${issueBatchIds.map(() => "?").join(",")})`
    : "";
  const rows = database.db.prepare(`
    WITH item_counts AS (
      SELECT batch_id,COUNT(DISTINCT inbound_unique_key) AS event_count,
             SUM(CASE WHEN kind='TEXT' THEN 1 ELSE 0 END) AS text_count,
             SUM(CASE WHEN kind='ATTACHMENT' THEN 1 ELSE 0 END) AS attachment_count
      FROM input_batch_items GROUP BY batch_id
    ), task_counts AS (
      SELECT input_batch_id AS batch_id,COUNT(*) AS task_count
      FROM tasks WHERE input_batch_id IS NOT NULL GROUP BY input_batch_id
    )
    SELECT b.id,b.scope_key_hash,b.status,b.created_at,b.updated_at,b.seal_reason,b.terminal_reason,
           COALESCE(i.event_count,0) AS event_count,
           COALESCE(i.text_count,0) AS text_count,
           COALESCE(i.attachment_count,0) AS attachment_count,
           COALESCE(t.task_count,0) AS task_count
    FROM input_batches b
    LEFT JOIN item_counts i ON i.batch_id=b.id
    LEFT JOIN task_counts t ON t.batch_id=b.id
    WHERE b.status IN ('OPEN','WAITING_MEDIA','SEALED') OR b.updated_at>=?${issueClause}
    ORDER BY CASE WHEN b.id IN (${issueBatchIds.length > 0 ? issueBatchIds.map(() => "?").join(",") : "NULL"}) THEN 0 ELSE 1 END,
             b.updated_at DESC,b.rowid DESC
    LIMIT ?
  `).all(recentCutoff, ...issueBatchIds, ...issueBatchIds, limit) as Row[];

  const entries = rows.map((row): InputBatchDiagnosticEntry => {
    const batchId = String(row.id);
    return {
      batchRef: diagnosticRef("input-batch", batchId, installationId),
      scopeRef: diagnosticRef("input-batch-scope", String(row.scope_key_hash), installationId),
      status: String(row.status) as InputBatchStatus,
      eventCount: Number(row.event_count),
      textPartCount: Number(row.text_count),
      attachmentCount: Number(row.attachment_count),
      ageMs: Math.max(0, nowMs - timestampMs(row.created_at, nowMs)),
      statusAgeMs: Math.max(0, nowMs - timestampMs(row.updated_at, nowMs)),
      sealReason: nullableText(row, "seal_reason") as InputBatchSealReason | null,
      terminalReason: nullableText(row, "terminal_reason") as InputBatchTerminalReason | null,
      taskLinkCount: Number(row.task_count),
      issues: [...(issuesByBatch.get(batchId) ?? [])].sort(),
    };
  });

  return {
    capturedAt: now.toISOString(),
    summary,
    healthy: issueTotal === 0,
    issueCounts,
    entries,
  };
}

export async function readInputBatchDiagnostics(
  config: BridgeConfig,
  options: InputBatchDiagnosticsOptions = {},
): Promise<InputBatchDiagnosticsSnapshot> {
  const databasePath = path.join(config.stateDir, "bridge.sqlite");
  try {
    await access(databasePath, constants.R_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyInputBatchDiagnostics((options.now ?? new Date()).toISOString());
    }
    throw error;
  }
  const database = new BridgeDatabase(databasePath, { readOnly: true });
  try {
    return inspectInputBatches(database, config.installationId, options);
  } finally {
    database.close();
  }
}
