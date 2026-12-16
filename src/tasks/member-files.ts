import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { assertSafeImage, readImageDimensions } from "../attachments/classify.js";
import { assertSafeOfficeArchive } from "../attachments/extract.js";
import { checkedWorkbook, verifyWorkbook, type ComputeResult } from "../compute/index.js";
import { officePdf, runFileTool } from "../compute/native.js";
import { pdfPages } from "../compute/pdf.js";
import { ComputeError } from "../compute/result.js";
import { chartFiles, type RenderRequest } from "./file-tools.js";
import { renderMemberDraft } from "./member-report.js";
import { draftName, TaskPreflightError } from "./workflow.js";

type Draft = { filename: string; content: string };
type Tables = ComputeResult["tables"];
export interface MemberFile { filename: string; data: Buffer | string; mime: string; pages?: number }
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const outputName = draftName.regex(/\.(?:md|txt|sql|json|csv|xlsx|docx|pdf|pptx|png)$/u);

export function checkFilenames(files: { filename: string }[]) {
  const names = files.map(f => outputName.parse(f.filename).normalize("NFC").toLowerCase());
  if (names.length > 8 || new Set(names).size !== names.length) {
    throw new TaskPreflightError("DUPLICATE_RESULT", "文件重名或文件过多，请减少本次导出项。");
  }
}

export async function renderFiles(drafts: Draft[], tables: Tables, signal: AbortSignal,
  request: RenderRequest = { tool: "render" }): Promise<MemberFile[]> {
  const book = request.workbook ?? (tables.length ? "计算结果.xlsx" : false);
  const { png, chart } = request;
  const embed = drafts.some(d => /\.(docx|pdf|pptx)$/u.test(d.filename));
  if (book && !tables.length || png && !chart || chart && !book && !png && !embed) {
    throw new ComputeError("请先生成计算表，再选择图表及对应的工作簿、PNG 或报告");
  }
  checkFilenames([...drafts, ...[book, png].flatMap(filename => filename ? [{ filename }] : [])]);
  const graphic = chart ? await chartFiles(tables, chart, !!book, !!png || embed, signal) : undefined;
  const files: MemberFile[] = [];
  if (book) {
    const data = graphic?.data ?? await checkedWorkbook(tables, signal);
    if (graphic?.data) await verifyWorkbook(data, tables, signal);
    if (chart && !unzipSync(data, { filter: item => item.name === "xl/charts/chart1.xml" })["xl/charts/chart1.xml"]) {
      throw new ComputeError("工作簿图表回读失败");
    }
    files.push({ filename: book, data, mime: xlsx });
  }
  if (png && graphic?.plot) files.push({ filename: png, data: graphic.plot, mime: "image/png" });
  for (const draft of drafts) {
    signal.throwIfAborted();
    files.push(await renderMemberDraft(draft, graphic?.plot, signal));
  }
  return files;
}

// Read the actual documents, without returning any of their text to the model.
function checkOffice(data: Buffer, slides: boolean) {
  assertSafeOfficeArchive(data, 64 * 1024 * 1024, 4096);
  const parts = unzipSync(data, { filter: item => slides ? /^ppt\/slides\/slide\d+\.xml$/u.test(item.name)
    : item.name === "word/document.xml" });
  const pages = Object.values(parts);
  if (!pages.length) throw new ComputeError("文件缺少正文");
  for (const part of pages) {
    const parser = new SaxesParser({ xmlns: false });
    let content = false;
    parser.on("doctype", () => { throw new ComputeError("文件 XML 无效"); });
    parser.on("text", text => { if (text.trim()) content = true; });
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(part)).close();
    if (!content) throw new ComputeError("文件存在空白正文或幻灯片");
  }
  return slides ? pages.length + " 张幻灯片" : "已回读文档正文";
}

/** Visual checks are requested explicitly; a renderer outage never turns into
 * a fictitious visual pass or a reason to lose a valid basic document. */
export async function reviewFiles(files: MemberFile[], signal: AbortSignal, preview = false) {
  checkFilenames(files);
  const checks = [];
  const images: string[] = [];
  let imageBytes = 0;
  for (const { filename, data, pages } of files) {
    signal.throwIfAborted();
    const size = Buffer.byteLength(data);
    if (!size || size > 64 * 1024 * 1024) throw new ComputeError("文件为空或过大");
    let result = "已核对内容长度";
    if (typeof data === "string") {
      if (filename.endsWith(".json")) { JSON.parse(data); result = "JSON 已解析"; }
    } else if (filename.endsWith(".png")) {
      assertSafeImage(data, 24_000_000);
      const { width, height } = readImageDimensions(data);
      result = width + " × " + height;
    } else if (filename.endsWith(".xlsx")) {
      result = "已逐格回读";
    } else if (filename.endsWith(".pdf")) {
      result = (pages ?? await pdfPages(data)) + " 页 PDF";
    } else {
      result = checkOffice(data, filename.endsWith(".pptx"));
    }
    if (preview && Buffer.isBuffer(data) && !filename.endsWith(".xlsx")) {
      let visual = "未做视觉检查";
      if (images.length < 4 && imageBytes < 384 * 1024) {
        try {
          let url: string;
          let description: string;
          if (filename.endsWith(".png")) {
            const picture = data.length < 100 * 1024 ? data : await runFileTool({ op: "image",
              pages: [{ source: 0, kind: "image", page: 1 }], rotate: 0, maxSide: 384 }, signal, [data]);
            assertSafeImage(picture, 24_000_000);
            url = "data:image/png;base64," + picture.toString("base64");
            description = "成品缩略图";
          } else {
            const pdf = filename.endsWith(".pdf") ? data : await officePdf(data, filename.endsWith(".docx") ? "docx" : "pptx", signal);
            const output = await runFileTool({ op: "preview" }, signal, [pdf]);
            const split = output.indexOf(10);
            const pages = Number(output.toString("ascii", 0, split));
            if (split <= 0 || !Number.isSafeInteger(pages) || pages < 1) throw new ComputeError("预览页数无效");
            const picture = output.subarray(split + 1);
            assertSafeImage(picture, 1280 * 640);
            url = "data:image/jpeg;base64," + picture.toString("base64");
            description = pages === 1 ? "单页预览" : "共 " + pages + " 页，仅首尾页预览";
          }
          if (imageBytes + url.length <= 384 * 1024) {
            imageBytes += url.length;
            visual = "附图 " + images.push(url) + " 为" + description;
          }
        } catch { signal.throwIfAborted(); visual = "未取得视觉预览，仅核对结构"; }
      }
      result += "，" + visual;
    }
    checks.push({ filename, bytes: size, result });
  }
  signal.throwIfAborted();
  return { checks, images, imageBytes };
}
