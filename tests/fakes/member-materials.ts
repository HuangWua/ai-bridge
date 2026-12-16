import { crc32, deflateSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import type { BridgeConfig } from "../../src/config/schema.js";
import type { InboundChannelEvent, PreparedArtifactFile } from "../../src/channels/types.js";
import type { FakeChannelAdapter } from "./channel.js";

export function sampleSheet(order: string) {
  return zipSync({
    "[Content_Types].xml": strToU8('<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'),
    "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="订单" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>订单号</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>' + order + '</t></is></c></row></sheetData></worksheet>'),
  });
}

// Two solid colour panels. The expected colours never appear in the prompt or filename.
export function samplePng() {
  function chunk(name: string, bytes: Buffer) {
    const out = Buffer.alloc(bytes.length + 12);
    out.writeUInt32BE(bytes.length);
    out.write(name, 4);
    bytes.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(240);
  header.writeUInt32BE(120, 4);
  header.set([8, 2], 8);
  const line = Buffer.concat([Buffer.of(0), Buffer.alloc(360, Buffer.of(255, 0, 0)), Buffer.alloc(360, Buffer.of(0, 0, 255))]);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(120).fill(line)))), chunk("IEND", Buffer.alloc(0))]);
}

export function withMedia(channel: FakeChannelAdapter, event: Extract<InboundChannelEvent, { kind: "message" }>,
  name: string, bytes: Uint8Array) {
  const media = { handle: "media-" + event.providerMessageId, expiresAt: event.reply!.expiresAt,
    mediaKind: name.endsWith(".png") ? "image" as const : "file" as const };
  channel.addMedia(media.handle, event.identity, bytes);
  return { ...event, parts: [...event.parts, { kind: "media" as const, media, origin: "body" as const, name, ordinal: 1 }] };
}

export function answerCommand(channel: FakeChannelAdapter, sender: string) {
  for (const d of [...channel.deliveries].reverse()) {
    if (d.kind !== "reply-text" || d.target.identity.senderIdentityId !== sender) continue;
    const command = d.markdown.match(/\/answer A-[A-Z0-9-]+ \d{6}/u)?.[0];
    if (command) return command;
  }
  return null;
}

// Reopen the exact bytes received by the simulated chat using Bridge's normal
// attachment readers. Never grant the reader access to the task output tree.
export async function readDelivery(config: BridgeConfig, file: PreparedArtifactFile) {
  const bytes = await file.readValidated();
  const kind = path.extname(file.safeFilename).slice(1);
  if (kind !== "xlsx" && kind !== "docx" && kind !== "pdf") return Buffer.from(bytes).toString("utf8");
  const dir = path.join(config.stateDir, "attachments");
  await mkdir(dir, { recursive: true });
  const safePath = path.join(dir, "roundtrip-" + file.artifactId);
  await writeFile(safePath, bytes, { flag: "wx", mode: 0o600 });
  const result = await new AttachmentExtractor(config).extract({
    id: file.artifactId, senderId: "receiver", sessionId: "reader", taskId: null, safePath, kind,
    originalName: file.safeFilename, status: "AVAILABLE", sha256: file.sha256, sizeBytes: bytes.length,
    mimeType: "", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  return result.text ?? "";
}
