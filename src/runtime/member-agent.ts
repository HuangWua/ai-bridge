import { homedir } from "node:os";
import { watchFile, unwatchFile, type Stats } from "node:fs";
import path from "node:path";
import { stat } from "node:fs/promises";
import type { Logger } from "pino";
import { CodexAgentAdapter } from "../adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../adapters/codex/client.js";
import { MemberPolicyMismatch, type MemberToolPolicy } from "../adapters/codex/member-policy.js";
import { projectSkillSource, readSharedSkill, skillReader } from "../adapters/codex/member-skills.js";
import { openTaskTools } from "../adapters/codex/task-mcp.js";
import type { MemberEngine, MemberRun, VerifiedScope } from "../agents/member-engine.js";
import { checkReadOnlyRoots, probeDirectory } from "../config/shared-directories.js";
import { isPathInside } from "../security/paths.js";
import { canonicalDigest } from "../config/canonical.js";
import { discoverCapabilities } from "../config/inventory.js";
import { fingerprintLocalPlugin } from "../config/plugin-trust.js";
import type { BridgeConfig } from "../config/schema.js";
import { validateModelSelection } from "../domain/models.js";
import type { CliBuild } from "../codex-runtime/cli-release.js";
import { readCliSelection } from "../codex-runtime/cli-selection.js";

type Discovery = Awaited<ReturnType<typeof discoverCapabilities>>;
function sources() {
  const home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  const files = ["config.toml", "skills", "plugins/cache"].map(f => path.join(home, f));
  files.push(path.join(homedir(), ".agents/skills"));
  return files;
}

async function generation(config: BridgeConfig, candidate?: CliBuild) {
  const { tools, skills, readOnlyRoots, skillRoot } = config.members.sharing;
  const files = await Promise.all(sources().map(async file => {
    const info = await stat(file).catch(() => null);
    return [file, info && [info.ino, info.size, info.mtimeMs, info.ctimeMs]];
  }));
  // Keep project mounts out of watchFile and the service filesystem pool.
  const project = skillRoot && await probeDirectory(projectSkillSource(skillRoot).directory);
  return canonicalDigest([tools, skills, readOnlyRoots, (candidate ?? (await readCliSelection(config)).current).packageDigest, files, project]);
}

// Cache exclusions and pins, never live model clients or query results.
export function memberAgentFactory(config: BridgeConfig, logger: Logger,
  probe?: { cli: CliBuild; signal: AbortSignal }): MemberEngine {
  const clientOptions = probe ? { cliProbe: probe.cli, providerOnly: true } : {};
  let cache: { key: string; value: Discovery; checked: number; incomplete: boolean } | undefined;
  let pending: { key: string; value: Promise<Discovery> } | undefined;
  let refreshLater: (() => void) | undefined;
  async function discover() {
    const client = new CodexAppServerClient(config, logger, { ...clientOptions, providerOnly: true });
    const stop = () => { void client.stop().catch(() => undefined); };
    probe?.signal.throwIfAborted();
    probe?.signal.addEventListener("abort", stop, { once: true });
    try {
      await client.start();
      probe?.signal.throwIfAborted();
      if (config.members.model) validateModelSelection(await client.listModels(), config.members);
      const result = await discoverCapabilities(config, client, false);
      const unavailable = result.snapshot.items.filter(s => s.selected && !s.verified).length;
      logger.info({ event: "member.discovery", unavailable, tools: result.policy.tools.length,
        skills: result.policy.skills.length }, "Shared inventory checked");
      return result;
    } finally {
      probe?.signal.removeEventListener("abort", stop);
      await client.stop();
    }
  }
  async function load(refresh = false) {
    if (!config.members.enabled) throw new Error("私聊助手未启用");
    const key = await generation(config, probe?.cli);
    // Never carry authority across a source, CLI or sharing change. For the
    // same generation, rechecking a missing item need not stall a new chat.
    if (cache?.key !== key) cache = undefined;
    if (cache && !refresh) {
      if (cache.incomplete && !pending && performance.now() - cache.checked >= 60_000) {
        cache.checked = performance.now();
        refreshLater?.();
      }
      return cache.value;
    }
    if (pending?.key === key) return pending.value;
    const value = discover().then(found => {
      if (pending?.value === value) cache = { key, value: found, checked: performance.now(),
        incomplete: found.snapshot.items.some(r => r.selected && !r.verified) };
      return found;
    }).finally(() => { if (pending?.value === value) pending = undefined; });
    pending = { key, value };
    return value;
  }
  async function prepare(run: MemberRun, refreshed = false): Promise<MemberToolPolicy> {
    const { policy, selectedPlugins, snapshot } = await load();
    run.signal.throwIfAborted();
    // Discovery checks registrations and definitions. Each source owns its data access.
    // This factory receives no question or chat history.
    const isolated = run.attachmentsOnly;
    const publicSearch = !isolated && config.members.sharing.publicSearch;
    const configured = isolated ? [] : config.members.sharing.readOnlyRoots;
    const { available: readOnlyRoots, issues } = await checkReadOnlyRoots(configured);
    run.signal.throwIfAborted();
    const offline = issues.map(item => "只读目录 " + (item.index + 1) + " " + item.reason);
    const tools = isolated ? [] : policy.tools;
    const skills = isolated ? [] : policy.skills.filter(s => {
      if (issues.some(item => isPathInside(configured[item.index]!, s.path))) {
        offline.push(s.key);
        return false;
      }
      return !s.explicitOnly || run.skills.some(pick => pick.path === s.path);
    });
    if (run.skills.some(pick => !skills.some(s => s.path === pick.path))) throw new MemberPolicyMismatch("skills");
    try {
      await Promise.all(skills.map(readSharedSkill));
      for (const id of new Set([...tools, ...skills].flatMap(s => s.pluginId ?? []))) {
        const pin = selectedPlugins.get(id);
        if (!pin || pin.runtimeDigest !== (await fingerprintLocalPlugin({ ...pin, localVersion: pin.version,
          source: { type: "local", path: pin.sourceRoot } })).runtimeDigest) throw new MemberPolicyMismatch("registration");
      }
    } catch {
      cache = undefined;
      if (!refreshed) return prepare(run, true);
      throw new MemberPolicyMismatch("registration");
    }
    const needsReader = skills.length && (!readOnlyRoots.length || skills.some(s => s.references || s.root));
    const local = needsReader ? [...run.tools, skillReader(skills)] : run.tools;
    const task = local.length ? await openTaskTools(local, run.signal, run.current, run.charge) : undefined;
    return { ...policy, readOnlyRoots, publicSearch,
      ...(readOnlyRoots.length && run.sessionId ? { workspace: path.join(policy.cwd, run.sessionId) } : {}),
      invalidate: () => { cache = undefined; }, skills, tools,
      ...(task ? { task } : {}), onVerified: evidence => run.verified?.({ tools: evidence.tools, skills: evidence.skills,
        toolKeys: tools.map(t => t.key).filter(key => !evidence.unavailable.includes(key)), skillKeys: skills.map(s => s.key),
        unavailable: [...snapshot.items.filter(item => item.selected && !item.verified).map(item => item.key),
          ...offline, ...evidence.unavailable] }) };
  }
  async function create(run: MemberRun) {
    let current = await prepare(run);
    const cleanup = async () => { await current.task?.close(); };
    // The existing preflight can reopen once, before sending input. After
    // the old process stops, recheck dependencies and local helpers together.
    const client = new CodexAppServerClient(config, logger, { ...clientOptions, memberTools: current,
      refreshMemberTools: async () => {
        await cleanup();
        current = await prepare(run);
        if (run.signal.aborted) { await cleanup(); run.signal.throwIfAborted(); }
        return current;
      } });
    return new CodexAgentAdapter(client, cleanup);
  }
  return {
    watchSources(changed) {
      const files = sources();
      // A late filesystem notification must reuse discovery already done
      // by a message. Only a missing source needs a same-generation retry.
      refreshLater = () => changed(true);
      // Stat only. The CLI remains the source of effective settings. The
      // generation check above also covers changes missed by a watcher.
      const onChange = (current: Stats, previous: Stats) => {
        // watchFile also reports a missing optional directory at registration.
        if (current.nlink || previous.nlink) changed();
      };
      for (const file of files) watchFile(file, { persistent: false }, onChange);
      return () => {
        refreshLater = undefined;
        for (const file of files) unwatchFile(file, onChange);
      };
    },
    async warmup(refresh) { await load(refresh); },
    async listSkills() { return [...(await load()).policy.skills]; },
    createAgent: run => create(run),
  };
}

// The console verifies the same default private conversation without user
// data, a model turn or a business call. This excludes explicit-only access.
export async function verifySharedAccess(config: BridgeConfig, logger: Logger, probe?: { cli: CliBuild; signal: AbortSignal }) {
  const engine = memberAgentFactory(config, logger, probe);
  return probeSharedConversation(config, engine, probe?.signal);
}

export async function probeSharedConversation(config: BridgeConfig, engine: Pick<MemberEngine, "createAgent">,
  signal = AbortSignal.timeout(120_000)) {
  signal.throwIfAborted();
  const verified: VerifiedScope[] = [];
  const agent = await engine.createAgent({ skills: [], tools: [],
    signal, current: () => !signal.aborted, verified: scope => verified.push(scope) });
  const stop = () => { void agent.stop().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    await agent.start();
    signal.throwIfAborted();
    const thread = await agent.createConversation({ cwd: path.join(config.stateDir, "member-contexts"),
      mode: "analyze", model: config.members.model, reasoningEffort: config.members.reasoningEffort, networkAccess: false,
      allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, ephemeral: true });
    if (!thread || await agent.releaseConversation(thread) !== "unsubscribed" || verified.length !== 1)
      throw new MemberPolicyMismatch("tools");
    signal.throwIfAborted();
    return { checkedAt: new Date().toISOString(), tools: verified[0]!.toolKeys, skills: verified[0]!.skillKeys,
      unavailable: verified[0]!.unavailable ?? [] };
  } finally {
    signal.removeEventListener("abort", stop);
    await agent.stop();
  }
}
