import assert from "node:assert/strict";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { computeInput } from "../../src/compute/input.js";
import { renderComputedWorkbook } from "../../src/compute/workbook.js";

test("computed workbook round-trips names, all rows and columns, literal text, blanks and numeric values", async () => {
  const tables = [
    { name: "核对 & 明细", rows: [["单号", "金额", "备注"], ["00001234567890123456789", -10.5, "=1+2"],
      ["test", null, "<f>1+1</f>"], ["尾行", 0, null]] },
    { name: "汇总", rows: [["类别", "金额"], ["+SUM(A1:A2)", 34], ["@说明", -3]] },
  ];
  const data = await renderComputedWorkbook(tables);
  assert.ok(Buffer.isBuffer(data));
  const [file] = JSON.parse(computeInput([{ name: "结果.xlsx", data }]));
  assert.deepEqual(file.sheets, tables.map(table => ({ ...table, cachedFormulas: [] })));
  const archive = unzipSync(data);
  for (let i = 1; i <= tables.length; i++) {
    const xml = strFromU8(archive["xl/worksheets/sheet" + i + ".xml"]!);
    assert.match(xml, /state="frozen"/u);
    assert.doesNotMatch(xml, /<f[ >]/u);
  }
  assert.match(strFromU8(archive["xl/styles.xml"]!), /164766/u);
  assert.doesNotMatch(Object.keys(archive).join(","), /externalLinks|vbaProject/iu);
});

test("computed workbook rejects invalid dimensions, sheet names and untrusted cell descriptors", async () => {
  const table = { name: "Details", rows: [["表头"]] };
  await assert.rejects(renderComputedWorkbook([]), /没有可导出/u);
  await assert.rejects(renderComputedWorkbook([table, { ...table, name: "DETAILS" }]), /重名/u);
  for (const name of ["bad:name", "bad/name", "x".repeat(32), "bad]"]) {
    await assert.rejects(renderComputedWorkbook([{ ...table, name }]), /名称无效/u);
  }
  await assert.rejects(renderComputedWorkbook([{ ...table, rows: [["列"], [1, 2]] }]), /行宽/u);
  const untrusted = JSON.parse('[{"name":"表","rows":[["列"],[{"value":"1+1","type":"Formula"}]]}]');
  await assert.rejects(renderComputedWorkbook(untrusted), /单元格/u);
});
