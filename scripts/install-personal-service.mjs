#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deploymentId } from "./deployment-storage.mjs";
import { controlApp, verifyBuild, verifySignature } from "./control-app-bundle.mjs";
import { existingControlApp } from "./control-app-deployment.mjs";
import { runtimeLayout } from "./runtime-bundle.mjs";
import { installPreparedComponents, reviewedConfigPath } from "./service-deployment.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.resolve(process.argv[2] ?? path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "wecom-codex-bridge",
  "config.json",
));
const currentDeploymentId = deploymentId();
const options = process.argv.slice(3);
const reviewedPath = reviewedConfigPath(options);
const modes = options.filter(o => !o.startsWith("--reviewed-config="));
if (modes.length > 1 || modes.some(value => !/^--release-upgrade=[a-f0-9]{64}$/u.test(value))) {
  throw new Error("未知或重复安装参数");
}

const configLoaderPath = path.join(projectRoot, "dist", "config", "load.js");
const { loadConfig } = await import(pathToFileURL(configLoaderPath).href);
const config = await loadConfig(reviewedPath ?? configPath, { validatePaths: false });

// Find name conflicts and build failures while the previous service is still untouched.
await existingControlApp(os.homedir());
const helperPath = runtimeLayout(config.stateDir).controlHelperPath;
execFileSync(process.execPath, [
  path.join(projectRoot, "scripts", "build-control-app.mjs"),
  "--config", configPath, ...(reviewedPath ? ["--reviewed-config", reviewedPath] : []),
  "--helper", helperPath,
], {
  cwd: projectRoot,
  stdio: "inherit",
  timeout: 720_000,
});
const candidate = path.join(projectRoot, ".build/control-app", controlApp);
await verifySignature(candidate);
const info = await verifyBuild(projectRoot, candidate);
if (info.BridgeConfigPath !== configPath || info.BridgeControlHelperPath !== helperPath
  || info.BridgeNodePath !== process.execPath || info.BridgeStateDir !== config.stateDir) {
  throw new Error("控制台构建与本次安装路径不匹配，尚未变更服务");
}

installPreparedComponents({ projectRoot, configPath, deploymentId: currentDeploymentId, options });
