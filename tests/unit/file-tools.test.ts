import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { readImageDimensions } from "../../src/attachments/classify.js";
import { computeInput } from "../../src/compute/input.js";
import { verifyWorkbook } from "../../src/compute/index.js";
import { office, python, runFileTool } from "../../src/compute/native.js";
import { renderComputedWorkbook } from "../../src/compute/workbook.js";
import { fileFixture } from "../fakes/task-files.js";
import { aggregateFiles, parseFileRequest, type MediaInput } from "../../src/tasks/file-tools.js";
import { renderFiles, reviewFiles } from "../../src/tasks/member-files.js";
import { samplePng } from "../fakes/member-materials.js";

const native = { skip: !existsSync(python) };
const signal = new AbortController().signal;
const compute = { program: "return {summary:'样例',tables:[{name:'汇总',rows:[['月份','金额'],['一月',-10],['二月',15]]}]}" };
const chart = { type: "column", sheet: "汇总", label: "月份", value: "金额", title: "采购趋势" } as const;
const request = { sources: [{ file: 0 }], groupBy: ["月份"], uniqueBy: ["单号"], sum: ["金额"] };
const csv = (content: string, name = "订单.csv") => ({ name, data: Buffer.from(content) });

function aggregate(request: unknown, files: Parameters<typeof aggregateFiles>[1]) {
  const options = parseFileRequest(JSON.stringify({ ...request as object, tool: "aggregate" }));
  assert.equal(options.tool, "aggregate");
  return aggregateFiles(options, files, signal);
}

test("固定参数不能指定程序、命令、路径、外部资源或越界页码", () => {
  for (const input of [
    { tool: "python", program: "ignored" }, { tool: "node", source: "ignored" }, { tool: "render", path: "local" },
    { ...request, command: "ignored" }, { ...request, sources: [{ file: "a.csv" }] }, { ...request, sum: ["a", "a"] },
    { tool: "render", chart: { ...chart, title: "=A1" } }, { tool: "render", workbook: "../a.xlsx" },
    { tool: "image", source: 0, filename: "/a.png" }, { tool: "image", source: 0, filename: "x.png", url: "https://example.invalid" },
    { tool: "image", source: 0, filename: "x.png", crop: [0, 0, 0, 1] }, { tool: "pdf", filename: "x.pdf", pages: [{ source: 0, page: 0 }] },
    { tool: "pdf", filename: "x.pdf", pages: Array(13).fill({ source: 0 }) },
  ]) assert.throws(() => parseFileRequest(JSON.stringify(input)), /参数无效/);
});

test("逐格回读拒绝错表、错值、错类型或多余列，兼容空白尾格和纯文本公式", async () => {
  const headers = ["编号", "备注", "金额"];
  const table = { name: "明细", rows: [headers, ["001", "=2+3", null], ["", "", 123]] };
  const data = await renderComputedWorkbook([table]);
  await verifyWorkbook(data, [table], signal);
  for (const other of [{ ...table, name: "汇总" }, { ...table, rows: [headers, ["001", "=2+3", null], ["", "", "123"]] },
    { ...table, rows: [headers, ["001", "5", null], ["", "", 123]] }, { ...table, rows: [headers, ["001"], ["", "", 123]] }]) {
    await assert.rejects(verifyWorkbook(data, [other], signal), /成品与计算结果不一致/);
  }
});

test("候选、登记和交付分离，重做失败不能再次登记旧成品，修复后可继续", async () => {
  const { work, calls } = fileFixture();
  const preview = await calls.render({ documents: [{ filename: "取证.md", content: "待复核" }] });
  assert.equal(work.unregistered, true);
  assert.deepEqual(work.reviewed(), []);
  await calls.register(preview.ids);
  assert.deepEqual(work.reviewed().map(f => f.filename), ["取证.md"]);
  await assert.rejects(calls.render({ documents: [{ filename: "坏表.xlsx", content: "[PRIVATE" }] }));
  await assert.rejects(calls.register(preview.ids));
  assert.deepEqual(work.reviewed(), []);
  await assert.rejects(calls.render({ documents: [{ filename: "坏表.json", content: "{PRIVATE" }] }));
  await assert.rejects(calls.render({ documents: [{ filename: "数据.sh", content: "echo example" }] }));
  const next = await calls.render({ documents: [{ filename: "正式.json", content: '{"ok":true}' }] });
  await calls.register(next.ids);
  assert.deepEqual(work.reviewed().map(f => f.filename), ["正式.json"]);
});

test("跨任务、历史候选、重复登记、超量文件或路径注入均被拒绝", async () => {
  const { work, calls } = fileFixture();
  const files = [{ filename: "复核.md", content: "答案" }];
  const old = await calls.render({ documents: files });
  const valid = await calls.render({ documents: files });
  await assert.rejects(calls.register(old.ids));
  await assert.rejects(fileFixture().calls.register(valid.ids));
  await assert.rejects(calls.register([...valid.ids, ...valid.ids]));
  await calls.register(valid.ids);
  const many = Array.from({ length: 8 }, (_, n) => ({ filename: "附件" + n + ".txt", content: "资料" }));
  await assert.rejects(calls.render({ documents: many }));
  await assert.rejects(calls.render({ documents: [...files, ...files] }));
  await assert.rejects(calls.render({ documents: files, path: "/forbidden" }));
  assert.deepEqual(work.reviewed(), []);
});

test("本机固定汇总处理三份 XLSX 和重复单号，保留长编号和末行，图表使用可编辑系列", native, async () => {
  const files = [];
  for (let i = 0; i < 3; i++) {
    const lines = Array.from({ length: 1000 }, (_, j) => {
      const n = i * 1000 + j + 1;
      return ["00001234567890123456-" + n, "组" + n % 3, n];
    });
    lines.push(lines[0]!);
    files.push({ name: "订单" + i + ".xlsx", data: await renderComputedWorkbook([{ name: "订单", rows: [["单号", "月份", "金额"], ...lines] }]) });
  }
  const { calls, work } = fileFixture(files);
  const { result_id, summary } = await calls.compute({ ...request, sources: files.map((_, file) => ({ file })) }, "aggregate_tables");
  assert.match(summary, /3003 行.*去重移除 3 行.*4501500/);
  await assert.rejects(calls.render({ result_id, chart: { ...chart, value: "不存在" } }), /图表标签列/);
  const check = await calls.render({ result_id, chart: { ...chart, decimals: 2 }, workbook: "采购.xlsx" });
  await calls.register(check.ids);
  assert.equal(work.reviewed().length, 1);
  const book = work.reviewed()[0]!;
  assert.equal(book.filename, "采购.xlsx");
  const data = Buffer.from(book.data);
  const sheets = JSON.parse(computeInput([{ name: "采购.xlsx", data }]))[0].sheets;
  assert.equal(sheets[0].rows.length, 3001);
  assert.deepEqual(sheets[0].rows[3000], ["00001234567890123456-3000", "组0", 3000]);
  assert.deepEqual(sheets[1].rows.slice(1), [["组1", 1000, 1499500], ["组2", 1000, 1500500], ["组0", 1000, 1501500]]);
  const archive = unzipSync(data);
  assert.match(strFromU8(archive["xl/styles.xml"]!), /#,##0\.00/u);
  assert.match(strFromU8(archive["xl/charts/chart1.xml"]!), /<c:barChart>.*\$C\$2:\$C\$4/u);
  assert.doesNotMatch(strFromU8(archive["xl/worksheets/sheet1.xml"]!), /<f[ >]/u);
});

test("汇总按列名对齐，缺失或非金额值不可静默计零或发布旧文件", native, async () => {
  const good = [csv("单号,月份,金额\n0001,一月,0.1"), csv("金额,单号,月份\n0.2,0002,一月", "另一份.csv")];
  const result = await aggregate({ ...request, sources: [{ file: 0 }, { file: 1 }], details: false }, good);
  assert.deepEqual(result.tables, [{ name: "汇总", rows: [["月份", "记录数", "金额"], ["一月", 2, 0.3]] }]);
  for (const [row, reason] of [["0001,一月,PRIVATE", /求和列/], [",一月,8", /空值/]] as const) {
    await assert.rejects(aggregate(request, [csv("单号,月份,金额\n" + row)]), (error: Error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /PRIVATE|Traceback|python3|\/Users/u);
      return true;
    });
  }
});

test("XLSX 小数按十进制求和，科学计数法文本须先明确清洗", native, async () => {
  const data = await renderComputedWorkbook([{ name: "订单", rows: [
    ["单号", "月份", "金额"], ["001", "一月", 0.00001], ["002", "一月", 0.000000000001],
  ] }]);
  const step = { ...request, details: false };
  const result = await aggregate(step, [{ name: "订单.xlsx", data }]);
  assert.deepEqual(result.tables, [{ name: "汇总", rows: [["月份", "记录数", "金额"], ["一月", 2, 0.000010000001]] }]);
  await assert.rejects(aggregate(step, [csv("单号,月份,金额\n001,一月,1e-5")]), /求和列/);
});

test("图片裁切、PDF 选页拼接及页转图按实际成品复查，越界页不能交付", native, async () => {
  const media: MediaInput[] = [{ kind: "image", data: samplePng() }];
  const { work, calls } = fileFixture([], media);
  const pdf = await calls.render({ pages: [{ source: 0 }, { source: 0 }], filename: "两页.pdf" }, "render_pdf");
  assert.match(pdf.files[0]!.result, /2 页 PDF.*首尾页预览/u);
  assert.match(pdf.images[0]!, /^data:image\/jpeg;base64,/);
  await calls.register(pdf.ids);
  media.push({ kind: "pdf", data: Buffer.from(work.reviewed()[0]!.data) });
  const next = fileFixture([], media);
  const page = (n: number) => next.calls.render({ source: 1, page: n, maxSide: 300, filename: "页.png" }, "render_image");
  await assert.rejects(page(3), /页码无效/);
  await next.calls.register((await page(2)).ids);
  assert.deepEqual(readImageDimensions(Buffer.from(next.work.reviewed()[0]!.data)), { width: 300, height: 150 });
});

test("固定工具支持取消，失败信息中不出现系统路径或 Python 异常", native, async () => {
  const cancel = new AbortController();
  const work = runFileTool({ op: "aggregate", tables: [] }, cancel.signal);
  cancel.abort(new Error("cancelled"));
  await assert.rejects(work, /cancelled/);
  await assert.rejects(runFileTool({ op: "plot", points: [] }, signal), /^Error: 文件工具未能完成/u);
});

test("同一图表进入 Word、PPT、PDF 和 PNG，预览来自真实成品，复查不改变文件", { skip: native.skip || !existsSync(office) }, async () => {
  const docs = ["docx", "pdf", "pptx"].map(ext => ({ filename: "报告." + ext, content: "# 采购趋势\n- 二月金额上升" }));
  const { calls, work } = fileFixture();
  const { result_id } = await calls.compute(compute);
  const preview = await calls.render({ result_id, workbook: false, png: "趋势.png", chart, documents: docs });
  await calls.register(preview.ids);
  const docsOut = work.reviewed();
  assert.deepEqual(docsOut.map(f => f.filename), ["趋势.png", "报告.docx", "报告.pdf", "报告.pptx"]);
  assert.equal(preview.images.length, 4);
  assert.match(JSON.stringify(preview.files), /共 2 页，仅首尾页预览/);
  assert.doesNotMatch(JSON.stringify(preview.files), /未取得视觉预览/);
  const hash = () => docsOut.map(f => createHash("sha256").update(f.data).digest("hex"));
  const before = hash();
  await reviewFiles(docsOut, signal);
  assert.deepEqual(hash(), before);
  for (const index of [1, 3]) {
    const zip = unzipSync(Buffer.from(docsOut[index]!.data));
    assert.ok(Object.entries(zip).some(([name, value]) => /\/media\/.*\.png$/u.test(name) && Buffer.from(value).equals(Buffer.from(docsOut[0]!.data))));
  }
  await assert.rejects(renderFiles([], [], signal, { tool: "render", png: "无图.png" }), /先生成计算表/u);
});
