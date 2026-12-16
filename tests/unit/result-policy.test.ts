import assert from "node:assert/strict";
import test from "node:test";
import { HISTORICAL_ADAPTIVE_RESULT_DEFAULTS, messageDesignDefaults } from "../../src/storage/task-snapshot.js";
import type { HistoricalTaskResultPolicySnapshot } from "../../src/domain/types.js";
import {
  analyzeResultContent,
  buildResultSummary,
  planRenderedPayloadDelivery,
  planResultDelivery,
  stableMarkdownPrefix,
} from "../legacy/presentation/result-policy.js";

function policy(overrides: Partial<HistoricalTaskResultPolicySnapshot> = {}): HistoricalTaskResultPolicySnapshot {
  return { ...HISTORICAL_ADAPTIVE_RESULT_DEFAULTS, ...overrides };
}

function plan(
  result: string,
  overrides: Partial<HistoricalTaskResultPolicySnapshot> = {},
  options: { documentAlreadyPlanned?: boolean; partial?: boolean; frameBudgetBytes?: number } = {},
) {
  return planResultDelivery(result, policy(overrides), {
    frameBudgetBytes: options.frameBudgetBytes ?? messageDesignDefaults.stream.contentBudgetBytes,
    ...(options.documentAlreadyPlanned === undefined ? {} : { documentAlreadyPlanned: options.documentAlreadyPlanned }),
    ...(options.partial === undefined ? {} : { partial: options.partial }),
  });
}

test("size-only routing compares the complete rendered UTF-8 payload at an inclusive byte boundary", () => {
  const exact = "你".repeat(100);
  const limit = Buffer.byteLength(exact, "utf8");
  assert.deepEqual(planRenderedPayloadDelivery(exact, limit), {
    carrier: "inline",
    renderedBytes: limit,
    limitBytes: limit,
    reason: "WITHIN_MESSAGE_LIMIT",
    documentPlanned: false,
  });
  assert.equal(planRenderedPayloadDelivery(`${exact}a`, limit).reason, "MESSAGE_BYTE_LIMIT");
  assert.equal(planRenderedPayloadDelivery("short", limit, true).reason, "DOCUMENT_ALREADY_PLANNED");
});

test("size-only routing measures emoji and combining characters by UTF-8 bytes", () => {
  const payload = "👩‍💻e\u0301你";
  const limit = Buffer.byteLength(payload, "utf8");

  assert.equal(limit, 17);
  assert.equal(planRenderedPayloadDelivery(payload, limit).carrier, "inline");
  assert.equal(planRenderedPayloadDelivery(`${payload}a`, limit).reason, "MESSAGE_BYTE_LIMIT");
});

test("size-only routing is format-neutral for text, tables, code and long lines", () => {
  const payloads = [
    Array.from({ length: 200 }, () => "x").join("\n"),
    "| A | B | C | D | E | F | G | H | I | J |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |",
    `\`\`\`ts\n${Array.from({ length: 100 }, () => "const x = 1;").join("\n")}\n\`\`\``,
    "x".repeat(2_000),
  ];
  for (const payload of payloads) {
    assert.equal(planRenderedPayloadDelivery(payload, Buffer.byteLength(payload, "utf8")).carrier, "inline");
  }
});

test("adaptive routing measures Chinese text by UTF-8 bytes at the exact boundary", () => {
  const within = "你".repeat(3_333); // 9,999 UTF-8 bytes.
  const over = `${within}你`; // 10,002 UTF-8 bytes.
  const relaxedLinePolicy = { maxUnbrokenLineChars: 20_000 };

  assert.equal(analyzeResultContent(within).utf8Bytes, 9_999);
  assert.equal(plan(within, relaxedLinePolicy).carrier, "inline");
  assert.deepEqual(plan(over, relaxedLinePolicy).reasons, ["INLINE_BYTE_LIMIT"]);
});

test("adaptive routing keeps the configured line boundary inclusive", () => {
  const eighty = Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行`).join("\n");
  const eightyOne = `${eighty}\n第 81 行`;

  assert.equal(plan(eighty).carrier, "inline");
  assert.deepEqual(plan(eightyOne).reasons, ["INLINE_LINE_LIMIT"]);
});

test("small Markdown tables stay inline while column and row limits are deterministic", () => {
  const table = (columns: number, rows: number) => [
    `| ${Array.from({ length: columns }, (_, index) => `列${index + 1}`).join(" | ")} |`,
    `| ${Array.from({ length: columns }, () => "---").join(" | ")} |`,
    ...Array.from({ length: rows }, (_, row) => (
      `| ${Array.from({ length: columns }, (_, column) => `${row + 1}-${column + 1}`).join(" | ")} |`
    )),
  ].join("\n");

  assert.equal(plan(table(4, 10)).carrier, "inline");
  assert.deepEqual(plan(table(5, 2)).reasons, ["TABLE_COLUMN_LIMIT"]);
  assert.deepEqual(plan(table(2, 11)).reasons, ["TABLE_ROW_LIMIT"]);
  assert.deepEqual(plan(table(2, 2), { allowInlineTables: false }).reasons, ["TABLE_DISABLED"]);
});

test("closed code blocks use independent byte and line limits", () => {
  const accepted = ["```ts", "const ok = true;", "```"].join("\n");
  const tooManyLines = ["```txt", ...Array.from({ length: 41 }, () => "x"), "```"].join("\n");
  const tooManyBytes = ["```txt", "x".repeat(6_001), "```"].join("\n");

  assert.equal(plan(accepted).carrier, "inline");
  assert.deepEqual(plan(tooManyLines).reasons, ["CODE_BLOCK_LINE_LIMIT"]);
  assert.deepEqual(plan(tooManyBytes, { maxUnbrokenLineChars: 20_000 }).reasons, ["CODE_BLOCK_BYTE_LIMIT"]);
  assert.deepEqual(plan(accepted, { allowInlineCodeBlocks: false }).reasons, ["CODE_BLOCK_DISABLED"]);
});

test("an open code fence is tolerated while streaming but rejected at completion", () => {
  const unfinished = "结论\n\n```ts\nconst answer = 42;\n";
  assert.equal(plan(unfinished, {}, { partial: true }).carrier, "inline");
  assert.deepEqual(plan(unfinished).reasons, ["UNCLOSED_CODE_FENCE"]);
});

test("unsupported HTML, local resources and long unbroken lines route to a document", () => {
  assert.deepEqual(plan("<details><summary>更多</summary>内容</details>").reasons, ["UNSUPPORTED_HTML"]);
  assert.deepEqual(plan("<script>alert('x')</script>").reasons, ["UNSUPPORTED_HTML"]);
  assert.deepEqual(plan("<style>body { display: none; }</style>").reasons, ["UNSUPPORTED_HTML"]);
  assert.deepEqual(plan("![本地图](/tmp/result.png)").reasons, ["LOCAL_RESOURCE_REFERENCE"]);
  assert.deepEqual(plan("x".repeat(601)).reasons, ["UNBROKEN_LINE_LIMIT"]);
});

test("document planning is monotonic and preserves a stable reason code", () => {
  const planned = plan("短结果", {}, { documentAlreadyPlanned: true });
  assert.equal(planned.carrier, "summary-file");
  assert.equal(planned.documentPlanned, true);
  assert.deepEqual(planned.reasons, ["DOCUMENT_ALREADY_PLANNED"]);
});

test("stable streaming prefixes omit incomplete lines and open fenced blocks", () => {
  assert.equal(stableMarkdownPrefix("第一行\n第二行尚未完成", 1_000), "第一行");
  assert.equal(stableMarkdownPrefix("第一行\n```ts\nconst x = 1;\n", 1_000), "第一行");
  assert.equal(stableMarkdownPrefix("第一行\n```ts\nconst x = 1;\n```\n", 1_000), "第一行\n```ts\nconst x = 1;\n```");
  assert.ok(Buffer.byteLength(stableMarkdownPrefix("你你\n好好\n", 7), "utf8") <= 7);
});

test("document summaries remove tables and code and obey the configured UTF-8 budget", () => {
  const result = [
    "核心结论。",
    "",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| Bridge | 完成 |",
    "",
    "```ts",
    "const privateDetail = true;",
    "```",
  ].join("\n");
  const summary = buildResultSummary(result, 96);
  assert.match(summary, /核心结论/u);
  assert.match(summary, /result\.md/u);
  assert.doesNotMatch(summary, /Bridge|privateDetail/u);
  assert.ok(Buffer.byteLength(summary, "utf8") <= 96);
});

test("document summaries never echo unsupported HTML or local resource paths", () => {
  const result = [
    "安全结论。",
    "<script>",
    "fetch('/private-endpoint');",
    "</script>",
    "![本地图](/Users/example/private/result.png)",
    "后续说明。",
  ].join("\n");
  const summary = buildResultSummary(result, 256);

  assert.match(summary, /安全结论/u);
  assert.match(summary, /后续说明/u);
  assert.match(summary, /result\.md/u);
  assert.doesNotMatch(summary, /script|fetch|private-endpoint|Users|result\.png/iu);
});
