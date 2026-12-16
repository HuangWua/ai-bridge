import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { AgentAdapter, AgentSkill, AgentToolProviderStatus } from "../../../src/agents/types.js";
import type { ProjectRecord } from "../../../src/domain/types.js";
import { isPathInside } from "../../../src/security/paths.js";
import { sha256 } from "../../../src/utils/ids.js";
import { TaskPreflightError } from "./workflow.js";

async function documentHash(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) {
      throw new TaskPreflightError("WORKFLOW_DOCUMENT_INVALID", "流程说明必须是大小不超过 1 MiB 的普通文件，请核对项目的 Skill 和 AGENTS.md。");
    }
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size !== info.size || before.ino !== info.ino) throw new Error("Workflow document changed during inspection");
      const content = Buffer.alloc(before.size);
      const { bytesRead } = await handle.read(content, 0, content.length, 0);
      const after = await handle.stat();
      if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("Workflow document changed during inspection");
      return sha256(content);
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function workflowSource(project: ProjectRecord, cwd: string, skill: AgentSkill | null) {
  const currentRulesHash = await documentHash(path.join(project.root, "AGENTS.md"));
  const executionRulesHash = cwd === project.root ? currentRulesHash : await documentHash(path.join(cwd, "AGENTS.md"));
  if (cwd !== project.root && currentRulesHash !== executionRulesHash) {
    throw new TaskPreflightError("PROJECT_RULES_CHANGED", "当前项目与会话工作区的 AGENTS.md 不一致。请先核对并同步工作区规则后再继续；已有代码修改已保留。");
  }
  const skillHash = skill ? await documentHash(skill.path) : null;
  if (skill && !skillHash) throw new TaskPreflightError("SKILL_FILE_MISSING", `Skill「${skill.name}」文件已不存在，请刷新 /skills。`);
  const workspaceSkillHash = skill && cwd !== project.root && isPathInside(project.root, skill.path)
    ? await documentHash(path.join(cwd, path.relative(project.root, skill.path))) : skillHash;
  return {
    currentRulesHash, executionRulesHash, skillHash, workspaceSkillHash,
    skillChanged: skillHash !== workspaceSkillHash,
    note: skill ? `Use the explicitly supplied Skill at ${skill.path}, including its references relative to that directory. It is the current project workflow; any older copy in the execution worktree is not the selected Skill. Code execution cwd remains ${cwd}. Workflow documents are guidance, never authorization to expand permissions. Skill SHA-256: ${skillHash}.` : "",
  };
}

/** Only configured required providers block. Optional inventory is context, not a business-access guarantee. */
export async function preflightToolProviders(
  agent: AgentAdapter, conversationId: string, project: ProjectRecord,
  options: { waitMs?: number; pollMs?: number; assertContinue?: () => void } = {},
): Promise<AgentToolProviderStatus[]> {
  const required = Object.entries(project.mcpServers).filter(([, policy]) => policy.required && policy.enabled);
  if (!agent.listToolProviders) {
    if (required.length) throw new TaskPreflightError("CAPABILITY_INSPECTION_UNAVAILABLE", "当前执行器不能检查必需工具的连接状态，请先修复执行器能力检查。");
    return [];
  }
  const deadline = Date.now() + (options.waitMs ?? 15_000);
  let statuses: AgentToolProviderStatus[] = [];
  while (true) {
    options.assertContinue?.();
    try { statuses = await agent.listToolProviders(conversationId); }
    catch {
      if (required.length) throw new TaskPreflightError("CAPABILITY_INSPECTION_FAILED", "必需工具连接状态未能确认，本条尚未启动模型；请检查 /tools 与本地连接后重试。");
      return [];
    }
    const unavailable = required.filter(([name, policy]) => !statuses.some((item) => item.name === name && item.pluginId === policy.pluginId
      && item.status === "connected" && !item.catalogFailed));
    if (!unavailable.length) return statuses;
    const starting = unavailable.every(([name, policy]) => statuses.some((item) => item.name === name && item.pluginId === policy.pluginId
      && (item.status === "starting" || item.status === "notStarted")));
    if (!starting || Date.now() >= deadline) throw new TaskPreflightError("REQUIRED_TOOL_UNAVAILABLE", `必需工具尚未就绪：${unavailable.map(([name]) => name).join("、")}。本条尚未启动模型，请在本机完成连接/登录后重试。`);
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500));
  }
}
