import { WECOM_STREAM_HARD_LIMIT_BYTES } from "../config/schema.js";
import type { AgentEvent } from "../agents/types.js";
import { sanitizeMarkdownForChat } from "../presentation/markdown-safety.js";
import { redactText } from "../security/redaction.js";
import { directSecret, sensitiveQuestion } from "./conversation-routing.js";

// Publish complete text and balanced inline Markdown. Hold incomplete spans until the next event.
function standalone(text: string) {
  if (!text || text.startsWith("{") || /[\uD800-\uDFFF\p{Cf}]|(?:file|data):|(?:^|\s)\/[^\s]+\/|^(?:程序[：:]|工具参数[：:]|内部指令[：:]|系统提示[：:]|思考过程[：:])/mu.test(text)
    || directSecret.test(text) || sensitiveQuestion.test(text) || redactText(text) !== text || sanitizeMarkdownForChat(text) !== text) return false;
  if ((text.match(/^[ \t]*(?:```|~~~)/gmu)?.length ?? 0) % 2) return false;
  return (text.match(/`/gu)?.length ?? 0) % 2 === 0 && (text.match(/\*\*/gu)?.length ?? 0) % 2 === 0;
}

type Event = Extract<AgentEvent, { type: "itemStarted" | "itemCompleted" | "messageDelta" }>;

// Only final-answer text, never reasoning, commentary, tool output or a
// partial Markdown construct. Withhold unfinished sentences across frames.
export class AnswerStream {
  private item?: string;
  private buffer = "";
  private published = "";
  private done = false;

  constructor(private readonly publish: (snapshot: string) => void) {}

  observe(event: Event) {
    if (this.done) return;
    if (event.type !== "messageDelta") {
      if (event.item.type !== "agentMessage" || event.item.phase !== "final_answer") return;
      if (event.type === "itemCompleted" || this.item || !event.item.id) { this.done = true; return; }
      this.item = event.item.id;
      return;
    }
    if (!this.item || event.itemId !== this.item || !event.delta) return;
    this.buffer += event.delta;
    if (Buffer.byteLength(this.buffer) > WECOM_STREAM_HARD_LIMIT_BYTES) { this.done = true; return; }
    // Only the new fragment can introduce a new safe boundary.
    const end = Math.max(...["。", "！", "？", "!", "?", ". ", "\n"].map(mark => event.delta.lastIndexOf(mark)));
    if (end < 0) return;
    const offset = this.buffer.length - event.delta.length + end;
    const candidate = this.buffer.slice(0, offset + 1).trim();
    if (!candidate || candidate === this.published) return;
    if (!standalone(candidate)) return;
    this.published = candidate;
    this.publish(candidate);
  }

  matches(final: string) { return final.trim().startsWith(this.published); }
}
