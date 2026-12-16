import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, lstat, unlink, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { privateDirectory, readPrivateJson, syncDirectory } from "../codex-runtime/files.js";

const execFileAsync = promisify(execFile);
const owners = new WeakSet<object>();
const lockSchema = z.object({ schemaVersion: z.literal(1), ownerId: z.string().uuid(), pid: z.number().int().positive(),
  processIdentity: z.string().min(1).max(128), startedAt: z.iso.datetime() }).strict();

export interface AdminOperationContext { readonly stateDir: string; readonly ownerId: string }

export async function processIdentity(pid: number): Promise<string | null> {
  if(!Number.isSafeInteger(pid)||pid<1||pid>2_147_483_647)throw new Error("PROCESS_IDENTITY_UNVERIFIED");
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      timeout: 3_000, maxBuffer: 1_024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    if(!stdout.trim())throw new Error("PROCESS_IDENTITY_UNVERIFIED");
    return stdout.trim();
  } catch(error) {
    // ps reports an absent PID with exit 1 and no output. Timeout, access and
    // executable failures are uncertainty, never proof that an owner has exited.
    const failure=error as {code?:unknown;stdout?:unknown;stderr?:unknown};
    if(failure.code===1&&String(failure.stdout??"").trim()===""&&String(failure.stderr??"").trim()==="")return null;
    throw new Error("PROCESS_IDENTITY_UNVERIFIED");
  }
}

export class AdminOperationCoordinator {
  constructor(readonly stateDir: string) {}

  assertContext(context: AdminOperationContext): void {
    if (!owners.has(context) || path.resolve(context.stateDir) !== path.resolve(this.stateDir)) {
      throw new Error("管理操作上下文无效");
    }
  }

  async run<T>(operation: (context: AdminOperationContext) => Promise<T>, existing?: AdminOperationContext): Promise<T> {
    if (existing) { this.assertContext(existing); return operation(existing); }
    const directory = path.join(this.stateDir, ".runtime");
    await privateDirectory(directory);
    const file = path.join(directory, "admin-operation.lock");
    const identity = await processIdentity(process.pid);
    if (!identity) throw new Error("无法确认管理进程启动身份；已拒绝变更");
    // Old helpers still use config.lock. Do not race one during transition.
    if (await lstat(path.join(directory, "config.lock")).catch(() => null)) throw new Error("发现旧配置事务锁；请先核对旧操作是否完成");
    let acquired = false;
    const ownerId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(file, "wx", 0o600);
        try {
          await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, ownerId, pid: process.pid, processIdentity: identity, startedAt: new Date().toISOString() })}\n`);
          await handle.sync();
        } finally { await handle.close(); }
        await syncDirectory(directory);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const value = await readPrivateJson(file, lockSchema).catch(() => null);
        if (!value) throw new Error("RECOVERY_REQUIRED：管理锁不完整；没有自动删除");
        const liveIdentity = await processIdentity(value.pid);
        if (liveIdentity !== null) throw new Error(liveIdentity === value.processIdentity
          ? "另一个管理操作正在进行，请稍后重试" : "RECOVERY_REQUIRED：管理锁 PID 已复用；请核对残留操作");
        const { assertInstallSettled } = await import("./install-fence.js");
        await assertInstallSettled(this.stateDir);
        await rename(file, `${file}.stale-${ownerId}`);
      }
    }
    if (!acquired) throw new Error("无法获取 Bridge 管理锁");
    const context: AdminOperationContext = Object.freeze({ stateDir: this.stateDir, ownerId });
    owners.add(context);
    try { return await operation(context); }
    finally {
      owners.delete(context);
      const current = await readPrivateJson(file, lockSchema).catch(() => null);
      if (current?.ownerId === ownerId) await unlink(file);
    }
  }
}
