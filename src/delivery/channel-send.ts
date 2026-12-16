import { DeliveryFailure, type DeliveryReceipt } from "../channels/types.js";

export function requireAccepted(receipt: DeliveryReceipt): void {
  switch (receipt.outcome) {
    case "ACKED": return;
    case "NOT_SENT": throw new DeliveryFailure(`Channel did not send: ${receipt.reasonCode}`, "not-sent", undefined, receipt.reasonCode);
    case "REJECTED": throw new DeliveryFailure(`Channel rejected delivery: ${receipt.reasonCode}`, "rejected", undefined, receipt.reasonCode);
    case "UNCERTAIN": throw new DeliveryFailure(`Channel acknowledgement is uncertain: ${receipt.reasonCode}`, "uncertain", undefined, receipt.reasonCode);
  }
}
