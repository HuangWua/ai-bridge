#!/usr/bin/env node
import { execFile } from "node:child_process";
import { access, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const label = "com.openai.wecom-codex-bridge";
const destination = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const target = `gui/${process.getuid()}`;

try {
  await execFileAsync("/bin/launchctl", ["bootout", target, destination], { timeout: 15_000, maxBuffer: 1024 * 1024 });
} catch {
  // An already stopped or unloaded service is still safe to uninstall.
}

try {
  await access(destination);
  const disabled = `${destination}.disabled-${Date.now()}`;
  await rename(destination, disabled);
  process.stdout.write(`服务已卸载；启动项保留为 ${disabled}\n`);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  process.stdout.write("服务未安装。\n");
}
process.stdout.write("状态目录和任务产物未删除。\n");
