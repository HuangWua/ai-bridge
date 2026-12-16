import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { assertSafeImage, classifyFile, readImageDimensions } from "../../src/attachments/classify.js";
import {
  attachmentHostCategory,
  AttachmentDownloadError,
  isTrustedAttachmentHostname,
  normalizeWeComAesKey,
  resolveAttachmentDownloadTarget,
  SecureWeComDownloader,
} from "../../src/attachments/download.js";
import { assertSafeOfficeArchive, AttachmentExtractor, decodeText } from "../../src/attachments/extract.js";
import type { AttachmentRecord } from "../../src/domain/types.js";
import { testConfig } from "../helpers.js";

function png(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer.writeUInt32BE(0, 33);
  buffer.write("IEND", 37, "ascii");
  return buffer;
}

function simplePdf(text: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${text.length + 33} >>\nstream\nBT /F1 12 Tf 72 720 Td (${text}) Tj ET\nendstream`,
  ];
  let document = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(document, "ascii"));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(document, "ascii");
  document += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\n`;
  document += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(document, "ascii");
}

test("bounded image parser validates complete PNG, JPEG, WebP and GIF structures", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x00, 0x10, 0x00, 0x20, 0xff, 0xd9]);
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "ascii");
  webp.writeUInt32LE(22, 4);
  webp.write("WEBPVP8X", 8, "ascii");
  webp.writeUInt32LE(10, 16);
  webp[24] = 31;
  webp[27] = 15;
  const gif = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([32, 0, 16, 0, 0, 0, 0, 0x3b])]);

  assert.deepEqual(readImageDimensions(png(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(readImageDimensions(jpeg), { width: 32, height: 16 });
  assert.deepEqual(readImageDimensions(webp), { width: 32, height: 16 });
  assert.deepEqual(readImageDimensions(gif), { width: 32, height: 16 });
  assert.throws(() => readImageDimensions(Buffer.from("not-an-image")), /could not be determined/);
  assert.throws(() => assertSafeImage(png(10_000, 10_000), 25_000_000), /exceeds/);
  assert.throws(() => assertSafeImage(png(640, 480).subarray(0, 30), 25_000_000), /IEND|truncated/u);
  assert.throws(() => assertSafeImage(jpeg.subarray(0, -2), 25_000_000), /truncated/u);
});

test("text detection and extraction preserve UTF BOM encodings", async () => {
  const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("中文 UTF-8", "utf8")]);
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("中文 UTF-16", "utf16le")]);
  const utf16beBody = Buffer.from("中文 BE", "utf16le");
  for (let offset = 0; offset < utf16beBody.length; offset += 2) {
    const first = utf16beBody[offset]!;
    utf16beBody[offset] = utf16beBody[offset + 1]!;
    utf16beBody[offset + 1] = first;
  }
  const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16beBody]);
  assert.equal(decodeText(utf8), "中文 UTF-8");
  assert.equal(decodeText(utf16le), "中文 UTF-16");
  assert.equal(decodeText(utf16be), "中文 BE");
  assert.equal((await classifyFile(utf16le, "notes.txt")).kind, "text");
});

test("attachment downloader rejects loopback targets before connecting", async () => {
  const config = testConfig(process.cwd(), path.join(os.tmpdir(), "unused-bridge-state"));
  const downloader = new SecureWeComDownloader(config);
  const aesKey = Buffer.alloc(32, 1).toString("base64");
  await assert.rejects(downloader.download("https://127.0.0.1/attachment", aesKey), /private or reserved/);
  await assert.rejects(downloader.download("https://[::192.168.1.1]/attachment", aesKey), /private or reserved/);
});

test("attachment target validation permits only trusted WeCom hosts on proxy synthetic DNS", async () => {
  const trusted = ["wework.qpic.cn", "wwcdn.weixin.qq.com"];
  const cosHost = "ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com";
  const syntheticResolver = async () => [{ address: "198.18.0.135", family: 4 }];
  assert.equal(isTrustedAttachmentHostname("wework.qpic.cn", trusted), true);
  assert.equal(isTrustedAttachmentHostname("media.wework.qpic.cn", trusted), true);
  assert.equal(isTrustedAttachmentHostname(cosHost, trusted), true);
  assert.equal(attachmentHostCategory(`https://${cosHost}/attachment`, trusted), "wecom-aibot-cos");
  assert.equal(isTrustedAttachmentHostname(`evil.${cosHost}`, trusted), false);
  assert.equal(isTrustedAttachmentHostname("other-bucket.cos.ap-guangzhou.myqcloud.com", trusted), false);
  assert.equal(isTrustedAttachmentHostname("wework.qpic.cn.example.com", trusted), false);

  const target = await resolveAttachmentDownloadTarget("https://wework.qpic.cn/attachment", trusted, syntheticResolver);
  assert.equal(target.address, "198.18.0.135");
  const cosTarget = await resolveAttachmentDownloadTarget(`https://${cosHost}/attachment`, trusted, syntheticResolver);
  assert.equal(cosTarget.address, "198.18.0.135");
  await assert.rejects(
    resolveAttachmentDownloadTarget("https://example.com/attachment", trusted, syntheticResolver),
    /trusted WeCom host/,
  );
  await assert.rejects(
    resolveAttachmentDownloadTarget("https://wework.qpic.cn/attachment", trusted, async () => [{ address: "10.0.0.8", family: 4 }]),
    /private or reserved/,
  );
  await assert.rejects(
    resolveAttachmentDownloadTarget("https://wework.qpic.cn/attachment", trusted, async () => [{ address: "1.1.1.1", family: 6 }]),
    (error: unknown) => error instanceof AttachmentDownloadError && error.code === "SECURITY",
  );
});

test("attachment AES keys accept hex, standard Base64 and URL-safe Base64", () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const base64 = key.toString("base64");
  const base64Url = base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  assert.equal(normalizeWeComAesKey(key.toString("hex")), base64);
  assert.equal(normalizeWeComAesKey(base64), base64);
  assert.equal(normalizeWeComAesKey(base64Url), base64);
  assert.throws(() => normalizeWeComAesKey("not-a-key"), /32 bytes|encoding/u);
});

test("attachment downloader retries only transient failures and re-resolves each attempt", async () => {
  const config = testConfig(process.cwd(), path.join(os.tmpdir(), "unused-bridge-state"));
  let resolutions = 0;
  let requests = 0;
  const downloader = new SecureWeComDownloader(config, {
    resolver: async () => {
      resolutions += 1;
      return [{ address: "1.1.1.1", family: 4 }];
    },
    requestPinned: async () => {
      requests += 1;
      if (requests < 3) return { status: 503, headers: {}, buffer: Buffer.alloc(0) };
      return { status: 200, headers: { "content-type": "text/plain" }, buffer: Buffer.from("plain") };
    },
    decrypt: (buffer) => buffer,
    sleep: async () => undefined,
    random: () => 0.5,
  });
  const result = await downloader.download(
    "https://wework.qpic.cn/attachment?token=secret",
    Buffer.alloc(32, 7).toString("base64"),
    { urlExpiresAt: new Date(Date.now() + 60_000).toISOString() },
  );
  assert.equal(result.buffer.toString(), "plain");
  assert.equal(requests, 3);
  assert.equal(resolutions, 3);
});

test("attachment downloader does not retry expired, rejected, or security failures", async () => {
  const config = testConfig(process.cwd(), path.join(os.tmpdir(), "unused-bridge-state"));
  const aesKey = Buffer.alloc(32, 2).toString("base64");
  let requests = 0;
  const downloader = new SecureWeComDownloader(config, {
    resolver: async () => [{ address: "1.1.1.1", family: 4 }],
    requestPinned: async () => {
      requests += 1;
      return { status: 404, headers: {}, buffer: Buffer.alloc(0) };
    },
    decrypt: (buffer) => buffer,
    sleep: async () => undefined,
  });
  await assert.rejects(
    downloader.download("https://wework.qpic.cn/missing", aesKey),
    (error: unknown) => error instanceof AttachmentDownloadError && error.code === "HTTP_REJECTED",
  );
  assert.equal(requests, 1);
  await assert.rejects(
    downloader.download("https://wework.qpic.cn/expired", aesKey, { urlExpiresAt: new Date(Date.now() - 1).toISOString() }),
    (error: unknown) => error instanceof AttachmentDownloadError && error.code === "EXPIRED",
  );
  assert.equal(requests, 1);
  await assert.rejects(
    downloader.download("https://example.com/untrusted", aesKey),
    (error: unknown) => error instanceof AttachmentDownloadError && error.code === "SECURITY",
  );
  assert.equal(requests, 1);
});

test("attachment downloader revalidates redirect hosts before following them", async () => {
  const config = testConfig(process.cwd(), path.join(os.tmpdir(), "unused-bridge-state"));
  let requests = 0;
  let resolutions = 0;
  const downloader = new SecureWeComDownloader(config, {
    resolver: async () => {
      resolutions += 1;
      return [{ address: "1.1.1.1", family: 4 }];
    },
    requestPinned: async () => {
      requests += 1;
      return { status: 302, headers: { location: "https://example.com/stolen" }, buffer: Buffer.alloc(0) };
    },
  });
  await assert.rejects(
    downloader.download("https://wework.qpic.cn/attachment", Buffer.alloc(32, 3).toString("base64")),
    (error: unknown) => error instanceof AttachmentDownloadError && error.code === "SECURITY",
  );
  assert.equal(requests, 1);
  assert.equal(resolutions, 1);
});

test("XLSX extraction reads only workbook data and resolves shared strings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-xlsx-"));
  const state = path.join(directory, "state");
  const attachmentDirectory = path.join(state, "attachments", "session");
  await mkdir(attachmentDirectory, { recursive: true });
  const workbook = `<?xml version="1.0"?><workbook xmlns:r="relationships"><sheets><sheet name="测试 &amp; 数据" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`;
  const shared = `<?xml version="1.0"?><sst><si><t>名称</t></si><si><r><t>企业</t></r><r><t>微信</t></r></si></sst>`;
  const sheet = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>数量</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>`;
  const archive = Buffer.from(zipSync({
    "xl/workbook.xml": strToU8(workbook),
    "xl/_rels/workbook.xml.rels": strToU8(rels),
    "xl/sharedStrings.xml": strToU8(shared),
    "xl/worksheets/sheet1.xml": strToU8(sheet),
    "docProps/ignored.xml": strToU8("ignored"),
  }));
  const filePath = path.join(attachmentDirectory, "fixture.xlsx");
  await writeFile(filePath, archive);
  const config = testConfig(directory, state);
  const record: AttachmentRecord = {
    id: "A-TEST", senderId: "user-1", sessionId: "session", taskId: null, originalName: "fixture.xlsx",
    safePath: filePath, sha256: "test", sizeBytes: archive.byteLength,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "xlsx", status: "PENDING",
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  try {
    const extracted = await new AttachmentExtractor(config).extract(record);
    assert.match(extracted.text ?? "", /工作表：测试 & 数据/);
    assert.match(extracted.text ?? "", /A1=名称/);
    assert.match(extracted.text ?? "", /A2=企业微信/);
    assert.match(extracted.text ?? "", /B2==1\+1 => 2/);
    assert.throws(() => assertSafeOfficeArchive(archive, 20_000_000, 2), /archive entries/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PDF and DOCX extractors return bounded readable text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-documents-"));
  const state = path.join(directory, "state");
  const attachmentDirectory = path.join(state, "attachments", "session");
  await mkdir(attachmentDirectory, { recursive: true });
  const docx = Buffer.from(zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>企业微信文档测试</w:t></w:r></w:p></w:body></w:document>`),
  }));
  const pdf = simplePdf("PDF extraction test");
  const docxPath = path.join(attachmentDirectory, "fixture.docx");
  const pdfPath = path.join(attachmentDirectory, "fixture.pdf");
  await Promise.all([writeFile(docxPath, docx), writeFile(pdfPath, pdf)]);
  const config = testConfig(directory, state);
  const record = (id: string, safePath: string, kind: "docx" | "pdf", mimeType: string): AttachmentRecord => ({
    id, senderId: "user-1", sessionId: "session", taskId: null, originalName: path.basename(safePath), safePath,
    sha256: "test", sizeBytes: kind === "docx" ? docx.byteLength : pdf.byteLength, mimeType, kind, status: "PENDING",
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const extractor = new AttachmentExtractor(config);
  try {
    const docxResult = await extractor.extract(record("A-DOCX", docxPath, "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"));
    const pdfResult = await extractor.extract(record("A-PDF", pdfPath, "pdf", "application/pdf"));
    assert.match(docxResult.text ?? "", /企业微信文档测试/);
    assert.match(pdfResult.text ?? "", /PDF extraction test/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
