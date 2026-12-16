import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import { lstat, readdir, stat, unlink } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { BridgeConfig } from "../config/schema.js";
import { assertExistingPathInside, assertLexicalPathInside } from "../security/paths.js";
import { safeError } from "../security/redaction.js";
import type { BridgeDatabase } from "../storage/database.js";
import { LocalDiagnosticsService } from "../diagnostics/service.js";
import { SqliteInputBatchStore } from "../input-batches/store.js";

function cutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

async function safeUnlink(root: string, candidate: string): Promise<void> {
  const filePath = assertLexicalPathInside(root, candidate);
  const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Refusing to delete non-regular retained path: ${filePath}`);
  await unlink(await assertExistingPathInside(root, filePath));
}

export class RetentionService {
  private timer: NodeJS.Timeout | null = null;
  private runPromise: Promise<void> | null = null;

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly logger: Logger,
    private readonly admissionGate?: MaintenanceAdmissionGate,
  ) {}

  async pause(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.runPromise;
  }

  resume(): void { this.start(); }

  start(): void {
    if (this.timer) return;
    void this.run().catch((error) => this.logger.error({ error: safeError(error) }, "Initial retention cleanup failed"));
    this.timer = setInterval(() => void this.run().catch((error) => {
      this.logger.error({ error: safeError(error) }, "Retention cleanup failed");
    }), 6 * 60 * 60 * 1_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.runPromise;
  }

  async run(): Promise<void> {
    if (this.runPromise) return this.runPromise;
    if (this.admissionGate?.paused) return;
    const operation = this.admissionGate ? this.admissionGate.run(() => this.runOnce()) : this.runOnce();
    this.runPromise = operation;
    try {
      await operation;
    } finally {
      if (this.runPromise === operation) this.runPromise = null;
    }
  }

  private async runOnce(): Promise<void> {
    this.database.expireAttachments();
    this.database.expireCardInstances();
    const inputBatchRetention = new SqliteInputBatchStore(this.database)
      .deleteTerminalBefore(cutoff(this.config.retention.redactedLogDays));
    if (inputBatchRetention.deleted > 0 || inputBatchRetention.retainedByReference > 0) {
      this.logger.info({
        event: "retention.input_batches.cleaned",
        ...inputBatchRetention,
      }, "Terminal Input Batch metadata retention completed");
    }
    const attachmentRoot = path.join(this.config.stateDir, "attachments");
    for (const record of this.database.attachmentFilesBefore(cutoff(this.config.retention.attachmentDays))) {
      try {
        await safeUnlink(attachmentRoot, record.safePath);
        this.database.deleteAttachment(record.id);
      } catch (error) {
        this.logger.warn({ attachmentId: record.id, error: safeError(error) }, "Attachment retention cleanup failed");
      }
    }
    const taskRoot = path.join(this.config.stateDir, "tasks");
    for (const record of this.database.artifactFilesBefore(cutoff(this.config.retention.artifactDays))) {
      try {
        await safeUnlink(taskRoot, record.safePath);
        this.database.deleteArtifact(record.id);
      } catch (error) {
        this.logger.warn({ artifactId: record.id, error: safeError(error) }, "Artifact retention cleanup failed");
      }
    }
    await this.cleanLogs();
    await new LocalDiagnosticsService(this.config).cleanBundles();
  }

  private async cleanLogs(): Promise<void> {
    const root = path.join(this.config.stateDir, "logs");
    const rootEntries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (rootEntries.length === 0) return;
    const files: Array<{ filePath: string; directory: string; size: number; mtimeMs: number }> = [];
    const walk = async (directory: string, entries: Dirent[], depth = 0): Promise<void> => {
      if (depth > 3) return;
      for (const entry of entries) {
        const filePath = assertLexicalPathInside(root, path.join(directory, entry.name));
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(filePath, await readdir(filePath, { withFileTypes: true }), depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const info = await stat(filePath);
        files.push({ filePath, directory, size: info.size, mtimeMs: info.mtimeMs });
      }
    };
    await walk(root, rootEntries);
    const threshold = Date.now() - this.config.retention.redactedLogDays * 86_400_000;
    const latestByDirectory = new Map<string, string>();
    for (const file of [...files].sort((left, right) => right.mtimeMs - left.mtimeMs)) {
      if (!latestByDirectory.has(file.directory)) latestByDirectory.set(file.directory, file.filePath);
    }
    const protectedFiles = new Set(latestByDirectory.values());
    const removed = new Set<string>();
    for (const file of files) {
      if (file.mtimeMs < threshold && !protectedFiles.has(file.filePath)) {
        await safeUnlink(root, file.filePath);
        removed.add(file.filePath);
      }
    }
    let totalBytes = files.filter((file) => !removed.has(file.filePath)).reduce((sum, file) => sum + file.size, 0);
    const maxBytes = this.config.logging.maxTotalMiB * 1024 * 1024;
    for (const file of [...files].sort((left, right) => left.mtimeMs - right.mtimeMs)) {
      if (totalBytes <= maxBytes) break;
      if (removed.has(file.filePath) || protectedFiles.has(file.filePath)) continue;
      await safeUnlink(root, file.filePath);
      removed.add(file.filePath);
      totalBytes -= file.size;
    }
    if (removed.size > 0) {
      this.logger.info({
        event: "retention.logs.cleaned",
        removedFiles: removed.size,
        remainingBytes: totalBytes,
      }, "Local diagnostic log retention completed");
    }
  }
}
