/**
 * Generate one reviewed variant of the pinned CommonJS SDK. Never edit the
 * installed package. Unknown builds and changes to the patch anchors fail
 * closed. Remove this adapter once upstream provides equivalent controls.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pinned = "c29c2097c29d3ad2b535d27c83f1ea93881f70cc8d6de180504e31762aec1919";
const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
const sdk = lock.packages["node_modules/@wecom/aibot-node-sdk"];
const source = await readFile(createRequire(import.meta.url).resolve("@wecom/aibot-node-sdk"), "utf8");
if (sdk?.version !== "1.0.7" ||
    sdk.integrity !== "sha512-51w+sTqunry6GD3HFvmuh0gArMSJDFE418vyvR1wMJHj1N6DaFuGD3HuaY2fazZs3mb9FWeQFX3+vU5t0Qhwmw==" ||
    createHash("sha256").update(source).digest("hex") !== pinned) {
  throw new Error("Unreviewed WeCom SDK. Verify package integrity, file ACK timing, retry and correlation before building.");
}
let output = source;
function edit(from, to) {
  if (output.split(from).length !== 2) throw new Error("WeCom SDK patch anchor mismatch: " + from);
  output = output.replace(from, () => to);
}
edit("wsOptions, maxReplyQueueSize, maxAuthFailureAttempts) {",
  "wsOptions, maxReplyQueueSize, maxAuthFailureAttempts, fileAckTimeoutMs) {");
edit("this.replyAckTimeout = 5000;", `this.replyAckTimeout = 5000;
        this.fileAckTimeoutMs = fileAckTimeoutMs;
        this.uncertainRequests = new Map();`);
edit("this.options.maxReplyQueueSize, this.options.maxAuthFailureAttempts);",
  "this.options.maxReplyQueueSize, this.options.maxAuthFailureAttempts, this.options.fileAckTimeoutMs);");

// An ACK on a passive reply only carries req_id. Once an emitted frame has
// an ambiguous outcome, reject queued and future sends on the same callback.
edit("sendReply(reqId, body, cmd = WsCmd.RESPONSE) {",
  "sendReply(reqId, body, cmd = WsCmd.RESPONSE, transfer) {");
edit("const item = { frame, resolve, reject };", "const item = { frame, resolve, reject, transfer };");
edit("const item = queue[0];", `const item = queue[0];
        const now = Date.now();
        for (const [id, expiry] of this.uncertainRequests) {
            if (expiry > now) break;
            this.uncertainRequests.delete(id);
        }
        if (this.uncertainRequests.has(reqId)) {
            this.replyQueues.delete(reqId);
            for (const queued of queue) queued.reject(Object.assign(new Error('Callback unavailable'), { bridgeNotSent: 'callback-uncertain' }));
            return;
        }
        const stage = item.frame.cmd === WsCmd.UPLOAD_MEDIA_INIT ? 'init'
          : item.frame.cmd === WsCmd.UPLOAD_MEDIA_CHUNK ? 'chunk'
          : item.frame.cmd === WsCmd.UPLOAD_MEDIA_FINISH ? 'finish'
          : item.frame.body?.msgtype === 'file' && [WsCmd.SEND_MSG, WsCmd.RESPONSE].includes(item.frame.cmd) ? 'message' : null;
        let waitForAck = stage ? this.fileAckTimeoutMs : this.replyAckTimeout;`);
edit("this.send(item.frame);", `if (stage && item.transfer) {
                const start = item.transfer.before(stage, item.frame.body?.chunk_index);
                waitForAck = Math.min(waitForAck, start.remaining);
                const resolve = item.resolve, reject = item.reject;
                item.resolve = value => { start.done(true); resolve(value); };
                item.reject = error => { start.done(false, error); reject(error); };
            }
            this.send(item.frame);`);
const begin = output.indexOf("const seq = ++this.pendingAckSeq;");
const end = output.indexOf("this.pendingAcks.set(reqId,", begin);
const timer = output.slice(begin, end);
if (begin < 0 || end <= begin || timer.split("this.replyAckTimeout").length !== 4) throw new Error("Missing WeCom ACK timer");
edit(timer, timer.replaceAll("this.replyAckTimeout", "waitForAck")
  .replace("this.pendingAcks.delete(reqId);", "this.pendingAcks.delete(reqId); this.uncertainRequests.set(reqId, Date.now() + 3600000);"));
edit("pendingRejects.add(pending.reject);", "pendingRejects.add(pending.reject); this.uncertainRequests.set(reqId, Date.now() + 3600000);");
edit('item.reject(new Error(`${reason}, reply for reqId: ${reqId} cancelled`));',
  "item.reject(Object.assign(new Error('Queued frame not sent'), { bridgeNotSent: 'disconnected' }));");

// Delegate retries to the per-artifact budget. Other workers still drain.
edit("const MAX_CHUNK_RETRIES = 2;", "const MAX_CHUNK_RETRIES = 0;");
edit("while (nextIndex < totalChunks) {", "while (!errors.length && nextIndex < totalChunks) {");
for (const name of ["INIT", "CHUNK", "FINISH"]) {
  edit("}, WsCmd.UPLOAD_MEDIA_" + name + ");", "}, WsCmd.UPLOAD_MEDIA_" + name + ", options.transfer);");
}
edit("reply(frame, body, cmd) {", "reply(frame, body, cmd, transfer) {");
edit("this.wsManager.sendReply(reqId, body, cmd);", "this.wsManager.sendReply(reqId, body, cmd, transfer);");
edit("sendMessage(chatid, body) {", "sendMessage(chatid, body, transfer) {");
edit("this.wsManager.sendReply(reqId, fullBody, WsCmd.SEND_MSG);", "this.wsManager.sendReply(reqId, fullBody, WsCmd.SEND_MSG, transfer);");
edit("replyMedia(frame, mediaType, mediaId, videoOptions) {", "replyMedia(frame, mediaType, mediaId, videoOptions, transfer) {");
edit("sendMediaMessage(chatid, mediaType, mediaId, videoOptions) {", "sendMediaMessage(chatid, mediaType, mediaId, videoOptions, transfer) {");
edit("return this.reply(frame, body);\n    }\n    /**\n     * 主动发送媒体消息",
  "return this.reply(frame, body, undefined, transfer);\n    }\n    /**\n     * 主动发送媒体消息");
edit("return this.sendMessage(chatid, body);", "return this.sendMessage(chatid, body, transfer);");
const target = path.join(root, "dist/adapters/wecom/file-sdk.cjs");
await mkdir(path.dirname(target), { recursive: true });
const staging = target + "." + randomUUID();
await writeFile(staging, output + "\nexports.bridgeFileAckAdapter = '1.0.7-1';\n", { flag: "wx", mode: 0o600 });
await rename(staging, target);
