import assert from "node:assert/strict";
import test from "node:test";
import { fileFixture } from "../fakes/task-files.js";
import { existsSync } from "node:fs";
import { python } from "../../src/compute/native.js";
import { computeInput } from "../../src/compute/input.js";
import { TaskFiles } from "../../src/tasks/native-files.js";
import { conversationResult } from "../../src/presentation/conversation.js";
import { checkedText } from "../../src/tasks/assistant-answer.js";
test("完整计算 3000 行金额，两张表逐行回读且保留末行和前导零长编号", async () => {
  const records = Array.from({ length: 3000 }, (_, i) =>
    ["00001234567890123456789" + String(i + 1).padStart(4, "0"), i === 2999 ? "999.99" : "0.01"]);
  const detail = [["单号", "金额"], ...records];
  const file = { name: "测试.csv", data: Buffer.from(detail.map(row => row.join(",")).join("\n")) };
  const program = [
    "const rows = files[0].sheets[0].rows;",
    "const cents = rows.slice(1).reduce((n,row) => n + Number(row[1].replace('.', '')), 0);",
    "return {summary:String(cents), tables:[{name:'明细',rows},",
    "{name:'汇总',rows:[['行数','分','末行单号'],[rows.length-1,cents,rows.at(-1)[0]]]}]};",
  ].join("\n");
  const { calls, work } = fileFixture([file]);
  const result = await calls.compute({ program });
  assert.equal(result.summary, "102998");
  assert.doesNotMatch(JSON.stringify(result), /00001234567890123456789/);
  const rendered = await calls.render({ result_id: result.result_id, workbook: "计算结果.xlsx" });
  assert.deepEqual(work.reviewed(), []);
  await calls.register(rendered.ids);
  const data = Buffer.from(work.reviewed()[0]!.data);
  const [output] = JSON.parse(computeInput([{ name: "计算结果.xlsx", data }]));
  assert.deepEqual(output.sheets, [
    { name: "明细", rows: detail, cachedFormulas: [] },
    { name: "汇总", rows: [["行数", "分", "末行单号"], [3000, 102998, records.at(-1)![0]]], cachedFormulas: [] },
  ]);
});

test("核对原文，不把普通问句转换成结构化任务或解释为工具命令", () => {
  for (const text of ["日期和时间是什么？", "已完成", '{"status":"query"}']) assert.equal(checkedText(text), text);
  assert.throws(() => checkedText(" "));
});

test("重复计算不设固定轮数。重算失败、资料替换或输入版本变化后，不能沿用历史结果", async () => {
  const { calls, work } = fileFixture();
  const program = "return {summary:'总数1',tables:[{name:'汇总',rows:[['数量'],[1]]}]}";
  const { result_id } = await calls.compute({ program });
  const { ids } = await calls.render({ result_id });
  await calls.register(ids);
  assert.equal(work.reviewed().length, 1);
  const next = fileFixture();
  await assert.rejects(next.calls.render({ result_id }));
  await assert.rejects(next.calls.register(ids));
  await assert.rejects(calls.compute({ program: "invalid(" }));
  assert.equal(work.reviewed().length, 0);
  await assert.rejects(calls.register(ids));
  await assert.rejects(calls.render({ result_id }));
  const seen = new Set([result_id]);
  for (let i = 0; i < 13; i++) {
    const computed = await calls.compute({ program });
    assert.ok(!seen.has(computed.result_id));
    seen.add(computed.result_id);
  }
  await assert.rejects(calls.render({ result_id: [...seen].at(-1), workbook: "同名.xlsx",
    documents: [{ filename: "同名.xlsx", content: '[["标题"],["内容"]]' }] }));
  assert.deepEqual(work.reviewed(), []);
});

test("文件工具只按文件权限和实际材料提供，不生成文件时仍可计算", async () => {
  const work = new TaskFiles();
  assert.deepEqual(work.tools({ create: false, tabular: true, media: true }).map(t => t.name), ["compute", "aggregate_tables"]);
  assert.deepEqual(work.tools({ create: true, tabular: false, media: false }).map(t => t.name),
    ["compute", "render_files", "register_files"]);
  assert.deepEqual(work.tools({ create: true, tabular: true, media: true }).map(t => t.name),
    ["compute", "aggregate_tables", "render_files", "render_image", "render_pdf", "register_files"]);
});

test("示例代码、差异片段和 SQL 作为文字交付，不分析语句或执行内容", async () => {
  const fence = String.fromCharCode(96).repeat(3);
  for (const sample of ["js\nconst map = new Map(); map.delete('key');", "diff\n--- a/x\n+++ b/x", "python\ncache.update(values)"]) {
    const text = fence + sample + "\n" + fence;
    assert.equal(checkedText(text), text);
  }
  const { calls, work } = fileFixture();
  const content = "WITH events AS (SELECT 'update' AS name) SELECT * FROM events;\nSELECT 'a;b';";
  const { ids } = await calls.render({ documents: [{ filename: "示例.sql", content }] });
  await calls.register(ids);
  assert.equal(Buffer.from(work.reviewed()[0]!.data).toString("utf8"), content);
});

test("计算摘要、工作表、单元格和图表标题包含技术术语仍能生成文件", { skip: !existsSync(python) }, async () => {
  const { calls, work } = fileFixture();
  const text = "UPDATE sample SET x = 1";
  const table = { name: text, rows: [["事件", "数量"], [text, 1]] };
  const result = await calls.compute({ program: "return " + JSON.stringify({ summary: text, tables: [table] }) });
  assert.equal(result.summary, text);
  const { ids } = await calls.render({ result_id: result.result_id, workbook: "变更说明.xlsx",
    chart: { type: "column", sheet: text, label: "事件", value: "数量", title: text } });
  await calls.register(ids);
  const [out] = JSON.parse(computeInput([{ name: "变更说明.xlsx", data: Buffer.from(work.reviewed()[0]!.data) }]));
  assert.deepEqual(out.sheets[0].rows, table.rows);
});

test("正常叙述和表格内容不执行命令，长答经过字节阈值交付", () => {
  const value = "这里没有执行 git commit。FOR UPDATE 是锁定读取。";
  assert.equal(checkedText(value), value);
  for (const n of [20480, 20481, 32001]) assert.equal(conversationResult(checkedText("a".repeat(n)), 0).resultNeedsFile, n > 20480);
});
