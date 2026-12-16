import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { diagnosticError } from "../diagnostics/error.js";
import { safeError } from "../security/redaction.js";

const FILE_NAME = "startup-failure.json";
const MAX_BYTES = 8_192;

function configRef(configPath: string): string {
  return createHash("sha256").update(path.resolve(configPath)).digest("hex");
}

/** Keep a bounded, redacted failure summary outside SQLite: preflight can fail before the DB opens. */
export async function recordStartupFailure(
  stateDir: string, configPath: string, startedAt: string, error: unknown,
  identity?: {attemptId?: string; processIdentity?: string | undefined},
): Promise<void> {
  const directory = path.join(stateDir, ".runtime");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `${FILE_NAME}.tmp-${randomUUID()}`);
  const diagnostic = diagnosticError(error);
  const failure = {
    schemaVersion: 1,
    configRef: configRef(configPath),
    pid: process.pid,
    ...(identity?.attemptId ? {attemptId: identity.attemptId} : {}),
    ...(identity?.processIdentity ? {processIdentity: identity.processIdentity} : {}),
    startedAt,
    failedAt: new Date().toISOString(),
    error: { ...diagnostic, message: diagnostic.message.slice(0, 1_024) },
  };
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(failure)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temporary, path.join(directory, FILE_NAME));
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

/** Accept only this configuration's failure from a startup that began during the current attempt. */
export async function readStartupFailure(
  stateDir: string, configPath: string, since: string,
  expected?: {pid?: number; attemptId?: string; processIdentity?: string},
): Promise<string | null> {
  try {
    const handle = await open(path.join(stateDir, ".runtime", FILE_NAME), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_BYTES || (info.mode & 0o077) !== 0
        || (typeof process.getuid === "function" && info.uid !== process.getuid())) return null;
      const text = await handle.readFile("utf8");
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) return null;
      const value = JSON.parse(text) as Record<string, unknown>;
      if (value.schemaVersion !== 1 || value.configRef !== configRef(configPath)
        || !Number.isInteger(value.pid) || Number(value.pid) <= 0
        || typeof value.startedAt !== "string" || typeof value.failedAt !== "string") return null;
      if (expected && ((expected.pid !== undefined && value.pid !== expected.pid)
        || (expected.attemptId !== undefined && value.attemptId !== expected.attemptId)
        || (expected.processIdentity !== undefined && value.processIdentity !== expected.processIdentity))) return null;
      const started = Date.parse(value.startedAt);
      const failed = Date.parse(value.failedAt);
      const boundary = Date.parse(since);
      if (![started, failed, boundary].every(Number.isFinite) || started < boundary
        || failed < started || failed > Date.now() + 1_000) return null;
      const error = value.error as Record<string, unknown> | undefined;
      if (!error || typeof error.message !== "string") return null;
      return safeError(error.message);
    } finally {
      await handle.close();
    }
  } catch {
    // Missing, malformed, or unreadable diagnostics must not block normal service control.
    return null;
  }
}
