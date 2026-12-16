import { buffer } from "node:stream/consumers";
import { ComputeError } from "./result.js";

export interface PdfRequest {
  paragraphs: { text: string; level: number; size: number; color: string }[];
  chart?: Buffer;
}

export async function renderPdf({ paragraphs, chart }: PdfRequest) {
  const { default: PDFDocument } = await import("pdfkit");
  const doc = new PDFDocument({ size: "A4", margin: 56 });
  // Embed the used glyphs so recipients do not need this Mac's Chinese font.
  doc.font("/System/Library/Fonts/STHeiti Light.ttc", "STHeitiSC-Light");
  for (const { text, level, size, color } of paragraphs) {
    if (level && doc.y > doc.page.height - 125) doc.addPage();
    doc.fontSize(size).fillColor("#" + color).text(text, { lineGap: 4, paragraphGap: level ? 10 : 6 });
  }
  if (chart) {
    const width = doc.page.width - 112;
    if (doc.y + 16 + width * 9 / 16 > doc.page.height - 56) doc.addPage();
    doc.image(chart, 56, doc.y + 16, { width });
  }
  doc.end();
  const data = await buffer(doc);
  return { data, pages: await pdfPages(data) };
}

export async function pdfPages(data: Buffer) {
  const { PDFParse } = await import("pdf-parse");
  const pdf = new PDFParse({ data: new Uint8Array(data) });
  try {
    const pages = (await pdf.getInfo()).total;
    if (!pages) throw new ComputeError("PDF 缺少页面");
    return pages;
  } finally { await pdf.destroy(); }
}
