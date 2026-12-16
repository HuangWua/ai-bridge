import pino, { type Logger, type LoggerOptions as PinoLoggerOptions } from "pino";
import path from "node:path";
import { DIAGNOSTIC_SCHEMA } from "../diagnostics/types.js";
import { RotatingJsonlStream } from "../diagnostics/rotating-stream.js";
import { redactObject, redactText } from "../security/redaction.js";
import { BRIDGE_VERSION } from "../version.js";

export interface ManagedLoggerOptions {
  stateDir?: string;
  component?: string;
  service?: string;
  filePrefix?: string;
  maxFileMiB?: number;
}

export function createLogger(level: string, options: ManagedLoggerOptions = {}): Logger {
  const component = options.component ?? "runtime";
  const loggerOptions = {
    level,
    base: {
      schema: DIAGNOSTIC_SCHEMA,
      service: options.service ?? "wecom-codex-bridge",
      component,
      build: BRIDGE_VERSION,
    },
    timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
    formatters: {
      level(label: string) {
        return { level: label };
      },
      log(object: Record<string, unknown>) {
        const redacted = redactObject(object) as Record<string, unknown>;
        return {
          event: typeof redacted.event === "string" ? redacted.event : "log.message",
          ...redacted,
        };
      },
    },
    hooks: {
      logMethod(inputArgs, method) {
        const safeArgs = inputArgs.map((value) => typeof value === "string" ? redactText(value) : redactObject(value));
        method.apply(this, safeArgs as [unknown, string?, ...unknown[]]);
      },
    },
    redact: {
      paths: [
        "botSecret", "secret", "token", "authorization", "aesKey", "password", "credential",
        "*.secret", "*.token", "*.aesKey", "*.password", "*.credential",
      ],
      censor: "[REDACTED]",
    },
  } satisfies PinoLoggerOptions;
  if (!options.stateDir) return pino(loggerOptions);
  const destination = new RotatingJsonlStream({
    directory: path.join(options.stateDir, "logs", options.filePrefix ?? "bridge"),
    prefix: options.filePrefix ?? "bridge",
    maxFileBytes: Math.max(1, options.maxFileMiB ?? 8) * 1024 * 1024,
  });
  return pino(loggerOptions, destination);
}

export type { Logger };
