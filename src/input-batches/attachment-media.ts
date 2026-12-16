import type { BridgeDatabase } from "../storage/database.js";
import type { InputBatchMediaDecision, InputBatchMediaGate } from "./coordinator.js";
import type { InputBatchAggregate } from "./types.js";

/**
 * Reads only the Receipts explicitly owned by an Input Batch. Session-wide
 * pending uploads are deliberately ignored so one scope cannot wait on or
 * consume another Batch's media.
 */
export class SqliteInputBatchMediaGate implements InputBatchMediaGate {
  constructor(
    private readonly database: BridgeDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  inspect(aggregate: InputBatchAggregate): InputBatchMediaDecision {
    const receiptIds = aggregate.items.flatMap((item) => item.kind === "ATTACHMENT" && item.receiptId
      ? [item.receiptId]
      : []);
    if (receiptIds.length === 0) return { kind: "READY" };
    if (new Set(receiptIds).size !== receiptIds.length) {
      return { kind: "FAILED", reason: "ATTACHMENT_REJECTED" };
    }

    const now = this.now().toISOString();
    let ready = 0;
    let pending = 0;
    let failed = 0;
    for (const receiptId of receiptIds) {
      const receipt = this.database.getAttachmentReceipt(receiptId);
      if (!receipt
        || receipt.senderId !== aggregate.batch.scope.senderIdentityId
        || receipt.sessionId !== aggregate.batch.scope.bridgeSessionId
        || receipt.expiresAt <= now) {
        failed += 1;
      } else if (receipt.status === "READY" && receipt.attachmentId) {
        ready += 1;
      } else if (receipt.status === "RECEIVING" || receipt.status === "VALIDATING") {
        pending += 1;
      } else {
        failed += 1;
      }
    }

    if (aggregate.batch.intentKind === "EXECUTION" && failed > 0) {
      return { kind: "FAILED", reason: "ATTACHMENT_REJECTED" };
    }
    if (pending > 0) return { kind: "PENDING", readyCount: ready, pendingCount: pending, failedCount: failed };
    if (failed === receiptIds.length) return { kind: "FAILED", reason: "ATTACHMENT_REJECTED" };
    if (failed > 0 && ready > 0) return { kind: "FAILED", reason: "PARTIAL_ATTACHMENT_FAILURE" };
    return { kind: "READY" };
  }
}
