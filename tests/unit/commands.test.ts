import assert from "node:assert/strict";
import test from "node:test";
import { HELP_TEXT, HELP_TEXT_FULL, isBareApprovalDecision, parseCommand as parseHistoricalCommand } from "../legacy/domain/commands.js";

import { parseCommand } from "../../src/domain/commands.js";

test("private chat preserves the original multiline request and never parses approval or project actions", () => {
  const text = "先读第一张表\n  保留  两个空格";
  for (const prompt of [text, "/run " + text]) assert.deepEqual(parseCommand(prompt), { type: "submit", prompt: text });
  for (const input of ["同意", "允许本次", "不同意", "拒绝"]) assert.deepEqual(parseCommand(input), { type: "submit", prompt: input });
  for (const value of ["/approve A-1 123456", "/deny A-1 123456", "/answer A-1 123456 yes", "/edit x", "/model test",
    "/effort high", "/projects", "/project a", "/cleanup-worktrees", "/workspace", "/tasks", "/retry T-1", "/archive S-1"])
    assert.deepEqual(parseCommand(value), { type: "invalid" });
});

test("private chat accepts current conversation controls and scoped file references", () => {
  for (const value of ["session", "sessions", "skills", "help"]) assert.deepEqual(parseCommand("/" + value), { type: value });
  assert.deepEqual(parseCommand("/new"), { type: "new-session" });
  assert.deepEqual(parseCommand("/resume s-test"), { type: "resume", sessionId: "S-TEST" });
  assert.deepEqual(parseCommand("/use-skill plugin::read"), { type: "use-skill", name: "plugin::read" });
  assert.deepEqual(parseCommand("/status t-1"), { type: "status", taskId: "T-1" });
  assert.deepEqual(parseCommand("/cancel"), { type: "cancel" });
  assert.deepEqual(parseCommand("/input SEND"), { type: "input", action: "send" });
  assert.deepEqual(parseCommand("/attachments list 2"), { type: "attachments", page: 2 });
  assert.deepEqual(parseCommand("/attachments use f-a1"), { type: "use-attachment", attachmentId: "F-A1" });
  assert.deepEqual(parseCommand("/artifacts t-1"), { type: "artifacts", taskId: "T-1" });
  for (const invalid of ["/run", "/input nope", "/new unrelated", "/attachments use ../tmp", "/attachments list 0",
    "/attachments list 2 extra", "/attachments list 01", "/attachments list 1000000", "/attachments clear-failed"])
    assert.deepEqual(parseCommand(invalid), { type: "invalid" });
});

// Prior controller fixtures below retain their original protocol.
function hasCollapsingLineBreak(value: string): boolean {
  const lines = value.split("\n");
  return lines.some((line, index) => line !== "" && lines[index + 1] !== "" && index < lines.length - 1 && !line.endsWith("  "));
}

test("plain text is a read-only task", () => {
  assert.deepEqual(parseHistoricalCommand("分析这个项目"), { type: "submit", prompt: "分析这个项目", mode: "analyze" });
});

test("bare approval words can be intercepted contextually without weakening explicit commands", () => {
  for (const value of ["允许", "同意。", "批准!", "拒绝本次", "APPROVE"]) {
    assert.equal(isBareApprovalDecision(value), true, value);
  }
  for (const value of ["/run 允许", "允许这个项目读取配置", "好", "查看状态"]) {
    assert.equal(isBareApprovalDecision(value), false, value);
  }
});

test("help has a compact mobile view and an explicit full view", () => {
  assert.deepEqual(parseHistoricalCommand("/help"), { type: "help", detailed: false });
  assert.deepEqual(parseHistoricalCommand("/help all"), { type: "help", detailed: true });
  assert.equal(parseHistoricalCommand("/help extra").type, "invalid");
  assert.equal(hasCollapsingLineBreak(HELP_TEXT), false);
  assert.equal(hasCollapsingLineBreak(HELP_TEXT_FULL), false);
  assert.match(HELP_TEXT, /\/input send/u);
  assert.match(HELP_TEXT_FULL, /仅附件/u);
  assert.match(HELP_TEXT_FULL, /服务重启不会自动执行/u);
});

test("edit requires an explicit command", () => {
  assert.deepEqual(parseHistoricalCommand("/edit 修复测试"), { type: "submit", prompt: "修复测试", mode: "edit" });
  assert.equal(parseHistoricalCommand("/edit").type, "invalid");
});

test("approval commands are strict", () => {
  assert.deepEqual(parseHistoricalCommand("/approve a-1 123456"), { type: "approve", approvalId: "A-1", code: "123456" });
  assert.equal(parseHistoricalCommand("/approve a-1").type, "invalid");
  assert.equal(parseHistoricalCommand("/approve a-1 abcdef").type, "invalid");
  assert.deepEqual(parseHistoricalCommand("/answer a-1 123456 yes please"), {
    type: "answer", approvalId: "A-1", code: "123456", answer: "yes please",
  });
});

test("task artifacts and attachment cleanup commands are explicit", () => {
  assert.deepEqual(parseHistoricalCommand("/tasks"), { type: "tasks" });
  assert.deepEqual(parseHistoricalCommand("/artifacts t-1"), { type: "artifacts", taskId: "T-1" });
  assert.deepEqual(parseHistoricalCommand("/attachments clear"), { type: "clear-attachments" });
  assert.equal(parseHistoricalCommand("/attachments remove").type, "invalid");
  assert.deepEqual(parseHistoricalCommand("/attachments clear-failed"), { type: "clear-attachments", failedOnly: true });
  const token = "bfbdfbce-321a-4f78-bd0f-528c75aab8ef";
  assert.deepEqual(parseHistoricalCommand(`/attachments clear ${token}`), { type: "clear-attachments", token });
  for (const text of ["/attachments clear yes", `/attachments clear ${token} extra`, `/attachments clear-failed ${token}`]) {
    assert.equal(parseHistoricalCommand(text).type, "invalid");
  }
});

test("input batch controls are scope-local and strict", () => {
  assert.deepEqual(parseHistoricalCommand("/input"), { type: "input", action: "status" });
  assert.deepEqual(parseHistoricalCommand("/input status"), { type: "input", action: "status" });
  assert.deepEqual(parseHistoricalCommand("/input send"), { type: "input", action: "send" });
  assert.deepEqual(parseHistoricalCommand("/input CANCEL"), { type: "input", action: "cancel" });
  for (const value of ["/input now", "/input send extra", "/input S-OTHER"]) {
    assert.equal(parseHistoricalCommand(value).type, "invalid", value);
  }
});

test("attachment text pagination is explicit and rejects invalid or unbounded pages", () => {
  assert.deepEqual(parseHistoricalCommand("/attachments"), { type: "attachments" });
  assert.deepEqual(parseHistoricalCommand("/attachments list"), { type: "attachments", page: 1, textOnly: true });
  assert.deepEqual(parseHistoricalCommand("/attachments list 2"), { type: "attachments", page: 2, textOnly: true });
  for (const page of ["0", "-1", "1.5", "1e3", "Infinity", "1000000", "2 extra", "clear", "01"]) {
    assert.equal(parseHistoricalCommand(`/attachments list ${page}`).type, "invalid", page);
  }
});

test("model, reasoning and worktree management commands are explicit", () => {
  assert.deepEqual(parseHistoricalCommand("/models"), { type: "models", detailed: false });
  assert.deepEqual(parseHistoricalCommand("/models all"), { type: "models", detailed: true });
  assert.deepEqual(parseHistoricalCommand("/model gpt-test"), { type: "model", name: "gpt-test" });
  assert.deepEqual(parseHistoricalCommand("/model"), { type: "model" });
  assert.deepEqual(parseHistoricalCommand("/effort HIGH"), { type: "effort", name: "high" });
  assert.deepEqual(parseHistoricalCommand("/worktrees"), { type: "worktrees" });
  assert.deepEqual(parseHistoricalCommand("/cleanup-worktrees"), { type: "cleanup-worktrees" });
  assert.deepEqual(parseHistoricalCommand("/cleanup-worktrees legacy"), { type: "cleanup-worktrees", legacy: true });
  assert.deepEqual(parseHistoricalCommand("/cleanup-worktrees legacy 12345678-1234-1234-1234-123456789abc"), {
    type: "cleanup-worktrees", legacy: true, token: "12345678-1234-1234-1234-123456789abc",
  });
  assert.equal(parseHistoricalCommand("/models extra").type, "invalid");
  assert.equal(parseHistoricalCommand("/cleanup-worktrees now").type, "invalid");
});
