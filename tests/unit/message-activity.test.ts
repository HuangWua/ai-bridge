import assert from "node:assert/strict";
import test from "node:test";
import type { AgentItem } from "../../src/agents/types.js";
import type { ThreadItem } from "../../src/generated/codex/v2/ThreadItem.js";
import { messageActivityForItem } from "../legacy/presentation/activity.js";

test("command activity exposes an action and basename but never command, query, output, or full path", () => {
  const item: Extract<ThreadItem, { type: "commandExecution" }> = {
    type: "commandExecution",
    id: "command-1",
    pluginId: null,
    scriptPath: null,
    command: "rg password /Users/private/secret-project --hidden",
    cwd: "/Users/private/secret-project",
    processId: null,
    source: "agent",
    status: "completed",
    commandActions: [{
      type: "search",
      command: "rg password /Users/private/secret-project --hidden",
      query: "password",
      path: "/Users/private/secret-project/src/private.ts",
    }],
    aggregatedOutput: "api_token=never-show-this",
    exitCode: 0,
    durationMs: 10,
  };

  const activity = messageActivityForItem(item, "completed", 72);
  assert.equal(activity?.text, "已搜索 private.ts");
  assert.doesNotMatch(JSON.stringify(activity), /password|secret-project|never-show-this|\/Users\//u);
});

test("unclassified and empty command actions use a neutral label in all existing states", () => {
  const item: Extract<AgentItem, { type: "commandExecution" }> = {
    type: "commandExecution", id: "local", cwd: "/private/project", pluginId: null,
    status: "completed", commandActions: [{ type: "unknown" }],
  };
  for (const commandActions of [item.commandActions, []]) {
    const command = { ...item, commandActions };
    assert.equal(messageActivityForItem(command, "started", 72)?.text, "正在进行一项本地操作");
    assert.equal(messageActivityForItem(command, "completed", 72)?.text, "已完成一项本地操作");
    for (const status of ["failed", "declined"]) {
      assert.equal(messageActivityForItem({ ...command, status }, "completed", 72)?.text, "一项本地操作未完成");
    }
  }
});

test("known tool activities describe the business action without changing failure or fallbacks", () => {
  const archery: Extract<AgentItem, { type: "mcpToolCall" }> = {
    type: "mcpToolCall", id: "query", server: "sample-pangu-mcp", tool: "archery_query",
    pluginId: null, status: "completed", result: null, durationMs: null, error: null,
  };
  assert.equal(messageActivityForItem(archery, "started", 72)?.text, "正在查询数据库（Archery）");
  assert.equal(messageActivityForItem(archery, "completed", 72)?.text, "已完成数据库查询（Archery）");
  assert.equal(messageActivityForItem({ ...archery, status: "failed" }, "completed", 72)?.text, "数据库查询（Archery）未完成");
  assert.equal(messageActivityForItem({ ...archery, server: "other" }, "completed", 72)?.text, "已调用 other · archery_query");
  const logs: AgentItem = {
    type: "dynamicToolCall", id: "logs", namespace: archery.server, tool: "obs_sls_query",
    status: "completed", success: false,
  };
  assert.equal(messageActivityForItem(logs, "started", 72)?.text, "正在检索日志（SLS）");
  assert.equal(messageActivityForItem(logs, "completed", 72)?.text, "日志检索（SLS）未完成");
});

test("猪齿鱼与 Marmot 的只读动态按服务和工具匹配，仅说明查询动作", () => {
  for (const [server, tool, subject] of [
    ["choerodon", "get_status_scheme", "项目状态方案"],
    ["choerodon", "get_task_detail", "工作项详情"],
    ["marmot-ops", "marmot_api_point_list", "接口可挂载点清单"],
  ] as const) {
    const source = server === "choerodon" ? "猪齿鱼" : "Marmot";
    const item: AgentItem = {
      type: "mcpToolCall", id: "read", server, tool, status: "completed",
      pluginId: null, result: null, durationMs: null, error: null,
    };
    assert.equal(messageActivityForItem(item, "started", 72)?.text, `正在查看${subject}（${source}）`);
    assert.equal(messageActivityForItem(item, "completed", 72)?.text, `已完成${subject}查询（${source}）`);
    assert.equal(messageActivityForItem({ ...item, status: "failed" }, "completed", 72)?.text, `${subject}查询（${source}）未完成`);
    assert.equal(messageActivityForItem({ ...item, server: "other" }, "completed", 72)?.text, `已调用 other · ${tool}`);
  }
});

test("MCP and dynamic activities expose bounded identifiers but never arguments or results", () => {
  const mcp = {
    type: "mcpToolCall",
    environmentId: null,
    id: "mcp-1",
    server: "mysql-prod",
    tool: "query",
    status: "failed",
    arguments: { sql: "select secret from credentials" },
    appContext: null, mcpAppUi: null,
    pluginId: null,
    readOnlyHint: true,
    result: null,
    error: { message: "token=never-show" },
    durationMs: 4,
  } as Extract<ThreadItem, { type: "mcpToolCall" }>;
  const dynamic = {
    type: "dynamicToolCall",
    id: "dynamic-1",
    namespace: "company.tools",
    tool: "lookup_customer",
    arguments: { customer: "private-name" },
    status: "completed",
    contentItems: [{ type: "inputText", text: "private-result" }],
    success: true,
    durationMs: 8,
  } as Extract<ThreadItem, { type: "dynamicToolCall" }>;

  const rendered = [
    messageActivityForItem(mcp, "completed", 72)?.text,
    messageActivityForItem(dynamic, "completed", 72)?.text,
  ].join("\n");
  assert.match(rendered, /mysql-prod · query 调用未完成/u);
  assert.match(rendered, /已调用 company\.tools · lookup_customer/u);
  assert.doesNotMatch(rendered, /select secret|credentials|never-show|private-name|private-result/u);
});

test("tool identifiers cannot smuggle an absolute path into visible activity", () => {
  const item = {
    type: "dynamicToolCall",
    id: "dynamic-path",
    namespace: "/Users/private/secret-project",
    tool: "read/private-file",
    arguments: {},
    status: "completed",
    contentItems: [],
    success: true,
    durationMs: 1,
  } as Extract<ThreadItem, { type: "dynamicToolCall" }>;

  const rendered = messageActivityForItem(item, "completed", 120)?.text ?? "";
  assert.equal(rendered, "已调用 工具");
  assert.doesNotMatch(rendered, /Users|private|secret-project/u);
});

test("activity labels are Unicode-bounded and unsupported items stay private", () => {
  const item = {
    type: "mcpToolCall",
    id: "mcp-long",
    server: "数据库".repeat(30),
    tool: "查询工具".repeat(30),
    status: "inProgress",
    arguments: {},
    appContext: null, mcpAppUi: null,
    pluginId: null,
    readOnlyHint: true,
    result: null,
    error: null,
    durationMs: null,
  } as Extract<ThreadItem, { type: "mcpToolCall" }>;
  const rendered = messageActivityForItem(item, "started", 24);
  assert.equal([...(rendered?.text ?? "")].length, 24);
  assert.equal(messageActivityForItem({ type: "reasoning", id: "r", summary: ["private"], content: ["private"] }, "completed", 72), null);
});
