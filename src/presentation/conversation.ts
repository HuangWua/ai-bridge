import type { DeliveryStatus } from "../domain/types.js";
import { WECOM_STREAM_HARD_LIMIT_BYTES } from "../config/schema.js";
import { sanitizeMarkdownForChat } from "./markdown-safety.js";
import { truncateUtf8 } from "../utils/text.js";

// Measure the rendered payload, including the file notice. The transport
// ceiling is independent of the operator's preferred inline reading length.
export function conversationResult(text: string, fileCount: number,
  { hasFullText = false, allowFile = true, inlineMaxBytes = WECOM_STREAM_HARD_LIMIT_BYTES } = {}) {
  const body = sanitizeMarkdownForChat(text).trim();
  const suffix = fileCount ? "\n\n" + (fileCount === 1 ? "文件单独发送。" : "共 " + fileCount + " 份文件，分别发送。") : "";
  const inline = body + suffix;
  if (!hasFullText && Buffer.byteLength(inline) <= Math.min(inlineMaxBytes, WECOM_STREAM_HARD_LIMIT_BYTES)) {
    return { payload: inline, resultNeedsFile: false };
  }
  // Preserve complete paragraphs without cutting links, fences or tables.
  const paragraphs = body.split(/\n\s*\n/u);
  let excerpt = "";
  for (const paragraph of paragraphs) {
    if (/^\s*(?:```|~~~|\|)/mu.test(paragraph) || Buffer.byteLength(excerpt + paragraph) > 2600) break;
    excerpt += (excerpt ? "\n\n" : "") + paragraph;
  }
  if (!excerpt && !/[\[`|<>~]/u.test(body.slice(0, 600))) {
    excerpt = truncateUtf8(body, 1200, "…");
  }
  if (!allowFile) return { payload: (excerpt ? excerpt + "\n\n" : "") + "正文超过消息长度，可以指定一段继续查看。" + suffix, resultNeedsFile: false };
  return { payload: (excerpt ? excerpt + "\n\n" : "") + "完整正文见 `result.md`。" + suffix, resultNeedsFile: true };
}

export function fileFailureText(name: string, reason: string, uncertain: boolean) {
  const safeName = name.replace(/[`\r\n]/gu, "");
  const kind = /\.xlsx$/iu.test(name) ? "Excel" : /\.docx$/iu.test(name) ? "Word" : safeName;
  if (uncertain) return "企微还没确认《" + safeName + "》是否发出。请先看看聊天里有没有这份文件。若没收到，回复“没收到，重发 " + kind + "”。";
  const why = reason.includes("timeout") ? "上传超时" : reason === "provider-rejected" ? "被企微拒绝" : "未发出";
  return "《" + safeName + "》" + why + "。回复“补发 " + kind + "”可以单独领取。";
}

export function handoffMessage(proactive: boolean) {
  return proactive ? "还在处理，完成后会发到这个私聊。" : "还在处理，稍后回复“查看结果”就能领取。";
}

export function deliveryNotice(problems: string[], confirmed: string[]) {
  return [...problems, ...confirmed.map(name => "《" + name + "》企微已确认发送。")].join("\n\n");
}

export function deliverySummary(phase: string, result: DeliveryStatus, files: { name: string; status: DeliveryStatus }[], bodyConfirmed = false) {
  const labels = { DELIVERED: "企微已确认发送", FAILED: "未发出", PENDING: "等待发送", NOT_STARTED: "尚未发送", UNCERTAIN: "发送结果待核对" };
  const missingFiles = result === "FAILED" && bodyConfirmed;
  const next = result === "UNCERTAIN" ? "请先查看聊天记录。确认缺少某份文件后，可以回复“没收到，重发 文件名”。"
    : missingFiles ? (files.some(f => f.status === "FAILED") ? "可以回复“补发 文件名”单独领取。" : "")
    : result === "DELIVERED" || result === "PENDING" ? "" : "可以回复“查看结果”或“补发 文件名”。";
  const summary = missingFiles ? "正文已发送，文件未全部送达" : labels[result];
  return [phase + "。" + summary + "。", ...files.map(f => f.name + " · " + labels[f.status]), next].filter(Boolean).join("\n");
}
