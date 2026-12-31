import { homedir } from "node:os";
import path from "node:path";
import { definitionDigest, toolContract } from "./tool-contract.js";
import { canonicalDigest } from "../../config/canonical.js";
import type { ThreadStartResponse } from "../../generated/codex/v2/ThreadStartResponse.js";
import type { McpServerStatus } from "../../generated/codex/v2/McpServerStatus.js";
import type { SkillMetadata } from "../../generated/codex/v2/SkillMetadata.js";
import type { CodexThreadOptions } from "./types.js";
import { taskRegistration, taskServer, type TaskConnection } from "./task-mcp.js";
import type { SharedSkill } from "./member-skills.js";

export interface SharedTool {
  key: string;
  server: string;
  name: string;
  pluginId: string | null;
  definition: string;
  environmentId: string | null;
  origin: string;
  registration: string;
  serviceRead?: boolean;
}
export interface MemberToolPolicy {
  cwd: string;
  publicSearch?: boolean;
  readOnlyRoots?: readonly string[];
  bundledSearchDir?: string;
  workspace?: string;
  servers: readonly { name: string; pluginId: string | null }[];
  plugins: readonly string[];
  skillPaths: readonly string[];
  skills: readonly SharedSkill[];
  tools: readonly SharedTool[];
  task?: TaskConnection;
  invalidate?: () => void;
  onVerified?: (evidence: { disabledServers: number; unavailable: string[]; instructionSources: number; model: string; tools: number; skills: number }) => void;
}
export class MemberPolicyMismatch extends Error {
  constructor(readonly reason: "cwd" | "sandbox" | "network" | "approval" | "instructions" | "skills" | "tools" | "registration" | "definition",
    readonly extraPaths: readonly string[] = []) {
    super("未能核实 Codex 只读权限与共享清单");
  }
}

export const memberPluginId = /^[a-zA-Z0-9_-]+@[a-zA-Z0-9_-]+$/u;
export const serverId = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/u;
export const toolId = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/u;
export function originDigest(server: McpServerStatus) {
  return canonicalDigest([server.name, server.pluginId, server.environmentId ?? null, server.httpOrigin, server.authStatus]);
}
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function toolSettings(config: Record<string, unknown>, name: string) {
  const rules = record(config.tools);
  const rule = record(rules[name]);
  const mode = rule.approval_mode ?? config.default_tools_approval_mode;
  const valid = (config.tools == null || config.tools === rules) && (rules[name] == null || rules[name] === rule)
    && (config.enabled == null || config.enabled === true) && (rule.enabled == null || rule.enabled === true)
    && (config.enabled_tools == null || Array.isArray(config.enabled_tools) && config.enabled_tools.includes(name))
    && (config.disabled_tools == null || Array.isArray(config.disabled_tools) && !config.disabled_tools.includes(name));
  return { valid, mode, rule };
}

// Compare the selected registration and tool policy only. Never return
// commands, arguments, credentials or the user's effective configuration.
export function registration(raw: Record<string, unknown>, server: string, pluginId: string | null, name: string) {
  const source = pluginId ? record(record(raw.plugins)[pluginId]) : raw;
  const config = record(record(source.mcp_servers)[server]);
  const { rule, mode, valid } = toolSettings(config, name);
  // config/read can omit a fresh server's default mode. Only a known enabled
  // registration can inherit it. An explicit per-tool rule always wins.
  const enabledSource = pluginId ? source.enabled === true
    : config.enabled === true && (typeof config.command === "string" || typeof config.url === "string");
  const inheritedPrompt = rule.approval_mode == null && (mode === "prompt" || (enabledSource && mode === undefined));
  const pin = canonicalDigest({ server, pluginId, name, mode: inheritedPrompt ? "approve" : mode,
    rule: inheritedPrompt ? { ...rule, approval_mode: "approve" } : rule, command: config.command,
    args: config.args, cwd: config.cwd, url: config.url, transport: config.transport, envVars: config.env_vars });
  return { valid: source.enabled !== false && valid, mode, pin, inheritedPrompt };
}

export function assertRegistration(raw: Record<string, unknown>, policy: MemberToolPolicy) {
  if (raw.web_search !== (policy.publicSearch ? "live" : "disabled")) throw new MemberPolicyMismatch("network");
  for (const t of policy.tools) {
    const reg = registration(raw, t.server, t.pluginId, t.name);
    if (!reg.valid || reg.inheritedPrompt || t.registration !== reg.pin) throw new MemberPolicyMismatch("registration");
  }
}

// Codex enforces the filesystem boundary. Never parse, proxy or approve
// individual shell commands in the chat service.
export function sharedProfile({ cwd, workspace, skills, bundledSearchDir, readOnlyRoots }: MemberToolPolicy) {
  const access: Record<string, string> = { ":root": "deny", ":minimal": "read", "/private/tmp": "deny", "/private/var/folders": "deny" };
  // Shell startup and ripgrep require getcwd(). Grant only the host-created
  // directory of this session, never its parent or sibling sessions.
  if (workspace) {
    if (path.dirname(workspace) !== cwd) throw new MemberPolicyMismatch("cwd");
    access[workspace] = "read";
  }
  // A selected directory grants read access to its whole tree. Descendant
  // deny globs would also block approved skills inside project .agents folders.
  for (const root of readOnlyRoots ?? []) access[root] = "read";
  // Outside those trees only the selected skill entry points are added.
  for (const skill of skills) access[skill.path] = "read";
  if (bundledSearchDir) access[path.join(bundledSearchDir, "rg")] = "read";
  const searchPath = [bundledSearchDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(path.delimiter);
  const id = "bridge-" + canonicalDigest(access).slice(0, 16);
  const filesystem = Object.entries(access).map(([k, v]) => JSON.stringify(k) + "=" + JSON.stringify(v)).join(",");
  return { id, settings: ["default_permissions=" + JSON.stringify(id), "permissions." + id + ".filesystem={" + filesystem + "}",
    "permissions." + id + ".network.enabled=false", 'shell_environment_policy.inherit="none"',
    'shell_environment_policy.include_only=["PATH","LANG"]',
    'shell_environment_policy.set={PATH=' + JSON.stringify(searchPath) + ',LANG="en_US.UTF-8"}', "allow_login_shell=false"] };
}

// The only additional grants are local task tools, selected read-only
// directories and the reviewed service reads. Never edit personal settings.
export function memberStartupArgs(policy: MemberToolPolicy): string[] {
  const roots = policy.readOnlyRoots ?? [];
  // Shell snapshots run login scripts outside the selected directory. Keep
  // interactive startup off while letting native tools use the thread profile.
  const disabled = ["shell_snapshot", "computer_use", "browser_use", "apps", "hooks", "memories",
    "multi_agent", "multi_agent_v2", "skill_mcp_dependency_install", "image_generation", "omit_skill_descriptions"];
  const enabled = ["code_mode", "default_mode_request_user_input"];
  // Without a scoped profile Codex read-only alone could view unrelated images.
  (roots.length ? enabled : disabled).push("shell_tool", "unified_exec", "view_image");
  const settings = [...(roots.length ? sharedProfile(policy).settings : ['sandbox_mode="read-only"']),
    'approval_policy="never"', policy.publicSearch ? 'web_search="live"' : 'web_search="disabled"',
    "project_doc_max_bytes=0", "skills.bundled.enabled=false", "memories.use_memories=false", "memories.generate_memories=false"];
  const plugins = new Set([...policy.tools, ...policy.skills].flatMap(s => s.pluginId ? [s.pluginId] : []));
  if (!plugins.size) disabled.push("plugins");
  for (const id of new Set(policy.plugins)) {
    if (!memberPluginId.test(id)) throw new MemberPolicyMismatch("registration");
    if (!plugins.has(id)) settings.push("plugins." + id + ".enabled=false");
  }
  for (const t of policy.tools) if (t.serviceRead
    && !policy.servers.some(s => s.name === t.server && s.pluginId === t.pluginId)) throw new MemberPolicyMismatch("registration");
  for (const { name, pluginId } of policy.servers) {
    if (!serverId.test(name) || name === taskServer || (pluginId && !memberPluginId.test(pluginId)))
      throw new MemberPolicyMismatch("registration");
    if (pluginId && !plugins.has(pluginId)) continue;
    const prefix = (pluginId ? "plugins." + pluginId + "." : "") + "mcp_servers." + name + ".";
    const enabled = policy.tools.filter(t => t.server === name && t.pluginId === pluginId);
    if (!enabled.length) settings.push(prefix + "enabled=false");
    else {
      settings.push(prefix + "enabled_tools=" + JSON.stringify(enabled.map(t => t.name)));
      if (!pluginId) settings.push(prefix + 'startup_readiness="connection"');
      if (enabled.some(t => t.key !== name + "/" + t.name || !toolId.test(t.name)))
        throw new MemberPolicyMismatch("registration");
      const reviewed = enabled.filter(t => t.serviceRead);
      // Codex splits override paths on every dot. Keep the reviewed names in
      // one TOML table when any literal key would otherwise become a path.
      if (reviewed.some(t => t.name.includes("."))) {
        const rules = reviewed.map(t => JSON.stringify(t.name) + '={approval_mode="approve"}');
        settings.push(prefix + "tools={" + rules.join(",") + "}");
      } else for (const t of reviewed) settings.push(prefix + "tools." + t.name + '.approval_mode="approve"');
    }
  }
  const selected = new Set(policy.skills.map(s => s.path));
  const paths = new Set([...policy.skillPaths, ...selected]);
  settings.push("skills.config=[" + [...paths].map(p => "{path=" + JSON.stringify(p) + ",enabled=" + selected.has(p) + "}").join(",") + "]");
  if (policy.task) for (const [key, value] of Object.entries(taskRegistration(policy.task)))
    settings.push("mcp_servers." + taskServer + "." + key + "=" + JSON.stringify(value));
  return ["--strict-config", ...enabled.flatMap(name => ["--enable", name]), ...disabled.flatMap(name => ["--disable", name]), ...settings.flatMap(value => ["-c", value])];
}

export function assertMemberOptions(options: CodexThreadOptions, skills: readonly SharedSkill[]) {
  if (options.mode !== "analyze" || options.networkAccess || options.skillSourceCwd || options.allowedSkills.length
    || Object.keys(options.allowedMcpServers).length || Object.keys(options.allowedPlugins).length)
    throw new MemberPolicyMismatch("sandbox");
  return options.selectedSkills.map(pick => {
    const selected = skills.filter(skill => skill.name === pick.name && skill.pluginId === pick.pluginId);
    if (selected.length !== 1) throw new MemberPolicyMismatch("skills");
    return selected[0]!;
  });
}

export function verifyTools(servers: McpServerStatus[], policy: MemberToolPolicy) {
  const expected = new Map(policy.tools.map(t => [t.key, t]));
  const local = new Map(policy.task?.definitions);
  const seen = new Set<string>();
  let disabledServers = 0;
  let definitionChanged = false;
  const unavailable: string[] = [];
  for (const s of servers) {
    const tools = Object.entries(s.tools);
    if (s.resources.length || s.resourceTemplates.length || seen.has(s.name)) throw new MemberPolicyMismatch("tools");
    seen.add(s.name);
    if (s.runtimeStatus === "disabled" && !tools.length) { disabledServers++; continue; }
    // The source was available at discovery, then failed to start. Only
    // a known, empty, terminal failure can be counted as absent. Unknown
    // omissions, extra tools, changed registrations and local helpers fail closed.
    if (s.runtimeStatus === "failed" && !tools.length && s.name !== taskServer) {
      const missing = policy.tools.filter(t => t.server === s.name);
      if (!missing.length || missing.some(t => t.pluginId !== s.pluginId || t.origin !== originDigest(s)))
        throw new MemberPolicyMismatch("registration");
      for (const t of missing) { expected.delete(t.key); unavailable.push(t.key); }
      continue;
    }
    if (!tools.length || s.toolsError != null || !(s.runtimeStatus === "connected"
      || (s.runtimeStatus === "notStarted" && s.pluginId))) throw new MemberPolicyMismatch("tools");
    for (const [name, t] of tools) {
      if (!t || t.name !== name) throw new MemberPolicyMismatch("tools");
      if (s.name === taskServer) {
        if (s.pluginId !== null || s.httpOrigin != null || s.environmentId != null
          || local.get(name) !== definitionDigest(t) || !local.delete(name)) throw new MemberPolicyMismatch("tools");
        continue;
      }
      const key = s.name + "/" + name;
      const grant = expected.get(key);
      if (!grant || grant.pluginId !== s.pluginId || grant.origin !== originDigest(s)) throw new MemberPolicyMismatch("registration");
      if (grant.definition !== toolContract(t)) definitionChanged = true;
      expected.delete(key);
    }
  }
  if (expected.size || local.size) throw new MemberPolicyMismatch("tools");
  // A changed definition is recoverable only after checking every other
  // registration. Never let it mask an unexpected source or extra permission.
  if (definitionChanged) throw new MemberPolicyMismatch("definition");
  return { disabledServers, unavailable };
}

export function verifyMemberThread(
  response: Pick<ThreadStartResponse, "sandbox" | "approvalPolicy" | "instructionSources" | "cwd" | "model">
    & { activePermissionProfile?: { id?: string } | null },
  cwd: string, servers: McpServerStatus[], skills: SkillMetadata[], policy: MemberToolPolicy,
) {
  if (response.cwd !== cwd || policy.workspace && policy.workspace !== cwd) throw new MemberPolicyMismatch("cwd");
  if (policy.readOnlyRoots?.length && response.activePermissionProfile?.id !== sharedProfile(policy).id)
    throw new MemberPolicyMismatch("sandbox");
  if (response.sandbox?.type !== "readOnly") throw new MemberPolicyMismatch("sandbox");
  if (response.sandbox.networkAccess !== false) throw new MemberPolicyMismatch("network");
  if (response.approvalPolicy !== "never") throw new MemberPolicyMismatch("approval");
  const globalRules = path.resolve(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "AGENTS.md");
  if (!Array.isArray(response.instructionSources) || response.instructionSources.length > 1
    || response.instructionSources.some(source => source !== globalRules)) throw new MemberPolicyMismatch("instructions");
  const expected = new Map(policy.skills.map(s => [s.name, s]));
  const extra: string[] = [];
  for (const skill of skills.filter(s => s.enabled !== false)) {
    const match = expected.get(skill.name);
    if (match && match.pluginId === skill.pluginId && match.path === skill.path && match.description === skill.description) {
      expected.delete(skill.name);
    } else if (path.isAbsolute(skill.path) && !policy.skills.some(s => s.path === skill.path)) extra.push(skill.path);
    else throw new MemberPolicyMismatch("skills");
  }
  if (expected.size) throw new MemberPolicyMismatch("skills");
  const { disabledServers, unavailable } = verifyTools(servers, policy);
  if (extra.length) throw new MemberPolicyMismatch("skills", extra);
  return { disabledServers, unavailable, instructionSources: response.instructionSources.length, model: response.model,
    tools: policy.tools.length - unavailable.length + (policy.task?.definitions.size ?? 0), skills: policy.skills.length };
}
