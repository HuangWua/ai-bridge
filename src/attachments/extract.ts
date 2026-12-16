import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import type { BridgeConfig } from "../config/schema.js";
import type { AttachmentRecord } from "../domain/types.js";
import { assertExistingPathInside } from "../security/paths.js";

export interface ExtractedAttachment {
  attachment: AttachmentRecord;
  text?: string;
  imagePath?: string;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[内容已在 ${max} 字符处截断]`;
}

export function decodeText(buffer: Buffer): string {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(3));
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    return new TextDecoder("utf-16le", { fatal: true }).decode(buffer.subarray(2));
  }
  if (buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    const source = buffer.subarray(2);
    if (source.length % 2 !== 0) throw new Error("UTF-16BE attachment has an incomplete code unit");
    const littleEndian = Buffer.allocUnsafe(source.length);
    for (let offset = 0; offset < source.length; offset += 2) {
      littleEndian[offset] = source[offset + 1]!;
      littleEndian[offset + 1] = source[offset]!;
    }
    return new TextDecoder("utf-16le", { fatal: true }).decode(littleEndian);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("gb18030").decode(buffer);
  }
}

async function extractPdf(buffer: Buffer): Promise<string> {
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return result.pages.map((page) => `--- 第 ${page.num} 页 ---\n${page.text}`).join("\n\n");
  } finally {
    await parser.destroy();
  }
}

async function extractDocx(buffer: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText({ buffer });
  return result.value;
}

function decodeXml(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
    switch (entity.toLowerCase()) {
      case "&amp;": return "&";
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&quot;": return "\"";
      case "&apos;": return "'";
      default: {
        const hex = entity[2]?.toLowerCase() === "x";
        const numeric = entity.slice(hex ? 3 : 2, -1);
        const codePoint = Number.parseInt(numeric, hex ? 16 : 10);
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return "�";
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function attributes(source: string): Map<string, string> {
  const result = new Map<string, string>();
  const expression = /([\w:.-]+)\s*=\s*(["'])([\s\S]*?)\2/g;
  for (const match of source.matchAll(expression)) result.set(match[1]!, decodeXml(match[3]!));
  return result;
}

function textFragments(xml: string): string {
  return [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((match) => decodeXml(match[1]!)).join("");
}

function normalizeWorksheetTarget(target: string): string | null {
  const normalized = target.replaceAll("\\", "/");
  const candidate = normalized.startsWith("/") ? path.posix.normalize(normalized.slice(1)) : path.posix.normalize(`xl/${normalized}`);
  return candidate.startsWith("xl/worksheets/") && !candidate.includes("..") ? candidate : null;
}

function cellValue(body: string, type: string | undefined, sharedStrings: string[]): string {
  if (type === "inlineStr") return textFragments(body);
  const raw = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "";
  const value = decodeXml(raw);
  if (type === "s") {
    const index = Number.parseInt(value, 10);
    return Number.isInteger(index) && index >= 0 ? (sharedStrings[index] ?? `[缺失的共享字符串 ${value}]`) : value;
  }
  if (type === "b") return value === "1" ? "TRUE" : "FALSE";
  if (type === "e") return value ? `#ERROR:${value}` : "#ERROR";
  const formula = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(body)?.[1];
  if (formula !== undefined) return `=${decodeXml(formula)}${value ? ` => ${value}` : ""}`;
  return value;
}

function extractXlsx(buffer: Buffer, maxExpandedBytes: number, maxOutputChars: number): string {
  const maxSingleXmlBytes = Math.min(maxExpandedBytes, 32 * 1024 * 1024);
  const maxSelectedBytes = Math.min(maxExpandedBytes, 64 * 1024 * 1024);
  let selectedBytes = 0;
  const archive = unzipSync(new Uint8Array(buffer), {
    filter: (file) => {
      const name = file.name.replaceAll("\\", "/");
      const selected = name === "xl/workbook.xml"
        || name === "xl/_rels/workbook.xml.rels"
        || name === "xl/sharedStrings.xml"
        || /^xl\/worksheets\/[^/]+\.xml$/.test(name);
      if (!selected) return false;
      if (file.originalSize > maxSingleXmlBytes) throw new Error("XLSX contains an oversized XML part");
      selectedBytes += file.originalSize;
      if (selectedBytes > maxSelectedBytes) throw new Error("XLSX selected XML parts are too large");
      return true;
    },
  });
  const xml = (name: string): string | null => {
    const data = archive[name];
    return data ? strFromU8(data) : null;
  };
  const workbook = xml("xl/workbook.xml");
  const relationships = xml("xl/_rels/workbook.xml.rels");
  if (!workbook || !relationships) throw new Error("XLSX is missing workbook metadata");

  const sharedStrings = [...(xml("xl/sharedStrings.xml") ?? "").matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)]
    .map((match) => textFragments(match[1]!));
  const targets = new Map<string, string>();
  for (const match of relationships.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?>(?:<\/(?:\w+:)?Relationship>)?/g)) {
    const attrs = attributes(match[1]!);
    const id = attrs.get("Id");
    const target = attrs.get("Target");
    const normalized = target ? normalizeWorksheetTarget(target) : null;
    if (id && normalized) targets.set(id, normalized);
  }

  const output: string[] = [];
  let outputChars = 0;
  let cellsSeen = 0;
  const push = (line: string): boolean => {
    output.push(line);
    outputChars += line.length + 1;
    return outputChars <= maxOutputChars * 2;
  };
  for (const match of workbook.matchAll(/<sheet\b([^>]*)\/?>(?:<\/sheet>)?/g)) {
    const attrs = attributes(match[1]!);
    const name = attrs.get("name") ?? "未命名工作表";
    const relationshipId = attrs.get("r:id");
    const worksheet = relationshipId ? targets.get(relationshipId) : undefined;
    if (!worksheet) continue;
    const sheetXml = xml(worksheet);
    if (!sheetXml) continue;
    if (!push(`--- 工作表：${name} ---`)) break;
    for (const rowMatch of sheetXml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const rowAttrs = attributes(rowMatch[1]!);
      const values: string[] = [];
      for (const cellMatch of rowMatch[2]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        cellsSeen += 1;
        if (cellsSeen > 250_000) throw new Error("XLSX contains too many populated cells");
        const cellAttrs = attributes(cellMatch[1]!);
        const reference = cellAttrs.get("r") ?? "?";
        values.push(`${reference}=${cellValue(cellMatch[2]!, cellAttrs.get("t"), sharedStrings)}`);
      }
      if (values.length > 0 && !push(`${rowAttrs.get("r") ?? "?"}: ${values.join("\t")}`)) break;
    }
    if (outputChars > maxOutputChars * 2) break;
  }
  return output.join("\n");
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  return -1;
}

export function assertSafeOfficeArchive(buffer: Buffer, maxExpandedBytes: number, maxEntries: number): void {
  const end = findEndOfCentralDirectory(buffer);
  if (end < 0) throw new Error("Office attachment has no valid ZIP central directory");
  const entries = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralOffset = buffer.readUInt32LE(end + 16);
  if (entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error("ZIP64 Office attachments are not supported");
  }
  if (entries > maxEntries) throw new Error(`Office attachment exceeds ${maxEntries} archive entries`);
  if (centralOffset + centralSize > buffer.length || centralOffset > end) throw new Error("Office attachment ZIP directory is malformed");
  let cursor = centralOffset;
  let expanded = 0;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Office attachment ZIP entry is malformed");
    const flags = buffer.readUInt16LE(cursor + 8);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    if ((flags & 0x1) !== 0) throw new Error("Encrypted Office archives are not supported");
    expanded += uncompressed;
    if (expanded > maxExpandedBytes) throw new Error(`Office attachment expands beyond ${maxExpandedBytes} bytes`);
    if (uncompressed > 10 * 1024 * 1024 && (compressed === 0 || uncompressed / compressed > 1_000)) {
      throw new Error("Office attachment has an unsafe compression ratio");
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  if (cursor !== centralOffset + centralSize) throw new Error("Office attachment ZIP directory size is inconsistent");
}

export class AttachmentExtractor {
  constructor(private readonly config: BridgeConfig) {}

  async extract(record: AttachmentRecord, verifiedBytes?: Buffer, fullDocument = false): Promise<ExtractedAttachment> {
    const filePath = await assertExistingPathInside(path.join(this.config.stateDir, "attachments"), record.safePath);
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Attachment path is not a regular file");
    if (record.kind === "image") return { attachment: record, imagePath: filePath };
    const buffer = verifiedBytes ?? await readFile(filePath);
    let text: string;
    switch (record.kind) {
      case "text":
      case "csv":
        text = decodeText(buffer);
        break;
      case "pdf":
        text = await extractPdf(buffer);
        break;
      case "docx":
        assertSafeOfficeArchive(buffer, this.config.limits.maxArchiveExpandedBytes, this.config.limits.maxArchiveEntries);
        text = await extractDocx(buffer);
        break;
      case "xlsx":
        assertSafeOfficeArchive(buffer, this.config.limits.maxArchiveExpandedBytes, this.config.limits.maxArchiveEntries);
        text = extractXlsx(buffer, this.config.limits.maxArchiveExpandedBytes, this.config.limits.extractedTextChars);
        break;
      default:
        throw new Error(`Unsupported attachment type: ${path.extname(record.originalName) || record.mimeType}`);
    }
    return { attachment: record, text: fullDocument && (record.kind === "pdf" || record.kind === "docx")
      ? text : truncate(text, this.config.limits.extractedTextChars) };
  }
}
