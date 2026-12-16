import { AsyncLocalStorage } from "node:async_hooks";
import { access, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { BridgeDatabase } from "../storage/database.js";
import { readPrivateJson, writePrivateJson, requireRuntimeId } from "../codex-runtime/files.js";

export class BridgeMaintenanceError extends Error {
  constructor() { super("Bridge 正在维护，输入未接收；请在维护结束后重新发送。"); this.name = "BridgeMaintenanceError"; }
}

export class ConfigWarmupError extends Error {
  constructor() { super("共享能力仍在后台检查，配置未修改。请稍后重试。"); }
}

interface AdmissionLease { gate: MaintenanceAdmissionGate; active: boolean }
const admitted = new AsyncLocalStorage<AdmissionLease>();

/** Closing and acquiring an outer lease are synchronous, so no check/submit gap exists. */
export class MaintenanceAdmissionGate {
  private closed = false;
  private inFlight = 0;
  private warmups = 0;
  private readonly waiters = new Set<() => void>();
  get paused(): boolean { return this.closed; }
  get activeOperations(): number { return this.inFlight; }
  get onlyWarming(): boolean { return this.warmups > 0 && this.inFlight === this.warmups; }
  assertOpen(): void { const lease = admitted.getStore(); if (this.closed && !(lease?.gate === this && lease.active)) throw new BridgeMaintenanceError(); }
  async run<T>(operation: () => Promise<T>, kind: "work" | "warmup" = "work"): Promise<T> {
    this.assertOpen();
    this.inFlight += 1;
    if (kind === "warmup") this.warmups += 1;
    const lease: AdmissionLease = { gate: this, active: true };
    try { return await admitted.run(lease, operation); }
    finally {
      lease.active = false;
      if (kind === "warmup") this.warmups -= 1;
      this.inFlight -= 1;
      if (this.inFlight === 0) for (const waiter of this.waiters) waiter();
    }
  }
  close(): void { this.closed = true; }
  reopen(): void { this.closed = false; }
  async drain(timeoutMs = 5_000): Promise<void> {
    if (this.inFlight === 0) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(() => { this.waiters.delete(done); reject(new Error("Bridge 在途处理尚未结算，维护未获准")); }, timeoutMs);
      this.waiters.add(done);
    });
  }
}

export interface MaintenanceSnapshot { idle: boolean; counts: Record<string, number>; blockers: string[] }

type MaintenanceOptions = { replacingConfig?: boolean; switchingCli?: boolean; applyingConfig?: boolean };

/** COUNT-only, query_only snapshot. No migration, recovery, body or attachment data reads. */
export function maintenanceSnapshot(database: BridgeDatabase, options: MaintenanceOptions = {}): MaintenanceSnapshot {
  // Neither a CLI switch nor an in-place settings change replays a finished
  // final reply. A settings restart must also rule out recoverable file work.
  // Installation and scope replacement keep the full reconciliation check.
  const allowHistory = (options.switchingCli || options.applyingConfig) && !options.replacingConfig;
  const history = allowHistory ? `WITH historical AS (
    SELECT d.id, d.task_id FROM delivery_attempts d JOIN tasks owner ON owner.id=d.task_id
    WHERE owner.status IN ('SUCCEEDED','FAILED','CANCELLED','INTERRUPTED') AND owner.finished_at IS NOT NULL
      AND d.outcome='UNCERTAIN' AND d.finished_at IS NOT NULL
      AND d.channel_kind='reply-final' AND d.artifact_id IS NULL
      ${options.applyingConfig ? `AND d.input_revision=owner.input_revision
        AND owner.delivery_status IN ('UNCERTAIN','FAILED','DELIVERED')
        AND NOT EXISTS (SELECT 1 FROM artifacts f WHERE f.task_id=owner.id
          AND f.delivery_status NOT IN ('DELIVERED','FAILED'))` : ""}
  ) ` : "";
  const uncertain = allowHistory
    ? "(t.delivery_status='UNCERTAIN' AND NOT EXISTS (SELECT 1 FROM historical h WHERE h.task_id=t.id))"
    : "t.delivery_status='UNCERTAIN'";
  const queries: Record<string, string> = {
    tasks: `${history}SELECT count(*) n FROM tasks t WHERE status NOT IN ('SUCCEEDED','FAILED','CANCELLED','INTERRUPTED','WAITING_INPUT') OR ${uncertain}`,
    approvals: "SELECT count(*) n FROM approvals WHERE status='PENDING'",
    // DISPATCHED records the submitted decision, not a pending provider action.
    // Retain the durable fact; only a resolved decision and successfully ended
    // owning task establish that it cannot still block maintenance.
    approvalApplications: `SELECT count(*) n FROM approval_applications p
      LEFT JOIN approvals a ON a.id=p.approval_id LEFT JOIN tasks t ON t.id=a.task_id
      WHERE p.status IN ('PENDING','APPLYING','UNCERTAIN') OR (p.status='DISPATCHED' AND
        (a.id IS NULL OR a.status NOT IN ('APPROVED','DENIED') OR a.resolved_at IS NULL
          OR t.id IS NULL OR t.status<>'SUCCEEDED' OR t.finished_at IS NULL))`,
    batches: `${history}SELECT count(*) n FROM input_batches b LEFT JOIN tasks t ON t.input_batch_id=b.id
      WHERE b.status IN ('OPEN','WAITING_MEDIA','SEALED') OR (b.status='DISPATCHED' AND
        (t.id IS NULL OR t.status NOT IN ('SUCCEEDED','FAILED','CANCELLED','INTERRUPTED','WAITING_INPUT') OR ${uncertain}))`,
    receivingAttachments: "SELECT count(*) n FROM attachment_receipts WHERE status IN ('RECEIVING','VALIDATING')",
    waitingAttachmentSnapshots: "SELECT count(*) n FROM attachment_input_snapshots WHERE status='WAITING'",
    // PENDING card actions are unclicked buttons, not queued callbacks.
    cardActions: "SELECT count(*) n FROM card_actions WHERE status='CLAIMED'",
    outbox: "SELECT count(*) n FROM outbox WHERE status IN ('PENDING','SENDING','UNCERTAIN') OR (status='FAILED' AND attempts<8)",
    deliveries: `${history}SELECT count(*) n FROM delivery_attempts d WHERE outcome IN ('SENDING','UNCERTAIN')
      ${allowHistory ? "AND NOT EXISTS (SELECT 1 FROM historical h WHERE h.id=d.id)" : ""}`,
    resources: "SELECT count(*) n FROM session_workspaces WHERE state IN ('CREATING','CLEANING')",
    archives: "SELECT count(*) n FROM sessions WHERE lifecycle_state='ARCHIVING'",
  };
  // A normal restart can retain parked tasks. A one-time scope cutover
  // cannot safely answer them using the previous thread or its files.
  if (options.replacingConfig) queries.waitingReplies = "SELECT count(*) n FROM tasks WHERE status='WAITING_INPUT'";
  const counts: Record<string, number> = {};
  // One SQLite read transaction pins all counts to the same snapshot.
  database.db.exec("BEGIN");
  try {
    for (const [key, sql] of Object.entries(queries)) counts[key] = Number((database.db.prepare(sql).get() as { n: number }).n);
  } finally { database.db.exec("ROLLBACK"); }
  const blockers = Object.keys(counts).filter((key) => counts[key]! > 0);
  return { idle: blockers.length === 0, counts, blockers };
}

export async function readMaintenanceSnapshot(stateDir: string, options: MaintenanceOptions = {}): Promise<MaintenanceSnapshot> {
  const file = path.join(stateDir, "bridge.sqlite");
  try { await access(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { idle: true, counts: {}, blockers: [] };
    throw error;
  }
  const database = new BridgeDatabase(file, { readOnly: true });
  try { return maintenanceSnapshot(database, options); }
  catch { throw new Error("无法只读确认 Bridge 全部忙状态；没有初始化或迁移数据库"); }
  finally { database.close(); }
}

export const maintenanceRequestSchema = z.object({ schemaVersion: z.literal(1), requestId: z.string().uuid(), operationId: z.string().max(96),
  bootId: z.string().min(1).max(128), action: z.enum(["PAUSE", "PAUSE_CONFIG", "RESUME", "SWITCH_CLI"]), requestedAt: z.iso.datetime() }).strict();
export const maintenanceAckSchema = z.object({ schemaVersion: z.literal(1), requestId: z.string().uuid(), operationId: z.string().max(96),
  bootId: z.string().min(1).max(128), status: z.enum(["IDLE", "BUSY", "RESUMED"]), blockers: z.array(z.string().max(80)),
  activeOperations: z.number().int().nonnegative(), acknowledgedAt: z.iso.datetime() }).strict();

export class MaintenanceServer {
  private timer: NodeJS.Timeout | null = null;
  private processing: Promise<void> | null = null;
  private pausedOperation: string | null = null;
  private lastRequest: string | null = null;
  constructor(readonly stateDir: string, readonly bootId: string, readonly gate: MaintenanceAdmissionGate,
    private readonly pause: () => Promise<void>, private readonly resume: () => Promise<void>,
    private readonly switchCli?: (operationId: string) => Promise<void>) {}
  start(): void {
    this.timer = setInterval(() => {
      if (this.processing) return;
      const operation = this.poll(); this.processing = operation;
      void operation.catch(() => { this.gate.close(); }).finally(() => { this.processing = null; });
    }, 100);
    this.timer.unref();
  }
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = null; await this.processing; }
  private async poll(): Promise<void> {
    const file = path.join(this.stateDir, ".runtime/maintenance-request.json");
    const request = await readPrivateJson(file, maintenanceRequestSchema).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!request || request.bootId !== this.bootId) return;
    requireRuntimeId(request.operationId);
    const key = request.requestId;
    if (key === this.lastRequest) return;
    this.lastRequest = key;
    const ack = async (status: "IDLE" | "BUSY" | "RESUMED", blockers: string[]) => writePrivateJson(path.join(this.stateDir, ".runtime/maintenance-ack.json"), {
      schemaVersion: 1, requestId: request.requestId, operationId: request.operationId, bootId: this.bootId, status, blockers,
      activeOperations: this.gate.activeOperations, acknowledgedAt: new Date().toISOString(),
    });
    if (request.action === "SWITCH_CLI") {
      // The worker can disappear without leaving a PAUSE behind. Never wait
      // for active conversations, interrupt them or release another operation.
      let blockers = ["inFlightOrUnknown"];
      const available = !this.pausedOperation && !this.gate.paused
        && Math.abs(Date.now() - Date.parse(request.requestedAt)) < 8_000;
      if (this.switchCli && available && this.gate.onlyWarming) {
        // Keep accepting chats. Only an explicit warmup-only refusal can be retried.
        blockers = ["warmup"];
      } else if (this.switchCli && available && !this.gate.activeOperations) {
        this.gate.close();
        try {
          const snapshot = await readMaintenanceSnapshot(this.stateDir, { switchingCli: true });
          if (snapshot.idle) {
            await this.switchCli(request.operationId);
            blockers = [];
          } else blockers = snapshot.blockers;
        } catch { blockers = ["cliSelection"]; }
        finally { this.gate.reopen(); }
      }
      // A lost ACK is recoverable from the durable selection. In particular,
      // never let a failed ACK write close admission after an independent switch.
      await ack(blockers.length ? "BUSY" : "RESUMED", blockers).catch(() => undefined);
      return;
    }
    if (request.action === "RESUME") {
      if (this.pausedOperation !== request.operationId) return;
      await this.resume(); this.gate.reopen(); this.pausedOperation = null;
      await ack("RESUMED", []); return;
    }
    if (this.pausedOperation && this.pausedOperation !== request.operationId) { await ack("BUSY", ["maintenanceOperation"]); return; }
    if (request.action === "PAUSE_CONFIG" && !this.pausedOperation && (this.gate.paused || this.gate.activeOperations)) {
      // Discovery can exceed the normal drain timeout. Keep admission open:
      // only a confirmed warmup-only refusal is safe for the caller to retry.
      const warming = !this.gate.paused && this.gate.onlyWarming;
      await ack("BUSY", [warming ? "warmup" : "inFlightOrUnknown"]).catch(() => undefined);
      return;
    }
    this.gate.close(); this.pausedOperation = request.operationId;
    try {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([(async () => { await this.pause(); await this.gate.drain(); })(),
          new Promise<never>((_,reject) => { timer = setTimeout(() => reject(new Error("维护排空超时")), 5_000); })]);
      } finally { clearTimeout(timer); }
      const snapshot = await readMaintenanceSnapshot(this.stateDir, { applyingConfig: request.action === "PAUSE_CONFIG" });
      await ack(snapshot.idle ? "IDLE" : "BUSY", snapshot.blockers);
      if (snapshot.idle) return;
    } catch { await ack("BUSY", ["inFlightOrUnknown"]); }
    await this.resume(); this.gate.reopen(); this.pausedOperation = null;
  }
}

export async function requestMaintenance(stateDir: string, bootId: string, operationId: string, action: z.infer<typeof maintenanceRequestSchema>["action"], timeoutMs = 10_000): Promise<void> {
  requireRuntimeId(operationId);
  const { randomUUID } = await import("node:crypto");
  const requestId = randomUUID();
  await writePrivateJson(path.join(stateDir, ".runtime/maintenance-request.json"), {
    schemaVersion: 1, requestId, operationId, bootId, action, requestedAt: new Date().toISOString(),
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ack = await readPrivateJson(path.join(stateDir, ".runtime/maintenance-ack.json"), maintenanceAckSchema).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (ack?.requestId === requestId && ack.operationId === operationId && ack.bootId === bootId
      && (action === "PAUSE" || action === "PAUSE_CONFIG" ? ack.status !== "RESUMED" : ack.status === "RESUMED" || (action === "SWITCH_CLI" && ack.status === "BUSY"))) {
      if (action === "SWITCH_CLI" && ack.status === "BUSY") {
        if (ack.blockers.length === 1 && ack.blockers[0] === "warmup") throw new Error("CLI_WARMUP");
        throw new Error(ack.blockers.includes("cliSelection") ? "CLI_STALE" : "CLI_BUSY");
      }
      if (action === "PAUSE_CONFIG" && ack.status === "BUSY" && ack.blockers.length === 1 && ack.blockers[0] === "warmup") {
        throw new ConfigWarmupError();
      }
      if (ack.status === "BUSY") throw new Error(`Bridge 维护切换被阻断：${ack.blockers.join("、")}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Bridge 维护 ACK 未确认；没有擅自解除围栏");
}

export async function clearMaintenanceFiles(stateDir: string): Promise<void> {
  for (const name of ["maintenance-request.json", "maintenance-ack.json"]) await unlink(path.join(stateDir, ".runtime", name)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}
