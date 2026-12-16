#!/usr/bin/env node
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Logger } from "pino";
import { formatConfigError } from "../config/manager.js";
import { loadConfig } from "../config/load.js";
import { diagnosticError } from "../diagnostics/error.js";
import { safeError } from "../security/redaction.js";
import { createLogger } from "../utils/logger.js";
import { parseControlRequest, type ControlFailure, type ControlSuccess } from "./protocol.js";
import { BridgeControlService } from "./service.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

function parseArguments(argv: string[]): { configPath: string } {
  let configPath = path.join(homedir(), "Library", "Application Support", "wecom-codex-bridge", "config.json");
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value !== "--config") throw new Error(`未知参数：${value ?? ""}`);
    const next = argv[++index];
    if (!next) throw new Error("--config 需要文件路径");
    configPath = next;
  }
  return { configPath: path.resolve(configPath) };
}

async function readRequest(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("控制请求超过 2 MiB 上限");
    chunks.push(buffer);
  }
  if (size === 0) throw new Error("控制请求不能为空");
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function writeResponse(response: ControlSuccess | ControlFailure): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

async function main(): Promise<void> {
  let logger: Logger | null = null;
  let command = "invalid";
  let operationId: string | undefined;
  let serviceAction: string | undefined;
  const startedAt = Date.now();
  try {
    const { configPath } = parseArguments(process.argv.slice(2));
    const request = parseControlRequest(await readRequest());
    command = request.command.replace(/[A-Z]/gu, (value) => `-${value.toLowerCase()}`);
    operationId = request.operationId;
    serviceAction = request.command === "service" ? request.action : undefined;
    const config = await loadConfig(configPath, { createStateDir: true, validatePaths: false });
    logger = createLogger(config.logging.level, {
      stateDir: config.stateDir,
      component: "control-helper",
      filePrefix: "bridge",
      maxFileMiB: config.logging.maxFileMiB,
    });
    logger.info({ event: `control.${command}.started`, operationId, serviceAction, outcome: "started" }, "Control operation started");
    const data = await new BridgeControlService(configPath).handle(request);
    logger.info({
      event: `control.${command}.completed`,
      operationId,
      serviceAction,
      outcome: "succeeded",
      durationMs: Date.now() - startedAt,
    }, "Control operation completed");
    logger.flush();
    writeResponse({ ok: true, data });
  } catch (error) {
    logger?.error({
      event: `control.${command}.failed`,
      operationId,
      serviceAction,
      outcome: "failed",
      durationMs: Date.now() - startedAt,
      error: diagnosticError(error),
    }, "Control operation failed");
    logger?.flush();
    const invalid = error instanceof z.ZodError || error instanceof SyntaxError;
    writeResponse({
      ok: false,
      error: {
        code: invalid ? "INVALID_REQUEST" : "OPERATION_FAILED",
        message: safeError(formatConfigError(error)),
      },
    });
    process.exitCode = 1;
  }
}

void main();
