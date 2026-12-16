import { createRequire } from "node:module";
import type { WSClient, WsFrame } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import { DeliveryFailure, type FileTransferEvent, type FileTransferStage, type PreparedArtifactFile } from "../../channels/types.js";

const sdk = createRequire(import.meta.url)("../../../dist/adapters/wecom/file-sdk.cjs") as {
  bridgeFileAckAdapter: string;
  WSClient: new (options: ConstructorParameters<typeof WSClient>[0] & { fileAckTimeoutMs: number }) => WSClient;
};
if (sdk.bridgeFileAckAdapter !== "1.0.7-1") throw new Error("WeCom file acknowledgement adapter is missing");
export const BridgeWSClient = sdk.WSClient;
export const fileAckAdapter = sdk.bridgeFileAckAdapter;

interface Transfer {
  before(stage: FileTransferStage, index?: number): { remaining: number; done(ok: boolean, error?: unknown): void };
}
type FileClient = {
  uploadMedia(bytes: Buffer, options: { type: "file"; filename: string; transfer: Transfer }): ReturnType<WSClient["uploadMedia"]>;
  replyMedia(frame: WsFrame, type: "file", mediaId: string, video: undefined, transfer: Transfer): Promise<unknown>;
  sendMediaMessage(sender: string, type: "file", mediaId: string, video: undefined, transfer: Transfer): Promise<unknown>;
};

export function notSentReason(error: unknown) {
  const reason = (error as { bridgeNotSent?: unknown } | null)?.bridgeNotSent;
  return reason === "callback-uncertain" || reason === "disconnected" ? reason : undefined;
}

function uploadReason(error: unknown) {
  if (error instanceof DeliveryFailure && error.reasonCode) return error.reasonCode;
  const message = error instanceof Error ? error.message : "";
  if (/ack timeout/i.test(message)) return "timeout";
  if (/disconnected|websocket not connected|connection.*closed|cancelled/i.test(message)) return "disconnected";
  if (typeof (error as {errcode?: unknown} | null)?.errcode === "number") return "rejected";
  return "invalid";
}

/** No file message exists during upload. Only the message phase can have an
 * ambiguous send. Hooks execute at the head of the SDK queue, before write. */
export async function transferFile(options: {
  client: WSClient;
  logger: Logger;
  bytes: Buffer;
  filename: string;
  destination: WsFrame | string;
  timeoutMs: number;
  file?: PreparedArtifactFile;
  expiresAt?: number;
  check?(): void;
  verify?(): Promise<void>;
  failure(error: unknown): DeliveryFailure;
}) {
  const { client, file, timeoutMs, destination, logger } = options;
  const api = client as unknown as FileClient;
  const deadline = Math.min(Date.now() + 300_000, file?.deadline ?? Infinity, options.expiresAt ?? Infinity);
  let stage: FileTransferStage = "init";
  let uploadFailure: string | undefined;
  function signal(event: FileTransferEvent) {
    // Diagnostic callbacks after a write must never change the actual outcome.
    try {
      file?.onTransfer?.(event);
      logger.debug({ event: "wecom.file", ...event }, "File transfer");
    } catch { /* the durable attempt is still pending until the transport settles */ }
  }
  function check(next: FileTransferStage) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new DeliveryFailure("File window expired", "not-sent", undefined, "file-expired");
    if (file?.beforeTransfer && !file.beforeTransfer(next)) throw new DeliveryFailure("File delivery superseded", "not-sent", undefined, "superseded");
    options.check?.();
    return remaining;
  }
  const transfer: Transfer = {
    before(next, index) {
      stage = next;
      let remaining: number;
      try { remaining = check(next); }
      catch (error) {
        const reason = error instanceof DeliveryFailure ? error.reasonCode ?? "unavailable" : "unavailable";
        uploadFailure = reason;
        throw new DeliveryFailure("File dispatch blocked", "not-sent", undefined, reason);
      }
      const start = Date.now();
      const event = { stage: next, ...(index === undefined ? {} : { index }), waitMs: Math.min(timeoutMs, remaining) };
      // Absence of a message boundary is useful only if a failed write here
      // also prevents the socket write. Completions remain best-effort.
      try { file?.onTransfer?.({ ...event, elapsedMs: 0, outcome: "started" }); }
      catch { throw new DeliveryFailure("Transfer boundary unavailable", "not-sent", undefined, "record-failed"); }
      return {
        remaining,
        done(ok, error) {
          if (!ok && next !== "message") {
            const reason = uploadReason(error);
            // A deterministic rejection wins over a simultaneous transient error.
            if (!uploadFailure || !["timeout", "disconnected"].includes(reason)) uploadFailure = "upload-" + next + "-" + reason;
          }
          signal({ ...event, elapsedMs: Math.max(0, Date.now() - start), outcome: ok ? "confirmed" : "failed" });
        },
      };
    },
  };
  let mediaId: string;
  try {
    check("init");
    const uploaded = await api.uploadMedia(options.bytes, { type: "file", filename: options.filename, transfer });
    if (!uploaded.media_id) throw new Error("Missing media identifier");
    mediaId = uploaded.media_id;
    await options.verify?.();
    check("message");
  } catch (error) {
    if (error instanceof DeliveryFailure && error.kind === "not-sent") throw error;
    const reason = uploadFailure ?? "upload-" + stage + "-" + uploadReason(error);
    throw new DeliveryFailure("File message not submitted", "not-sent", undefined, reason);
  }
  try {
    if (typeof destination === "string") await api.sendMediaMessage(destination, "file", mediaId, undefined, transfer);
    else await api.replyMedia(destination, "file", mediaId, undefined, transfer);
  } catch (error) {
    throw options.failure(error);
  }
}
