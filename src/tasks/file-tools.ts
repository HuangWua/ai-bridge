import { z } from "zod";
import { assertSafeImage } from "../attachments/classify.js";
import { selectTables, type ComputeRequest, type ComputeResult } from "../compute/index.js";
import { runFileTool } from "../compute/native.js";
import { ComputeError, resultOf, validateTables } from "../compute/result.js";
import { draftName } from "./workflow.js";

const index = z.int().min(0).max(19);
const column = z.string().min(1).max(128).regex(/^[^\x00-\x1f]+$/u);
const columns = z.array(column).max(16).refine(items => new Set(items).size === items.length).default([]);
// The writer may interpret a title or series name starting with '=' as a reference.
const chartText = column.max(48).regex(/^(?!\s*=)/u);
const chart = z.strictObject({
  type: z.enum(["column", "line"]), title: chartText, sheet: column.max(31), label: column, value: chartText, decimals: z.int().min(0).max(8).optional(),
});
const page = z.int().min(1).max(10000).default(1);
const pixel = z.int().min(0).max(24000);
const png = draftName.endsWith(".png");
export const fileRequest = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("aggregate"),
    sources: z.array(z.strictObject({ file: index, sheet: z.int().min(0).max(127).default(0) })).min(1).max(20),
    uniqueBy: columns, groupBy: columns, sum: columns, details: z.boolean().default(true) }),
  z.strictObject({ tool: z.literal("render"), chart: chart.optional(),
    workbook: z.union([draftName.endsWith(".xlsx"), z.literal(false)]).optional(), png: png.optional() }),
  z.strictObject({ tool: z.literal("image"), source: index, page, filename: png,
    crop: z.tuple([pixel, pixel, pixel.min(1), pixel.min(1)]).optional(),
    rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
    maxSide: z.int().min(1).max(4096).default(4096) }),
  z.strictObject({ tool: z.literal("pdf"), filename: draftName.endsWith(".pdf"),
    pages: z.array(z.strictObject({ source: index, page })).min(1).max(12) }),
]);

export type FileRequest = z.infer<typeof fileRequest>;
export type MediaInput = { kind: "image" | "pdf"; data: Buffer };
export type RenderRequest = Extract<FileRequest, { tool: "render" }>;

export function parseFileRequest(json: string): FileRequest {
  try { return fileRequest.parse(JSON.parse(json)); }
  catch { throw new ComputeError("文件工具参数无效，请核对工具名、序号、文件名和必填字段，不能提供路径或程序"); }
}

export async function aggregateFiles(request: Extract<FileRequest, { tool: "aggregate" }>, files: ComputeRequest["files"], signal: AbortSignal) {
  const { sources, groupBy, sum, uniqueBy, details } = request;
  const { tables, summary } = await selectTables(files, sources, signal);
  const output = await runFileTool({ op: "aggregate", tables, groupBy, sum, uniqueBy, details }, signal);
  const result = resultOf(output.toString("utf8"));
  return { ...result, summary: summary + result.summary };
}

export async function chartFiles(tables: ComputeResult["tables"], spec: z.infer<typeof chart>,
  workbook: boolean, picture: boolean, signal: AbortSignal) {
  validateTables(tables);
  const rows = tables.find(t => t.name === spec.sheet)?.rows;
  if (!rows || rows.length < 2 || rows.length > 121 || rows[0]!.length > 16373) {
    throw new ComputeError("图表须选择存在的结果表和 1 至 120 条数据，请先汇总");
  }
  const [headers, ...body] = rows;
  const label = headers!.indexOf(spec.label), value = headers!.indexOf(spec.value);
  if (label < 0 || value < 0 || label === value || new Set(headers).size !== headers!.length) {
    throw new ComputeError("图表标签列和数值列须不同且表头唯一");
  }
  const points = body.map(row => {
    const key = row[label], n = row[value];
    if (key == null || !String(key).trim() || /[\r\n\t]/u.test(String(key)) || typeof n !== "number") {
      throw new ComputeError("图表每行须有标签和数值，数字文本请先转换");
    }
    return [String(key), n];
  });
  const data = workbook ? await runFileTool({ op: "workbook", tables, chart: spec }, signal) : undefined;
  const plot = picture ? await runFileTool({ op: "plot", chart: spec, points }, signal) : undefined;
  if (plot) assertSafeImage(plot, 1280 * 720);
  return { data, plot };
}

export async function processMedia(request: Extract<FileRequest, { tool: "image" | "pdf" }>, media: MediaInput[], signal: AbortSignal) {
  const blobs = new Map<number, Buffer>();
  const pages = (request.tool === "pdf" ? request.pages : [request]).map(({ source, page }) => {
    const item = media[source];
    if (!item) throw new ComputeError("图片或 PDF 序号无效，只能选用本次列出的媒体");
    blobs.set(source, item.data);
    return { kind: item.kind, source: [...blobs.keys()].indexOf(source), page };
  });
  const job = request.tool === "image"
    ? { op: "image" as const, pages, crop: request.crop, rotate: request.rotate, maxSide: request.maxSide }
    : { op: "pdf" as const, pages };
  const data = await runFileTool(job, signal, [...blobs.values()]);
  return { filename: request.filename, data, mime: request.tool === "image" ? "image/png" : "application/pdf" };
}
