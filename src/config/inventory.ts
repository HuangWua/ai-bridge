import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { CodexAppServerClient, type CodexAppServerClientOptions } from "../adapters/codex/client.js";
import { fingerprintInstalledPlugin } from "../adapters/codex/installed-plugin.js";
import { originDigest, registration, serverId, toolId, toolSettings, type MemberToolPolicy, type SharedTool } from "../adapters/codex/member-policy.js";
import { projectSkillSource, sharedSkill, skillKey, SkillSourceError, type SharedSkill } from "../adapters/codex/member-skills.js";
import { taskServer } from "../adapters/codex/task-mcp.js";
import { toolContract } from "../adapters/codex/tool-contract.js";
import type { McpServerStatus } from "../generated/codex/v2/McpServerStatus.js";
import type { SkillMetadata } from "../generated/codex/v2/SkillMetadata.js";
import { canonicalDigest } from "./canonical.js";
import { isCodexManagedMcp, isCodexManagedPlugin } from "./extension-scope.js";
import { checkReadOnlyRoots, probeDirectory, type RootIssue } from "./shared-directories.js";
import { isPathInside } from "../security/paths.js";
import { PluginSourceError, type TrustedPluginFingerprint } from "./plugin-trust.js";
import { validSharingPart, type BridgeConfig } from "./schema.js";

export interface SharingItem {
  kind: "tools" | "skills";
  key: string;
  name: string;
  source: string;
  pluginId: string | null;
  route: "native" | "explicit" | "unavailable";
  pin: string | null;
  review?: string;
  requires: string[];
  status: string;
  selected: boolean;
  verified: boolean;
}
export interface CapabilityInventorySnapshot {
  capturedAt: string;
  sourceRevision: number;
  sourceDigest: string;
  items: SharingItem[];
  warnings: string[];
  notes?: string[];
  rootIssues?: RootIssue[];
}

function sourceIssue(live: McpServerStatus) {
  if (live.environmentId != null && live.environmentId !== "local") return "仅支持本机来源，请在本机 Codex 中核对";
  if (live.runtimeStatus === "disabled") return "服务已停用，请在 Codex 中启用后刷新";
  if (live.authStatus === "notLoggedIn" || live.runtimeStatus === "authenticationRequired") return "请在 Codex 登录此来源后刷新";
  if (live.toolsError != null || live.runtimeStatus === "failed" || live.runtimeStatus === "cancelled")
    return "未能读取工具清单，请在 Codex 测试连接后刷新";
  if (live.runtimeStatus !== null && live.runtimeStatus !== "connected" && !(live.pluginId && live.runtimeStatus === "notStarted"))
    return "服务还未就绪，连接后请刷新";
  return null;
}

function inspectTool(live: McpServerStatus, name: string, raw: Record<string, unknown>, plugin?: TrustedPluginFingerprint) {
  const server = live.name;
  const key = server + "/" + name;
  const tool = live.tools[name];
  const pluginId = live.pluginId;
  if (!tool || tool.name !== name || !serverId.test(server) || server === taskServer || !toolId.test(name)
    || !validSharingPart(server) || !validSharingPart(name)) throw new Error("请核对服务和工具标识是否有效且一致");
  const issue = sourceIssue(live);
  if (issue) throw new Error(issue);
  if (live.resources.length || live.resourceTemplates.length) throw new Error("来源同时开放未授权资源，请使用独立只读来源");
  if (pluginId && !plugin) throw new Error("Codex 未确认插件已安装并启用");
  if (plugin && !Object.hasOwn(plugin.serverDigests, server)) throw new Error("插件清单与 Codex 注册的服务不一致");
  // config/read may omit restrictions in a plugin's own manifest. It can
  // further restrict a native registration, never confer permission by itself.
  if (plugin) {
    const declared = toolSettings(plugin.mcpServers[server]!, name);
    if (!declared.valid) throw new Error("插件已停用此工具");
    if (declared.rule.approval_mode === "prompt") throw new Error("插件要求逐次询问");
    if (declared.mode != null && declared.mode !== "prompt" && declared.mode !== "approve" && declared.mode !== "writes")
      throw new Error("无法确认插件调用策略");
  }
  const reg = registration(raw, server, pluginId, name);
  if (!reg.valid) throw new Error("本机已停用");
  // A reviewable entry is not a grant. First use and changes both require
  // explicit confirmation of this tool's exact pin in preview and apply.
  const hints = tool.annotations;
  if (hints != null && (typeof hints !== "object" || Array.isArray(hints))) throw new Error("工具声明格式无效");
  const flags = hints ?? {};
  const readOnly = flags.readOnlyHint === true && flags.destructiveHint === false;
  const manual = !!plugin && Object.keys(flags).every(name => name === "title");
  if (!readOnly && !manual) throw new Error(flags.readOnlyHint === false || flags.destructiveHint === true
    ? "可能写入或删除数据，不能共享" : "只读声明不完整，请联系来源维护者核实");
  const serviceRead = reg.inheritedPrompt;
  if (reg.mode === "prompt" && !serviceRead) throw new Error("本机要求逐次询问");
  if (!serviceRead && reg.mode !== "approve" && reg.mode !== "writes") throw new Error("无法确认无人值守调用策略");
  const review = manual || serviceRead ? (manual ? "插件未声明只读，请先核实实现和上游账号只允许读取。" : "")
    + (serviceRead ? "确认后，机器人可免询问调用此工具。" : "") : undefined;
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || schema.type !== "object")
    throw new Error("未取得工具原始参数定义");
  const grant: SharedTool = { key, server, name, pluginId, registration: reg.pin, definition: toolContract(tool),
    ...(serviceRead ? { serviceRead: true } : {}), environmentId: live.environmentId ?? null, origin: originDigest(live) };
  const pin = canonicalDigest({ ...grant, route: "native", plugin: plugin?.serverDigests[server] });
  return { grant, pin, review };
}

export async function discoverCapabilities(config: BridgeConfig, client: Pick<CodexAppServerClient,
  "readEffectiveConfig" | "listSkills" | "listInstalledPlugins" | "listMcpServerStatuses">
  & Partial<Pick<CodexAppServerClient, "readInstalledPlugin">>, inspect = true) {
  const cwd = path.join(config.stateDir, "member-contexts");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const sharing = config.members.sharing;
  const warnings: string[] = [];
  const notes: string[] = [];
  const roots = sharing.readOnlyRoots;
  const source = sharing.skillRoot;
  const [rootIssues, folder] = await Promise.all([
    inspect ? checkReadOnlyRoots(roots).then(result => result.issues) : [],
    source ? probeDirectory(projectSkillSource(source).directory) : null,
  ]);
  if (rootIssues.length) warnings.push(rootIssues.length + " 个只读目录不可用，已暂停读取。请在「通用能力」核对。");
  const blocked = (file: string) => rootIssues.some(issue => isPathInside(roots[issue.index]!, file));
  const root = source && folder?.ok && !blocked(source) ? source : null;
  if (source && !root) warnings.push("项目技能目录" + (folder && !folder.ok ? folder.reason : "不可用")
    + "，请检查 .agents/skills，重新选择实际文件夹后刷新。");
  const localOnly = !inspect && !Object.keys(sharing.tools).length
    && Object.keys(sharing.skills).every(key => key.startsWith("user/") || key.startsWith("repo/"));
  // A console scan can show independent healthy sources. Runtime discovery
  // must still enumerate everything needed to disable unselected sources.
  async function scan<T>(request: () => Promise<T[]>, message: string): Promise<T[]> {
    try { return await request(); }
    catch (error) {
      if (!inspect) throw error;
      warnings.push(message);
      return [];
    }
  }
  const installed = localOnly ? [] : await scan(() => client.listInstalledPlugins(root ? [cwd, root] : [cwd],
    count => warnings.push(count + " 个插件市场未加载，请在 Codex 核对来源后刷新。")), "未能读取插件列表，请在 Codex 检查插件后刷新。");
  const plugins = installed.filter(p => p.summary.enabled);
  const invalidSkills = (count: number) => warnings.push(count + " 份技能资料未被 Codex 解析，请检查 SKILL.md 的名称、说明和格式。");
  const [raw, live, normal, fromRoot] = await Promise.all([client.readEffectiveConfig(cwd),
    localOnly ? [] : scan(() => client.listMcpServerStatuses(), "未能读取工具清单，请在 Codex 核对服务连接后刷新。"),
    scan(() => client.listSkills(cwd, invalidSkills), "未能读取本机技能，请检查 Codex 后刷新。"),
    root ? client.listSkills(projectSkillSource(root).cwd, invalidSkills).catch(() => {
      warnings.push("无法核对项目技能，请检查项目和读取权限后刷新。"); return [];
    }) : []]);
  const selectedPlugins = new Map<string, TrustedPluginFingerprint>();
  const pluginErrors = new Map<string, string>();
  const skillsByPath = new Map<string, SkillMetadata>();
  for (const skill of [...normal, ...fromRoot]) skillsByPath.set(skill.path, skill);
  const foundSkills = [...skillsByPath.values()];
  if (inspect) {
    const excluded = foundSkills.filter(s => s.scope === "system" || s.pluginId && isCodexManagedPlugin(s.pluginId)).length;
    const managed = live.filter(s => isCodexManagedMcp(s.name, s.pluginId)).length;
    if (excluded || managed) notes.push("系统和平台托管能力不参与共享，已略过 " + excluded + " 个技能、" + managed + " 个工具来源。");
    for (const { summary, marketplaceName } of installed) {
      if (!summary.enabled && !isCodexManagedPlugin(summary.id, marketplaceName))
        notes.push(summary.id + " · 插件已停用，需在 Codex 启用后刷新。");
    }
    for (const service of live) {
      if (isCodexManagedMcp(service.name, service.pluginId) || Object.keys(service.tools).length) continue;
      warnings.push(service.name + " · " + (sourceIssue(service) ?? "该来源没有列出工具，请在 Codex 核对已启用工具。"));
    }
    for (const [name, entry] of Object.entries(raw.mcp_servers ?? {})) {
      if (!serverId.test(name) || isCodexManagedMcp(name) || live.some(s => s.name === name)) continue;
      if (entry?.enabled === false) notes.push(name + " · 服务已停用，需在 Codex 启用后刷新。");
      else warnings.push(name + " · 已配置但没有返回服务状态，请核对连接后刷新。");
    }
    if (root && !fromRoot.some(s => s.scope === "repo" && !s.pluginId))
      notes.push("所选位置未发现项目技能，请检查项目下的 .agents/skills/技能目录/SKILL.md。");
  }
  for (const entry of plugins) {
    const { summary } = entry;
    if (isCodexManagedPlugin(summary.id, entry.marketplaceName) || pluginErrors.has(summary.id)) continue;
    if (!inspect && !foundSkills.some(s => s.pluginId === summary.id && sharing.skills[skillKey(s)])
      && !live.some(s => s.pluginId === summary.id && Object.keys(s.tools).some(name => sharing.tools[s.name + "/" + name]))) continue;
    try {
      if (plugins.filter(p => p.summary.id === summary.id).length !== 1) throw new PluginSourceError("插件重复注册");
      selectedPlugins.set(summary.id, await fingerprintInstalledPlugin(entry, client));
    } catch (error) {
      const reason = error instanceof PluginSourceError ? error.message : error instanceof SyntaxError ? "插件清单不是有效的 JSON"
        : (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "找不到 Codex 对应的本机插件文件，请检查安装后刷新"
        : "无法核对插件文件，请检查本机安装和读取权限";
      pluginErrors.set(summary.id, reason);
      warnings.push(summary.id + " · " + reason);
    }
  }
  const items = new Map<string, SharingItem>();
  const tools = new Map<string, SharedTool>();
  const skills = new Map<string, SharedSkill>();
  function add(kind: SharingItem["kind"], key: string, pluginId: string | null) {
    const [source, name] = key.split("/") as [string, string];
    const row: SharingItem = { kind, key, source, name, pluginId, status: "来源未发现", route: "unavailable",
      pin: null, requires: [], selected: Object.hasOwn(sharing[kind], key), verified: false };
    items.set(kind + ":" + key, row);
    return row;
  }
  for (const kind of ["skills", "tools"] as const) for (const key of Object.keys(sharing[kind])) add(kind, key, null);
  for (const s of live) {
    if (isCodexManagedMcp(s.name, s.pluginId)) continue;
    for (const name of Object.keys(s.tools)) {
      const key = s.name + "/" + name;
      if (!inspect && !sharing.tools[key]) continue;
      const row = add("tools", key, s.pluginId);
      if (live.filter(e => e.name === s.name).length !== 1) { row.status = "重复注册"; continue; }
      if (s.pluginId && pluginErrors.has(s.pluginId)) { row.status = pluginErrors.get(s.pluginId)!; continue; }
      try {
        const { grant, pin, review } = inspectTool(s, name, raw, selectedPlugins.get(s.pluginId ?? ""));
        Object.assign(row, { pin, review, route: "native" });
        tools.set(key, grant);
      } catch (e) { row.status = (e as Error).message; }
    }
  }
  const enabledKeys = new Set(foundSkills.filter(skill => skill.enabled).map(skillKey));
  for (const skill of foundSkills) {
    if (skill.scope === "system" || skill.pluginId && isCodexManagedPlugin(skill.pluginId)) continue;
    const key = skillKey(skill);
    // One row per key. A disabled copy must not replace the active entry.
    if (!skill.enabled && enabledKeys.has(key)) continue;
    if (!inspect && !sharing.skills[key]) continue;
    const row = add("skills", key, skill.pluginId);
    if (blocked(skill.path)) { row.status = "所在共享目录不可用，请重连后刷新"; continue; }
    if (skill.pluginId && pluginErrors.has(skill.pluginId)) { row.status = pluginErrors.get(skill.pluginId)!; continue; }
    if (foundSkills.some(t => t !== skill && t.name === skill.name && t.enabled)) { row.status = "技能名称冲突，请在 Codex 只启用一个同名来源"; continue; }
    try {
      const entry = await sharedSkill(skill, root, selectedPlugins.get(skill.pluginId ?? ""), sharing.readOnlyRoots);
      skills.set(key, entry);
      Object.assign(row, { pin: entry.pin, requires: entry.requires, route: entry.explicitOnly ? "explicit" : "native" });
    } catch (e) { row.status = e instanceof SkillSourceError ? e.message : "未核实技能来源或完整内容"; }
  }
  const available = new Set<string>();
  for (const row of items.values()) if (row.pin) {
    if (row.selected && row.pin !== sharing[row.kind][row.key]) row.status = "来源或定义变化，需重新确认";
    else {
      row.status = row.review && !row.selected ? "需单独确认" : row.route === "explicit" ? "仅点名" : "原生";
      if (row.selected) {
        row.verified = true;
        if (row.kind === "tools") available.add(row.key);
      }
    }
  }
  // Only dependencies declared by a skill affect its availability.
  const sources = new Set([...available].map(key => key.split("/")[0]!));
  for (const row of items.values()) if (row.kind === "skills" && row.pin) {
    const missing = row.requires.filter(source => !sources.has(source));
    if (missing.length) {
      row.status = "缺少可用依赖 " + missing.join("、");
      row.verified = false;
    }
  }
  const snapshot: CapabilityInventorySnapshot = { capturedAt: new Date().toISOString(), sourceRevision: config.revision,
    sourceDigest: canonicalDigest(config), items: [...items.values()].sort((a, b) => a.key.localeCompare(b.key)),
    warnings: [...new Set(warnings)], ...(notes.length ? { notes } : {}),
    ...(rootIssues.length ? { rootIssues } : {}) };
  const policy: MemberToolPolicy = { cwd, servers: localOnly
    ? Object.keys(raw.mcp_servers ?? {}).filter(name => name !== "codex_apps").map(name => ({ name, pluginId: null }))
    : live.filter(s => s.name !== "codex_apps").map(({ name, pluginId }) => ({ name, pluginId })),
    plugins: plugins.map(p => p.summary.id), skillPaths: [...skillsByPath.keys()],
    skills: [...skills.values()].filter(s => items.get("skills:" + s.key)?.verified),
    tools: [...tools.values()].filter(t => available.has(t.key)) };
  return { snapshot, policy, selectedPlugins };
}

export function validateCapabilitySelections(config: BridgeConfig, snapshot: CapabilityInventorySnapshot, before?: BridgeConfig,
  reviewedToolPins: readonly string[] = []) {
  const errors: string[] = [], warnings: string[] = [];
  if (snapshot.sourceDigest !== canonicalDigest(config) || snapshot.sourceRevision !== config.revision)
    errors.push("共享清单与当前配置草稿不一致");
  for (const kind of ["tools", "skills"] as const) for (const [key, pin] of Object.entries(config.members.sharing[kind])) {
    const row = snapshot.items.find(r => r.kind === kind && r.key === key);
    if (row?.verified && row.pin === pin) {
      if (row.review && before?.members.sharing[kind][key] !== pin) {
        if (!reviewedToolPins.includes(pin)) errors.push(key + " · 请在共享范围中单独确认此工具");
        else warnings.push(key + " · " + row.review);
      }
      continue;
    }
    const unchanged = before?.members.enabled === config.members.enabled && before.members.sharing[kind][key] === pin
      && (kind === "tools" || before.members.sharing.skillRoot === config.members.sharing.skillRoot);
    (unchanged ? warnings : errors).push(key + " · " + (row?.status ?? "未发现"));
  }
  return { errors, warnings };
}

export class CodexCapabilityInventory {
  constructor(private readonly config: BridgeConfig, private readonly logger: Logger,
    private readonly options: CodexAppServerClientOptions = {}) {}
  async inspect(): Promise<CapabilityInventorySnapshot> {
    const client = new CodexAppServerClient(this.config, this.logger, { ...this.options, providerOnly: true });
    try {
      await client.start();
      return (await discoverCapabilities(this.config, client)).snapshot;
    } finally { await client.stop(); }
  }
}
