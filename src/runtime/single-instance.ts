import { STARTUP_PHASES, type StartupProgress } from "./startup-trace.js";
import { z } from "zod";
import { readPrivateJson } from "../codex-runtime/files.js";
import { processIdentity } from "./admin-operation.js";
import { writePrivateJson } from "../codex-runtime/files.js";
import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { opaqueId } from "../utils/ids.js";
import { BRIDGE_VERSION } from "../version.js";

export interface LockInfo {
  pid: number;
  token: string;
  startedAt: string;
  configPath: string;
  version: string;
  readyAt: string | null;
  processIdentity?: string;
  maintenanceReadyAt?: string | null;
  supportsConfigPause?: boolean;
  configDigest?: string;
  maxConcurrentUsers?: number;
  fileAckTimeoutMs?: number;
  inlineMaxBytes?: number;
  streamMaxLifetimeMs?: number;
  fileAckAdapter?: string;
  bridgeDigest?: string;
  startup?: StartupProgress;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readLock(stateDir: string): Promise<LockInfo | null> {
  try {
    const value = await readPrivateJson(path.join(stateDir,".runtime/bridge.lock"),z.object({
      startup: z.object({attemptId:z.string().uuid(),phase:z.enum(STARTUP_PHASES),startedAt:z.iso.datetime(),phaseStartedAt:z.iso.datetime()}).optional(),
      version:z.string().max(40).default("unknown"),readyAt:z.string().max(128).nullable().default(null),
      pid:z.number().int().positive(),token:z.string().min(1).max(128),startedAt:z.string().min(1).max(128),configPath:z.string().min(1).max(4096),
    }).passthrough());
    return value as LockInfo;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

export class InstanceLock {
  private constructor(readonly filePath: string, readonly info: LockInfo) {}

  static async acquire(stateDir: string, configPath: string): Promise<InstanceLock> {
    const directory = path.join(stateDir, ".runtime");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filePath = path.join(directory, "bridge.lock");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(filePath, "wx", 0o600);
        const info: LockInfo = {
          pid: process.pid,
          token: opaqueId(),
          startedAt: new Date().toISOString(),
          configPath: path.resolve(configPath),
          version: BRIDGE_VERSION,
          supportsConfigPause: true,
          readyAt: null,
          processIdentity: (await processIdentity(process.pid)) ?? "unknown",
        };
        try {
          await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, "utf8");
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(filePath).catch(() => undefined);
          throw error;
        }
        await handle.close();
        return new InstanceLock(filePath, info);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;
        const existing = await readLock(stateDir);
        if (!existing) throw new Error("RECOVERY_REQUIRED：单实例锁身份未知，没有自动删除");
        if (isAlive(existing.pid)) {
          const identity = await processIdentity(existing.pid);
          if (!existing.processIdentity || identity === existing.processIdentity) throw new Error(`服务已在运行（PID ${existing.pid}）`);
          throw new Error("RECOVERY_REQUIRED：单实例锁 PID 身份已改变；未删除锁或控制该进程");
        }
        const stalePath = `${filePath}.stale-${opaqueId()}`;
        try {
          await rename(filePath, stalePath);
          await unlink(stalePath).catch(() => undefined);
        } catch (renameError) {
          if ((renameError as NodeJS.ErrnoException).code !== "ENOENT") throw renameError;
        }
      }
    }
    throw new Error("无法获取单实例锁");
  }

  async markStartupPhase(progress: StartupProgress): Promise<void> {
    const existing = await readLock(path.dirname(path.dirname(this.filePath)));
    if (existing?.token !== this.info.token || existing.pid !== process.pid) throw new Error("Bridge boot 身份已改变");
    this.info.startup = progress;
    await writePrivateJson(this.filePath, this.info);
  }

  async markMaintenanceReady(configDigest: string, bridgeDigest: string): Promise<void> {
    const existing = await readLock(path.dirname(path.dirname(this.filePath)));
    if (existing?.token !== this.info.token) throw new Error("Bridge boot 身份已改变");
    Object.assign(this.info, { configDigest, bridgeDigest, maintenanceReadyAt: new Date().toISOString() });
    await writePrivateJson(this.filePath, this.info);
  }

  async markReady(): Promise<void> {
    const existing = await readLock(path.dirname(path.dirname(this.filePath)));
    if (existing?.token !== this.info.token || existing.pid !== process.pid) throw new Error("单实例锁已失效，无法标记服务就绪");
    const readyAt = new Date().toISOString();
    const temporary = `${this.filePath}.tmp-${this.info.token}`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ ...this.info, readyAt }, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      await rename(temporary, this.filePath);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    this.info.readyAt = readyAt;
  }

  async release(): Promise<void> {
    const existing = await readLock(path.dirname(path.dirname(this.filePath)));
    if (existing?.token === this.info.token && existing.pid === process.pid) {
      await unlink(this.filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}
