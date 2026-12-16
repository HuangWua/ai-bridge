import type { Tool } from "../../src/generated/codex/Tool.js";
import type { McpServerStatus } from "../../src/generated/codex/v2/McpServerStatus.js";

export function handbook(name = "find_article"): Tool {
  return { name, description: "查询产品手册", inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } };
}
export const registration = { command: "fixture", default_tools_approval_mode: "approve" };

// Pin two real, non-sensitive public tool contracts. All execution below is simulated.
export const samples: Tool[] = [
  {
    "name": "get_status_scheme",
    "inputSchema": {
      "type": "object",
      "properties": {
        "projectId": {
          "type": "string",
          "description": "项目ID"
        }
      },
      "required": [
        "projectId"
      ],
      "additionalProperties": false,
      "$schema": "http://json-schema.org/draft-07/schema#"
    },
    "description": "获取项目状态方案",
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": true
    }
  },
  {
    "name": "marmot_module_list",
    "inputSchema": {
      "$schema": "http://json-schema.org/draft-07/schema#",
      "type": "object",
      "properties": {}
    },
    "description": "读取固定页面字典 SADA.MODULE。返回安全投影；value 是提交值，meaning 是展示值。本工具不接受 lovCode，因此不能变成任意 LOV 代理。",
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": true
    }
  }
];
export function server(name: string, tool: Tool): McpServerStatus {
  return { name, pluginId: null, environmentId: "local", httpOrigin: null, runtimeStatus: "connected",
    authStatus: "unknown", serverInfo: null, serverCapabilities: null, toolsError: null, toolListMeta: null,
    resources: [], resourceTemplates: [], tools: { [tool.name]: structuredClone(tool) } };
}
