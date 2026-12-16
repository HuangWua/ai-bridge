import { createHash, createHmac } from "node:crypto";
import { redactText, safeError } from "../security/redaction.js";
import type { SafeDiagnosticError } from "./types.js";

function normalize(value: string): string {
  return value
    .replace(/\b\d+\b/gu, "#")
    .replace(/\/(?:Users|private|var|tmp)\/[^\s:)]+/gu, "<path>")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 4_000);
}

export function diagnosticError(error: unknown): SafeDiagnosticError {
  const candidate = error instanceof Error ? error : new Error(String(error));
  const code = "code" in candidate && typeof candidate.code === "string" ? candidate.code.slice(0, 120) : undefined;
  const message = safeError(candidate);
  const normalized = normalize(`${candidate.name}:${message}:${redactText(candidate.stack ?? "")}`);
  return {
    name: candidate.name.slice(0, 120),
    ...(code ? { code: redactText(code) } : {}),
    message,
    fingerprint: `sha256:${createHash("sha256").update(normalized).digest("hex")}`,
  };
}

export function diagnosticRef(scope: string, value: string, localKey: string): string {
  return createHmac("sha256", localKey).update(`${scope}\u0000${value}`).digest("hex").slice(0, 24);
}
