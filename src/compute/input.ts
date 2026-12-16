import { extname } from "node:path";
import { parse } from "csv-parse/sync";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import { assertSafeOfficeArchive, decodeText } from "../attachments/extract.js";
import type { ArchiveLimits, ComputeRequest, ComputeResult, TableSource } from "./index.js";
import { ComputeError } from "./result.js";

type Sheet = ComputeResult["tables"][number] & { cachedFormulas: string[] };
type Cell = string | number | null;

const maxInput = 16 * 1024 * 1024;

// Account for sparse coordinates and repeated shared strings before materializing the JSON.
class Budget {
  cells = 500_000;
  bytes = maxInput;
  consume(cells: number, value?: Cell) {
    this.cells -= cells;
    if (typeof value === "string") this.bytes -= Buffer.byteLength(value);
    if (this.cells < 0 || this.bytes < 0) throw new ComputeError("计算输入超过 50 万格或 16 MiB，未进行部分计算");
  }
}

function xml(bytes: Uint8Array, open: (tag: string, attrs: Record<string, string>) => void,
  close?: (tag: string, text: string) => void) {
  const parser = new SaxesParser({ xmlns: false });
  let text = "", depth = 0;
  const append = (value: string) => { text += value; };
  parser.on("doctype", () => { throw new ComputeError("工作簿 XML 不支持 DTD"); });
  parser.on("opentag", node => {
    if (++depth > 64) throw new ComputeError("工作簿 XML 嵌套过深");
    text = "";
    open(node.name.split(":").pop()!, node.attributes);
  });
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", node => {
    close?.(node.name.split(":").pop()!, text);
    depth--;
    text = "";
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
}

function cellValue(type: string, raw: string, shared: string[], verifying: boolean): Cell {
  if (type === "str" || type === "inlineStr" || type === "d") return raw;
  if (!raw) return null;
  if (type === "s" && /^\d+$/u.test(raw) && shared[Number(raw)] !== undefined) return shared[Number(raw)]!;
  if (type === "b" && /^[01]$/u.test(raw)) return raw === "1" ? "TRUE" : "FALSE";
  if (type === "n" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw)) {
    const number = Number(raw);
    // During readback the source cell already has a known type. A literal
    // number must remain numeric, even if the importer would protect its digits.
    if (verifying) return number;
    const digits = raw.split(/[eE]/u)[0]!.replace(/[+.\-]/gu, "").replace(/^0+/u, "");
    // Preserve long identifiers and high-precision decimal literals without Number rounding.
    if (!Number.isFinite(number) || digits.length > 15 || /^[+-]?0\d/u.test(raw)
      || Math.abs(number) >= 1e15 || (number === 0 && digits.length > 0)) return raw;
    return number;
  }
  throw new ComputeError("工作簿存在错误值或无法识别的单元格");
}

function worksheet(name: string, bytes: Uint8Array, shared: string[], budget: Budget, verifying: boolean): Sheet {
  const rows: Cell[][] = [], cachedFormulas: string[] = [];
  let row: Cell[] | undefined;
  let cell: { column: number; address: string; type: string; value: string; formula: boolean } | undefined;
  let inData = false, phonetic = false, hasData = false;
  xml(bytes, (tag, attrs) => {
    if (tag === "sheetData") inData = hasData = true;
    if (!inData) return;
    if (tag === "row") {
      const index = Number(attrs.r ?? rows.length + 1);
      if (row || !Number.isInteger(index) || index <= rows.length) throw new ComputeError("工作表行号无效");
      budget.consume(index - rows.length); // Charge at least one slot per row, including blank rows.
      while (rows.length < index - 1) rows.push([]);
      row = [];
      rows.push(row);
    }
    if (tag === "c") {
      if (!row || cell) throw new ComputeError("工作表结构无效");
      const ref = /^([A-Z]{1,3})(\d+)$/u.exec(attrs.r ?? "");
      let column = row.length + 1;
      if (attrs.r !== undefined) {
        if (!ref || Number(ref[2]) !== rows.length) throw new ComputeError("工作表单元格地址无效");
        column = [...ref[1]!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
      }
      if (column <= row.length || column > 16384) throw new ComputeError("工作表列号无效");
      budget.consume(column - Math.max(1, row.length));
      cell = { column, address: attrs.r ?? "R" + rows.length + "C" + column, type: attrs.t ?? "n", value: "", formula: false };
    }
    if (tag === "f" && cell) cell.formula = true;
    if (tag === "rPh") phonetic = true;
  }, (tag, text) => {
    if (tag === "sheetData") inData = false;
    if (tag === "rPh") phonetic = false;
    if (tag === "row") row = undefined;
    if (!cell || !row) return;
    if (tag === "v" || (tag === "t" && cell.type === "inlineStr" && !phonetic)) cell.value += text;
    if (tag !== "c") return;
    if (cell.formula) {
      if (!cell.value) throw new ComputeError("工作簿含无缓存公式，请先重算并保存");
      cachedFormulas.push(cell.address);
    }
    const value = cellValue(cell.type, cell.value, shared, verifying);
    budget.consume(0, value);
    while (row.length < cell.column - 1) row.push(null);
    row.push(value);
    cell = undefined;
  });
  if (!hasData) throw new ComputeError("不支持此工作表类型");
  return { name, rows, cachedFormulas };
}

function workbook(data: Buffer, budget: Budget, limits?: ArchiveLimits, verifying = false): Sheet[] {
  assertSafeOfficeArchive(data, Math.min(limits?.maxArchiveExpandedBytes ?? Infinity, 200 * 1024 * 1024),
    Math.min(limits?.maxArchiveEntries ?? Infinity, 10_000));
  const parts = new Set<string>();
  let expanded = 0;
  const archive = unzipSync(data, { filter(entry) {
    if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/u.test(entry.name)) return false;
    expanded += Math.max(entry.size, entry.originalSize);
    if (parts.has(entry.name) || expanded > 64 * 1024 * 1024 || entry.originalSize > 32 * 1024 * 1024) {
      throw new ComputeError("工作簿内容重复或超出展开限制");
    }
    parts.add(entry.name);
    return true;
  } });
  const targets = new Map<string, string>();
  xml(archive["xl/_rels/workbook.xml.rels"]!, (tag, attrs) => {
    if (tag !== "Relationship" || attrs.TargetMode === "External" || !attrs.Id || !attrs.Target) return;
    if (targets.has(attrs.Id)) throw new ComputeError("工作簿关系重复");
    targets.set(attrs.Id, attrs.Target.startsWith("/") ? attrs.Target.slice(1) : "xl/" + attrs.Target);
  });
  const strings: string[] = [];
  if (archive["xl/sharedStrings.xml"]) {
    let value = "", phonetic = false;
    xml(archive["xl/sharedStrings.xml"], tag => {
      if (tag === "si") value = "";
      if (tag === "rPh") phonetic = true;
    }, (tag, text) => {
      if (tag === "t" && !phonetic) value += text;
      if (tag === "rPh") phonetic = false;
      if (tag === "si") strings.push(value);
    });
  }
  const sheets: Sheet[] = [];
  const names = new Set<string>();
  xml(archive["xl/workbook.xml"]!, (tag, attrs) => {
    if (tag !== "sheet") return;
    const name = attrs.name, id = Object.entries(attrs).find(([key]) => key.endsWith(":id"))?.[1];
    const target = id && targets.get(id);
    if (!name || !target?.startsWith("xl/worksheets/") || !archive[target] || sheets.length >= 128) {
      throw new ComputeError("工作表缺失、不受支持或超过 128 张");
    }
    const key = name.normalize("NFC").toLowerCase();
    if (names.has(key)) throw new ComputeError("工作表重名");
    names.add(key);
    sheets.push(worksheet(name, archive[target], strings, budget, verifying));
  });
  if (!sheets.length) throw new ComputeError("工作簿没有可用工作表");
  return sheets;
}

function readFiles(files: ComputeRequest["files"], limits?: ArchiveLimits) {
  const budget = new Budget();
  return files.map(({ name, data }) => {
    const ext = extname(name).toLowerCase();
    if (ext === ".xlsx") return { name, sheets: workbook(data, budget, limits) };
    if (!/^\.(?:csv|tsv|txt|log|md|markdown|json|xml|yaml|yml|sql|java|ts|js|py)$/u.test(ext)) {
      throw new ComputeError("计算只支持 XLSX、CSV、TSV 和纯文本附件");
    }
    const text = decodeText(data);
    if (Buffer.byteLength(text) > maxInput || /[\u0000\uFFFD]/u.test(text)) throw new ComputeError("文本过大或编码异常");
    const rows: string[][] = [];
    if (ext === ".csv" || ext === ".tsv") {
      parse(text, { delimiter: ext === ".tsv" ? "\t" : ",", relax_column_count: true, max_record_size: 1024 * 1024,
        on_record(row: string[]) { budget.consume(row.length); rows.push(row); return null; } });
    } else {
      const lines = text.split(/\r\n?|\n/u, budget.cells + 1);
      budget.consume(lines.length);
      for (const line of lines) rows.push([line]);
    }
    return { name, sheets: [{ name: "数据", rows, cachedFormulas: [] }] as Sheet[] };
  });
}

export function computeInput(files: ComputeRequest["files"]): string {
  const json = JSON.stringify(readFiles(files));
  if (Buffer.byteLength(json) > maxInput) throw new ComputeError("计算输入超过 16 MiB，未进行部分计算");
  return json;
}

/** Share the exact same decoder and budgets as QuickJS. A repeated selection
 * must not inflate the input or double count records. */
export function selectedTables(files: ComputeRequest["files"], sources: TableSource[]): ComputeResult {
  const decoded = readFiles(files);
  if (new Set(sources.map(s => s.file + "/" + s.sheet)).size !== sources.length) throw new ComputeError("工作表选择重复");
  let cached = 0;
  const tables = sources.map(({ file, sheet }) => {
    const input = decoded[file];
    const tab = input?.sheets[sheet];
    if (!input || !/\.(?:csv|tsv|xlsx)$/iu.test(input.name) || !tab) throw new ComputeError("表格或工作表序号无效");
    cached += tab.cachedFormulas.length;
    return { name: tab.name, rows: tab.rows };
  });
  if (Buffer.byteLength(JSON.stringify(tables)) > maxInput) throw new ComputeError("计算输入超过 16 MiB");
  return { tables, summary: cached ? "使用了 " + cached + " 个公式缓存值，未重算。" : "" };
}

export function checkWorkbook(data: Buffer, expected: ComputeResult["tables"]): ComputeResult {
  const sheets = workbook(data, new Budget(), undefined, true);
  // Excel writers omit trailing blanks. Match all other cells, including the
  // type of IDs, and never accept an unexpected formula or additional sheet.
  const same = (value: Cell, actual: Cell | undefined) => value === actual
    || (value === null || value === "") && (actual == null || actual === "");
  if (sheets.length !== expected.length || expected.some(({ name, rows }, s) => {
    const decoded = sheets[s]!;
    return decoded.name !== name || decoded.cachedFormulas.length || decoded.rows.length !== rows.length
      || rows.some((row, i) => row.length < decoded.rows[i]!.length || row.some((c, j) => !same(c, decoded.rows[i]![j])));
  })) throw new ComputeError("工作簿成品与计算结果不一致，请核对精度、表头和单元格内容后重做");
  return { tables: [], summary: "工作簿已逐格回读" };
}

function sampleValue(value: Cell) {
  const text = String(value ?? "").replace(/[\r\n\t]/gu, " ");
  return text.length > 80 ? text.slice(0, 80).replace(/[\ud800-\udbff]$/u, "") + "…" : text;
}

export function tableSample(file: ComputeRequest["files"][number], limits: ArchiveLimits): string {
  const { sheets } = readFiles([file], limits)[0]!;
  let text = "仅预览（共 " + sheets.length + " 张表，最多前 4 行、前 16 列，长值省略）。全量统计请用 compute。";
  for (const { name, rows, cachedFormulas } of sheets) {
    const heading = "\n--- 工作表：" + sampleValue(name) + "，共 " + rows.length + " 行（含首行）"
      + (cachedFormulas.length ? "，公式缓存 " + cachedFormulas.length + " 格，未重算" : "") + " ---";
    if (text.length + heading.length > 5950) return text + "\n[后续工作表已省略]";
    text += heading;
    for (const [i, row] of rows.slice(0, 4).entries()) {
      const cells = row.slice(0, 16).map((value, j) => {
        const address = String.fromCharCode(65 + j) + (i + 1);
        return address + "=" + sampleValue(value) + (cachedFormulas.includes(address) ? "（公式缓存）" : "");
      });
      const line = "\n" + cells.join("\t") + (row.length > 16 ? "\t…" : "");
      if (text.length + line.length > 5950) return text + "\n[后续样例已省略]";
      text += line;
    }
  }
  return text;
}
