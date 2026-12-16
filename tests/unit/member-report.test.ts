import assert from "node:assert/strict";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { renderMemberDraft } from "../../src/tasks/member-report.js";
import { MAX_DRAFT_BYTES, MAX_DRAFT_TOTAL_BYTES, memberDraftSchema } from "../../src/tasks/workflow.js";
import { draftSchema } from "../legacy/tasks/workflow.js";

test("助手允许办公文档并拒绝代码文件，保留数量、字节数、路径及保留名称约束", () => {
  const draft = (filename: string, content = "文本") => ({ filename, content });
  const accepts = (...artifacts: ReturnType<typeof draft>[]) => memberDraftSchema.array().max(8)
    .refine(arr => arr.reduce((bytes, f) => bytes + Buffer.byteLength(f.content), 0) <= MAX_DRAFT_TOTAL_BYTES)
    .safeParse(artifacts).success;
  assert.equal(draftSchema.safeParse(draft("示例.pptx")).success, false);
  assert.equal(accepts(draft("示例.pptx")), true);
  for (const name of ["示例.java", "示例.js", "../a.pdf", "sub/示例.java", "result.md", "test.xlsm", "a.sh", "a..b.docx"]) {
    assert.equal(accepts(draft(name)), false);
  }
  assert.equal(accepts(draft("a.docx", "中".repeat(MAX_DRAFT_BYTES / 2))), false);
  assert.equal(accepts(draft("a.txt", "a".repeat(MAX_DRAFT_BYTES)), draft("b.txt", "b".repeat(MAX_DRAFT_BYTES)), draft("c.sql")), false);
  assert.equal(accepts(...Array.from({ length: 9 }, (_, i) => draft(i + ".txt"))), false);
});

test("单号、公式样式的外部内容为文字，实际数值保持数字，不能指定公式或宏", async () => {
  const xlsx = (content: string) => renderMemberDraft({ filename: "结果.xlsx", content });
  const { data } = await xlsx(JSON.stringify([["单号", "金额", "备注"], ["00000000001234567890", -3.5, "=2+3"]]));
  assert.ok(Buffer.isBuffer(data));
  const zip = unzipSync(data);
  const xml = strFromU8(zip["xl/worksheets/sheet1.xml"]!);
  assert.doesNotMatch(xml, /<f[ >]/u);
  assert.match(xml, /<v>-3\.5<\/v>/u);
  assert.doesNotMatch(Object.keys(zip).join(","), /vbaProject|externalLinks/iu);
  for (const input of ["[]", '[["列"],[1234567890123456789]]', '[["列"],[{"value":"1+1","type":"Formula"}]]']) {
    await assert.rejects(xlsx(input));
  }
  const csv = (content: string) => renderMemberDraft({ filename: "金额.csv", content });
  await assert.rejects(csv('金额,备注\n-3.5," =2+3"'));
  assert.equal((await csv("金额\n-3.5")).data, "金额\n-3.5");
});
