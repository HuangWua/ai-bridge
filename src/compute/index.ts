import { fork } from "node:child_process";
import type { PdfRequest } from "./pdf.js";
import { ComputeError } from "./result.js";

export interface ComputeRequest {
  program: string;
  files: Array<{ name: string; data: Buffer }>;
}

export interface ComputeResult {
  summary: string;
  tables: Array<{ name: string; rows: (string | number | null)[][] }>;
}

export interface ArchiveLimits {
  maxArchiveExpandedBytes: number;
  maxArchiveEntries: number;
}

export type TableSource = { file: number; sheet: number };
export type ComputeJob = ComputeRequest | { preview: ArchiveLimits; files: [ComputeRequest["files"][number]] }
  | { select: TableSource[]; files: ComputeRequest["files"] }
  | { render: ComputeResult["tables"]; files: [] }
  | { pdf: PdfRequest; files: [] }
  | { verify: ComputeResult["tables"]; files: [ComputeRequest["files"][number]] };
export type WorkerResult = ComputeResult & { workbook?: Buffer; pdf?: { data: Buffer; pages: number } };

export async function checkedPdf(pdf: PdfRequest, signal: AbortSignal) {
  const result = await execute({ pdf, files: [] }, signal);
  if (!result.pdf || !Buffer.isBuffer(result.pdf.data) || !result.pdf.pages) throw new ComputeError("PDF 未生成");
  return result.pdf;
}

/** Keep large cell/style objects, ZIP creation and XML readback out of the
 * long-lived message loop. The one-shot worker returns only verified bytes. */
export async function checkedWorkbook(render: ComputeResult["tables"], signal: AbortSignal) {
  signal.throwIfAborted();
  const { workbook } = await execute({ render, files: [] }, signal);
  if (!Buffer.isBuffer(workbook)) throw new ComputeError("工作簿未生成");
  return workbook;
}

export async function verifyWorkbook(data: Buffer, verify: ComputeResult["tables"], signal: AbortSignal) {
  signal.throwIfAborted();
  await execute({ verify, files: [{ name: "result.xlsx", data }] }, signal);
}

export function selectTables(files: ComputeRequest["files"], select: TableSource[], signal: AbortSignal) {
  signal.throwIfAborted();
  return execute({ files, select }, signal);
}

export const COMPUTE_INSTRUCTIONS = "计算使用同步 JavaScript 函数体，直接 return {summary:'结论',tables:[{name:'工作表名',rows:[['列名'],['值']]}]}，可省略 tables。"
  + "仅有标准 JS 和 files 数组，无命令、文件路径、网络或库。每个文件为 {name,sheets:[{name,rows,cachedFormulas}]}，rows 含首行，按零开始索引。"
  + "CSV/TSV 为字符串，纯文本每行一格。XLSX 取原始值（日期可能是序号，长数字保留为字符串），行可能不等宽，cachedFormulas 是已有公式缓存的单元格地址，须说明未重算。"
  + "摘要最多 8000 字，结果最多 8 张表、合计 25 万格及 4 MiB。表头是非空文本，输出每行等宽，单元格只用字符串、有限数字或 null，单号和高精度数用字符串，不输出公式。";

/** Only this fixed entry point runs in Node. The supplied program stays inside QuickJS/WASM. */
export async function computeFiles({ program, files, signal }: ComputeRequest & { signal: AbortSignal }): Promise<ComputeResult> {
  signal.throwIfAborted();
  if (!program.trim() || Buffer.byteLength(program) > 64 * 1024) throw new ComputeError("计算程序为空或超过 64 KiB");
  return execute({ program, files }, signal);
}

/** Decode the entire attachment in a bounded child. Only the sample comes back over IPC. */
export async function previewTable(file: ComputeRequest["files"][number], signal: AbortSignal,
  limits?: ArchiveLimits): Promise<string> {
  signal.throwIfAborted();
  if (!/\.(?:xlsx|csv|tsv)$/iu.test(file.name)) throw new ComputeError("表格预览仅支持 XLSX、CSV 和 TSV");
  const preview = {
    maxArchiveExpandedBytes: limits?.maxArchiveExpandedBytes ?? 200 * 1024 * 1024,
    maxArchiveEntries: limits?.maxArchiveEntries ?? 10_000,
  };
  return (await execute({ preview, files: [file] }, signal)).summary;
}

async function execute(job: ComputeJob, signal: AbortSignal): Promise<WorkerResult> {
  signal.throwIfAborted();
  const { files } = job;
  if (files.length > 20 || files.reduce((size, file) => size + file.data.byteLength, 0) > 50 * 1024 * 1024) {
    throw new ComputeError("计算附件超出数量或大小限制");
  }
  const names = new Set<string>();
  for (const { name, data } of files) {
    const key = name.trim().normalize("NFC").toLowerCase();
    if (!key || name.length > 255 || /[\\/\x00-\x1f]/u.test(name) || !Buffer.isBuffer(data)) throw new ComputeError("计算附件无效");
    if (names.has(key)) throw new ComputeError("计算附件重名，请使用不同的文件名");
    names.add(key);
  }
  const source = import.meta.url.endsWith(".ts");
  const rendering = "render" in job || "pdf" in job;
  const child = fork(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), [], {
    env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
    execArgv: ["--max-old-space-size=" + (rendering ? 320 : 192), ...(source ? ["--import", import.meta.resolve("tsx")] : [])],
  });
  // The outer deadline also covers attachment decoding, WASM startup and native builtins.
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<WorkerResult>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new ComputeError(rendering ? "文件生成超时" : "隔离计算超时")), rendering ? 20_000 : 12_000);
      const failed = () => reject(new ComputeError(rendering ? "文件生成异常中止或超过内存限制" : "隔离计算异常中止或超过内存限制"));
      child.once("error", failed);
      child.once("exit", failed);
      child.once("message", (reply: { result: WorkerResult } | { error: string }) => {
        if ("error" in reply) reject(new ComputeError(reply.error));
        else resolve(reply.result);
      });
      child.send(job, error => { if (error) failed(); });
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
