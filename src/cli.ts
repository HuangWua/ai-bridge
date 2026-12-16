#!/usr/bin/env node
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { safeError } from "./security/redaction.js";
import { StartupTrace } from "./runtime/startup-trace.js";
import { BRIDGE_VERSION } from "./version.js";

const execFileAsync = promisify(execFile);

interface Arguments {
  command: "start" | "doctor" | "status" | "stop" | "archive-abort" | "help";
  configPath: string;
  offline: boolean;
  sessionId?: string;
  operationId?: string;
}

function parseArguments(argv: string[]): Arguments {
  let command: Arguments["command"] = "help";
  let configPath = process.env.WECOM_CODEX_BRIDGE_CONFIG
    ?? path.join(homedir(), "Library", "Application Support", "wecom-codex-bridge", "config.json");
  let offline = false;
  let sessionId: string | undefined;
  let operationId: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (["start", "doctor", "status", "stop", "archive-abort", "help", "--help", "-h"].includes(value)) {
      command = value === "--help" || value === "-h" ? "help" : value as Arguments["command"];
    } else if (value === "--offline" && command === "doctor") {
      offline = true;
    } else if (value === "--config") {
      const next = argv[++index];
      if (!next) throw new Error("--config 需要文件路径");
      configPath = path.resolve(next);
    } else if (command === "archive-abort" && !sessionId && /^S-[A-Z0-9-]+$/u.test(value)) {
      sessionId = value;
    } else if (command === "archive-abort" && sessionId && !operationId && /^AR-[a-f0-9-]+$/iu.test(value)) {
      operationId = value;
    } else {
      throw new Error(`未知参数：${value}`);
    }
  }
  return { command, configPath: path.resolve(configPath), offline, ...(sessionId ? { sessionId } : {}), ...(operationId ? { operationId } : {}) };
}

function usage(): string {
  return `WeCom Codex Bridge ${BRIDGE_VERSION}\n\n用法：\n  wecom-codex-bridge start  --config /绝对路径/config.json\n  wecom-codex-bridge doctor --config /绝对路径/config.json\n  wecom-codex-bridge status --config /绝对路径/config.json\n  wecom-codex-bridge stop   --config /绝对路径/config.json\n  wecom-codex-bridge archive-abort <会话编号> <操作编号> --config /绝对路径/config.json （需先停服务）`;
}

async function archiveAbort(configPath: string, sessionId: string | undefined, operationId: string | undefined): Promise<void> {
  const [{ loadConfig }, { readLock }, { BridgeDatabase }, { SessionArchiveRepository }] = await Promise.all([import("./config/load.js"), import("./runtime/single-instance.js"), import("./storage/database.js"), import("./storage/session-archive.js")]);
  if (!sessionId || !operationId) throw new Error("用法：archive-abort <会话编号> <操作编号> --config <配置路径>");
  const config = await loadConfig(configPath, { validatePaths: false });
  const lock = await readLock(config.stateDir);
  if (lock) {
    try {
      process.kill(lock.pid, 0);
      throw new Error("服务仍在运行；请先停止服务，再处理归档围栏。");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  try {
    if (!database.db.prepare("SELECT 1 FROM schema_migrations WHERE version=18").get()) {
      throw new Error("数据库尚未升级到 V18；没有修改数据。");
    }
    const session = new SessionArchiveRepository(database).abort(sessionId, operationId);
    process.stdout.write(`会话 ${session.id} 已恢复 ACTIVE；请先核对原 Thread 订阅状态再重新提交任务。\n`);
  } finally {
    database.close();
  }
}

async function start(configPath: string): Promise<void> {
  const trace = new StartupTrace();
  await trace.enter("module-loading");
  let runtime;
  try {
    const { BridgeRuntime } = await import("./runtime/app.js");
    runtime = await BridgeRuntime.start(configPath, trace);
  } catch (error) {
    await trace.enter("failed");
    throw error;
  }
  let stopping = false;
  await new Promise<void>((resolve, reject) => {
    const shutdown = async (signal: string) => {
      if (stopping) return;
      stopping = true;
      runtime.logger.info({ signal }, "Shutdown requested");
      try {
        await runtime.stop();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
  });
}

async function status(configPath: string): Promise<void> {
  const { formatBridgeStatus, readBridgeStatus } = await import("./runtime/status.js");
  process.stdout.write(`${formatBridgeStatus(await readBridgeStatus(configPath))}\n`);
}

async function stop(configPath: string): Promise<void> {
  const [{ loadConfig }, { AdminOperationCoordinator }, { stopOwnedBridge }] = await Promise.all([import("./config/load.js"), import("./runtime/admin-operation.js"), import("./runtime/owned-process.js")]);
  const config = await loadConfig(configPath, { validatePaths: false });
  await new AdminOperationCoordinator(config.stateDir).run((context) => stopOwnedBridge(configPath, context));
  process.stdout.write("Bridge 服务已停止或没有可确认的活动进程。\n");
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  switch (options.command) {
    case "help":
      process.stdout.write(`${usage()}\n`);
      return;
    case "start":
      await start(options.configPath);
      return;
    case "doctor": {
      const { runDoctor } = await import("./runtime/doctor.js");
      const checks = await runDoctor(options.configPath, { offline: options.offline });
      for (const check of checks) process.stdout.write(`${check.ok ? "✓" : check.required ? "✗" : "!"} ${check.name}：${check.detail}\n`);
      if (checks.some((check) => check.required && !check.ok)) process.exitCode = 1;
      return;
    }
    case "status":
      await status(options.configPath);
      return;
    case "stop":
      await stop(options.configPath);
      return;
    case "archive-abort":
      await archiveAbort(options.configPath, options.sessionId, options.operationId);
      return;
  }
}

main().catch((error) => {
  process.stderr.write(`错误：${safeError(error)}\n`);
  process.exitCode = 1;
});
