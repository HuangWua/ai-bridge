// Frozen only for the historic controller tests. Never loaded by the service.
export type BridgeCommand =
  | { type: "help"; detailed: boolean }
  | { type: "projects" }
  | { type: "project"; alias: string }
  | { type: "new-session" }
  | { type: "session" }
  | { type: "sessions" }
  | { type: "resume"; sessionId: string }
  | { type: "archive"; sessionId: string; token?: string }
  | { type: "status"; taskId?: string }
  | { type: "tasks" }
  | { type: "cancel"; taskId?: string }
  | { type: "retry"; taskId: string; freshConversation: boolean }
  | { type: "input"; action: "status" | "send" | "cancel" }
  | { type: "skills" }
  | { type: "tools" }
  | { type: "models"; detailed: boolean }
  | { type: "model"; name?: string }
  | { type: "effort"; name?: string }
  | { type: "use-skill"; name: string }
  | { type: "attachments"; page?: number; textOnly?: boolean }
  | { type: "use-attachment"; attachmentId: string }
  | { type: "clear-attachments"; token?: string; failedOnly?: boolean }
  | { type: "artifacts"; taskId: string }
  | { type: "worktrees" }
  | { type: "cleanup-worktrees"; token?: string; legacy?: boolean }
  | { type: "submit"; prompt: string; mode: "analyze" | "edit" }
  | { type: "approve"; approvalId: string; code: string }
  | { type: "deny"; approvalId: string; code: string }
  | { type: "answer"; approvalId: string; code: string; answer: string }
  | { type: "invalid"; message: string };

function args(text: string): string[] {
  return text.trim().split(/\s+/u).filter(Boolean);
}

const BARE_APPROVAL_DECISIONS = new Set([
  "允许", "允许本次", "同意", "批准", "确认允许",
  "拒绝", "拒绝本次", "不同意", "不允许",
  "approve", "approved", "deny", "denied",
]);

export function isBareApprovalDecision(input: string): boolean {
  const normalized = input.trim().toLowerCase().replace(/[\s。！？!?.]+$/gu, "").replace(/\s+/gu, "");
  return BARE_APPROVAL_DECISIONS.has(normalized);
}

export function parseCommand(input: string): BridgeCommand {
  const text = input.trim();
  if (!text) return { type: "invalid", message: "请输入任务说明。" };
  if (!text.startsWith("/")) return { type: "submit", prompt: text, mode: "analyze" };

  const [name = "", ...rest] = args(text);
  const argument = rest.join(" ").trim();
  switch (name.toLowerCase()) {
    case "/help":
      if (!argument) return { type: "help", detailed: false };
      return argument.toLowerCase() === "all"
        ? { type: "help", detailed: true }
        : { type: "invalid", message: "用法：/help [all]" };
    case "/projects": return { type: "projects" };
    case "/project": return argument ? { type: "project", alias: argument } : { type: "invalid", message: "用法：/project <项目别名>" };
    case "/new": return { type: "new-session" };
    case "/session": return argument ? { type: "invalid", message: "用法：/session" } : { type: "session" };
    case "/sessions": return { type: "sessions" };
    case "/resume": return argument ? { type: "resume", sessionId: argument.toUpperCase() } : { type: "invalid", message: "用法：/resume <会话编号>" };
    case "/archive":
      return (rest.length === 1 || (rest.length === 2 && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(rest[1]!)))
        ? { type: "archive", sessionId: rest[0]!.toUpperCase(), ...(rest[1] ? { token: rest[1]!.toLowerCase() } : {}) }
        : { type: "invalid", message: "用法：/archive <会话编号>；确认归档：/archive <会话编号> <确认码>" };
    case "/status": return { type: "status", ...(argument ? { taskId: argument.toUpperCase() } : {}) };
    case "/tasks": return argument ? { type: "invalid", message: "用法：/tasks" } : { type: "tasks" };
    case "/cancel": return { type: "cancel", ...(argument ? { taskId: argument.toUpperCase() } : {}) };
    case "/retry": return (rest.length === 1 || rest.length === 2 && rest[1]?.toLowerCase() === "new") && /^T-[A-Z0-9-]+$/iu.test(rest[0] ?? "")
      ? { type: "retry", taskId: rest[0]!.toUpperCase(), freshConversation: rest.length === 2 }
      : { type: "invalid", message: "用法：/retry <任务编号> [new]；仅恢复明确尚未启动模型的受阻任务，new 会主动建立新 Codex 上下文。" };
    case "/input":
      if (!argument || argument.toLowerCase() === "status") return { type: "input", action: "status" };
      if (argument.toLowerCase() === "send") return { type: "input", action: "send" };
      if (argument.toLowerCase() === "cancel") return { type: "input", action: "cancel" };
      return { type: "invalid", message: "用法：/input [status|send|cancel]" };
    case "/skills": return { type: "skills" };
    case "/tools": return { type: "tools" };
    case "/models":
      if (!argument) return { type: "models", detailed: false };
      return argument.toLowerCase() === "all"
        ? { type: "models", detailed: true }
        : { type: "invalid", message: "用法：/models [all]" };
    case "/model": return { type: "model", ...(argument ? { name: argument } : {}) };
    case "/effort": return { type: "effort", ...(argument ? { name: argument.toLowerCase() } : {}) };
    case "/use-skill": return argument ? { type: "use-skill", name: argument } : { type: "invalid", message: "用法：/use-skill <技能名>" };
    case "/attachments":
      if (!argument) return { type: "attachments" };
      if (rest[0]?.toLowerCase() === "list" && (rest.length === 1 || (rest.length === 2 && /^[1-9]\d{0,5}$/u.test(rest[1]!)))) {
        return { type: "attachments", page: rest[1] ? Number(rest[1]) : 1, textOnly: true };
      }
      if (rest.length === 2 && rest[0]?.toLowerCase() === "use" && /^F-[A-Z0-9-]+$/iu.test(rest[1]!)) {
        return { type: "use-attachment", attachmentId: rest[1]!.toUpperCase() };
      }
      if (argument.toLowerCase() === "clear") return { type: "clear-attachments" };
      if (argument.toLowerCase() === "clear-failed") return { type: "clear-attachments", failedOnly: true };
      if (rest.length === 2 && rest[0]?.toLowerCase() === "clear" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(rest[1]!)) {
        return { type: "clear-attachments", token: rest[1]!.toLowerCase() };
      }
      return { type: "invalid", message: "用法：/attachments [list [页码]|use <附件编号>|clear|clear-failed]；确认清理：/attachments clear <确认码>" };
    case "/artifacts":
      return rest.length === 1
        ? { type: "artifacts", taskId: rest[0]!.toUpperCase() }
        : { type: "invalid", message: "用法：/artifacts <任务编号>" };
    case "/workspace":
    case "/worktrees": return argument ? { type: "invalid", message: "用法：/workspace" } : { type: "worktrees" };
    case "/cleanup-worktrees":
      if (!argument) return { type: "cleanup-worktrees" };
      if (rest[0]?.toLowerCase() === "legacy") {
        if (rest.length === 1) return { type: "cleanup-worktrees", legacy: true };
        return rest.length === 2 && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(rest[1]!)
          ? { type: "cleanup-worktrees", legacy: true, token: rest[1]!.toLowerCase() }
          : { type: "invalid", message: "用法：/cleanup-worktrees legacy；确认清理：/cleanup-worktrees legacy <确认码>" };
      }
      return rest.length === 1 && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(rest[0]!)
        ? { type: "cleanup-worktrees", token: rest[0]!.toLowerCase() }
        : { type: "invalid", message: "用法：/cleanup-worktrees [legacy]；确认清理：/cleanup-worktrees [legacy] <确认码>" };
    case "/run": return argument ? { type: "submit", prompt: argument, mode: "analyze" } : { type: "invalid", message: "用法：/run <任务说明>" };
    case "/edit": return argument ? { type: "submit", prompt: argument, mode: "edit" } : { type: "invalid", message: "用法：/edit <修改任务说明>" };
    case "/approve":
      return rest.length === 2 && /^\d{6}$/.test(rest[1]!)
        ? { type: "approve", approvalId: rest[0]!.toUpperCase(), code: rest[1]! }
        : { type: "invalid", message: "用法：/approve <审批编号> <一次性码>" };
    case "/deny":
      return rest.length === 2 && /^\d{6}$/.test(rest[1]!)
        ? { type: "deny", approvalId: rest[0]!.toUpperCase(), code: rest[1]! }
        : { type: "invalid", message: "用法：/deny <审批编号> <一次性码>" };
    case "/answer":
      return rest.length >= 3 && /^\d{6}$/.test(rest[1]!)
        ? { type: "answer", approvalId: rest[0]!.toUpperCase(), code: rest[1]!, answer: rest.slice(2).join(" ") }
        : { type: "invalid", message: "用法：/answer <审批编号> <一次性码> <回答>" };
    default: return { type: "invalid", message: `未知指令：${name}。发送 /help 查看可用指令。` };
  }
}

const HELP_LINE_BREAK = "  \n";

function helpGroup(title: string, rows: string[]): string {
  return `**${title}**${HELP_LINE_BREAK}${rows.join(HELP_LINE_BREAK)}`;
}

export const HELP_TEXT = [
  "**✦ Codex 助手**　个人版",
  "直接说需求，默认不修改本地项目文件；外部工具仍受本地精确授权控制。",
  helpGroup("开始任务", [
    "`/run <说明>`　只读分析",
    "`/edit <说明>`　隔离修改",
  ]),
  helpGroup("查看与控制", [
    "`/status [任务号]`　查看状态（默认当前活动任务）",
    "`/cancel [任务号]`　请求停止（默认当前活动任务）",
    "`/retry <任务号> [new]`　恢复准备受阻的请求；new 主动新建 Codex 上下文",
    "`/artifacts <任务号>`　获取成果",
    "`/input [status|send|cancel]`　查看或控制待提交输入",
  ]),
  "输入合并启用时，普通文字会短暂等待继续补充；/run、/edit 或 /input send 立即提交，/input cancel 只放弃未提交输入。",
  helpGroup("项目与设置", [
    "`/projects`　切换项目",
    "`/models`　当前模型与常用选项",
    "`/attachments`　当前会话附件库",
  ]),
  "`/help all`　查看完整指令",
].join("\n\n");

export const HELP_TEXT_FULL = [
  "**✦ Codex 助手**　完整指令",
  "普通文字默认不修改本地项目文件；只有 `/edit` 会进入隔离工作树。外部工具按本地授权执行。",
  helpGroup("任务与成果", [
    "`/run <说明>`　只读分析",
    "`/edit <说明>`　隔离修改",
    "`/status [任务号]`　查看状态（默认当前活动任务）",
    "`/tasks`　最近任务",
    "`/cancel [任务号]`　请求停止（默认当前活动任务）",
    "`/artifacts <任务号>`　获取结果与补丁",
    "`/input [status|send|cancel]`　查看、立即提交或取消待提交输入",
  ]),
  helpGroup("输入合并", [
    "普通文字　短暂静默后自动提交；持续补充也受最长等待限制",
    "`/run`、`/edit`、`/input send`　立即封口并提交当前输入",
    "`/input cancel`　取消未提交输入；已安全接收的附件仍留在会话附件库",
    "仅附件　等待说明到期后只保存附件，不启动 Agent",
  ]),
  helpGroup("项目与会话", [
    "`/projects`　允许项目",
    "`/project <别名>`　切换项目",
    "`/new`　新建会话",
    "`/session`　当前会话、Codex Thread 与工作区",
    "`/sessions`　最近会话",
    "`/resume <会话号>`　恢复会话",
    "`/archive <会话号>`　预览并二次确认归档会话；保留历史资源",
  ]),
  helpGroup("模型与能力", [
    "`/models [all]`　模型与推理档位",
    "`/model [模型|inherit]`　切换模型",
    "`/effort [档位|inherit]`　切换推理强度",
    "`/skills`　当前可用技能",
    "`/use-skill <名称>`　选择技能（重名时用 pluginId::名称）",
    "`/tools`　能力边界",
  ]),
  helpGroup("附件与工作树", [
    "`/attachments`　查看当前会话附件库",
    "`/attachments list [页码]`　分页查看文字清单与完整编号",
    "`/attachments use <附件号>`　让下一任务再次使用历史附件",
    "`/attachments clear`　预览清理会话附件（二次确认）",
    "`/attachments clear-failed`　仅忽略失败/过期项（二次确认）",
    "`/workspace`　当前会话编辑工作区（/worktrees 兼容）",
    "`/cleanup-worktrees`　预览并二次确认清理工作区",
    "`/cleanup-worktrees legacy`　预览并二次确认清理升级前遗留工作树",
  ]),
  helpGroup("任务中的确认", [
    "`/approve <审批号> <一次性码>`　允许本次",
    "`/deny <审批号> <一次性码>`　拒绝本次",
    "`/answer <审批号> <一次性码> <回答>`　回答问题",
  ]),
  "服务重启不会自动执行尚未提交的输入；请核对 /input 后重新发送。新附件保留在当前会话附件库，历史附件可用 /attachments use 明确再次加入。",
].join("\n\n");
