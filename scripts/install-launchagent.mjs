#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { access, chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { deploymentId, updateDeploymentManifest } from "./deployment-storage.mjs";
import { reviewedConfigPath, recordReadyService, waitForMaintenanceReady, waitForServiceReady } from "./service-deployment.mjs";
import { recoverFailedInstall } from "./install-recovery.mjs";
import {
  activateRuntimeBundle,
  discardStagingBundle,
  restoreRuntimeBundle,
  runtimeBundleMatchesCurrent,
  stageRuntimeBundle,
} from "./runtime-bundle.mjs";

const execFileAsync = promisify(execFile);
const label = "com.openai.wecom-codex-bridge";
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.resolve(process.argv[2] ?? path.join(os.homedir(), "Library", "Application Support", "wecom-codex-bridge", "config.json"));
const configLoaderPath = path.join(projectRoot, "dist", "config", "load.js");
const launchAgentSettingsPath = path.join(projectRoot, "dist", "control", "launch-agent.js");
const launchAgents = path.join(os.homedir(), "Library", "LaunchAgents");
const destination = path.join(launchAgents, `${label}.plist`);
const serviceTarget = `gui/${process.getuid()}`;
const options = process.argv.slice(3);
const reviewedPath = reviewedConfigPath(options);
const deploymentOption = options.find((value) => value.startsWith("--deployment-id="));
const releaseOption = options.find(value => value.startsWith("--release-upgrade="));
if (options.length !== Number(Boolean(releaseOption)) + Number(Boolean(deploymentOption)) + Number(Boolean(reviewedPath))) throw new Error("未知或重复安装参数");
const confirmedRelease = releaseOption?.slice("--release-upgrade=".length);
if (releaseOption && !/^[a-f0-9]{64}$/u.test(confirmedRelease)) throw new Error("正式版升级预览摘要无效");
const currentDeploymentId = deploymentOption?.slice("--deployment-id=".length) || deploymentId();
if (!/^deployment-\d+-\d+$/u.test(currentDeploymentId)) throw new Error("部署编号无效");

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function plist(stateDir, executablePath, cliPath, workingDirectory, loginAutoStartEnabled) {
  const args = [process.execPath, "--disable-warning=ExperimentalWarning", cliPath, "start", "--config", configPath];
  const runAtLoad = loginAutoStartEnabled ? "<true/>" : "<false/>";
  const keepAlive = loginAutoStartEnabled
    ? "<dict><key>SuccessfulExit</key><false/></dict>"
    : "<false/>";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>${args.map((item) => `\n    <string>${xml(item)}</string>`).join("")}\n  </array>
  <key>WorkingDirectory</key><string>${xml(workingDirectory)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(executablePath)}</string></dict>
  <key>RunAtLoad</key>${runAtLoad}
  <key>KeepAlive</key>${keepAlive}
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${xml(path.join(stateDir, "logs", "bridge.stdout.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(stateDir, "logs", "bridge.stderr.log"))}</string>
</dict>
</plist>
`;
}

async function launchctl(args, tolerateFailure = false) {
  try {
    await execFileAsync("/bin/launchctl", args, { timeout: 15_000, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (!tolerateFailure) throw error;
  }
}

await access(configPath);
await access(configLoaderPath);
await access(launchAgentSettingsPath);
const { loadConfig } = await import(pathToFileURL(configLoaderPath).href);
const { readLaunchAgentAutoStart } = await import(pathToFileURL(launchAgentSettingsPath).href);
const config = await loadConfig(reviewedPath ?? configPath, { createStateDir: !reviewedPath });
const stateDir = config.stateDir;
const { AdminOperationCoordinator } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/admin-operation.js")).href);
const { processIdentity } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/admin-operation.js")).href);
const { readLock } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/single-instance.js")).href);
const { stopOwnedBridge } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/owned-process.js")).href);
const { readMaintenanceSnapshot, requestMaintenance } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/maintenance.js")).href);
const { assertInstallSettled, readInstallFence, writeInstallFence } = await import(pathToFileURL(path.join(projectRoot, "dist/runtime/install-fence.js")).href);
await new AdminOperationCoordinator(stateDir).run(async (operationContext) => {
const previousFence = await assertInstallSettled(stateDir);
const release = await import(pathToFileURL(path.join(projectRoot, "dist/codex-runtime/release-upgrade.js")).href);
const runtimePlan = await release.planReleaseUpgrade(config, configPath, reviewedPath);
if (confirmedRelease && runtimePlan.previewDigest !== confirmedRelease) throw new Error("正式版升级预览已变化");
async function checkInstallationIdle() {
  const snapshot = await readMaintenanceSnapshot(stateDir, { replacingConfig: Boolean(reviewedPath) });
  if (snapshot.counts.waitingReplies) throw new Error("仍有待补充的原任务，请在原私聊继续或停止后再切换配置");
  if (!snapshot.idle) throw new Error("Bridge 尚有未结算任务或副作用，安装被阻断");
}
await checkInstallationIdle();

let loginAutoStartEnabled = true;
try {
  loginAutoStartEnabled = await readLaunchAgentAutoStart(destination);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const preparedRuntime = await stageRuntimeBundle(projectRoot, stateDir);
const stagedCliPath = path.join(preparedRuntime.candidate, "dist", "cli.js");
const runtimeUnchanged = await runtimeBundleMatchesCurrent(preparedRuntime);
const executablePath = [...new Set([
  path.dirname(process.execPath),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
])].join(":");
await mkdir(path.join(stateDir, "logs"), { recursive: true, mode: 0o700 });
await mkdir(launchAgents, { recursive: true, mode: 0o700 });

let plistBackup = null;
const temporary = `${destination}.tmp-${process.pid}`;
let runtimeBackup = null;
let runtimeActivated = false;
let runtimeActivationAttempted = false;
let newPlistInstalled = false;
let mutationStarted = false;
let candidateStartAttempted = false;
let maintenanceBoot = null;
let maintenancePaused = false;
let fence = null;
let releaseAttempted = false;
let committed=false;
const advanceFence = async (patch) => {
  fence = { ...fence, ...patch, updatedAt: new Date().toISOString() };
  await writeInstallFence(stateDir, fence);
};
try {
  process.stdout.write("正在执行上线前检查……\n");
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", stagedCliPath, "doctor", "--offline",
    "--config", reviewedPath ?? configPath], { stdio: "inherit", timeout: 120_000 });
  const { bridgeBuildDigest } = await import(pathToFileURL(path.join(preparedRuntime.candidate, "dist/codex-runtime/fingerprint.js")).href);
  const candidateBridgeDigest = await bridgeBuildDigest();
  if(candidateBridgeDigest!==runtimePlan.bridgeDigest)throw new Error("待安装 Bridge 构建与预览不一致");

  process.stdout.write("正在平稳停止现有服务（如有）……\n");
  maintenanceBoot = await readLock(stateDir);
  if ((maintenanceBoot?.token ?? null) !== runtimePlan.bootId) throw new Error("升级预览后服务已变化");
  await release.assertReleaseConfig(configPath, config, runtimePlan);
  if (maintenanceBoot?.readyAt) {
    await requestMaintenance(stateDir, maintenanceBoot.token, currentDeploymentId, "PAUSE");
    maintenancePaused = true;
  }
  await checkInstallationIdle();
  const workerIdentity = await processIdentity(process.pid);
  if (!workerIdentity) throw new Error("无法确认安装进程身份");
  fence = { schemaVersion: 1, operationId: currentDeploymentId, phase: "PREPARED", configDigest: runtimePlan.configDigest,
    bridgeDigest: candidateBridgeDigest, workerPid: process.pid, workerIdentity,
    newBootId: null, candidateStartAttempted: false, businessDbMayHaveChanged: false, nativeHomeMayHaveChanged: false,
    updatedAt: new Date().toISOString(), reason: null };
  await writeInstallFence(stateDir, fence);
  mutationStarted = true;
  await stopOwnedBridge(configPath, operationContext);
  await launchctl(["bootout", serviceTarget, destination], true);
  await release.switchRelease(configPath, config, runtimePlan);
  try {
    await access(destination);
    plistBackup = `${destination}.backup-${Date.now()}`;
    await rename(destination, plistBackup);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  if (!runtimeUnchanged) {
    runtimeActivationAttempted = true;
    runtimeBackup = await activateRuntimeBundle(preparedRuntime);
    runtimeActivated = true;
  }
  await writeFile(temporary, plist(stateDir, executablePath, preparedRuntime.cliPath, preparedRuntime.current, loginAutoStartEnabled), { mode: 0o600, flag: "wx" });
  await rename(temporary, destination);
  newPlistInstalled = true;
  await chmod(destination, 0o600);
  // bootstrap can start the process even if its acknowledgement fails.
  await advanceFence({ phase: "ACTIVATING", candidateStartAttempted: true, businessDbMayHaveChanged: true, nativeHomeMayHaveChanged: true });
  candidateStartAttempted = true;
  await launchctl(["bootstrap", serviceTarget, destination]);
  // Deployment starts the current session explicitly while preserving whether
  // future login sessions should start the Bridge automatically.
  await launchctl(["kickstart", `${serviceTarget}/${label}`]);
  const candidateBoot = await waitForMaintenanceReady(() => readLock(stateDir), maintenanceBoot?.token);
  if (candidateBoot.processIdentity !== await processIdentity(candidateBoot.pid)
    || candidateBoot.configPath !== configPath || candidateBoot.configDigest !== fence.configDigest
    || candidateBoot.bridgeDigest !== fence.bridgeDigest) throw new Error("安装维护就绪回执与实际组合不匹配");
  releaseAttempted = true;
  await advanceFence({ phase: "COMMITTED", newBootId: candidateBoot.token });
  committed = true;
  await waitForServiceReady(timeout => execFileAsync(process.execPath, [
    "--disable-warning=ExperimentalWarning", preparedRuntime.cliPath, "status", "--config", configPath,
  ], { encoding: "utf8", timeout, maxBuffer: 1024 * 1024 }));
  if ((await readLock(stateDir))?.token !== candidateBoot.token) throw new Error("确认就绪时服务启动实例已变化");
} catch (error) {
  if(committed) {
    await updateDeploymentManifest(stateDir,currentDeploymentId,{status:"committed-status-unconfirmed",configRevision:config.revision}).catch(()=>undefined);
    throw new Error("安装已持久提交，服务状态确认失败；保留已提交版本，请核对状态。",{cause:error});
  }
  if (!mutationStarted && maintenancePaused && maintenanceBoot) await requestMaintenance(stateDir, maintenanceBoot.token, currentDeploymentId, "RESUME");
  await unlink(temporary).catch(() => undefined);
  const quarantinedPlist = `${destination}.failed-${Date.now()}`;
  const recovery = await recoverFailedInstall({ mutationStarted, candidateStartAttempted, newPlistInstalled, runtimeActivationAttempted, runtimeActivated, plistBackup, releaseAttempted }, {
    isCommitReleased: async () => {
      const current = await readInstallFence(stateDir);
      if (!current || current.operationId !== currentDeploymentId) throw new Error("安装状态未知");
      return current.phase === "COMMITTED";
    },
    stopCandidate: async () => {
      await stopOwnedBridge(configPath, operationContext);
      await launchctl(["bootout", serviceTarget, destination]);
    },
    quarantinePlist: () => rename(destination, quarantinedPlist),
    removeNewPlist: () => unlink(destination),
    restoreRuntime: () => restoreRuntimeBundle(preparedRuntime, runtimeBackup),
    restorePlist: () => rename(plistBackup, destination),
    restoreConfig: () => release.restoreRelease(configPath, config, runtimePlan),
    finishBeforeStart: async () => {
      if (previousFence) await writeInstallFence(stateDir, previousFence);
      else await advanceFence({ phase: "ABORTED", reason: "RESTORED_BEFORE_CANDIDATE_START" });
    },
    restartPrevious: async () => {
      const remaining = await readLock(stateDir);
      if (remaining && await processIdentity(remaining.pid) !== null) throw new Error("旧 Bridge 停止未确认，未自动启动");
      await launchctl(["bootout", serviceTarget, destination],true);
      await launchctl(["bootstrap", serviceTarget, destination]);
      await launchctl(["kickstart", `${serviceTarget}/${label}`]);
    },
  });
  if (recovery.mode === "commit-unconfirmed") {
    await updateDeploymentManifest(stateDir, currentDeploymentId, {
      status: recovery.mode, configRevision: config.revision,
    }).catch(() => undefined);
    throw new Error(`部署 ${currentDeploymentId} 的放行回执可能已经生效，未停止服务或回退。请核对提交记录和服务状态。`, { cause: error });
  }
  if (fence && recovery.mode === "unchanged") await advanceFence({ phase: "ABORTED", reason: "NO_RUNTIME_MUTATION" });
  if (fence && recovery.mode === "manual-recovery") await advanceFence({ phase: "RECOVERY_REQUIRED", reason: "INSTALLATION_NOT_COMMITTED" });
  if (recovery.mode === "manual-recovery") {
    process.stderr.write("安装未完成；已禁止自动启动旧程序。请按 docs/operations.md 的故障恢复章节核对数据库与运行快照后人工恢复。\n");
    process.stderr.write(`运行快照目录：${preparedRuntime.root}\n旧快照：${runtimeBackup ?? "无或切换未确认，请核对目录"}\n旧启动项：${plistBackup ?? "无"}\n`);
    if (candidateStartAttempted) {
      process.stderr.write(`候选停止：${recovery.stopConfirmed ? "bootout 已确认" : "未确认，请立即人工核对进程"}；启动项隔离：${recovery.quarantined ? quarantinedPlist : "未成功，请人工处理"}\n`);
      process.stderr.write(`保留候选快照：${preparedRuntime.current}\n`);
    }
    if (recovery.failures.length) process.stderr.write(`恢复失败步骤：${recovery.failures.join(", ")}\n`);
  }
  await updateDeploymentManifest(stateDir, currentDeploymentId, {
    status: "failed",
    configRevision: config.revision,
    components: {
      service: {
        cliVersion: runtimePlan.cli.current.version,
        version: preparedRuntime.identity.version,
        digest: preparedRuntime.identity.digest,
        runtimeUnchanged,
        runtimeActivated,
        runtimeBackup: runtimeBackup ? path.basename(runtimeBackup) : null,
        launchAgentBackup: plistBackup ? path.basename(plistBackup) : null,
        recoveryMode: recovery.mode,
      },
    },
  }).catch(() => undefined);
  throw error;
} finally {
  await discardStagingBundle(preparedRuntime);
}

const { manifestPath, runtimePruned, launchAgentPruned } = await recordReadyService({
  stateDir, launchAgents, deploymentId: currentDeploymentId,
  configRevision: config.revision,
  service: {
    cliVersion: runtimePlan.cli.current.version,
    version: preparedRuntime.identity.version,
    digest: preparedRuntime.identity.digest,
    runtimeUnchanged,
    runtimeActivated,
    runtimeBackup: runtimeBackup ? path.basename(runtimeBackup) : null,
    launchAgentBackup: plistBackup ? path.basename(plistBackup) : null,
  },
});

process.stdout.write(`服务已安装并启动。\n登录后自动启动：${loginAutoStartEnabled ? "已开启" : "已关闭（保留原设置）"}\n配置：${configPath}\n运行快照：${preparedRuntime.current}\n日志：${path.join(stateDir, "logs")}\n`);
process.stdout.write(`运行快照：${runtimeUnchanged ? "构建摘要未变化，已复用当前版本" : "已切换新版本"}；清理旧快照 ${runtimePruned} 份，清理旧启动项 ${launchAgentPruned} 份。\n`);
process.stdout.write(`部署清单：${manifestPath}\n`);
if (plistBackup) process.stdout.write(`旧启动项已备份：${plistBackup}\n`);
if (runtimeBackup) process.stdout.write(`旧运行快照已备份：${runtimeBackup}\n`);

});
