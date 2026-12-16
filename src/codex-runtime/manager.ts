import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config/load.js";
import { canonicalDigest } from "../config/canonical.js";
import type { BridgeConfig } from "../config/schema.js";
import { AdminOperationCoordinator, processIdentity } from "../runtime/admin-operation.js";
import { readPrivateJson, writePrivateJson } from "./files.js";
import { operationFile, operationSchema, readCliSelection, type RuntimeOperation } from "./cli-selection.js";
import { executeCliUpdate } from "./cli-update.js";

type CliRequest = Pick<RuntimeOperation, "operationId" | "expectedDigest" | "confirmedPreviewDigest"> & { expectedRevision: number };
const busy = (op: RuntimeOperation) => op.state === "RUNNING" || op.state === "QUEUED";

// At most one administrative change is in flight. Progress is recoverable
// after closing the App but old operations never participate in CLI startup.
export class CodexRuntimeManager {
  constructor(readonly configPath: string) {}
  private config() { return loadConfig(this.configPath, { validatePaths: false }); }

  private async lastOperation(config: BridgeConfig) {
    const op = await readPrivateJson(operationFile(config), operationSchema).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!op || !busy(op) || op.workerIdentity === await processIdentity(op.workerPid)) return op;
    // A worker may have stopped between the service's atomic rename and the ACK.
    if (op.target && canonicalDigest((await readCliSelection(config)).current) === canonicalDigest(op.target)) {
      return { ...op, state: "SUCCEEDED" as const, phase: "CLI_ACTIVE" };
    }
    return { ...op, state: "FAILED" as const, reason: "WORKER_LOST" };
  }

  async pendingCli(config: BridgeConfig) {
    const op = await this.lastOperation(config);
    return op && busy(op) ? op : null;
  }
  async operationStatus(id: string) {
    const op = await this.lastOperation(await this.config());
    if (op?.operationId !== id) throw new Error("此次更新已结束，请刷新查看当前 CLI。");
    return op;
  }

  async enqueue(kind: RuntimeOperation["kind"], request: CliRequest): Promise<RuntimeOperation> {
    const { operationId, expectedRevision, expectedDigest, confirmedPreviewDigest } = request;
    const initial = await this.config();
    return new AdminOperationCoordinator(initial.stateDir).run(async () => {
      const config = await this.config();
      if (config.stateDir !== initial.stateDir || config.revision !== expectedRevision || canonicalDigest(config) !== expectedDigest)
        throw new Error("配置已变化，请重新检查更新。");
      const last = await this.lastOperation(config);
      if (last?.operationId === operationId) {
        if (last.kind !== kind || last.confirmedPreviewDigest !== confirmedPreviewDigest) throw new Error("更新请求已变化。");
        return last;
      }
      if (last && busy(last)) throw new Error("已有 CLI 更新正在进行。");
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("./worker.js", import.meta.url)),
        "--config", path.resolve(this.configPath), "--operation", operationId], {
        detached: true, shell: false, stdio: "ignore",
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME, ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) },
      });
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.unref();
      const op = operationSchema.parse({ operationId, kind, expectedDigest, confirmedPreviewDigest,
        state: "QUEUED", phase: "QUEUED", target: null, reason: null, workerPid: child.pid,
        workerIdentity: child.pid && await processIdentity(child.pid) });
      await writePrivateJson(operationFile(config), op);
      return op;
    });
  }

  async execute(id: string) {
    const config = await this.config();
    await new AdminOperationCoordinator(config.stateDir).run(async () => {
      const file = operationFile(config);
      const op = await readPrivateJson(file, operationSchema);
      if (op.operationId !== id || op.state !== "QUEUED" || op.workerPid !== process.pid
        || op.workerIdentity !== await processIdentity(process.pid)) return;
      const save = (patch: Partial<RuntimeOperation>) => writePrivateJson(file, Object.assign(op, patch));
      const signal = AbortSignal.timeout(480_000);
      try {
        if (canonicalDigest(await this.config()) !== op.expectedDigest || canonicalDigest(config) !== op.expectedDigest) throw new Error("CLI_STALE");
        await save({ state: "RUNNING", phase: "CLI_CHECKING" });
        await executeCliUpdate(config, op, signal, (phase, target) => save({ phase, target: target ?? null }));
      } catch (error) {
        const reason = error instanceof Error && /^CLI_[A-Z_]+$/u.test(error.message) ? error.message : "CLI_FAILED";
        await save({ state: "FAILED", reason });
        return;
      }
      await save({ state: "SUCCEEDED", phase: "CLI_ACTIVE" });
    });
  }
}
