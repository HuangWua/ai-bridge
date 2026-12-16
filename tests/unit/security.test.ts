import assert from "node:assert/strict";
import test from "node:test";
import { isPathInside, safeFilename } from "../../src/security/paths.js";
import { redactObject, redactText, safeError } from "../../src/security/redaction.js";
import { diagnosticError } from "../../src/diagnostics/error.js";
import { truncateUtf8 } from "../../src/utils/text.js";

test("path boundary checks reject siblings", () => {
  assert.equal(isPathInside("/tmp/root", "/tmp/root/a"), true);
  assert.equal(isPathInside("/tmp/root", "/tmp/root-other/a"), false);
  assert.equal(isPathInside("/tmp/root", "/tmp/root/../secret"), false);
});

test("filenames and logs are sanitized", () => {
  assert.equal(safeFilename("../../a:b.txt"), "a_b.txt");
  assert.equal(redactText("Bearer abcdefghijklmnopqrstuvwxyz123456"), "Bearer [REDACTED]");
  assert.equal(redactText("token=top-secret /Users/example/private/config.json"), "token=[REDACTED] <path>");
  assert.equal(redactText("GET https://user:pass@example.com/private?q=secret"), "GET https://example.com/[REDACTED]");
  const operationId = "123e4567-e89b-42d3-a456-426614174000";
  const fingerprint = `sha256:${"a".repeat(64)}`;
  assert.equal(redactText(`${operationId} ${fingerprint}`), `${operationId} ${fingerprint}`);
  assert.deepEqual(redactObject({ token: "secret", nested: { ok: "yes" } }), { token: "[REDACTED]", nested: { ok: "yes" } });
});

test("UTF-8 truncation keeps byte budget", () => {
  const value = truncateUtf8("企业微信".repeat(100), 80, "…");
  assert.ok(Buffer.byteLength(value, "utf8") <= 80);
  assert.ok(value.endsWith("…"));
  assert.ok(Buffer.byteLength(truncateUtf8("企业微信", 4), "utf8") <= 4);
});

test("known runtime error identifiers remain actionable without exempting secrets", () => {
  const code = "CLI_SIGNATURE";
  assert.equal(safeError(new Error(`配置应用失败：${code}`)), `配置应用失败：${code}`);
  assert.equal(redactText("UNKNOWN_PRIVATE_VALUE_WITH_40_CHARACTERS_12345678"), "[REDACTED]");
  assert.equal(redactText(`token=${code}`), "token=[REDACTED]");
  assert.equal(redactText(`Bearer ${code}`), "Bearer [REDACTED]");
  assert.equal(diagnosticError(Object.assign(new Error("failure"), { code: "s".repeat(40) })).code, "[REDACTED]");
  assert.equal(diagnosticError(Object.assign(new Error("failure"), { code })).code, code);
});
