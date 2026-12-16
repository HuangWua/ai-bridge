import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { CodexAppServerClient, type CodexAppServerClientOptions } from "../adapters/codex/client.js";
import { originDigest, registration, serverId, type MemberToolPolicy, type SharedTool } from "../adapters/codex/member-policy.js";
import { sharedSkill, skillKey, SkillSourceError, type SharedSkill } from "../adapters/codex/member-skills.js";
import { taskServer } from "../adapters/codex/task-mcp.js";
import { toolContract } from "../adapters/codex/tool-contract.js";
import type { McpServerStatus } from "../generated/codex/v2/McpServerStatus.js";
import type { SkillMetadata } from "../generated/codex/v2/SkillMetadata.js";
import { canonicalDigest } from "./canonical.js";
import { isCodexManagedMcp, isCodexManagedPlugin } from "./extension-scope.js";
import { fingerprintLocalPlugin, type TrustedPluginFingerprint } from "./plugin-trust.js";
import type { BridgeConfig } from "./schema.js";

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
}

function inspectTool(live: McpServerStatus, name: string, raw: Record<string, unknown>, selected: boolean, plugin?: TrustedPluginFingerprint) {
  const server = live.name;
  const key = server + "/" + name;
  const tool = live.tools[name];
  const pluginId = live.pluginId;
  if (!tool || tool.name !== name || !serverId.test(server) || server === taskServer || !serverId.test(name)
    || live.toolsError != null || live.authStatus === "notLoggedIn" || (live.environmentId != null && live.environmentId !== "local")
    || !(live.runtimeStatus === null || live.runtimeStatus === "connected" || (pluginId && live.runtimeStatus === "notStarted")))
    throw new Error("来源未就绪或注册不唯一");
  if (live.resources.length || live.resourceTemplates.length) throw new Error("来源同时开放了未授权资源");
  if (pluginId && (!plugin || !Object.hasOwn(plugin.mcpServers, server))) throw new Error("未能核对本地插件");
  const reg = registration(raw, server, pluginId, name);
  if (!reg.valid) throw new Error("本机已停用");
  // Exceptional grants can only be renewed for an existing selection.
  // Discovery alone never permits a new unmarked or interactive tool.
  const hints = tool.annotations;
  if (hints != null && (typeof hints !== "object" || Array.isArray(hints))) throw new Error("工具声明格式无效");
  const flags = hints ?? {};
  const readOnly = flags.readOnlyHint === true && flags.destructiveHint === false;
  const manual = selected && plugin && Object.keys(flags).every(name => name === "title");
  const serviceRead = selected && readOnly && reg.inheritedPrompt;
  if (reg.mode === "prompt" && !serviceRead) throw new Error("本机要求逐次询问");
  if (!serviceRead && reg.mode !== "approve" && reg.mode !== "writes") throw new Error("无法确认无人值守调用策略");
  if (!readOnly && !manual) throw new Error("未核实为可共享的只读操作");
  const review = manual ? "来源未声明只读。重新确认前请核实此工具及上游账号只允许读取。"
    : serviceRead ? "继承本机默认询问。重新确认即允许机器人单独免询问调用此只读工具。" : undefined;
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || schema.type !== "object")
    throw new Error("未取得工具原始参数定义");
  const grant: SharedTool = { key, server, name, pluginId, registration: reg.pin, definition: toolContract(tool),
    ...(serviceRead ? { serviceRead: true } : {}), environmentId: live.environmentId ?? null, origin: originDigest(live) };
  const pin = canonicalDigest({ ...grant, route: "native", plugin: plugin?.serverDigests[server] });
  return { grant, pin, review };
}

export async function discoverCapabilities(config: BridgeConfig, client: Pick<CodexAppServerClient,
  "readEffectiveConfig" | "listSkills" | "listInstalledPlugins" | "listMcpServerStatuses">, inspect = true) {
  const cwd = path.join(config.stateDir, "member-contexts");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const sharing = config.members.sharing;
  const warnings: string[] = [];
  const source = sharing.skillRoot;
  const root = source && await realpath(source).catch(() => null) === source ? source : null;
  if (source && !root) warnings.push("技能来源不存在或路径变化。");
  const localOnly = !inspect && !Object.keys(sharing.tools).length
    && Object.keys(sharing.skills).every(key => key.startsWith("user/") || key.startsWith("repo/"));
  const plugins = localOnly ? [] : (await client.listInstalledPlugins(root ? [cwd, root] : [cwd])).filter(p => p.summary.enabled);
  const [raw, live, normal, fromRoot] = await Promise.all([client.readEffectiveConfig(cwd),
    localOnly ? [] : client.listMcpServerStatuses(), client.listSkills(cwd), root ? client.listSkills(root).catch(() => {
      warnings.push("无法核对项目技能。"); return [];
    }) : []]);
  const selectedPlugins = new Map<string, TrustedPluginFingerprint>();
  const skillsByPath = new Map<string, SkillMetadata>();
  for (const skill of [...normal, ...fromRoot]) skillsByPath.set(skill.path, skill);
  const foundSkills = [...skillsByPath.values()];
  for (const { summary } of plugins) {
    if (isCodexManagedPlugin(summary.id) || plugins.filter(p => p.summary.id === summary.id).length !== 1) continue;
    if (!inspect && !foundSkills.some(s => s.pluginId === summary.id && sharing.skills[skillKey(s)])
      && !live.some(s => s.pluginId === summary.id && Object.keys(s.tools).some(name => sharing.tools[s.name + "/" + name]))) continue;
    try { selectedPlugins.set(summary.id, await fingerprintLocalPlugin(summary)); }
    catch { warnings.push(summary.id + " 未能核对本地来源。"); }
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
      try {
        const { grant, pin, review } = inspectTool(s, name, raw, row.selected, selectedPlugins.get(s.pluginId ?? ""));
        Object.assign(row, { pin, review, route: "native" });
        tools.set(key, grant);
      } catch (e) { row.status = (e as Error).message; }
    }
  }
  for (const skill of foundSkills) {
    if (skill.scope === "system" || skill.pluginId && isCodexManagedPlugin(skill.pluginId)) continue;
    const key = skillKey(skill);
    if (!inspect && !sharing.skills[key]) continue;
    const row = add("skills", key, skill.pluginId);
    if (foundSkills.some(t => t !== skill && t.name === skill.name && t.enabled)) { row.status = "技能名称冲突"; continue; }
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
      row.status = row.route === "explicit" ? "仅点名" : "原生";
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
    sourceDigest: canonicalDigest(config), items: [...items.values()].sort((a, b) => a.key.localeCompare(b.key)), warnings };
  const policy: MemberToolPolicy = { cwd, servers: localOnly
    ? Object.keys(raw.mcp_servers ?? {}).filter(name => name !== "codex_apps").map(name => ({ name, pluginId: null }))
    : live.filter(s => s.name !== "codex_apps").map(({ name, pluginId }) => ({ name, pluginId })),
    plugins: plugins.map(p => p.summary.id), skillPaths: [...skillsByPath.keys()],
    skills: [...skills.values()].filter(s => items.get("skills:" + s.key)?.verified),
    tools: [...tools.values()].filter(t => available.has(t.key)) };
  return { snapshot, policy, selectedPlugins };
}

export function validateCapabilitySelections(config: BridgeConfig, snapshot: CapabilityInventorySnapshot, before?: BridgeConfig) {
  const errors: string[] = [], warnings: string[] = [];
  if (snapshot.sourceDigest !== canonicalDigest(config) || snapshot.sourceRevision !== config.revision)
    errors.push("共享清单与当前配置草稿不一致");
  for (const kind of ["tools", "skills"] as const) for (const [key, pin] of Object.entries(config.members.sharing[kind])) {
    const row = snapshot.items.find(r => r.kind === kind && r.key === key);
    if (row?.review && before && !Object.hasOwn(before.members.sharing[kind], key)) {
      errors.push(key + " · 新增工具须由来源声明只读并允许无人值守使用");
      continue;
    }
    if (row?.verified && row.pin === pin) continue;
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
