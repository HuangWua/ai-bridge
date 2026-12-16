import type { TaskRecord } from "../../../src/domain/types.js";
import path from "node:path";
import type { AgentItem } from "../../../src/agents/types.js";

export interface MessageActivity {
  id: string;
  text: string;
}

type ActivityState = "started" | "completed";

// Use the provider and tool together so similarly named tools keep their own labels.
const toolActivityLabels = new Map<string, readonly [action: string, step: string]>([
  ["sample-pangu-mcp/search_code", ["搜索源码", "源码搜索"]],
  ["sample-pangu-mcp/read_code", ["读取源码", "源码读取"]],
  ["sample-pangu-mcp/search_tables", ["查找数据表", "数据表检索"]],
  ["sample-pangu-mcp/get_table", ["查看表结构", "表结构查询"]],
  ["sample-pangu-mcp/get_table_relations", ["查看表关联", "表关联查询"]],
  ["sample-pangu-mcp/archery_query", ["查询数据库（Archery）", "数据库查询（Archery）"]],
  ["sample-pangu-mcp/archery_query_tenant", ["查询租户信息（Archery）", "租户信息查询（Archery）"]],
  ["sample-pangu-mcp/archery_describe_table", ["查看表结构（Archery）", "表结构查询（Archery）"]],
  ["sample-pangu-mcp/obs_sls_query", ["检索日志（SLS）", "日志检索（SLS）"]],
  ["sample-pangu-mcp/obs_log_query", ["检索日志", "日志检索"]],
  ["sample-pangu-mcp/obs_log_trace", ["查看请求链路", "请求链路查询"]],
  ["sample-pangu-mcp/obs_kibana_query", ["检索日志（Kibana）", "日志检索（Kibana）"]],
  ["sample-pangu-mcp/choerodon_list_issue", ["搜索工作项（猪齿鱼）", "工作项搜索（猪齿鱼）"]],
  ["sample-pangu-mcp/choerodon_query_issue", ["查看工作项详情（猪齿鱼）", "工作项详情查询（猪齿鱼）"]],
  ["sample-pangu-mcp/choerodon_get_status_map", ["查看工作项状态选项（猪齿鱼）", "工作项状态选项查询（猪齿鱼）"]],
  ["choerodon/get_status_scheme", ["查看项目状态方案（猪齿鱼）", "项目状态方案查询（猪齿鱼）"]],
  ["choerodon/get_task_detail", ["查看工作项详情（猪齿鱼）", "工作项详情查询（猪齿鱼）"]],
  ["mysql/mysql_query", ["查询数据库（MySQL）", "数据库查询（MySQL）"]],
  ["marmot-ops/marmot_module_list", ["查看模块列表（Marmot）", "模块列表查询（Marmot）"]],
  ["marmot-ops/marmot_api_point_list", ["查看接口可挂载点清单（Marmot）", "接口可挂载点清单查询（Marmot）"]],
]);

function boundedIdentifier(value: string | null | undefined): string | null {
  if (!value || /[\\/]/u.test(value)) return null;
  const normalized = value?.trim().replace(/[^\p{L}\p{N}_.:@-]+/gu, " ").replace(/\s+/gu, " ");
  if (!normalized) return null;
  return [...normalized].slice(0, 36).join("");
}

function safeBasename(value: string | null | undefined): string | null {
  if (!value) return null;
  return boundedIdentifier(path.basename(value));
}

function stateVerb(state: ActivityState, running: string, completed: string, failed = "未完成"): string {
  if (state === "started") return running;
  return completed || failed;
}

function completedVerb(item: AgentItem, success: string, failure: string): string {
  if ("status" in item && ["failed", "declined"].includes(String(item.status))) return failure;
  if (item.type === "dynamicToolCall" && item.success === false) return failure;
  return success;
}

function commandSubject(item: Extract<AgentItem, { type: "commandExecution" }>): string | null {
  const action = item.commandActions[0];
  if (!action) return null;
  switch (action.type) {
    case "read": return safeBasename(action.path) ? `读取 ${safeBasename(action.path)}` : "读取项目文件";
    case "listFiles": return safeBasename(action.path) ? `查看 ${safeBasename(action.path)} 目录` : "查看项目目录";
    case "search": return safeBasename(action.path) ? `搜索 ${safeBasename(action.path)}` : "搜索项目内容";
    case "unknown": return null;
  }
}

function toolSubject(namespace: string | null | undefined, tool: string): string {
  const safeNamespace = boundedIdentifier(namespace);
  const safeTool = boundedIdentifier(tool) ?? "工具";
  return safeNamespace ? `${safeNamespace} · ${safeTool}` : safeTool;
}

/**
 * Converts an Agent item into a deliberately low-detail, user-visible activity.
 * Raw commands, queries, arguments, outputs and absolute paths never leave this
 * boundary. The returned label is also bounded before it enters Markdown.
 */
export function messageActivityForItem(
  item: AgentItem,
  state: ActivityState,
  maxCharacters: number,
): MessageActivity | null {
  let text: string | null = null;
  switch (item.type) {
    case "commandExecution": {
      const subject = commandSubject(item);
      text = subject
        ? stateVerb(state, `正在${subject}`, completedVerb(item, `已${subject}`, `${subject}未完成`))
        : stateVerb(state, "正在进行一项本地操作", completedVerb(item, "已完成一项本地操作", "一项本地操作未完成"));
      break;
    }
    case "fileChange": {
      const count = item.changes.length;
      text = stateVerb(state, "正在整理文件变更", completedVerb(item, `已整理 ${count} 项文件变更`, "文件变更未完成"));
      break;
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const namespace = item.type === "mcpToolCall" ? item.server : item.namespace;
      const labels = toolActivityLabels.get(`${namespace}/${item.tool}`);
      if (labels) {
        const [action, step] = labels;
        text = stateVerb(state, `正在${action}`, completedVerb(item, `已完成${step}`, `${step}未完成`));
        break;
      }
      const subject = toolSubject(namespace, item.tool);
      text = stateVerb(state, `正在调用 ${subject}`, completedVerb(item, `已调用 ${subject}`, `${subject} 调用未完成`));
      break;
    }
    case "webSearch":
      text = stateVerb(state, "正在检索公开资料", "已检索公开资料");
      break;
    case "imageView": {
      const name = safeBasename(item.path);
      text = stateVerb(state, name ? `正在查看 ${name}` : "正在查看图片", name ? `已查看 ${name}` : "已查看图片");
      break;
    }
    case "imageGeneration":
      text = stateVerb(state, "正在生成图片", "已生成图片");
      break;
    case "contextCompaction":
      text = stateVerb(state, "正在整理前文", "已整理前文");
      break;
    case "sleep":
      text = stateVerb(state, "正在等待后续步骤", "等待结束，继续处理");
      break;
    default:
      return null;
  }
  return {
    id: String(item.id),
    text: [...text].slice(0, Math.max(1, maxCharacters)).join(""),
  };
}

export function recordRuntimeActivity(runtime: { task: TaskRecord; activityItems: Map<string, string> }, item: AgentItem, state: "started" | "completed"): void {
  const profile = runtime.task.messageSnapshot?.profile?.stream;
  if (!profile || profile.detailLevel !== "activity" || !profile.showToolActivity) return;
  const activity = messageActivityForItem(item, state, profile.maxActivityItemChars);
  if (!activity) return;
  runtime.activityItems.set(activity.id, activity.text);
  while (runtime.activityItems.size > profile.maxActivityItems) {
    const oldest = runtime.activityItems.keys().next().value as string | undefined;
    if (!oldest) break;
    runtime.activityItems.delete(oldest);
  }
}
