import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { computeFiles, previewTable, type ComputeRequest } from "../../src/compute/index.js";
import { computeInput } from "../../src/compute/input.js";
import { sampleSheet } from "../fakes/member-materials.js";

const run = (program: string, files: ComputeRequest["files"] = [], signal = new AbortController().signal) =>
  computeFiles({ files, program, signal });

function workbook(cells: string, second = "明细") {
  const data = zipSync({
    "xl/workbook.xml": strToU8('<workbook xmlns:r="relationships"><sheets><sheet name="总表" r:id="a"/>'
      + '<sheet name="' + second + '" r:id="b"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="a" Target="worksheets/a.xml"/>'
      + '<Relationship Id="b" Target="/xl/worksheets/b.xml"/></Relationships>'),
    "xl/sharedStrings.xml": strToU8("<sst><si><r><t>订单</t></r><r><t>号</t></r></si></sst>"),
    "xl/worksheets/a.xml": strToU8('<worksheet><sheetData><row><c t="s"><v>0</v></c>'
      + '<c t="inlineStr"><is><t>金额</t></is></c></row><row r="3">' + cells + "</row></sheetData></worksheet>"),
    "xl/worksheets/b.xml": strToU8('<worksheet><sheetData><row><c r="C1"><v>0.10000000000000001</v></c></row></sheetData></worksheet>'),
  });
  return { name: "核对.xlsx", data: Buffer.from(data) };
}

test("isolated calculation reads all supplied sheets, preserves precision and marks cached values", async () => {
  const xlsx = workbook('<c r="A3"><v>98765432109876543210</v></c><c r="B3"><f>1+1</f><v>3</v></c>');
  const result = await run(
    "const [a,b] = files[0].sheets; return {summary: JSON.stringify([a.name,b.name,a.cachedFormulas,a.rows[1],b.rows[0]]),"
    + "tables:[{name:'结果', rows:[a.rows[0],a.rows[2]]}]}", [xlsx]);
  assert.deepEqual(JSON.parse(result.summary), ["总表", "明细", ["B3"], [], [null, null, "0.10000000000000001"]]);
  assert.deepEqual(result.tables, [{ name: "结果", rows: [["订单号", "金额"], ["98765432109876543210", 3]] }]);
});

test("preview exposes only a small coordinate sample, sheet names and cache markers", async () => {
  const signal = new AbortController().signal;
  const file = { name: "订单.xlsx", data: Buffer.from(sampleSheet("PO-314")) };
  const text = await previewTable(file, signal);
  assert.match(text, /工作表：订单/u);
  assert.match(text, /A1=订单号/u);
  assert.match(text, /A2=PO-314/u);
  const marked = await previewTable(workbook('<c r="B3"><f>1+1</f><v>3</v></c>'), signal);
  assert.match(marked, /工作表：明细/u);
  assert.match(marked, /B3=3（公式缓存）/u);
  assert.doesNotMatch(marked, /1\+1/u);
  await assert.rejects(previewTable(file, signal, { maxArchiveEntries: 1, maxArchiveExpandedBytes: 1024 * 1024 }));
});

test("preview counts the full CSV, bounds its text and never includes the last record or hidden columns", async () => {
  const signal = new AbortController().signal;
  const csv = { name: "核查.CSV", data: Buffer.from("单号,备注\n" + "0007,一条记录\n".repeat(12000) + "尾部记录,不可出现在预览\n") };
  const text = await previewTable(csv, signal);
  assert.match(text, /仅预览.*12002 行.*A2=0007/su);
  assert.doesNotMatch(text, /尾部记录/u);
  const large = Array(16).fill("列".repeat(100)).join("\t") + "\t不展示的列\n";
  const tsv = await previewTable({ name: "大表.tsv", data: Buffer.from(large.repeat(8)) }, signal);
  assert.ok(tsv.length <= 6000);
  assert.match(tsv, /B1=列/u);
  assert.doesNotMatch(tsv, /不展示的列/u);
});

test("preview rejects invalid input even after valid sample rows, without echoing malformed data", async () => {
  const signal = new AbortController().signal;
  const bad = Buffer.from('title\n1\n2\n3\n4\n"private-example');
  for (const name of ["损坏.xlsx", "损坏.csv"]) {
    await assert.rejects(previewTable({ name, data: bad }, signal), /^Error: 计算附件解析或结果校验失败$/u);
  }
  await assert.rejects(previewTable({ name: "文本.txt", data: bad }, signal), /表格预览仅支持/u);
  await assert.rejects(previewTable({ name: "表格.csv", data: bad }, AbortSignal.abort()), { name: "AbortError" });
});

test("CSV receives the last record beyond the chat preview, quoted newlines and literal formula-like text", async () => {
  const csv = { name: "输入.csv", data: Buffer.from('列,价格\n' + '0000123,99\n'.repeat(12000) + '"尾行,\n备注",=2+2\n') };
  const text = { name: "说明.txt", data: Buffer.from("行1\n行2") };
  const result = await run("const rows=files[0].sheets[0].rows;return {summary: rows.length+'行', tables:["
    + "{name:'摘要',rows:[rows[0],rows[1],rows.at(-1)]},{name:'文本',rows:files[1].sheets[0].rows}]}", [csv, text]);
  assert.equal(result.summary, "12002行");
  assert.deepEqual(result.tables[0]?.rows, [["列", "价格"], ["0000123", "99"], ["尾行,\n备注", "=2+2"]]);
  assert.deepEqual(result.tables[1]?.rows, [["行1"], ["行2"]]);
});

test("guest cannot reach Node, file, network or command APIs, and each invocation has a fresh global", async () => {
  const result = await run("globalThis.testMarker=1; return {summary: [typeof process,typeof require,typeof module,"
    + "typeof Buffer,typeof fetch,typeof XMLHttpRequest,typeof WebSocket,typeof Worker,typeof Deno,typeof std,typeof os,"
    + "({}).constructor.constructor('return typeof process')()].join('/')}");
  assert.equal(result.summary, Array(12).fill("undefined").join("/"));
  assert.deepEqual(await run("return {summary: typeof testMarker + ':' + (6*7)}"), { summary: "undefined:42", tables: [] });
});

test("incomplete workbooks, duplicate names and excessive inputs fail without partial results", async () => {
  assert.throws(() => computeInput([workbook("<c><f>2+3</f></c>")]), /无缓存公式/u);
  assert.throws(() => computeInput([workbook("", "总表")]), /重名/u);
  assert.throws(() => computeInput([workbook('<c r="XFE3"/>')]), /列号/u);
  assert.throws(() => computeInput([{ name: "超限.tsv", data: Buffer.from("1\t2\t3\t4\t5\n".repeat(100_001)) }]), /50 万格/u);
  const file = { name: "One.csv", data: Buffer.from("1") };
  await assert.rejects(run("return 1", [file, { ...file, name: "one.CSV" }]), /重名/u);
  await assert.rejects(run("return 1", [{ ...file, name: "../One.csv" }]), /附件无效/u);
  await assert.rejects(run("x".repeat(65537)), /64 KiB/u);
  await assert.rejects(run("return 1", Array(21).fill(file)), /数量/u);
});

test("bad programs and invalid output fail without passing exception text or silently rounding unsafe values", async () => {
  await assert.rejects(run("throw new Error('private-example')"), /^Error: 计算程序执行失败，/u);
  await assert.rejects(run("return {summary:'x',tables:[{name:'a',rows:[['a'],[NaN]]}]}"), /计算程序执行失败/u);
  await assert.rejects(run("return {summary:'x',tables:[{name:'a',rows:[['a'],[9007199254740993]]}]}"), /长数字/u);
  await assert.rejects(run("return {summary:'x',tables:['one','ONE'].map(name=>({name,rows:[['x']]}))}"), /重名/u);
  await assert.rejects(run("return {summary:'x',tables:[{name:'a',rows:[['a'],['x'.repeat(32768)]]}]}"), /单元格/u);
  await assert.rejects(run("return {summary:'x',tables:[{name:'a',rows:[Array(16385).fill('a')]}]}"), /16384/u);
  await assert.rejects(run("return {summary:'x'.repeat(4194305)}"), /4 MiB/u);
});

test("unbounded computations stop at the guest deadline, memory cap or caller cancellation", async () => {
  const controller = new AbortController();
  const pending = run("while(true) {}", [], controller.signal);
  controller.abort(new Error("停止本次计算"));
  await assert.rejects(pending, /停止本次计算/u);
  await assert.rejects(run("return 1", [], controller.signal), /停止本次计算/u);
  await assert.rejects(run("new ArrayBuffer(128*1024*1024); return {summary:'unexpected'}"), /计算程序执行失败|内存限制/u);
  await assert.rejects(run("while(true) {}"), /超时/u);
});
