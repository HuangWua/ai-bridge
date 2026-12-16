#!/usr/bin/env node
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { deploymentId, updateDeploymentManifest } from "./deployment-storage.mjs";
import { controlApp, verifyBuild, verifyInstalledHelper, verifySignature } from "./control-app-bundle.mjs";
import { pruneControlBackups, replaceControlApp } from "./control-app-deployment.mjs";
import { pruneCompletedDeployment } from "./service-deployment.mjs";
import { readFile, rm } from "node:fs/promises";
import { runtimeBundleDigest, runtimeLayout } from "./runtime-bundle.mjs";

if (process.platform !== "darwin") throw new Error("控制台安装仅支持 macOS");
const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const home = os.homedir();
const configPath = path.resolve(process.argv[2] ?? path.join(home, "Library/Application Support/wecom-codex-bridge/config.json"));
const options = process.argv.slice(3);
const skipBuild = options.includes("--skip-build");
const deploymentOption = options.find(value => value.startsWith("--deployment-id="));
if (options.length !== Number(skipBuild) + Number(Boolean(deploymentOption))) throw new Error("未知或重复安装参数");
const deployment = deploymentOption?.slice("--deployment-id=".length);
const currentDeploymentId = deployment ?? deploymentId();
if (!/^deployment-\d+-\d+$/u.test(currentDeploymentId)) throw new Error("部署编号无效");

const { loadConfig } = await import(pathToFileURL(path.join(projectRoot, "dist/config/load.js")).href);
const config = await loadConfig(configPath, { validatePaths: false });
if (!skipBuild) {
  await execFileAsync(process.execPath, [
    path.join(projectRoot, "scripts/build-control-app.mjs"), "--config", configPath,
    "--helper", runtimeLayout(config.stateDir).controlHelperPath,
  ], { cwd: projectRoot, timeout: 720_000, maxBuffer: 4 * 1024 * 1024 });
}

let info;
const result = await replaceControlApp({
  home, source: path.join(projectRoot, ".build/control-app", controlApp),
  async verify(staged) {
    await verifySignature(staged);
    info = await verifyBuild(projectRoot, staged);
    await verifyInstalledHelper(info, configPath, config, deployment);
  },
  async register(application) {
    const command = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
    await execFileAsync(command, ["-f", application], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  },
});

const manifestPath = await updateDeploymentManifest(config.stateDir, currentDeploymentId, {
  status: "complete", configRevision: config.revision,
  components: { controlApp: {
    installed: result.name, version: info.CFBundleShortVersionString, runtimeDigest: info.BridgeRuntimeDigest,
    backup: result.backup ? path.basename(result.backup) : null, previousVersion: result.previousVersion,
  } },
}).catch(cause => {
  throw new Error("控制台已安装，部署记录未确认，请核对当前状态后再操作", { cause });
});

let appPruned = 0;
try {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const service = manifest.components.service;
  const launchAgents = path.join(home, "Library/LaunchAgents");
  if (!service || service.runtimeUnchanged) {
    // A control-only refresh or same-build reinstall has no new service backup.
    // Discard only its temporary duplicates, keeping the previous matched pair.
    if (result.backup && result.previousDigest === info.BridgeRuntimeDigest) {
      await rm(result.backup, { recursive: true });
      result.backup = null;
    }
    if (service?.runtimeUnchanged && /^com\.openai\.wecom-codex-bridge\.plist\.backup-\d+$/u.test(service.launchAgentBackup)) {
      await rm(path.join(launchAgents, service.launchAgentBackup));
    }
    await updateDeploymentManifest(config.stateDir, currentDeploymentId, {
      components: {
        ...(service ? { service: { ...service, launchAgentBackup: null } } : {}),
        controlApp: { ...manifest.components.controlApp, backup: result.backup ? path.basename(result.backup) : null },
      },
    });
  } else {
    if (service.runtimeBackup && result.previousDigest) {
      if (!/^backup-\d+$/u.test(service.runtimeBackup)) throw new Error("旧运行包目录名无效");
      const prior = path.join(runtimeLayout(config.stateDir).root, service.runtimeBackup);
      if ((await runtimeBundleDigest(prior)).sha256 !== result.previousDigest) throw new Error("旧服务与旧控制台不匹配，保留现场");
    }
    appPruned = (await pruneControlBackups(home, manifest.components.controlApp.backup)).removed.length;
    await pruneCompletedDeployment({ stateDir: config.stateDir, launchAgents, manifest });
  }
} catch (error) {
  process.stderr.write(`旧控制台清理失败，当前控制台保持已安装：${error instanceof Error ? error.message : String(error)}\n`);
}
process.stdout.write(`原生控制台已安装：${result.app}\n${result.shortcutResult}\n`);
process.stdout.write(`清理旧控制台 ${appPruned} 份。\n部署清单：${manifestPath}\n`);
if (result.backup) process.stdout.write(`旧控制台已备份：${result.backup}\n`);
