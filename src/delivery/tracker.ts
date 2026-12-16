import { DeliveryFailure, deliveryFailureKind } from "../channels/types.js";
import { opaqueId } from "../utils/ids.js";
import type { BridgeDatabase, SendAttempt } from "../storage/database.js";

/** Persist the attempt before IO. No payload, credential or reply URL is stored. */
export async function trackedSend<T>(
  database: BridgeDatabase,
  intent: Omit<SendAttempt, "id">,
  send: (attemptId: string) => Promise<T>,
): Promise<T> {
  const id = opaqueId();
  if (!database.beginSend({ ...intent, id })) {
    throw new DeliveryFailure("Delivery already settled or in flight; automatic replay prevented", "uncertain");
  }
  const started = performance.now();
  try {
    const result = await send(id);
    database.finishSend(id, result === "skipped" ? "NOT_SENT" : "ACKED", Math.round(performance.now() - started));
    return result;
  } catch (error) {
    const kind = deliveryFailureKind(error) ?? "uncertain";
    database.finishSend(id, kind === "not-sent" ? "NOT_SENT" : kind === "rejected" ? "REJECTED" : "UNCERTAIN", Math.round(performance.now() - started), error instanceof DeliveryFailure ? error.reasonCode : undefined);
    throw error;
  }
}
