import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { AdminOperationCoordinator, processIdentity, type AdminOperationContext } from "./admin-operation.js";
import { readLock } from "./single-instance.js";

const execFileAsync = promisify(execFile);
export interface BridgeProcessOperations {
  identity(pid: number): Promise<string | null>;
  command(pid: number): Promise<string>;
  signal(pid: number): void;
}
const system: BridgeProcessOperations = {
  identity: processIdentity,
  async command(pid) { return (await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8", timeout: 3_000, maxBuffer: 8_192, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  })).stdout.trim(); },
  signal(pid) { process.kill(pid, "SIGTERM"); },
};
export async function stopOwnedBridge(configPath: string, context: AdminOperationContext, operations = system, attempts = 40): Promise<void> {
  // The coordinator owns this state directory. A settings replacement can
  // stop the verified previous process without interpreting its config.
  new AdminOperationCoordinator(context.stateDir).assertContext(context);
  const lock = await readLock(context.stateDir); if (!lock) return;
  const identity = await operations.identity(lock.pid); if (identity === null) return;
  const command = await operations.command(lock.pid);
  if (!lock.processIdentity || lock.processIdentity === "unknown" || identity !== lock.processIdentity
    || path.resolve(lock.configPath) !== path.resolve(configPath)
    || !command.endsWith(` start --config ${path.resolve(configPath)}`)
    || !/(?:dist\/cli\.js|src\/cli\.ts)\s+start\s+--config\s/u.test(command)) {
    throw new Error("Bridge PID、启动身份或固定启动参数未匹配；未发送信号");
  }
  const latest = await readLock(context.stateDir);
  if (latest?.token !== lock.token || await operations.identity(lock.pid) !== lock.processIdentity) throw new Error("Bridge boot 已改变；未发送信号");
  operations.signal(lock.pid);
  for (let index = 0; index < attempts; index++) {
    if (await operations.identity(lock.pid) !== lock.processIdentity) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Bridge 尚未在 ${attempts * 0.25} 秒内停止；未执行强制终止`);
}
