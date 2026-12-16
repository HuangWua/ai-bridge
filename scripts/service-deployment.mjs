import { execFileSync } from "node:child_process";
import path from "node:path";
import { lstat, readdir, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEPLOYMENT_STORAGE_POLICY,
  pruneDeploymentRecords,
  pruneTimestampedBackups,
  updateDeploymentManifest,
} from "./deployment-storage.mjs";
import { pruneRuntimeBackups } from "./runtime-bundle.mjs";

// This is an installer input only. The daemon and console always open
// the committed installation path, never this separately reviewed file.
export function reviewedConfigPath(options) {
  const entries = options.filter(item => item.startsWith("--reviewed-config="));
  if (!entries.length) return undefined;
  const file = entries[0].slice("--reviewed-config=".length);
  if (entries.length !== 1 || !path.isAbsolute(file) || !options.some(o => /^--release-upgrade=[a-f0-9]{64}$/u.test(o)))
    throw new Error("独立配置只能与已确认摘要的正式版升级一起使用");
  return path.resolve(file);
}

// Each child owns its phase deadlines and recovery. A wrapper timeout could
// terminate it between pausing the service and resuming it, or during an App swap.
export function installPreparedComponents({ projectRoot, configPath, deploymentId, options }, run = execFileSync) {
  const deployment = `--deployment-id=${deploymentId}`;
  const invoke = (script, args) => run(process.execPath, [path.join(projectRoot, "scripts", script), configPath, ...args], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  try {
    invoke("install-launchagent.mjs", [deployment, ...options]);
  } catch (cause) {
    throw new Error(`服务部署 ${deploymentId} 未确认，未开始安装控制台。请先核对服务状态和部署记录，避免重复切换。`, { cause });
  }
  try {
    invoke("install-control-app.mjs", ["--skip-build", deployment]);
  } catch (cause) {
    throw new Error(`服务安装已完成，控制台安装未确认。请先核对部署记录 ${deploymentId}，不要使用旧控制台或重复切换服务。`, { cause });
  }
}

// A cold launchd start and runtime verification can take more than a minute.
// Observe the same launch through the deadline, without issuing another start.
export async function waitForMaintenanceReady(readBoot, previousToken, { now = () => performance.now(), pause = delay } = {}) {
  const deadline = now() + 180_000;
  for (;;) {
    const boot = await readBoot();
    if (boot?.maintenanceReadyAt && boot.token && boot.token !== previousToken) return boot;
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("安装启动超时，180 秒内未收到新服务的维护就绪回执");
    await pause(Math.min(250, remaining));
  }
}

// The service is already committed. Only poll its read-only status command.
export async function waitForServiceReady(readStatus, { now = Date.now, pause = delay } = {}) {
  const deadline = now() + 30_000;
  let probeMs = 3_000;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    try {
      const { stdout } = await readStatus(Math.min(probeMs, remaining));
      if (now() <= deadline && /^状态：运行中$/m.test(stdout) && /^就绪：是$/m.test(stdout)) return;
    } catch (error) {
      // A slow CLI startup can exhaust one probe. External signals, buffer
      // limits and CLI errors are not execFile timeouts and must propagate.
      if (error?.killed !== true || error.signal !== "SIGTERM" || error.code !== null) throw error;
      probeMs *= 2;
    }
    const wait = Math.min(250, deadline - now());
    if (wait > 0) await pause(wait);
  }
  throw new Error("LaunchAgent 已加载，30 秒内未能确认 Bridge 就绪");
}

// Called only after the new service is committed and ready. Never roll it back
// or rotate recovery files if the matching App cannot verify its receipt.
export async function recordReadyService({ stateDir, deploymentId, configRevision, service }) {
  let manifestPath;
  try {
    manifestPath = await updateDeploymentManifest(stateDir, deploymentId, {
      status: "service-ready", configRevision, components: { service },
    });
  } catch (cause) {
    throw new Error(`服务已提交并就绪，部署清单 ${deploymentId} 写入失败。已保留当前服务和历史备份，请核对后再操作。`, { cause });
  }
  return manifestPath;
}

// A joint install owns just one rollback set. Never rotate it at service-ready.
export async function pruneCompletedDeployment({ stateDir, launchAgents, manifest }) {
  if (manifest.status !== "complete") throw new Error("控制台与服务尚未共同就绪");
  const { service, controlApp } = manifest.components;
  if (!service || service.digest !== controlApp?.runtimeDigest) throw new Error("部署组合不匹配");
  await pruneRuntimeBackups(stateDir, DEPLOYMENT_STORAGE_POLICY.backups, service.runtimeBackup);
  await pruneTimestampedBackups({
    directory: launchAgents,
    pattern: /^com\.openai\.wecom-codex-bridge\.plist\.backup-(\d+)$/u,
    kind: "file", keep: DEPLOYMENT_STORAGE_POLICY.backups, preserve: service.launchAgentBackup,
  });
  const configs = path.join(stateDir, "config-backups");
  const directory = await lstat(configs).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (directory && !directory.isDirectory()) throw new Error("配置备份目录无效");
  for (const file of directory ? await readdir(configs, { withFileTypes: true }) : []) {
    if (file.isFile() && /^prior-release-[a-f0-9]{64}\.json$/u.test(file.name) && file.name !== service.priorConfig) {
      await unlink(path.join(configs, file.name));
    }
  }
  await pruneDeploymentRecords(stateDir);
}
