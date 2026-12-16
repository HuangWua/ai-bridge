import type { TaskMode } from "../domain/types.js";

export const INPUT_BATCH_STATUSES = [
  "OPEN",
  "WAITING_MEDIA",
  "SEALED",
  "DISPATCHED",
  "STORED",
  "FAILED",
  "CANCELLED",
  "INTERRUPTED",
] as const;

export type InputBatchStatus = typeof INPUT_BATCH_STATUSES[number];
export type InputBatchIntentKind = "EXECUTION" | "ATTACHMENT_ONLY";

export const INPUT_BATCH_SEAL_REASONS = [
  "QUIET_TIMEOUT",
  "HARD_TIMEOUT",
  "EXPLICIT_RUN",
  "EXPLICIT_EDIT",
  "MANUAL_SEND",
  "CAPACITY",
] as const;

export type InputBatchSealReason = typeof INPUT_BATCH_SEAL_REASONS[number];

export const INPUT_BATCH_TERMINAL_REASONS = [
  "ATTACHMENT_REJECTED",
  "PARTIAL_ATTACHMENT_FAILURE",
  "MEDIA_TIMEOUT",
  "PROMPT_TOO_LARGE",
  "QUEUE_CAPACITY",
  "POLICY_CHANGED",
  "SERVICE_STOPPED",
  "RECOVERY_INTERRUPTED",
] as const;

export type InputBatchTerminalReason = typeof INPUT_BATCH_TERMINAL_REASONS[number];

export interface InputBatchScope {
  readonly installationId: string;
  readonly channelAccountId: string;
  readonly conversationScopeId: string;
  readonly senderIdentityId: string;
  readonly projectAlias: string;
  readonly bridgeSessionId: string;
}

export interface InputBatchConfigSnapshot {
  readonly quietWindowMs: number;
  readonly hardWindowMs: number;
  readonly mediaWaitMs: number;
  readonly maxItems: number;
  readonly configRevision: number;
}

export interface InputBatchRecord {
  readonly id: string;
  readonly scope: InputBatchScope;
  readonly scopeKeyHash: string;
  readonly status: InputBatchStatus;
  readonly revision: number;
  readonly intentKind: InputBatchIntentKind;
  readonly mode: TaskMode | null;
  readonly promptText: string | null;
  readonly firstReceivedAt: string;
  readonly lastReceivedAt: string;
  readonly quietDeadlineAt: string;
  readonly hardDeadlineAt: string;
  readonly mediaDeadlineAt: string | null;
  readonly sealReason: InputBatchSealReason | null;
  readonly terminalReason: InputBatchTerminalReason | null;
  readonly configSnapshot: InputBatchConfigSnapshot;
}

export type InputBatchItemKind = "TEXT" | "ATTACHMENT";

export interface InputBatchItemRecord {
  readonly id: string;
  readonly batchId: string;
  readonly ordinal: number;
  readonly inboundUniqueKey: string;
  readonly partIndex: number;
  readonly kind: InputBatchItemKind;
  /** Cleared after the Batch reaches a terminal state. */
  readonly textContent: string | null;
  /** Retained after textContent is cleared, for diagnostics without raw text. */
  readonly textDigest: string | null;
  readonly receiptId: string | null;
  readonly receivedAt: string;
  readonly createdAt: string;
}

export interface InputBatchAggregate {
  readonly batch: InputBatchRecord;
  readonly items: readonly InputBatchItemRecord[];
  /** Count of atomic inbound callbacks, not the number of text/attachment parts. */
  readonly eventCount: number;
  readonly taskId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sealedAt: string | null;
  readonly terminalAt: string | null;
}

export type InputBatchDispatchOutcome =
  | {
      readonly kind: "DISPATCHED" | "EXISTING";
      readonly taskId: string;
    }
  | {
      readonly kind: "REJECTED";
      readonly reason: Extract<InputBatchTerminalReason, "QUEUE_CAPACITY" | "POLICY_CHANGED" | "SERVICE_STOPPED">;
    };

export interface InputBatchDeadlineState {
  readonly firstReceivedAtMs: number;
  readonly lastReceivedAtMs: number;
  readonly quietDeadlineAtMs: number;
  readonly hardDeadlineAtMs: number;
}

export interface InputBatchStateSnapshot {
  readonly status: InputBatchStatus;
  readonly revision: number;
}
