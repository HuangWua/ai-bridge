import path from "node:path";
import { fileTypeFromBuffer } from "file-type";
import type { AttachmentKind } from "../domain/types.js";

export interface ClassifiedFile {
  kind: AttachmentKind;
  mimeType: string;
  extension: string;
}

const TEXT_EXTENSIONS = new Set([".tsv", ".txt", ".md", ".markdown", ".log", ".json", ".xml", ".yaml", ".yml", ".sql", ".java", ".ts", ".js", ".py"]);

function looksLikeText(buffer: Buffer): boolean {
  if (buffer.length === 0) return true;
  if (
    buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    || buffer.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))
    || buffer.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))
  ) return true;
  const sample = buffer.subarray(0, Math.min(buffer.length, 4_096));
  let controls = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) controls += 1;
  }
  return controls / sample.length < 0.02;
}

export async function classifyFile(buffer: Buffer, originalName: string, hintedMime?: string): Promise<ClassifiedFile> {
  const namedExtension = path.extname(originalName).toLowerCase();
  if ((TEXT_EXTENSIONS.has(namedExtension) || namedExtension === ".csv") && looksLikeText(buffer)) {
    return {
      kind: namedExtension === ".csv" ? "csv" : "text",
      mimeType: namedExtension === ".csv" ? "text/csv" : "text/plain",
      extension: namedExtension,
    };
  }
  const detected = await fileTypeFromBuffer(buffer);
  const extension = detected?.ext ? `.${detected.ext}` : namedExtension;
  const mimeType = detected?.mime ?? hintedMime ?? (TEXT_EXTENSIONS.has(extension) ? "text/plain" : "application/octet-stream");
  let kind: AttachmentKind = "unsupported";
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) kind = "image";
  else if (mimeType === "application/pdf" || extension === ".pdf") kind = "pdf";
  else if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || extension === ".docx") kind = "docx";
  else if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || extension === ".xlsx") kind = "xlsx";
  else if (mimeType === "text/csv" || extension === ".csv") kind = "csv";
  else if (mimeType.startsWith("text/") || TEXT_EXTENSIONS.has(extension)) kind = "text";
  return { kind, mimeType, extension };
}

export interface ImageDimensions {
  width: number;
  height: number;
}

function pngDimensions(buffer: Buffer): ImageDimensions | null {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature) || buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset < buffer.length) {
    while (offset < buffer.length && buffer[offset] !== 0xff) offset += 1;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
    if (startOfFrame.has(marker)) {
      if (segmentLength < 7) return null;
      return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
    }
    offset += segmentLength;
  }
  return null;
}

function readUInt24LE(buffer: Buffer, offset: number): number {
  return buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16);
}

function webpDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 20 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WEBP") return null;
  const declaredEnd = Math.min(buffer.length, buffer.readUInt32LE(4) + 8);
  let offset = 12;
  while (offset + 8 <= declaredEnd) {
    const type = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const payload = offset + 8;
    if (size > declaredEnd - payload) return null;
    if (type === "VP8X" && size >= 10) {
      return { width: readUInt24LE(buffer, payload + 4) + 1, height: readUInt24LE(buffer, payload + 7) + 1 };
    }
    if (type === "VP8 " && size >= 10 && buffer[payload + 3] === 0x9d && buffer[payload + 4] === 0x01 && buffer[payload + 5] === 0x2a) {
      return { width: buffer.readUInt16LE(payload + 6) & 0x3fff, height: buffer.readUInt16LE(payload + 8) & 0x3fff };
    }
    if (type === "VP8L" && size >= 5 && buffer[payload] === 0x2f) {
      const b1 = buffer[payload + 1]!;
      const b2 = buffer[payload + 2]!;
      const b3 = buffer[payload + 3]!;
      const b4 = buffer[payload + 4]!;
      return {
        width: 1 + b1 + ((b2 & 0x3f) << 8),
        height: 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10),
      };
    }
    offset = payload + size + (size & 1);
  }
  return null;
}

function gifDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 10) return null;
  const signature = buffer.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

function assertPngStructure(buffer: Buffer): void {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) return;
  let offset = 8;
  let chunks = 0;
  let ended = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > buffer.length) throw new Error("PNG image is truncated");
    if (chunks === 0 && (type !== "IHDR" || length !== 13)) throw new Error("PNG image has an invalid IHDR chunk");
    chunks += 1;
    offset = end;
    if (type === "IEND") {
      if (length !== 0 || offset !== buffer.length) throw new Error("PNG image has an invalid IEND chunk");
      ended = true;
      break;
    }
  }
  if (!ended) throw new Error("PNG image has no complete IEND chunk");
}

function assertJpegStructure(buffer: Buffer): void {
  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return;
  let end = buffer.length - 1;
  while (end >= 0 && [0x00, 0x09, 0x0a, 0x0d, 0x20].includes(buffer[end]!)) end -= 1;
  if (end < 1 || buffer[end - 1] !== 0xff || buffer[end] !== 0xd9) throw new Error("JPEG image is truncated");
}

function assertWebpStructure(buffer: Buffer): void {
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WEBP") return;
  if (buffer.readUInt32LE(4) + 8 !== buffer.length) throw new Error("WebP image has an inconsistent RIFF length");
  let offset = 12;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new Error("WebP image is truncated");
    const size = buffer.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    if (end > buffer.length) throw new Error("WebP image contains a truncated chunk");
    offset = end;
  }
}

function assertGifStructure(buffer: Buffer): void {
  const signature = buffer.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return;
  if (buffer.length < 14 || buffer[buffer.length - 1] !== 0x3b) throw new Error("GIF image is truncated");
}

export function readImageDimensions(buffer: Buffer): ImageDimensions {
  const dimensions = pngDimensions(buffer) ?? jpegDimensions(buffer) ?? webpDimensions(buffer) ?? gifDimensions(buffer);
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    throw new Error("Image dimensions could not be determined");
  }
  return dimensions;
}

export function assertSafeImage(buffer: Buffer, maxPixels: number): void {
  assertPngStructure(buffer);
  assertJpegStructure(buffer);
  assertWebpStructure(buffer);
  assertGifStructure(buffer);
  const dimensions = readImageDimensions(buffer);
  if (dimensions.width > Math.floor(maxPixels / dimensions.height)) throw new Error(`Image exceeds ${maxPixels} pixels`);
}
