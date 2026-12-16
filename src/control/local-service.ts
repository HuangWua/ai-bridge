import { readLaunchdStatus, type LaunchdStatus } from "./launchd-status.js";
import type { StartupProgress } from "../runtime/startup-trace.js";
import { stopOwnedBridge } from "../runtime/owned-process.js";
import { assertInstallSettled } from "../runtime/install-fence.js";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ConfigServiceLifecycle } from "../config/manager.js";
import { formatBridgeStatus, readBridgeStatus, type BridgeStatusSnapshot } from "../runtime/status.js";
import { readLaunchAgentAutoStart, writeLaunchAgentAutoStart } from "./launch-agent.js";
import { loadConfig } from "../config/load.js";
import { canonicalDigest } from "../config/canonical.js";
import { cliExecution } from "../codex-runtime/cli-selection.js";
import { AdminOperationCoordinator, type AdminOperationContext } from "../runtime/admin-operation.js";
import { readLock } from "../runtime/single-instance.js";
import { readStartupFailure } from "../runtime/startup-failure.js";

const execFileAsync = promisify(execFile);
const SERVICE_LABEL = "com.openai.wecom-codex-bridge";
const DEFAULT_WAIT_ATTEMPTS = 40;
const DEFAULT_READY_WAIT_ATTEMPTS = 120;
const DEFAULT_WAIT_INTERVAL_MS = 250;

export interface ServiceStatusSnapshot {
  launchAgentInstalled: boolean;
  launchAgentLoaded: boolean;
  loginAutoStartEnabled: boolean | null;
  runtime: BridgeStatusSnapshot;
  lifecycle?: "STOPPED" | "STARTING" | "READY" | "FAILED" | "RECOVERY_REQUIRED" | "UNKNOWN";
  launchd?: LaunchdStatus;
  startup?: StartupProgress;
  actionOutcome?: "SUBMITTED";
}

export interface ServiceOperations extends ConfigServiceLifecycle {
  requestStart?(): Promise<ServiceStatusSnapshot>;
  requestRestart?(): Promise<ServiceStatusSnapshot>;
  status(): Promise<ServiceStatusSnapshot>;
  start(): Promise<ServiceStatusSnapshot>;
  stop(): Promise<ServiceStatusSnapshot>;
  setLoginAutoStart(enabled: boolean): Promise<ServiceStatusSnapshot>;
}

export interface LocalServiceControllerOptions {
  resolveCli?: typeof cliExecution;
  projectRoot?: string;
  homeDirectory?: string;
  nodeExecutable?: string;
  waitAttempts?: number;
  readyWaitAttempts?: number;
  waitIntervalMs?: number;
  platform?: NodeJS.Platform;
  readLaunchd?: () => Promise<LaunchdStatus>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  runCommand?: (file: string, args: string[], timeoutMs: number) => Promise<void>;
}

async function regularFileExists(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    return info.isFile() && !info.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class LocalServiceController implements ServiceOperations {
  readonly configPath: string;
  readonly projectRoot: string;
  readonly cliPath: string;
  readonly launchAgentPath: string;
  private readonly nodeExecutable: string;
  private readonly serviceDomain: string;
  private readonly serviceTarget: string;
  private readonly waitAttempts: number;
  private readonly readyWaitAttempts: number;
  private readonly waitIntervalMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly runCommand: (file: string, args: string[], timeoutMs: number) => Promise<void>;

  constructor(configPath: string, private readonly options: LocalServiceControllerOptions = {}) {
    this.configPath = path.resolve(configPath);
    this.projectRoot = options.projectRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    this.cliPath = path.join(this.projectRoot, "dist", "cli.js");
    this.launchAgentPath = path.join(options.homeDirectory ?? homedir(), "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
    this.serviceDomain = `gui/${typeof process.getuid === "function" ? process.getuid() : 0}`;
    this.serviceTarget = `${this.serviceDomain}/${SERVICE_LABEL}`;
    this.waitAttempts = options.waitAttempts ?? DEFAULT_WAIT_ATTEMPTS;
    this.readyWaitAttempts = options.readyWaitAttempts ?? options.waitAttempts ?? DEFAULT_READY_WAIT_ATTEMPTS;
    this.waitIntervalMs = options.waitIntervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
    this.platform = options.platform ?? process.platform;
    this.runCommand = options.runCommand ?? (async (file, args, timeout) => {
      await execFileAsync(file, args, { encoding: "utf8", timeout, maxBuffer: 1024 * 1024 });
    });
  }

  async status(): Promise<ServiceStatusSnapshot> {
    const [launchAgentInstalled, launchd, runtime] = await Promise.all([
      regularFileExists(this.launchAgentPath),
      this.launchdStatus(),
      readBridgeStatus(this.configPath),
    ]);
    let loginAutoStartEnabled: boolean | null = null;
    if (launchAgentInstalled) {
      try {
        loginAutoStartEnabled = await readLaunchAgentAutoStart(this.launchAgentPath);
      } catch {
        // Keep runtime status available; the explicit toggle operation will surface
        // a safe, actionable error when the plist cannot be updated.
      }
    }
    const lifecycle = runtime.ownership === "unverified" ? "RECOVERY_REQUIRED"
      : runtime.ready ? "READY" : runtime.running || (launchd.pid !== null && launchd.owned) ? "STARTING"
      : launchd.pid !== null || launchd.state === "unknown" ? "UNKNOWN"
      : launchd.lastExitCode !== null && launchd.lastExitCode !== 0 ? "FAILED" : "STOPPED";
    const config = await loadConfig(this.configPath, {validatePaths:false});
    const lock = runtime.running ? await readLock(config.stateDir) : null;
    return { launchAgentInstalled, launchAgentLoaded: launchd.loaded, loginAutoStartEnabled, runtime, launchd, lifecycle,
      ...(lock?.pid === runtime.pid && lock?.startup ? {startup:lock.startup} : {}) };
  }

  async isRunning(): Promise<boolean> {
    const status = await this.status();
    return status.runtime.running || ["STARTING", "UNKNOWN", "RECOVERY_REQUIRED"].includes(status.lifecycle ?? "");
  }

  async healthCheck(expectedConfigDigest?: string): Promise<void> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    const status = await this.waitForReady(config.stateDir, new Date().toISOString());
    if (!status.runtime.ready) throw new Error("Bridge 服务尚未就绪");
    if (expectedConfigDigest !== undefined) {
      const lock = await readLock(config.stateDir);
      if (!lock?.readyAt || lock.pid !== status.runtime.pid || lock.startedAt !== status.runtime.startedAt
        || path.resolve(lock.configPath) !== this.configPath || lock.configDigest !== expectedConfigDigest
        || canonicalDigest(config) !== expectedConfigDigest) {
        throw new Error("Bridge 就绪进程与预期配置不一致");
      }
    }
  }

  async start(context?: AdminOperationContext): Promise<ServiceStatusSnapshot> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    return new AdminOperationCoordinator(config.stateDir).run((owner) => this.startLocked(owner), context);
  }

  async requestStart(): Promise<ServiceStatusSnapshot> {
    const config = await loadConfig(this.configPath, {validatePaths:false});
    return new AdminOperationCoordinator(config.stateDir).run((owner) => this.startLocked(owner, "submit"));
  }

  async requestRestart(): Promise<ServiceStatusSnapshot> {
    const config = await loadConfig(this.configPath, {validatePaths:false});
    return new AdminOperationCoordinator(config.stateDir).run(async (owner) => {
      const current = await this.status();
      if (current.lifecycle === "STARTING") return {...current, actionOutcome:"SUBMITTED"};
      await this.preflightStart();
      await this.stopLocked(owner);
      return this.startLocked(owner, "submit");
    });
  }

  private async startLocked(context: AdminOperationContext, mode: "submit" | "start" | "restart" = "start"): Promise<ServiceStatusSnapshot> {
    const restarting = mode === "restart";
    if (this.platform !== "darwin") throw new Error("LaunchAgent 服务控制仅支持 macOS");
    const current = await this.status();
    if (current.runtime.ready) return current;
    if (current.lifecycle === "UNKNOWN" || current.lifecycle === "RECOVERY_REQUIRED") throw new Error("Bridge 进程身份尚未确认，请先同步诊断；未重复启动");
    if (current.runtime.running || current.lifecycle === "STARTING") {
      if (mode === "submit") return {...current, actionOutcome:"SUBMITTED"};
      const config = await loadConfig(this.configPath, { validatePaths: false });
      const settled = await this.waitForReady(config.stateDir, current.runtime.startedAt ?? new Date().toISOString(), restarting);
      if (!settled.runtime.ready) throw new Error(restarting ? "Bridge 重启等待就绪超时（60 秒）" : "Bridge 进程已启动，但未在 30 秒内就绪");
      return settled;
    }
    if (!current.launchAgentInstalled) throw new Error("尚未安装登录自启服务，请先执行 personal:install");
    if (!await regularFileExists(this.cliPath)) throw new Error("尚未构建 Bridge CLI，请先执行 npm run build");
    const config = await this.preflightStart();
    const attemptStartedAt = new Date().toISOString();

    await this.launchctl(["enable", this.serviceTarget]);
    if (!current.launchAgentLoaded) await this.launchctl(["bootstrap", this.serviceDomain, this.launchAgentPath]);
    await this.launchctl(["kickstart", this.serviceTarget]);
    if (mode === "submit") return {...await this.status(), actionOutcome:"SUBMITTED"};
    const settled = await this.waitForReady(config.stateDir, attemptStartedAt, restarting);
    if (!settled.runtime.ready) throw new Error(restarting ? "Bridge 重启等待就绪超时（60 秒）" : "启动请求已提交，但 Bridge 未在 30 秒内就绪");
    return settled;
  }

  async stop(context?: AdminOperationContext): Promise<ServiceStatusSnapshot> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    return new AdminOperationCoordinator(config.stateDir).run((owner) => this.stopLocked(owner), context);
  }

  private async stopLocked(context: AdminOperationContext, restarting = false): Promise<ServiceStatusSnapshot> {
    const current = await this.status();
    if (!current.runtime.running) {
      if (["STARTING", "UNKNOWN", "RECOVERY_REQUIRED"].includes(current.lifecycle ?? "")) throw new Error("Bridge 启动身份尚未确认；未发送停止信号，请等待启动回执后重试");
      return current;
    }
    if (this.options.runCommand) await this.runCli("stop"); // Injected process harness only.
    // A rollback may need to drain a just-started discovery before the process exits.
    else await stopOwnedBridge(this.configPath, context, undefined, restarting ? 160 : undefined);
    const stalePid = (status: ServiceStatusSnapshot) =>
      current.runtime.pid !== null && status.launchd?.pid === current.runtime.pid;
    const settled = await this.waitFor((status) => !status.runtime.running && !stalePid(status));
    if (settled.runtime.running || stalePid(settled)) throw new Error("停止请求未在 10 秒内完成；未执行强制终止");
    return settled;
  }

  async setLoginAutoStart(enabled: boolean, context?: AdminOperationContext): Promise<ServiceStatusSnapshot> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    return new AdminOperationCoordinator(config.stateDir).run((owner) => this.setLoginAutoStartLocked(enabled, owner), context);
  }

  private async setLoginAutoStartLocked(enabled: boolean, context: AdminOperationContext): Promise<ServiceStatusSnapshot> {
    if (process.platform !== "darwin") throw new Error("LaunchAgent 登录自启设置仅支持 macOS");
    if (!await regularFileExists(this.launchAgentPath)) {
      throw new Error("尚未安装 LaunchAgent 启动项，请先执行 personal:install");
    }
    await writeLaunchAgentAutoStart(this.launchAgentPath, enabled);
    return this.status();
  }

  async restart(context?: AdminOperationContext): Promise<void> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    return new AdminOperationCoordinator(config.stateDir).run((owner) => this.restartLocked(owner), context);
  }

  private async restartLocked(context: AdminOperationContext): Promise<void> {
    if (this.platform !== "darwin") throw new Error("LaunchAgent 服务控制仅支持 macOS");
    // Reject an incompatible replacement before stopping a healthy, older process.
    await this.preflightStart();
    await this.stopLocked(context, true);
    await this.startLocked(context, "restart");
  }

  async startMaintenance(context: AdminOperationContext): Promise<void> {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    await new AdminOperationCoordinator(config.stateDir).run(async () => {
      await this.preflightStart();
      const current = await this.status();
      if (current.runtime.ready) return;
      if (!current.launchAgentInstalled) throw new Error("Bridge 启动项尚未安装");
      await this.launchctl(["enable", this.serviceTarget]);
      if (!current.launchAgentLoaded) await this.launchctl(["bootstrap", this.serviceDomain, this.launchAgentPath]);
      await this.launchctl(["kickstart", this.serviceTarget]);
      for (let index = 0; index <= this.readyWaitAttempts; index++) {
        const lock = await readLock(config.stateDir);
        if (lock?.maintenanceReadyAt) return;
        if (index < this.readyWaitAttempts) await new Promise((resolve) => setTimeout(resolve, this.waitIntervalMs));
      }
      throw new Error("Bridge maintenanceReady 未在期限内确认");
    }, context);
  }

  private async preflightStart() {
    const config = await loadConfig(this.configPath, { validatePaths: false });
    await assertInstallSettled(config.stateDir);
    await (this.options.resolveCli ?? cliExecution)(config);
    return config;
  }

  private async waitForReady(stateDir: string, since: string, restarting = false): Promise<ServiceStatusSnapshot> {
    const now = this.options.now ?? (() => performance.now());
    // A synchronous config restart includes launchd dispatch and two runtime checks.
    const attempts = this.readyWaitAttempts * (restarting ? 2 : 1);
    const deadline = now() + attempts * this.waitIntervalMs;
    let latest = await this.status();
    const initial = latest.startup;
    const expected = latest.runtime.pid === null ? undefined : {pid:latest.runtime.pid, ...(initial ? {attemptId:initial.attemptId} : {})};
    for (let index = 0; index <= attempts; index += 1) {
      if (latest.runtime.ready) return latest;
      if (!latest.runtime.running) {
        const failure = await readStartupFailure(stateDir, this.configPath, since, expected);
        if (failure) throw new Error(`Bridge 启动失败：${failure}`);
      }
      if (index === attempts || (this.waitIntervalMs > 0 && now() >= deadline)) break;
      await (this.options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(Math.max(0, Math.min(this.waitIntervalMs, deadline - now())));
      latest = await this.status();
    }
    return latest;
  }

  private async waitFor(predicate: (status: ServiceStatusSnapshot) => boolean): Promise<ServiceStatusSnapshot> {
    let latest = await this.status();
    for (let index = 0; index < this.waitAttempts && !predicate(latest); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, this.waitIntervalMs));
      latest = await this.status();
    }
    return latest;
  }

  private async launchdStatus(): Promise<LaunchdStatus> {
    if (this.options.readLaunchd) return this.options.readLaunchd();
    if (this.platform !== "darwin") return {loaded:false,state:"absent",pid:null,owned:false,lastExitCode:null};
    return readLaunchdStatus(this.serviceTarget, this.cliPath, this.configPath, this.nodeExecutable);
  }

  private async launchctl(args: string[], tolerateFailure = false): Promise<void> {
    try {
      await this.runCommand("/bin/launchctl", args, 15_000);
    } catch (error) {
      if (!tolerateFailure) throw error;
    }
  }

  private async runCli(command: "stop"): Promise<void> {
    await this.runCommand(this.nodeExecutable, [
      "--disable-warning=ExperimentalWarning",
      this.cliPath,
      command,
      "--config",
      this.configPath,
    ], 30_000);
  }
}

export function formatServiceStatus(status: ServiceStatusSnapshot): string {
  const autoStart = status.loginAutoStartEnabled === null
    ? "无法识别"
    : status.loginAutoStartEnabled ? "已开启" : "已关闭";
  return [
    `启动项：${status.launchAgentInstalled ? "已安装" : "未安装"}`,
    `登录后自动启动：${autoStart}`,
    `当前会话启动项：${status.launchAgentLoaded ? "已加载" : "未加载"}`,
    "",
    formatBridgeStatus(status.runtime),
  ].join("\n");
}
