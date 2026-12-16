import type { HistoricalTaskResultPolicySnapshot, TaskResultPolicySnapshot } from "../../../src/domain/types.js";
import { truncateUtf8 } from "../../../src/utils/text.js";

export const LEGACY_INLINE_MAX_BYTES = 2_800;
export const LEGACY_INLINE_MAX_LINES = 28;
export const RESULT_TERMINAL_RESERVE_BYTES = 2_048;

export type ResultDeliveryReason =
  | "DOCUMENT_ALREADY_PLANNED"
  | "LEGACY_BYTE_LIMIT"
  | "LEGACY_LINE_LIMIT"
  | "LEGACY_STRUCTURED_CONTENT"
  | "INLINE_BYTE_LIMIT"
  | "INLINE_LINE_LIMIT"
  | "FRAME_BUDGET"
  | "UNCLOSED_CODE_FENCE"
  | "CODE_BLOCK_DISABLED"
  | "CODE_BLOCK_BYTE_LIMIT"
  | "CODE_BLOCK_LINE_LIMIT"
  | "TABLE_DISABLED"
  | "TABLE_COLUMN_LIMIT"
  | "TABLE_ROW_LIMIT"
  | "UNBROKEN_LINE_LIMIT"
  | "UNSUPPORTED_HTML"
  | "LOCAL_RESOURCE_REFERENCE"
  | "MESSAGE_BYTE_LIMIT";

export type PayloadBudgetReason = "WITHIN_MESSAGE_LIMIT" | "MESSAGE_BYTE_LIMIT" | "DOCUMENT_ALREADY_PLANNED";

export interface PayloadBudgetDecision {
  carrier: "inline" | "file";
  renderedBytes: number;
  limitBytes: number;
  reason: PayloadBudgetReason;
  documentPlanned: boolean;
}

export interface ResultCodeBlockAnalysis {
  bytes: number;
  lines: number;
  closed: boolean;
}

export interface ResultTableAnalysis {
  columns: number;
  rows: number;
}

export interface ResultContentAnalysis {
  normalizedText: string;
  utf8Bytes: number;
  lineCount: number;
  maxUnbrokenLineChars: number;
  codeBlocks: ResultCodeBlockAnalysis[];
  tables: ResultTableAnalysis[];
  hasUnclosedCodeFence: boolean;
  hasUnsupportedHtml: boolean;
  hasLocalResourceReference: boolean;
}

export interface ResultDeliveryPlan {
  carrier: "inline" | "summary-file";
  resultAsFile: boolean;
  documentPlanned: boolean;
  reasons: ResultDeliveryReason[];
  analysis: ResultContentAnalysis;
  visibleText: string;
  summary: string;
}

const TABLE_SEPARATOR_CELL = /^:?-{3,}:?$/u;
const UNSUPPORTED_HTML = /<\/?\s*(?:table|details|summary|pre|img|video|audio|iframe|object|embed|svg|script|style)\b/iu;
const UNSUPPORTED_HTML_BLOCK_OPEN = /<\s*(table|details|pre|video|audio|iframe|object|svg|script|style)\b/iu;
const LOCAL_MARKDOWN_RESOURCE = /!?\[[^\]]*\]\(\s*(?:file:|\/{1,2}|~\/|[A-Za-z]:[\\/])/iu;
const LOCAL_HTML_RESOURCE = /\b(?:src|href)\s*=\s*["'](?:file:|\/{1,2}|~\/|[A-Za-z]:[\\/])/iu;

function normalized(value: string): string {
  return value.replace(/\r\n?/gu, "\n");
}

function tableCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return [];
  const withoutEdges = trimmed.replace(/^\|/u, "").replace(/\|$/u, "");
  return withoutEdges.split("|").map((cell) => cell.trim());
}

function tableSeparator(line: string): boolean {
  const cells = tableCells(line);
  return cells.length >= 2 && cells.every((cell) => TABLE_SEPARATOR_CELL.test(cell));
}

function scanTables(lines: string[]): ResultTableAnalysis[] {
  const tables: ResultTableAnalysis[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    if (!tableSeparator(lines[index] ?? "")) continue;
    const header = tableCells(lines[index - 1] ?? "");
    if (header.length < 2) continue;
    let rows = 0;
    for (let row = index + 1; row < lines.length; row += 1) {
      const cells = tableCells(lines[row] ?? "");
      if (cells.length < 2) break;
      rows += 1;
    }
    tables.push({ columns: header.length, rows });
    index += rows;
  }
  return tables;
}

function scanCodeBlocks(lines: string[]): ResultCodeBlockAnalysis[] {
  const blocks: ResultCodeBlockAnalysis[] = [];
  let opening = -1;
  let content: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (!/^\s*```/u.test(line)) {
      if (opening >= 0) content.push(line);
      continue;
    }
    if (opening < 0) {
      opening = index;
      content = [];
      continue;
    }
    blocks.push({
      bytes: Buffer.byteLength(content.join("\n"), "utf8"),
      lines: content.length,
      closed: true,
    });
    opening = -1;
    content = [];
  }
  if (opening >= 0) {
    blocks.push({
      bytes: Buffer.byteLength(content.join("\n"), "utf8"),
      lines: content.length,
      closed: false,
    });
  }
  return blocks;
}

export function analyzeResultContent(result: string): ResultContentAnalysis {
  const normalizedText = normalized(result);
  const lines = normalizedText.split("\n");
  const codeBlocks = scanCodeBlocks(lines);
  return {
    normalizedText,
    utf8Bytes: Buffer.byteLength(normalizedText, "utf8"),
    lineCount: lines.length,
    maxUnbrokenLineChars: lines.reduce((maximum, line) => Math.max(maximum, [...line].length), 0),
    codeBlocks,
    tables: scanTables(lines),
    hasUnclosedCodeFence: codeBlocks.some((block) => !block.closed),
    hasUnsupportedHtml: UNSUPPORTED_HTML.test(normalizedText),
    hasLocalResourceReference: LOCAL_MARKDOWN_RESOURCE.test(normalizedText) || LOCAL_HTML_RESOURCE.test(normalizedText),
  };
}

function isMarkdownTableLine(line: string): boolean {
  return tableCells(line).length >= 2 || tableSeparator(line) || /^<\/?table\b/iu.test(line.trim());
}

export function hasLegacyStructuredResult(result: string): boolean {
  return /```/u.test(result)
    || /(^|\n)\s*\|.*\|.*(?:\n|$)/u.test(result)
    || /<table\b/iu.test(result);
}

export function buildResultSummary(
  result: string,
  maxBytes: number,
  options: { includeFileHint?: boolean } = {},
): string {
  const lines = normalized(result).split("\n");
  const visible: string[] = [];
  let inFence = false;
  let unsupportedHtmlBlock: string | null = null;
  let omittedStructuredContent = false;
  let omittedOtherContent = false;
  let previousBlank = false;

  for (const [index, sourceLine] of lines.entries()) {
    const line = sourceLine.trimEnd();
    if (unsupportedHtmlBlock) {
      omittedStructuredContent = true;
      if (new RegExp(`</\\s*${unsupportedHtmlBlock}\\s*>`, "iu").test(line)) unsupportedHtmlBlock = null;
      continue;
    }
    const unsupportedBlock = line.match(UNSUPPORTED_HTML_BLOCK_OPEN)?.[1]?.toLowerCase() ?? null;
    if (unsupportedBlock) {
      omittedStructuredContent = true;
      if (!new RegExp(`</\\s*${unsupportedBlock}\\s*>`, "iu").test(line)) unsupportedHtmlBlock = unsupportedBlock;
      continue;
    }
    if (UNSUPPORTED_HTML.test(line) || LOCAL_MARKDOWN_RESOURCE.test(line) || LOCAL_HTML_RESOURCE.test(line)) {
      omittedStructuredContent = true;
      continue;
    }
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      omittedStructuredContent = true;
      continue;
    }
    if (inFence || isMarkdownTableLine(line)) {
      omittedStructuredContent = true;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (!previousBlank && visible.length > 0) visible.push("");
      previousBlank = true;
      continue;
    }
    previousBlank = false;
    visible.push(line);
    if (visible.filter(Boolean).length >= 8) {
      omittedOtherContent = lines.slice(index + 1).some((remaining) => remaining.trim().length > 0);
      break;
    }
  }

  while (visible.at(-1) === "") visible.pop();
  const includeFileHint = options.includeFileHint ?? true;
  if (includeFileHint && (omittedStructuredContent || omittedOtherContent)) {
    if (visible.length > 0) visible.push("");
    visible.push(omittedStructuredContent
      ? "完整结构化内容已整理到 `result.md`。"
      : "完整结果已整理到 `result.md`。");
  }
  const fallback = includeFileHint
    ? "完整结果已整理到 `result.md`。"
    : "结果为结构化内容，请查看完整文件。";
  return truncateUtf8(visible.join("\n").trim() || fallback, maxBytes);
}

function adaptiveReasons(
  analysis: ResultContentAnalysis,
  policy: HistoricalTaskResultPolicySnapshot,
  frameBudgetBytes: number,
  partial: boolean,
): ResultDeliveryReason[] {
  const reasons: ResultDeliveryReason[] = [];
  if (analysis.utf8Bytes > policy.inlineMaxBytes) reasons.push("INLINE_BYTE_LIMIT");
  if (analysis.lineCount > policy.inlineMaxLines) reasons.push("INLINE_LINE_LIMIT");
  if (analysis.utf8Bytes + RESULT_TERMINAL_RESERVE_BYTES > frameBudgetBytes) reasons.push("FRAME_BUDGET");
  if (!partial && analysis.hasUnclosedCodeFence) reasons.push("UNCLOSED_CODE_FENCE");
  if (analysis.codeBlocks.length > 0 && !policy.allowInlineCodeBlocks) reasons.push("CODE_BLOCK_DISABLED");
  if (analysis.codeBlocks.some((block) => block.bytes > policy.maxInlineCodeBlockBytes)) reasons.push("CODE_BLOCK_BYTE_LIMIT");
  if (analysis.codeBlocks.some((block) => block.lines > policy.maxInlineCodeBlockLines)) reasons.push("CODE_BLOCK_LINE_LIMIT");
  if (analysis.tables.length > 0 && !policy.allowInlineTables) reasons.push("TABLE_DISABLED");
  if (analysis.tables.some((table) => table.columns > policy.maxInlineTableColumns)) reasons.push("TABLE_COLUMN_LIMIT");
  if (analysis.tables.some((table) => table.rows > policy.maxInlineTableRows)) reasons.push("TABLE_ROW_LIMIT");
  if (analysis.maxUnbrokenLineChars > policy.maxUnbrokenLineChars) reasons.push("UNBROKEN_LINE_LIMIT");
  if (analysis.hasUnsupportedHtml) reasons.push("UNSUPPORTED_HTML");
  if (analysis.hasLocalResourceReference) reasons.push("LOCAL_RESOURCE_REFERENCE");
  return [...new Set(reasons)];
}

export function planResultDelivery(
  result: string,
  policy: TaskResultPolicySnapshot,
  options: {
    frameBudgetBytes: number;
    documentAlreadyPlanned?: boolean;
    partial?: boolean;
  },
): ResultDeliveryPlan {
  const analysis = analyzeResultContent(result);
  if (policy.routingMode === "size-only-v1") {
    const decision = planRenderedPayloadDelivery(result, options.frameBudgetBytes, options.documentAlreadyPlanned);
    const resultAsFile = decision.carrier === "file";
    return {
      carrier: resultAsFile ? "summary-file" : "inline",
      resultAsFile,
      documentPlanned: decision.documentPlanned,
      reasons: resultAsFile
        ? [decision.reason === "DOCUMENT_ALREADY_PLANNED" ? "DOCUMENT_ALREADY_PLANNED" : "MESSAGE_BYTE_LIMIT"]
        : [],
      analysis,
      visibleText: resultAsFile ? "完整结果已整理到 `result.md`。" : result,
      summary: "完整结果已整理到 `result.md`。",
    };
  }
  let reasons: ResultDeliveryReason[];
  if (policy.routingMode === "legacy") {
    reasons = [
      ...(analysis.utf8Bytes > LEGACY_INLINE_MAX_BYTES ? ["LEGACY_BYTE_LIMIT" as const] : []),
      ...(analysis.lineCount > LEGACY_INLINE_MAX_LINES ? ["LEGACY_LINE_LIMIT" as const] : []),
      ...(hasLegacyStructuredResult(result) ? ["LEGACY_STRUCTURED_CONTENT" as const] : []),
    ];
  } else {
    reasons = adaptiveReasons(analysis, policy, options.frameBudgetBytes, options.partial ?? false);
  }
  if (options.documentAlreadyPlanned) reasons.unshift("DOCUMENT_ALREADY_PLANNED");
  reasons = [...new Set(reasons)];
  const resultAsFile = reasons.length > 0;
  const summary = buildResultSummary(result, policy.summaryMaxBytes, { includeFileHint: resultAsFile });
  return {
    carrier: resultAsFile ? "summary-file" : "inline",
    resultAsFile,
    documentPlanned: resultAsFile,
    reasons,
    analysis,
    visibleText: resultAsFile ? summary : result,
    summary,
  };
}

export function planRenderedPayloadDelivery(
  renderedPayload: string,
  limitBytes: number,
  documentAlreadyPlanned = false,
): PayloadBudgetDecision {
  const renderedBytes = Buffer.byteLength(renderedPayload, "utf8");
  const reason: PayloadBudgetReason = documentAlreadyPlanned
    ? "DOCUMENT_ALREADY_PLANNED"
    : renderedBytes > limitBytes
      ? "MESSAGE_BYTE_LIMIT"
      : "WITHIN_MESSAGE_LIMIT";
  return {
    carrier: reason === "WITHIN_MESSAGE_LIMIT" ? "inline" : "file",
    renderedBytes,
    limitBytes,
    reason,
    documentPlanned: reason !== "WITHIN_MESSAGE_LIMIT",
  };
}

export function stableMarkdownPrefix(result: string, maxBytes: number): string {
  const text = normalized(result);
  const hasTerminalNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (!hasTerminalNewline) lines.pop();

  const accepted: string[] = [];
  let inFence = false;
  let fenceStart = -1;
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      if (!inFence) {
        inFence = true;
        fenceStart = accepted.length;
      } else {
        inFence = false;
        fenceStart = -1;
      }
    }
    accepted.push(line);
  }
  if (inFence && fenceStart >= 0) accepted.splice(fenceStart);

  const bounded: string[] = [];
  for (const line of accepted) {
    const candidate = [...bounded, line].join("\n");
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) break;
    bounded.push(line);
  }
  while (bounded.at(-1) === "") bounded.pop();
  return bounded.join("\n").trimEnd();
}

export function resultReasonLabel(reason: ResultDeliveryReason): string {
  switch (reason) {
    case "DOCUMENT_ALREADY_PLANNED": return "任务执行中已切换为文档交付";
    case "LEGACY_BYTE_LIMIT": return "兼容策略的正文长度上限";
    case "LEGACY_LINE_LIMIT": return "兼容策略的正文行数上限";
    case "LEGACY_STRUCTURED_CONTENT": return "兼容策略不内联结构化内容";
    case "INLINE_BYTE_LIMIT": return "正文超过聊天内联预算";
    case "INLINE_LINE_LIMIT": return "正文超过聊天内联行数";
    case "FRAME_BUDGET": return "完整终帧超过单帧预算";
    case "UNCLOSED_CODE_FENCE": return "代码围栏未闭合";
    case "CODE_BLOCK_DISABLED": return "配置为代码块转文档";
    case "CODE_BLOCK_BYTE_LIMIT": return "代码块超过字节上限";
    case "CODE_BLOCK_LINE_LIMIT": return "代码块超过行数上限";
    case "TABLE_DISABLED": return "配置为表格转文档";
    case "TABLE_COLUMN_LIMIT": return "表格列数超过上限";
    case "TABLE_ROW_LIMIT": return "表格行数超过上限";
    case "UNBROKEN_LINE_LIMIT": return "存在过长连续单行";
    case "UNSUPPORTED_HTML": return "包含不适合企微 Markdown 的 HTML";
    case "LOCAL_RESOURCE_REFERENCE": return "包含聊天端无法安全解析的本地资源";
    case "MESSAGE_BYTE_LIMIT": return "整条消息超过单条消息上限";
  }
}
