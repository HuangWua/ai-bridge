import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeMarkdownForChat } from "../../src/presentation/markdown-safety.js";

test("chat Markdown safety removes active embeds and local resources without changing ordinary formatting", () => {
  const source = [
    "# 检查结果",
    "",
    "| 模块 | 状态 |",
    "| --- | --- |",
    "| bridge | 通过 |",
    "",
    "```ts",
    "const safe = true;",
    "```",
    "<script>fetch('/private')</script>",
    "![本地图](/Users/example/result.png)",
    "[本地文件](file:///tmp/report.md)",
    "[公开文档](https://example.com/report)",
  ].join("\n");

  const sanitized = sanitizeMarkdownForChat(source);

  assert.match(sanitized, /\| 模块 \| 状态 \|/u);
  assert.match(sanitized, /```ts/u);
  assert.match(sanitized, /const safe = true/u);
  assert.match(sanitized, /已移除不安全的嵌入内容/u);
  assert.match(sanitized, /图片“本地图”仅保留在成果文件中/u);
  assert.match(sanitized, /^本地文件$/mu);
  assert.match(sanitized, /\[公开文档\]\(https:\/\/example\.com\/report\)/u);
  assert.doesNotMatch(sanitized, /fetch|Users\/example|file:\/\/\/tmp/iu);
});

test("chat Markdown safety normalizes line endings and strips local HTML resource tags", () => {
  const sanitized = sanitizeMarkdownForChat([
    "第一行\r",
    '<img alt="本地图" src="/tmp/result.png">\r',
    '<a href="/tmp/report.md">本地报告</a>\r',
    "最后一行",
  ].join("\n"));

  assert.equal(sanitized.includes("\r"), false);
  assert.match(sanitized, /本地图仅保留在成果文件中/u);
  assert.match(sanitized, /^本地报告$/mu);
  assert.doesNotMatch(sanitized, /href=|src=|\/tmp\/|<\/a>/u);
});

test("chat Markdown safety blocks active schemes, reference links and local targets containing parentheses", () => {
  const sanitized = sanitizeMarkdownForChat([
    "[click](javascript:alert(1))",
    "![inline](data:image/svg+xml;base64,PHN2Zz4=)",
    "[local](/tmp/report(1).md)",
    "[reference][private]",
    "[private]: file:///tmp/private.md",
    '<a href="javascript:alert(1)">active HTML</a>',
    '<a href="https://example.com" onclick="steal()">safe HTML target</a>',
    '<img src="https://example.com/image.png" onerror="steal()" alt="remote">',
    "[relative](../private/report.md)",
    "[angled](<file:///tmp/private report.md> \"private\")",
    "[public](https://example.com/report(1))",
  ].join("\n"));

  assert.doesNotMatch(sanitized, /javascript:|data:image|file:\/\/|\/tmp\/|\.\.\/|onclick|onerror|steal/iu);
  assert.match(sanitized, /^click$/mu);
  assert.match(sanitized, /图片“inline”仅保留/u);
  assert.match(sanitized, /^local$/mu);
  assert.match(sanitized, /^active HTML$/mu);
  assert.match(sanitized, /\[safe HTML target\]\(https:\/\/example\.com\)/u);
  assert.match(sanitized, /!\[remote\]\(https:\/\/example\.com\/image\.png\)/u);
  assert.match(sanitized, /^relative$/mu);
  assert.match(sanitized, /^angled$/mu);
  assert.match(sanitized, /\[public\]\(https:\/\/example\.com\/report\(1\)\)/u);
});
