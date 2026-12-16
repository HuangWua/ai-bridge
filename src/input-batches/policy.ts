import type {
  InputBatchConfigSnapshot,
  InputBatchDeadlineState,
  InputBatchSealReason,
  InputBatchStateSnapshot,
  InputBatchStatus,
} from "./types.js";

const TERMINAL_STATUSES = new Set<InputBatchStatus>([
  "DISPATCHED", "STORED", "FAILED", "CANCELLED", "INTERRUPTED",
]);

const LEGAL_TRANSITIONS: Readonly<Record<InputBatchStatus, ReadonlySet<InputBatchStatus>>> = {
  OPEN: new Set(["OPEN", "WAITING_MEDIA", "SEALED", "CANCELLED", "INTERRUPTED"]),
  WAITING_MEDIA: new Set(["SEALED", "STORED", "FAILED", "CANCELLED", "INTERRUPTED"]),
  SEALED: new Set(["DISPATCHED", "STORED", "FAILED", "INTERRUPTED"]),
  DISPATCHED: new Set(),
  STORED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
  INTERRUPTED: new Set(),
};

export interface InputBatchConfigIssue {
  readonly field: keyof InputBatchConfigSnapshot;
  readonly message: string;
}

export type InputBatchConfigValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly issues: readonly InputBatchConfigIssue[] };

export type InputArrivalDecision =
  | { readonly kind: "ACCEPT"; readonly deadlines: InputBatchDeadlineState }
  | { readonly kind: "SEAL"; readonly reason: Extract<InputBatchSealReason, "QUIET_TIMEOUT" | "HARD_TIMEOUT"> };

export type InputBatchStateTransition =
  | { readonly ok: true; readonly state: InputBatchStateSnapshot }
  | { readonly ok: false; readonly state: InputBatchStateSnapshot; readonly reason: "ILLEGAL_TRANSITION" };

export type InputBatchCapacityDecision =
  | { readonly kind: "ACCEPT"; readonly nextEventCount: number; readonly nextPromptChars: number }
  | { readonly kind: "SEAL_CURRENT"; readonly reason: "CAPACITY" }
  | { readonly kind: "REJECT_INCOMING"; readonly reason: "ITEM_LIMIT" | "PROMPT_TOO_LARGE" };

export interface InputBatchCapacityInput {
  readonly currentEventCount: number;
  readonly currentPromptChars: number;
  readonly incomingEventCount?: number;
  readonly incomingPromptChars: number;
  readonly maxItems: number;
  readonly maxPromptChars: number;
}

function assertFiniteInteger(value: number, field: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${field} must be a safe integer greater than or equal to ${minimum}`);
  }
}

function assertValidDeadlines(deadlines: InputBatchDeadlineState): void {
  assertFiniteInteger(deadlines.firstReceivedAtMs, "firstReceivedAtMs");
  assertFiniteInteger(deadlines.lastReceivedAtMs, "lastReceivedAtMs");
  assertFiniteInteger(deadlines.quietDeadlineAtMs, "quietDeadlineAtMs");
  assertFiniteInteger(deadlines.hardDeadlineAtMs, "hardDeadlineAtMs");
  if (deadlines.lastReceivedAtMs < deadlines.firstReceivedAtMs) {
    throw new RangeError("lastReceivedAtMs must not precede firstReceivedAtMs");
  }
  if (deadlines.quietDeadlineAtMs < deadlines.lastReceivedAtMs) {
    throw new RangeError("quietDeadlineAtMs must not precede lastReceivedAtMs");
  }
  if (deadlines.hardDeadlineAtMs <= deadlines.firstReceivedAtMs) {
    throw new RangeError("hardDeadlineAtMs must be later than firstReceivedAtMs");
  }
  if (deadlines.lastReceivedAtMs >= deadlines.hardDeadlineAtMs) {
    throw new RangeError("lastReceivedAtMs must be earlier than hardDeadlineAtMs");
  }
}

export function validateInputBatchConfig(config: InputBatchConfigSnapshot): InputBatchConfigValidation {
  const issues: InputBatchConfigIssue[] = [];
  const integerRange = (field: keyof InputBatchConfigSnapshot, minimum: number, maximum: number): void => {
    const value = config[field];
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      issues.push({ field, message: `${field} must be an integer between ${minimum} and ${maximum}` });
    }
  };
  integerRange("quietWindowMs", 1_000, 10_000);
  integerRange("hardWindowMs", 5_000, 60_000);
  integerRange("mediaWaitMs", 1_000, 120_000);
  integerRange("maxItems", 2, 50);
  integerRange("configRevision", 1, Number.MAX_SAFE_INTEGER);
  if (Number.isFinite(config.quietWindowMs) && Number.isFinite(config.hardWindowMs)
    && config.quietWindowMs >= config.hardWindowMs) {
    issues.push({ field: "quietWindowMs", message: "quietWindowMs must be less than hardWindowMs" });
  }
  return issues.length === 0 ? { valid: true } : { valid: false, issues };
}

function requireValidConfig(config: InputBatchConfigSnapshot): void {
  const result = validateInputBatchConfig(config);
  if (!result.valid) throw new RangeError(result.issues.map((issue) => issue.message).join("; "));
}

export function createInputBatchDeadlines(receivedAtMs: number, config: InputBatchConfigSnapshot): InputBatchDeadlineState {
  assertFiniteInteger(receivedAtMs, "receivedAtMs");
  requireValidConfig(config);
  const deadlines = {
    firstReceivedAtMs: receivedAtMs,
    lastReceivedAtMs: receivedAtMs,
    quietDeadlineAtMs: receivedAtMs + config.quietWindowMs,
    hardDeadlineAtMs: receivedAtMs + config.hardWindowMs,
  };
  assertValidDeadlines(deadlines);
  return deadlines;
}

export function nextInputBatchDeadline(deadlines: InputBatchDeadlineState): number {
  assertValidDeadlines(deadlines);
  return Math.min(deadlines.quietDeadlineAtMs, deadlines.hardDeadlineAtMs);
}

export function dueInputBatchSealReason(
  deadlines: InputBatchDeadlineState,
  nowMs: number,
): Extract<InputBatchSealReason, "QUIET_TIMEOUT" | "HARD_TIMEOUT"> | null {
  assertFiniteInteger(nowMs, "nowMs");
  assertValidDeadlines(deadlines);
  if (nowMs >= deadlines.hardDeadlineAtMs) return "HARD_TIMEOUT";
  if (nowMs >= deadlines.quietDeadlineAtMs) return "QUIET_TIMEOUT";
  return null;
}

export function evaluateInputArrival(
  deadlines: InputBatchDeadlineState,
  acceptedAtMs: number,
  config: InputBatchConfigSnapshot,
): InputArrivalDecision {
  assertFiniteInteger(acceptedAtMs, "acceptedAtMs");
  assertValidDeadlines(deadlines);
  requireValidConfig(config);
  if (acceptedAtMs < deadlines.lastReceivedAtMs) {
    throw new RangeError("acceptedAtMs must not precede the last accepted input");
  }
  const reason = dueInputBatchSealReason(deadlines, acceptedAtMs);
  if (reason) return { kind: "SEAL", reason };
  return {
    kind: "ACCEPT",
    deadlines: {
      ...deadlines,
      lastReceivedAtMs: acceptedAtMs,
      quietDeadlineAtMs: acceptedAtMs + config.quietWindowMs,
    },
  };
}

export function isInputBatchTerminal(status: InputBatchStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function canTransitionInputBatch(from: InputBatchStatus, to: InputBatchStatus): boolean {
  return LEGAL_TRANSITIONS[from].has(to);
}

export function transitionInputBatchState(
  current: InputBatchStateSnapshot,
  target: InputBatchStatus,
): InputBatchStateTransition {
  assertFiniteInteger(current.revision, "revision", 1);
  if (!canTransitionInputBatch(current.status, target)) {
    return { ok: false, state: current, reason: "ILLEGAL_TRANSITION" };
  }
  return { ok: true, state: { status: target, revision: current.revision + 1 } };
}

export function evaluateInputBatchCapacity(input: InputBatchCapacityInput): InputBatchCapacityDecision {
  const incomingEventCount = input.incomingEventCount ?? 1;
  assertFiniteInteger(input.currentEventCount, "currentEventCount");
  assertFiniteInteger(input.currentPromptChars, "currentPromptChars");
  assertFiniteInteger(incomingEventCount, "incomingEventCount", 1);
  assertFiniteInteger(input.incomingPromptChars, "incomingPromptChars");
  assertFiniteInteger(input.maxItems, "maxItems", 1);
  assertFiniteInteger(input.maxPromptChars, "maxPromptChars", 1);

  if (incomingEventCount > input.maxItems) return { kind: "REJECT_INCOMING", reason: "ITEM_LIMIT" };
  if (input.incomingPromptChars > input.maxPromptChars) {
    return { kind: "REJECT_INCOMING", reason: "PROMPT_TOO_LARGE" };
  }

  const separatorChars = input.currentPromptChars > 0 && input.incomingPromptChars > 0 ? 2 : 0;
  const nextPromptChars = input.currentPromptChars + separatorChars + input.incomingPromptChars;
  if (input.currentEventCount + incomingEventCount > input.maxItems || nextPromptChars > input.maxPromptChars) {
    return { kind: "SEAL_CURRENT", reason: "CAPACITY" };
  }
  return { kind: "ACCEPT", nextEventCount: input.currentEventCount + incomingEventCount, nextPromptChars };
}
