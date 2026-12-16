import type { ComputeResult } from "./index.js";

/** Only fixed diagnostics can cross the worker boundary. Parser errors can contain file contents. */
export class ComputeError extends Error {}

export const maxOutput = 4 * 1024 * 1024;
const validText = (s: unknown, max: number): s is string => typeof s === "string" && s.length <= max
  && !/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(s);
const validCell = (c: unknown) => c === null || validText(c, 32767) || (typeof c === "number" && Math.abs(c) < 1e15);

export function resultOf(text: string): ComputeResult {
  if (Buffer.byteLength(text) > maxOutput) throw new ComputeError("计算输出超过 4 MiB");
  const { summary, tables = [] } = JSON.parse(text);
  if (!validText(summary, 8000) || !summary.trim()) {
    throw new ComputeError("计算结果须含 8000 字内的摘要");
  }
  validateTables(tables);
  return { summary, tables: tables.map(({ name, rows }) => ({ name, rows })) };
}

export function validateTables(tables: unknown): asserts tables is ComputeResult["tables"] {
  if (!Array.isArray(tables) || tables.length > 8) throw new ComputeError("计算结果最多支持 8 张表");
  const names = new Set<string>();
  let cells = 0;
  for (const table of tables) {
    const { name, rows } = table;
    if (!validText(name, 31) || !name.trim() || name !== name.trim() || /[\\/?*:\[\]\x00-\x1f]|^'|'$/u.test(name)) {
      throw new ComputeError("计算结果工作表名称无效");
    }
    const key = name.normalize("NFC").toLowerCase();
    if (names.has(key)) throw new ComputeError("计算结果工作表重名");
    names.add(key);
    if (!Array.isArray(rows) || !Array.isArray(rows[0]) || !rows[0].length || rows[0].length > 16384
      || !rows[0].every((c: unknown) => typeof c === "string" && c.trim())) {
      throw new ComputeError("计算结果须有非空文字表头，不能超过 16384 列");
    }
    cells += rows.length * rows[0].length;
    if (cells > 250_000) throw new ComputeError("计算输出超过 25 万格");
    if (!rows.every(row => Array.isArray(row) && row.length === rows[0].length && row.every(validCell))) {
      throw new ComputeError("结果行宽或单元格无效，长数字请使用字符串");
    }
  }
}
