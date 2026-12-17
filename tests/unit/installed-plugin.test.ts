import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { InstalledPluginEntry } from "../../src/adapters/codex/client.js";
import { assertRegistration, memberStartupArgs } from "../../src/adapters/codex/member-policy.js";
import { discoverCapabilities, validateCapabilitySelections } from "../../src/config/inventory.js";
import type { PluginDetail } from "../../src/generated/codex/v2/PluginDetail.js";
import type { PluginSummary } from "../../src/generated/codex/v2/PluginSummary.js";
import { handbook, server } from "../fakes/shared-tools.js";
import { testConfig } from "../helpers.js";

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-other-user-")));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const config = testConfig(home, home);
  const id = "book@personal" as const;
  const summary = { id, name: "book", enabled: true, installed: true, version: "99", localVersion: "1",
    source: { type: "git", url: "https://example.invalid/PRIVATE.git", path: null, refName: null, sha: "1" }
  } as PluginSummary;
  const entry: InstalledPluginEntry = { summary, marketplaceName: "personal", marketplacePath: path.join(home, "source.json") };
  const detail = { ...entry, mcpServers: ["notes"] } as PluginDetail;
  const service = { ...server("notes", handbook("find")), pluginId: id };
  service.tools.legacy = { ...handbook("legacy"), annotations: null };
  service.tools.change = { ...handbook("change"), annotations: { readOnlyHint: false, destructiveHint: true } };
  const raw = { plugins: { [id]: { enabled: true } } };
  const root = (version: string) => path.join(home, "plugins/cache/personal/book", version);
  const skill = { name: "book:intro", description: "Example", pluginId: id, enabled: true, scope: "user" as const, path: "" };
  const install = async (version: string) => {
    const dir = root(version);
    await mkdir(path.join(dir, ".codex-plugin"), { recursive: true });
    await mkdir(path.join(dir, "skills/intro"), { recursive: true });
    await writeFile(path.join(dir, ".codex-plugin/plugin.json"), JSON.stringify({ name: "book", version }));
    await writeFile(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { notes: { command: "./run" } } }));
    await writeFile(path.join(dir, "run"), "offline only", { mode: 0o700 });
    summary.localVersion = version;
    skill.path = path.join(dir, "skills/intro/SKILL.md");
    await writeFile(skill.path, "Example " + version);
    return dir;
  };
  const first = await install("1");
  const entries = [entry];
  const client = { listInstalledPlugins: async () => entries, readInstalledPlugin: async () => detail,
    readEffectiveConfig: async () => raw, listSkills: async () => [skill], listMcpServerStatuses: async () => [service] };
  const scan = (inspect = true) => discoverCapabilities(config, client, inspect);
  return { config, id, summary, detail, first, entries, install, scan, client, raw };
}

test("其他 Mac 的 Git 插件跟随本机已安装版本，首次逐项授权，不捎带其他工具", async t => {
  const { scan, config, id, raw, install, summary } = await fixture(t);
  const before = structuredClone(config);
  const initial = await scan();
  assert.deepEqual(initial.snapshot.warnings, []);
  assert.deepEqual(initial.policy.tools, []);
  assert.deepEqual(initial.policy.skills, []);
  assert.doesNotMatch(JSON.stringify(initial.snapshot), /PRIVATE|bridge-other-user|\.git|command/u);
  const legacy = initial.snapshot.items.find(i => i.key === "notes/legacy")!;
  assert.match(legacy.review!, /未声明只读.+免询问/u);
  assert.equal(initial.snapshot.items.find(i => i.key === "notes/change")?.pin, null);
  for (const row of initial.snapshot.items) if (row === legacy || row.kind === "skills") config.members.sharing[row.kind][row.key] = row.pin!;
  const { snapshot, policy } = await scan(false);
  assert.equal(validateCapabilitySelections(config, snapshot, before).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, snapshot, before, [legacy.pin!]).errors.length, 0);
  assert.deepEqual(policy.tools.map(i => i.key), [legacy.key]);
  assert.equal(policy.skills.length, 1);
  const args = memberStartupArgs(policy);
  const prefix = "plugins." + id + ".mcp_servers.notes.";
  assert.ok(args.includes(prefix + 'enabled_tools=["legacy"]'));
  assert.deepEqual(args.filter(s => s.includes("approval_mode=")), [prefix + 'tools.legacy.approval_mode="approve"']);
  const effective = (mode: string) => ({ web_search: "disabled", plugins: { [id]: { enabled: true,
    mcp_servers: { notes: { enabled_tools: ["legacy"], tools: { legacy: { approval_mode: mode } } } } } } });
  assert.throws(() => assertRegistration({ ...raw, web_search: "disabled" }, policy));
  assert.throws(() => assertRegistration(effective("prompt"), policy));
  assertRegistration(effective("approve"), policy);
  const upgraded = await install("2");
  const update = await scan(false);
  assert.deepEqual(update.policy.tools, policy.tools);
  assert.equal(update.policy.skills[0]?.pin, policy.skills[0]?.pin);
  assert.notEqual(update.policy.skills[0]?.path, policy.skills[0]?.path);
  await writeFile(path.join(upgraded, "run"), "changed executable");
  assert.equal((await scan(false)).policy.tools.length, 0);
  await writeFile(path.join(upgraded, "run"), "offline only");
  for (const source of [{ type: "git", url: "https://example.invalid/other", path: null, refName: null, sha: null },
    { type: "npm", package: "sample", registry: null, version: null }, { type: "remote" }] as const) {
    summary.source = source;
    summary.remotePluginId = source.type === "remote" ? "another-source" : null;
    const changed = await scan(false);
    assert.deepEqual(changed.snapshot.warnings, []);
    assert.ok(changed.snapshot.items.every(r => r.pin && !r.verified));
    assert.deepEqual(changed.policy.skills, []);
    assert.deepEqual(changed.policy.tools, []);
  }
});

test("插件详情、版本、缓存路径和权限均须可核实，无目录猜测或敏感错误回显", async t => {
  const { scan, first, entries, summary, detail, client } = await fixture(t);
  const rejected = async (reason: RegExp) => {
    const { snapshot } = await scan();
    assert.equal(snapshot.warnings.length, 1);
    assert.match(snapshot.warnings[0]!, reason);
    assert.ok(snapshot.items.every(row => !row.pin && reason.test(row.status)));
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|bridge-other-user|\.git|command/u);
  };
  entries.push(entries[0]!);
  await rejected(/重复注册/u);
  entries.pop();
  summary.localVersion = null;
  await rejected(/本机安装版本/u);
  summary.localVersion = "../1";
  await rejected(/版本无效/u);
  summary.localVersion = "absent";
  await rejected(/找不到/u);
  summary.localVersion = "1";
  detail.summary = { ...summary, localVersion: "2" };
  await rejected(/详情/u);
  detail.summary = summary;
  await chmod(first, 0o777);
  await rejected(/允许其他用户写入/u);
  await chmod(first, 0o700);
  await writeFile(path.join(first, ".codex-plugin/plugin.json"), JSON.stringify({ name: "other", version: "1" }));
  await rejected(/名称或版本/u);
  await writeFile(path.join(first, ".codex-plugin/plugin.json"), JSON.stringify({ name: "book", version: "1" }));
  client.readInstalledPlugin = async () => { throw new Error("PRIVATE internal details"); };
  await rejected(/详情/u);
  await rename(first, first + "-elsewhere");
  await symlink(first + "-elsewhere", first);
  await rejected(/符号链接/u);
});

test("本地插件支持内嵌和包内清单，只交付 Codex 确认的服务，显式限制不得覆盖", async t => {
  const { scan, first, summary, detail, raw, id } = await fixture(t);
  summary.source = { type: "local", path: first };
  const manifest = (mcpServers: unknown) => writeFile(path.join(first, ".codex-plugin/plugin.json"),
    JSON.stringify({ name: "book", version: "1", mcpServers }));
  const selected = async () => (await scan()).snapshot.items.find(i => i.key === "notes/find")!;
  await rename(path.join(first, ".mcp.json"), path.join(first, "notes.json"));
  await manifest("./notes.json");
  const fromFile = await selected();
  assert.ok(fromFile.pin && fromFile.review);
  await writeFile(path.join(first, "notes.json"), JSON.stringify({ notes: { command: "./run" } }));
  assert.equal((await selected()).pin, fromFile.pin);
  await manifest({ mcpServers: { notes: { command: "./run" } } });
  assert.equal((await selected()).pin, fromFile.pin);
  await manifest({ notes: { command: "./run" } });
  assert.equal((await selected()).pin, fromFile.pin);
  detail.mcpServers = [];
  assert.equal((await selected()).pin, null);
  detail.mcpServers = ["notes"];
  for (const restriction of [{ disabled_tools: ["find"] }, { enabled_tools: ["legacy"] }, { enabled: false },
    { tools: { find: { enabled: false } } }, { tools: { find: { approval_mode: "prompt" } } },
    { default_tools_approval_mode: "unknown" }, { tools: { find: "prompt" } }, { enabled: "false" }]) {
    await manifest({ notes: { command: "./run", ...restriction } });
    assert.equal((await selected()).pin, null);
    await manifest({ notes: { command: "./run" } });
    Object.assign(raw.plugins[id]!, { mcp_servers: { notes: restriction } });
    assert.equal((await selected()).pin, null);
    raw.plugins[id] = { enabled: true };
  }
  await manifest("../notes.json");
  assert.match((await selected()).status, /不在已核对/u);
});

test("无版本号的本地目录以 Codex 详情和原文交叉核对，不从其他缓存挑版本", async t => {
  const { first, install, summary, scan, client } = await fixture(t);
  const cache = await install("local");
  summary.source = { type: "local", path: first };
  summary.localVersion = summary.version = null;
  await writeFile(path.join(first, ".codex-plugin/plugin.json"), JSON.stringify({ name: "book" }));
  const source = path.join(first, "skills/intro/SKILL.md");
  const skill = async () => (await scan()).snapshot.items.find(row => row.kind === "skills")!;
  assert.equal((await skill()).pin, null);
  await writeFile(source, "Example local");
  assert.ok((await skill()).pin);
  await writeFile(path.join(cache, "skills/intro/SKILL.md"), "unverified");
  assert.equal((await skill()).pin, null);
  client.readInstalledPlugin = async () => { throw new Error("unavailable"); };
  assert.ok((await scan()).snapshot.items.every(row => !row.pin));
});
