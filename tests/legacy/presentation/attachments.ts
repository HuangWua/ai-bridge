import type { TaskCard } from "../channel.js";
import type { AttachmentClearPreview, AttachmentListPage } from "../../../src/attachments/service.js";
import type { CardActionKind } from "../../../src/domain/types.js";
import { sha256 } from "../../../src/utils/ids.js";
import { humanBytes, truncateUtf8 } from "../../../src/utils/text.js";
import { HARD_LINE_BREAK, compactDateTime, inlineCode, sectionStack } from "./markdown.js";

export interface AttachmentCardView {
  card: Pick<TaskCard, "title" | "subtitle" | "description" | "tone" | "status" | "fields">;
  actions: Array<{ kind: CardActionKind; targetId: string; text: string; style: number }>;
  expiresAt?: string;
}

const labels = {
  NEW: "待自动加入",
  SELECTED: "已选下次",
  USED: "历史附件",
  RECEIVING: "接收中",
  VALIDATING: "校验中",
  REJECTED: "接收失败",
  EXPIRED: "已过期",
};
const listAction = (page = 1) => ({ kind: "attachment-list" as const, targetId: String(page), text: "返回", style: 1 });
const segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
function short(value: string, max: number): string {
  const chars = Array.from(segmenter.segment(value.replace(/[\r\n\t]+/gu, " ")), (part) => part.segment);
  return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
}

export function attachmentListText(page: AttachmentListPage): string {
  return sectionStack([
    `**附件清单 · 第 ${page.page}/${page.pages} 页**`,
    `会话附件（${page.ready}） · 接收中 ${page.receiving} · 失败/过期 ${page.failed}`,
    page.items.length ? page.items.map((item) => `${labels[item.status]} · ${inlineCode(truncateUtf8(item.name, 90, "…"))}${item.sizeBytes === undefined ? "" : ` · ${humanBytes(item.sizeBytes)}`}${HARD_LINE_BREAK}${inlineCode(item.id)}`).join("\n\n") : "当前会话没有待使用附件。",
    `快照 ${compactDateTime(page.at)}；新附件自动加入下一任务一次，历史附件保留但不会反复注入。`,
    page.pages > 1 ? `翻页：/attachments list ${page.page < page.pages ? page.page + 1 : 1}` : null,
    `再次使用：/attachments use <附件编号>${HARD_LINE_BREAK}清理附件库：/attachments clear（需二次确认）`,
  ]);
}

export function attachmentListView(page: AttachmentListPage): AttachmentCardView {
  return {
    card: {
      title: `附件清单 · 第 ${page.page}/${page.pages} 页`, subtitle: `快照 ${compactDateTime(page.at)}`,
      tone: page.failed ? "warning" : page.receiving ? "info" : page.ready ? "success" : "neutral", status: "列表快照",
      description: `会话附件 ${page.ready} · 接收中 ${page.receiving} · 失败/过期 ${page.failed}。${page.total ? "新附件自动使用一次；历史附件可按编号再次选择。" : "当前会话附件库为空。"}完整编号：/attachments list ${page.page}`,
      fields: page.items.map((item) => ({ key: labels[item.status], value: short(item.name, 26) })),
    },
    actions: [
      ...(page.pages > 1
        ? [{ ...listAction(page.page < page.pages ? page.page + 1 : 1), text: page.page < page.pages ? "下页" : "首页", style: 1 }]
        : [{ ...listAction(page.page), text: "刷新" }]),
      ...(page.total ? [{ kind: "attachment-clear-preview" as const, targetId: "menu", text: "设置", style: 2 }] : []),
    ],
  };
}

export function attachmentClearMenu(page: AttachmentListPage): AttachmentCardView {
  return {
    card: { title: "选择清理范围", subtitle: "尚未删除 · 下一步先预览", status: "选择范围", tone: "warning",
      description: "“全部”预览会话附件库；“失败”只预览失败/过期接收项。确认后才生效；返回列表请发送 /attachments。",
      fields: [{ key: "就绪", value: String(page.ready) }, { key: "接收中", value: String(page.receiving) }, { key: "失败项", value: String(page.failed) }] },
    actions: [
      ...(page.total ? [{ kind: "attachment-clear-preview" as const, targetId: "all", text: "全部", style: 2 }] : []),
      ...(page.failed ? [{ kind: "attachment-clear-preview" as const, targetId: "failed", text: "失败", style: 2 }] : []),
    ],
  };
}

export function attachmentClearPreviewView(preview: AttachmentClearPreview): AttachmentCardView {
  if (!preview.items.length) return {
    card: { title: "无需清理", subtitle: "当前会话", status: "无匹配项", tone: "neutral", description: "当前会话附件库没有符合条件的项目；没有删除文件。", fields: [] },
    actions: [listAction()],
  };
  // Exact IDs are the confirmation boundary. Never let the native payload
  // silently truncate an identifier while retaining its destructive action.
  if (preview.items.length > 3 || preview.items.some((item) => Array.from(segmenter.segment(item.id)).length > 26)) {
    throw new Error("附件编号无法在卡片完整展示，请使用 /attachments clear 文字预览。");
  }
  const hash = sha256(preview.token);
  return {
    card: { title: `确认清理这 ${preview.items.length} 项？`, subtitle: "未删除 · 确认有效期 2 分钟", status: "等待二次确认", tone: "warning",
      description: `“返回”取消；“清理”确认。仅处理下面完整编号；另 ${preview.remaining} 项未纳入。/attachments clear ${preview.token}`,
      fields: preview.items.map((item) => ({ key: short(item.name, 5), value: item.id })) },
    expiresAt: preview.expiresAt,
    actions: [
      { ...listAction(), targetId: `cancel:${hash}`, text: "返回" },
      { kind: "attachment-clear-confirm", targetId: hash, text: "清理", style: 2 },
    ],
  };
}

export function attachmentClearResultView(result: { files: number; receipts: number; removalFailures: number }): AttachmentCardView {
  return {
    card: { title: "附件清理结果", subtitle: "仅处理已确认的会话附件", status: "已处理", tone: result.removalFailures ? "warning" : "success",
      description: `活动任务正在使用、预览后新增和其他会话的附件均保留。${result.removalFailures ? "部分本地文件未删除，已退出附件库，等待保留期清理。" : "未匹配到的项目未重复处理。"}`,
      fields: [{ key: "撤销登记", value: String(result.receipts) }, { key: "删除文件", value: String(result.files - result.removalFailures) }, { key: "待清理", value: String(result.removalFailures) }] },
    actions: [{ ...listAction(), text: "文件" }],
  };
}
