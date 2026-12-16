import { ComputeError } from "./result.js";

interface Line { text: string; bullet: boolean; indent: boolean; first: boolean }
interface Page { title: string[]; lines: Line[] }

// Keep CJK glyphs and emoji clusters intact. Reserve spare room for font fallback.
const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "", used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = /^[a-zA-Z0-9 .,;:!?]$/u.test(segment) && !/[MWmw]/u.test(segment) ? 0.72 : 1;
    if (used + size > width) {
      lines.push(line);
      line = "";
      used = 0;
    }
    line += segment;
    used += size;
  }
  if (line) lines.push(line);
  return lines;
}

function paginate(content: string) {
  if (Buffer.byteLength(content) > 64 * 1024 || /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(content)) {
    throw new ComputeError("演示文稿内容超过 64 KiB 或含无效字符");
  }
  const pages: Page[] = [];
  function add(title: string[]) {
    if (pages.length >= 32) throw new ComputeError("演示文稿排版后超过 32 页");
    const page: Page = { title, lines: [] };
    pages.push(page);
    return page;
  }
  let page: Page | undefined;
  for (const raw of content.split(/\r\n?|\n|\u2028|\u2029/u)) {
    const text = raw.trim().replace(/\t/gu, "  ");
    if (!text) continue;
    if (/^#(?:\s|$)/u.test(text)) {
      const title = text.slice(1).trim();
      if (!title || [...title].length > 48) throw new ComputeError("演示文稿标题须为 1 至 48 字");
      page = add(wrap(title, 24));
      continue;
    }
    if (!page) throw new ComputeError("演示文稿须以 # 标题开始");
    const bullet = /^-\s+/u.test(text);
    const lines = wrap(text.replace(/^-\s+/u, ""), 32);
    // Avoid splitting a short paragraph when it fits on a fresh slide.
    if (lines.length <= 8 && page.lines.length + lines.length > 8) page = add(page.title);
    for (const [index, value] of lines.entries()) {
      if (page.lines.length === 8) page = add(page.title);
      page.lines.push({ text: value, bullet: bullet && index === 0, indent: bullet && index > 0, first: index === 0 });
    }
  }
  if (!pages.length) throw new ComputeError("演示文稿缺少标题");
  return pages;
}

/** Only a Bridge-generated chart can be embedded. No external media or paths. */
export async function renderSlides(content: string, chart?: Buffer): Promise<Buffer> {
  const pages = paginate(content);
  const count = pages.length + (chart ? 1 : 0);
  if (count > 32) throw new ComputeError("演示文稿含图表超过 32 页");
  const { default: Presentation } = await import("pptxgenjs");
  const deck = new Presentation();
  deck.layout = "LAYOUT_WIDE";
  deck.author = "企微助手";
  deck.theme = { headFontFace: "Microsoft YaHei", bodyFontFace: "Microsoft YaHei" };
  const style = { fontFace: "Microsoft YaHei", lang: "zh-CN", margin: 0, paraSpaceAfter: 0,
    paraSpaceBefore: 0, wrap: false, valign: "middle" as const };
  for (const [index, page] of pages.entries()) {
    const slide = deck.addSlide();
    const cover = !page.lines.length;
    const double = page.title.length > 1;
    slide.background = { color: cover ? "12384D" : "FFFFFF" };
    slide.addText((index + 1) + " / " + count, { ...style, x: 11.48, y: 0.48, w: 1.04, h: 0.35,
      align: "right", fontSize: 13, color: cover ? "83DED2" : "05746B" });
    const top = cover ? (double ? 2.87 : 3.22) : 0.35;
    const height = cover ? 0.78 : double ? 0.52 : 0.71;
    page.title.forEach((line, i) => slide.addText(line, { ...style, x: 0.8, y: top + i * height,
      w: cover ? 11.72 : 10.5, h: height, fontSize: cover ? 32 : double ? 25 : 28, bold: true,
      color: cover ? "FFFFFF" : "12384D" }));
    slide.addShape(deck.ShapeType.line, { x: 0.8, y: cover ? top - 0.33 : double ? 1.61 : 1.32,
      w: cover ? 1.24 : 11.72, h: 0, line: { color: cover ? "59CCBE" : "108276", width: cover ? 4 : 1.5 } });
    let y = double ? 1.94 : 1.72;
    for (const line of page.lines) {
      if (line.first && line !== page.lines[0]) y += page.lines.length <= 5 ? 0.22 : 0.09;
      const offset = line.indent ? 0.32 : 0;
      slide.addText(line.text, { ...style, x: 0.8 + offset, y, w: 11.72 - offset, h: 0.48,
        ...(line.bullet ? { bullet: { indent: 23 } } : {}), fontSize: 21, color: "223F50" });
      y += 0.52;
    }
  }
  if (chart) {
    const slide = deck.addSlide();
    slide.addImage({ data: "data:image/png;base64," + chart.toString("base64"), x: 0, y: 0, w: 13.33, h: 7.5 });
    slide.addText(count + " / " + count, { ...style, x: 11.48, y: 0.15, w: 1.04, h: 0.35,
      align: "right", fontSize: 13, color: "05746B" });
  }
  const bytes = await deck.write({ outputType: "nodebuffer", compression: true });
  if (!Buffer.isBuffer(bytes)) throw new ComputeError("演示文稿生成失败");
  return bytes;
}
