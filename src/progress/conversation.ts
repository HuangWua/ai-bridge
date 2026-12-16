import { DeliveryFailure, deliveryFailureKind, type ReplyChannel } from "../channels/types.js";
import { WECOM_STREAM_HARD_LIMIT_BYTES, type BridgeConfig } from "../config/schema.js";
import type { TaskRecord } from "../domain/types.js";
import type { BridgeDatabase } from "../storage/database.js";
import { trackedSend } from "../delivery/tracker.js";
import { handoffMessage } from "../presentation/conversation.js";
import { sanitizeMarkdownForChat } from "../presentation/markdown-safety.js";
import { sha256 } from "../utils/ids.js";

type Segment = {
  task: TaskRecord; channel: ReplyChannel; db: BridgeDatabase; expires: number;
  output: Pick<BridgeConfig["wecom"], "inlineMaxBytes" | "streamMaxLifetimeMs" | "proactiveSend">;
};

/** A single WeCom bubble. Only the latest cumulative snapshot is pending, and
 * terminal frames wait for an ACK. A new user input always gets a new object. */
export class ConversationStream {
  private coalesce?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;
  private tail: Promise<void> = Promise.resolve();
  private status: "open" | "closing" | "closed" | "unknown" | "rejected" = "open";
  private finishing = false;
  private last = "";
  private fact = "";
  private next = "";
  private published = "";
  private index = 0;
  private readonly started = Date.now();
  private readonly cutoff: number;

  constructor(private readonly segment: Segment, initial: string) {
    this.cutoff = Math.min(this.started + segment.output.streamMaxLifetimeMs, segment.expires - 6_000);
    if (this.cutoff <= this.started) { this.status = "closed"; return; }
    this.next = initial;
    this.schedule(850);
    this.closeTimer = setTimeout(() => this.handoff(), this.cutoff - this.started).unref();
  }

  get isLive() { return this.status === "open" && this.segment.expires > Date.now(); }
  get passiveUnavailable() { return this.status === "unknown" || this.status === "closed" || this.segment.expires <= Date.now(); }

  private current() {
    const { task, db } = this.segment;
    const current = db.getTask(task.id);
    return current?.inputRevision === (task.inputRevision ?? 0) && current?.status !== "CANCEL_REQUESTED";
  }

  update(message: string, fact?: string) {
    if (!this.isLive || this.finishing || this.published || !message) return;
    if (fact) this.fact = fact;
    this.next = message;
    this.schedule(this.last ? 500 : Math.max(0, 850 - (Date.now() - this.started)));
  }

  publish(snapshot: string) {
    if (!this.isLive || this.finishing || !snapshot.startsWith(this.published)
      || Buffer.byteLength(snapshot) > Math.min(this.segment.output.inlineMaxBytes, WECOM_STREAM_HARD_LIMIT_BYTES - 512)) return;
    if (!this.published) { clearTimeout(this.coalesce); delete this.coalesce; }
    this.published = this.next = snapshot;
    this.schedule(this.last ? 300 : 0);
  }

  private schedule(delay: number) {
    if (this.coalesce || this.finishing || !this.isLive) return;
    this.coalesce = setTimeout(() => {
      delete this.coalesce;
      this.tail = this.tail.then(async () => {
        if (!this.isLive || this.finishing || !this.current() || this.last === this.next) return;
        await this.record(this.next, false, this.index ? "reply-stage" : "reply-open");
      }).catch(() => undefined);
    }, delay).unref();
  }

  private remember(content: string, final: boolean) {
    this.last = content;
    const { db, task } = this.segment;
    db.db.prepare(`UPDATE member_replies SET content_digest=?,closed_ms=CASE WHEN ? THEN ? ELSE closed_ms END
      WHERE task_id=? AND revision=?`).run(sha256(content), Number(final), Date.now(), task.id, task.inputRevision ?? 0);
  }

  private async record(content: string, final: boolean, channelKind: string, superseded = false) {
    const { db, task, channel } = this.segment;
    if (this.segment.expires <= Date.now() || (!superseded && !this.current())) return;
    const revision = task.inputRevision ?? 0;
    // A superseded bubble can only receive this one close on its old callback.
    const id = task.id + ":reply:" + revision + ":" + channelKind + ":" + (++this.index);
    try {
      const result = await trackedSend(db, {
        taskId: task.id, artifactId: null, channelKind, intentId: id, ...(superseded ? {} : { inputRevision: revision }),
      }, () => channel.update(content, final, true));
      if (result === "sent") this.remember(content, final);
      if (final) this.status = "closed";
    } catch (error) {
      this.status = (deliveryFailureKind(error) ?? "uncertain") === "uncertain" ? "unknown" : "rejected";
      this.clearTimers();
    }
  }

  private clearTimers() {
    clearTimeout(this.coalesce);
    clearTimeout(this.closeTimer);
  }

  private handoff() {
    if (this.finishing || !this.isLive) return;
    this.finishing = true;
    this.clearTimers();
    this.tail = this.tail.then(async () => {
      if (!this.isLive || !this.current()) return;
      this.status = "closing";
      const message = [this.published || this.fact, handoffMessage(this.segment.output.proactiveSend)].filter(Boolean).join("\n\n");
      await this.record(message, true, "reply-handoff");
    });
  }

  async freeze(note = "已收到补充，接着往下处理。") {
    await this.drainProgress();
    if (!this.isLive || !this.last) return;
    this.status = "closing";
    await this.record(this.fact || note, true, "reply-close", true);
  }

  async drainProgress() {
    this.finishing = true;
    this.clearTimers();
    await this.tail;
  }

  // The caller already owns a durable final/question intent.
  async finishPayload(content: string) {
    await this.drainProgress();
    if (!this.current() || !this.isLive) throw new DeliveryFailure("Reply unavailable", "not-sent", undefined, "unavailable");
    this.status = "closing";
    let payload = sanitizeMarkdownForChat(content);
    if (this.published && this.last && this.published.startsWith(this.last) && !payload.startsWith(this.last)
      && !payload.includes("完整正文见 `result.md`")) {
      const correction = "更正，请以这次核对后的内容为准。\n\n";
      if (Buffer.byteLength(correction + payload) <= WECOM_STREAM_HARD_LIMIT_BYTES) payload = correction + payload;
      this.segment.db.audit("member.reply.corrected", this.segment.task.senderId, this.segment.task.id, {});
    }
    try {
      const outcome = await this.segment.channel.update(payload, true, true);
      if (outcome !== "sent") throw new DeliveryFailure("Final stream frame skipped", "not-sent");
      this.status = "closed";
      this.remember(payload, true);
    } catch (error) {
      this.status = (deliveryFailureKind(error) ?? "uncertain") === "uncertain" ? "unknown" : "rejected";
      throw error;
    }
  }

  async dispose() {
    await this.drainProgress();
    if (this.status === "open") this.status = "closed";
  }
}
