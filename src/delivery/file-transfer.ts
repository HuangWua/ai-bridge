import type { FileTransferEvent, PreparedArtifactFile } from "../channels/types.js";
import type { BridgeDatabase } from "../storage/database.js";
import { DeliveryFailure } from "../channels/types.js";

export const FILE_TRANSFER_BUDGET = 300_000;
export function fileAttempts(db: BridgeDatabase, intent: string) {
  const row = db.db.prepare(`SELECT COUNT(DISTINCT d.id) AS n, MIN(e.at_ms) AS start
    FROM delivery_attempts d JOIN file_transfer_events e ON e.attempt_id=d.id
    WHERE d.intent_id=? AND e.stage='init' AND e.outcome='started'`).get(intent)!;
  return { count: Number(row.n), deadline: row.start === null ? undefined : Number(row.start) + FILE_TRANSFER_BUDGET };
}
export function mayRetryUpload(db: BridgeDatabase, intent: string, error: unknown) {
  if (!(error instanceof DeliveryFailure) || error.kind !== "not-sent"
    || !/^upload-(?:interrupted|(?:init|chunk|finish)-(?:timeout|disconnected))$/u.test(error.reasonCode ?? "")) return false;
  const { count, deadline } = fileAttempts(db, intent);
  const attempts = db.db.prepare("SELECT count(*) AS n FROM delivery_attempts WHERE intent_id=? AND reason_code LIKE 'upload-%'").get(intent)!;
  return Math.max(count, Number(attempts.n)) < 2 && Date.now() < (deadline ?? Infinity);
}

export function guardedFile(db: BridgeDatabase, prepared: PreparedArtifactFile, attemptId: string, intentId: string,
  current: () => boolean): PreparedArtifactFile {
  const { count, deadline } = fileAttempts(db, intentId);
  if (count >= 2 || Date.now() >= (deadline ?? Infinity)) throw new DeliveryFailure("File transfer budget exhausted", "not-sent", undefined, "budget");
  return {
    ...prepared,
    deadline: deadline ?? Date.now() + FILE_TRANSFER_BUDGET,
    beforeTransfer: () => current(),
    onTransfer: (event: FileTransferEvent) => {
      db.db.prepare(`INSERT INTO file_transfer_events(attempt_id,stage,chunk_index,elapsed_ms,wait_ms,outcome,at_ms)
        VALUES (?,?,?,?,?,?,?)`).run(attemptId, event.stage, event.index ?? null, event.elapsedMs, event.waitMs, event.outcome, Date.now());
    },
  };
}
