import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";

function stamp(now = new Date()): string {
  return now.toISOString().slice(2, 10).replaceAll("-", "");
}

function suffix(bytes = 6): string {
  return randomBytes(bytes).toString("hex").toUpperCase();
}

export function taskId(): string {
  return `T-${stamp()}-${suffix()}`;
}

export function sessionId(): string {
  return `S-${stamp()}-${suffix()}`;
}

export function attachmentId(): string {
  return `F-${stamp()}-${suffix()}`;
}

export function approvalId(): string {
  return `A-${stamp()}-${suffix()}`;
}

export function cardInstanceId(): string {
  return `C-${stamp()}-${suffix(9)}`;
}

export function cardActionKey(): string {
  return `K_${suffix(16)}`;
}

export function opaqueId(): string {
  return randomUUID();
}

export function oneTimeCode(): string {
  return String(randomInt(100_000, 1_000_000));
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
