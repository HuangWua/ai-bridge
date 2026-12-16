import path from "node:path";
import { z } from "zod";
import { checkedWorkbook, checkedPdf } from "../compute/index.js";
import { memberDraftSchema } from "./workflow.js";

const xmlText = z.string().refine(s => !/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(s));

function paragraphs(content: string) {
  const lines = xmlText.parse(content).split(/\r\n?|\n/u).filter(line => line.trim());
  // A short input of almost all line breaks can otherwise expand to thousands of pages.
  if (lines.length > 4096) throw new Error("Too many report paragraphs");
  return lines.map(line => {
    const heading = /^(#{1,2})\s+(?=\S)/u.exec(line);
    const level = heading?.[1]?.length ?? 0;
    return { text: line.slice(heading?.[0].length ?? 0), level, size: [11, 20, 14][level]!,
      color: ["24384A", "153F5D", "006C70"][level]! };
  });
}

async function word(content: string, chart?: Buffer) {
  const { Document, Paragraph, TextRun, Packer, HeadingLevel, ImageRun } = await import("docx");
  const children = paragraphs(content).map(({ text, level, size, color }) => new Paragraph({
    ...(level ? { heading: level === 1 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2, keepNext: true } : {}),
    spacing: { before: level ? 180 : 0, after: 120, line: 340 },
    children: [new TextRun({ text, bold: !!level, size: size * 2, color, font: "PingFang SC" })],
  }));
  if (chart) children.push(new Paragraph({ children: [new ImageRun({
    type: "png", data: chart, transformation: { width: 560, height: 315 },
  })] }));
  return Packer.toBuffer(new Document({ sections: [{ children }] }));
}

export async function renderMemberDraft(draft: z.infer<typeof memberDraftSchema>, chart?: Buffer, signal = new AbortController().signal) {
  const { filename, content } = memberDraftSchema.parse(draft);
  const extension = path.extname(filename);
  switch (extension) {
    case ".xlsx": return { filename, data: await checkedWorkbook([{ name: "分析结果", rows: JSON.parse(content) }], signal), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
    case ".docx": return { filename, data: await word(content, chart), mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
    case ".pptx": return { filename, data: await (await import("../compute/slides.js")).renderSlides(content, chart),
      mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
    case ".pdf": return { filename, ...await checkedPdf({ paragraphs: paragraphs(content), ...(chart ? { chart } : {}) }, signal),
      mime: "application/pdf" };
    case ".csv":
      // A CSV reader may infer formulas. Allow signed numbers, but require
      // literal spreadsheet text such as "=2+3" to use typed XLSX cells.
      if (/(?:^|[,;\r\n\t])[^\S\r\n\t]*(?:"[^\S\r\n\t]*)?(?:[=@]|[+-](?!\d+(?:\.\d+)?"? *(?:[,;\r\n\t]|$)))/u.test(content)) {
        throw new Error("Use XLSX for formula-like text");
      }
  }
  const mime = ({ ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv" })[extension] ?? "text/plain";
  return { filename, data: content, mime };
}
