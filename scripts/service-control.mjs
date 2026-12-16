#!/usr/bin/env node
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serviceModulePath = path.join(projectRoot, "dist", "control", "local-service.js");
const configPath = path.resolve(process.argv[3] ?? path.join(
  os.homedir(),
  "Library",
  "Application Support",
  "wecom-codex-bridge",
  "config.json",
));

function usage() {
  return "用法：service-control.mjs <start|stop|restart|status> [config.json]";
}

async function main() {
  const command = process.argv[2];
  if (!["start", "stop", "restart", "status"].includes(command)) throw new Error(usage());
  await access(configPath);
  await access(serviceModulePath);
  const { LocalServiceController, formatServiceStatus } = await import(pathToFileURL(serviceModulePath).href);
  const service = new LocalServiceController(configPath, { projectRoot });
  let status;
  if (command === "start") status = await service.start();
  if (command === "stop") status = await service.stop();
  if (command === "restart") {
    await service.restart();
    status = await service.status();
  }
  if (command === "status") status = await service.status();
  process.stdout.write(`${formatServiceStatus(status)}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`操作失败：${message}\n`);
  process.exitCode = 1;
});
