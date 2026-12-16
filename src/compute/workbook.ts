import type { CellObject } from "write-excel-file/node";
import type { ComputeResult } from "./index.js";
import { ComputeError, validateTables } from "./result.js";

export async function renderComputedWorkbook(tables: ComputeResult["tables"]): Promise<Buffer> {
  validateTables(tables);
  if (!tables.length) throw new ComputeError("没有可导出的计算表格");
  const sheets = tables.map(({ name, rows }) => {
    const columns = rows[0]!.map(() => ({ width: 14 }));
    const data = rows.map((row, i) => row.map((value, j): CellObject => {
      const width = String(value ?? "").replace(/[^\x00-\x7f]/gu, "xx").length + 4;
      columns[j]!.width = Math.max(columns[j]!.width, Math.min(52, width));
      // Build cells ourselves. In particular, strings starting with "=" are shared text, never formulas.
      return {
        ...(value === null ? {} : { value, type: typeof value === "number" ? Number : String }),
        wrap: true, alignVertical: "center",
        ...(i === 0 ? { fontWeight: "bold", backgroundColor: "#164766", textColor: "#FFFFFF", height: 24 }
          : i % 2 === 0 ? { backgroundColor: "#EFF6FA" } : {}),
      };
    }));
    return { sheet: name, stickyRowsCount: 1, columns, data };
  });
  const { default: writeExcel } = await import("write-excel-file/node");
  return writeExcel(sheets).toBuffer();
}
