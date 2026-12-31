import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverCapabilities, validateCapabilitySelections } from "../../src/config/inventory.js";
import type { InstalledPluginEntry } from "../../src/adapters/codex/client.js";
import type { Tool } from "../../src/generated/codex/Tool.js";
import type { SkillMetadata } from "../../src/generated/codex/v2/SkillMetadata.js";
import { handbook, registration, samples, server } from "../fakes/shared-tools.js";
import { testConfig } from "../helpers.js";
import { sharingSchema } from "../../src/config/schema.js";
import { memberStartupArgs, assertRegistration, verifyTools } from "../../src/adapters/codex/member-policy.js";
import { resolveTaskSkills } from "../../src/tasks/workflow.js";
import type { SessionRecord } from "../../src/domain/types.js";

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "inventory-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, dir);
  const raw = { mcp_servers: { handbook: { ...registration }, choerodon: registration, "marmot-ops": registration } };
  const servers = [server("handbook", handbook()), server("choerodon", samples[0]!), server("marmot-ops", samples[1]!)];
  const skills: SkillMetadata[] = [];
  const inspect = (all = true) => discoverCapabilities(config, {
    readEffectiveConfig: async () => raw, listInstalledPlugins: async () => [], listMcpServerStatuses: async () => servers,
    listSkills: async () => skills,
  }, all);
  return { dir, config, raw, servers, skills, inspect, sharing: config.members.sharing };
}

test("中文技能和目录别名按原生清单识别，选项目、技能目录或单个技能时均保留物理来源边界", async t => {
  const { dir, sharing, skills, inspect } = await fixture(t);
  const root = path.join(dir, ".agents/skills");
  for (const [folder, name] of [["handbook", "团队指南"], ["统计", "统计"]] as const) {
    const file = path.join(root, folder, "SKILL.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "---\nname: " + name + "\ndescription: example\n---\nexample");
    skills.push({ name, path: file, scope: "repo", enabled: true, pluginId: null, description: "example" });
  }
  const row = async (name: string) => (await inspect()).snapshot.items.find(s => s.key === "repo/" + name)!;
  for (const source of [dir, root, path.join(root, "handbook")]) {
    sharing.skillRoot = source;
    const guide = await row("团队指南");
    assert.ok(guide.pin, guide.status);
    assert.equal((await row("统计")).pin !== null, source !== path.join(root, "handbook"));
    assert.equal((await inspect(false)).policy.skills.length, 0);
  }
  sharing.skills["repo/团队指南"] = (await row("团队指南")).pin!;
  assert.deepEqual(sharingSchema.parse(sharing).skills, sharing.skills);
  const active = [...(await inspect(false)).policy.skills];
  assert.deepEqual(active.map(s => s.path), [skills[0]!.path]);
  assert.deepEqual(resolveTaskSkills("请使用 $团队指南 帮我查找", {} as SessionRecord, active), active);
  assert.throws(() => resolveTaskSkills("请使用 $团队指南补充 说明", {} as SessionRecord, active));
  sharing.skillRoot = dir;
  skills[0]!.path = skills[1]!.path;
  skills.pop();
  assert.equal((await row("团队指南")).verified, false, "移动目录不能继承授权");
  for (const name of ["../越界", "constructor", "a::b", "组内\n资料"]) {
    skills[0]!.name = name;
    assert.ok(!(await inspect()).snapshot.items.some(i => i.kind === "skills" && i.pin));
  }
});

test("普通文件夹没有 Git 根时仍从项目位置发现，授权只覆盖选中的技能目录", async t => {
  const { dir, config, sharing, skills } = await fixture(t);
  const root = path.join(dir, ".agents/skills");
  for (const name of ["first", "other"]) {
    const file = path.join(root, name, "SKILL.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "示例");
    skills.push({ name, path: file, enabled: true, scope: "repo", pluginId: null, description: "演示" });
  }
  const discover = () => discoverCapabilities(config, {
    readEffectiveConfig: async () => ({}), listInstalledPlugins: async () => [], listMcpServerStatuses: async () => [],
    listSkills: async cwd => cwd === dir ? skills : [],
  });
  for (const source of [dir, path.dirname(root), root, path.join(root, "first")]) {
    sharing.skillRoot = source;
    const { snapshot, policy } = await discover();
    const available = snapshot.items.filter(item => item.pin).map(item => item.name);
    assert.deepEqual(available, source.endsWith("/first") ? ["first"] : ["first", "other"]);
    assert.deepEqual(policy.skills, []);
  }
  sharing.skills["repo/first"] = (await discover()).snapshot.items.find(item => item.name === "first")!.pin!;
  const { policy } = await discover();
  assert.deepEqual(policy.skills.map(skill => skill.root), [path.join(root, "first")]);
  sharing.skillRoot = skills[0]!.path;
  const invalid = await discover();
  assert.deepEqual(invalid.policy.skills, []);
  assert.match(invalid.snapshot.warnings.join(" "), /实际文件夹/u);
});

test("分组内的技能按实际入口核验，带空格或括号的原名可选择和点名", async t => {
  const { dir, sharing, skills, inspect } = await fixture(t);
  const root = path.join(dir, ".agents/skills");
  for (const [folder, name] of [["team/guide", "Team Guide"], ["team/other", "手册（团队）"],
    ["team-v2/alias", "Team"], [".hidden/secret", "hidden"]] as const) {
    const file = path.join(root, folder, "SKILL.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "示例");
    skills.push({ name, path: file, enabled: true, scope: "repo", pluginId: null, description: "示例" });
  }
  const granted = async () => (await inspect()).snapshot.items.filter(s => s.kind === "skills" && s.pin);
  sharing.skillRoot = dir;
  const rows = await granted();
  assert.equal(rows.length, 3);
  for (const row of rows) sharing.skills[row.key] = row.pin!;
  assert.deepEqual(sharingSchema.parse(sharing).skills, sharing.skills);
  const active = [...(await inspect(false)).policy.skills];
  const use = (text: string) => resolveTaskSkills(text, {} as SessionRecord, active).map(s => s.name);
  assert.deepEqual(use("请使用 $Team Guide 和 $手册（团队）"), ["Team Guide", "手册（团队）"]);
  assert.deepEqual(use("请使用 $500 预算"), []);
  assert.deepEqual(use("($Team)"), ["Team"]);
  assert.throws(() => use("请使用 $手册（团队）附加"), /不可用/u);
  sharing.skillRoot = path.join(root, "team");
  assert.deepEqual((await granted()).map(row => row.name).sort(), ["Team Guide", "手册（团队）"]);
  sharing.skillRoot = path.join(root, "team/guide");
  assert.deepEqual((await inspect(false)).policy.skills.map(s => s.path), [skills[0]!.path]);
});

test("带点工具名只针对已核实的原名授权，保留逐项确认、写入阻断和线程回读", async t => {
  const { servers, raw, config, sharing, inspect } = await fixture(t);
  const before = structuredClone(config);
  const item = servers[0]!;
  item.tools["catalog.list"] = handbook("catalog.list");
  item.tools["catalog.edit"] = { ...handbook("catalog.edit"), annotations: { readOnlyHint: false } };
  raw.mcp_servers.handbook.default_tools_approval_mode = "prompt";
  const key = "handbook/catalog.list";
  const row = (await inspect()).snapshot.items.find(i => i.key === key)!;
  assert.ok(row.pin && row.review, row.status);
  assert.equal((await inspect()).snapshot.items.find(i => i.name === "catalog.edit")?.pin, null);
  sharing.tools[key] = row.pin;
  const { snapshot, policy } = await inspect(false);
  assert.equal(validateCapabilitySelections(config, snapshot, before).errors.length, 1);
  assert.deepEqual(validateCapabilitySelections(config, snapshot, before, [row.pin]).errors, []);
  assert.deepEqual(policy.tools.map(t => t.key), [key]);
  const args = memberStartupArgs(policy);
  assert.ok(args.includes('mcp_servers.handbook.enabled_tools=["catalog.list"]'));
  assert.ok(args.includes('mcp_servers.handbook.tools={"catalog.list"={approval_mode="approve"}}'));
  assert.ok(!args.some(a => a.includes("tools.catalog.list.")));
  const settings = { ...raw.mcp_servers.handbook, tools: { "catalog.list": { approval_mode: "approve" } } };
  assert.doesNotThrow(() => assertRegistration({ web_search: "disabled", mcp_servers: { handbook: settings } }, policy));
  assert.throws(() => assertRegistration({ web_search: "disabled", mcp_servers: raw.mcp_servers }, policy));
  assert.doesNotThrow(() => verifyTools([{ ...item, tools: { "catalog.list": item.tools["catalog.list"] } }], policy));
  assert.throws(() => verifyTools([item], policy));
  sharing.tools["handbook/find_article"] = (await inspect()).snapshot.items.find(i => i.name === "find_article")!.pin!;
  assert.ok(memberStartupArgs((await inspect(false)).policy)
    .includes('mcp_servers.handbook.tools={"find_article"={approval_mode="approve"},"catalog.list"={approval_mode="approve"}}'));
  delete sharing.tools["handbook/find_article"];
  Object.assign(raw.mcp_servers.handbook, { tools: { "catalog.list": { approval_mode: "prompt" } } });
  assert.deepEqual((await inspect(false)).policy.tools, []);
});

test("某类来源扫描失败仍可核对其他来源，空服务、未登录和部分解析失败有脱敏说明，执行保持严格", async t => {
  const { config, raw, servers } = await fixture(t);
  const client = {
    readEffectiveConfig: async () => raw,
    listInstalledPlugins: async () => { throw Error("private-details"); },
    listMcpServerStatuses: async () => servers,
    listSkills: async (_cwd: string, report?: (count: number) => void) => { report?.(2); return []; },
  };
  servers[1]!.tools = {};
  servers[1]!.authStatus = "notLoggedIn";
  servers[2]!.toolsError = "private-details";
  const { snapshot } = await discoverCapabilities(config, client);
  assert.ok(snapshot.items.find(i => i.source === "handbook")?.pin);
  assert.match(snapshot.warnings.join(" "), /插件/u);
  assert.match(snapshot.warnings.join(" "), /choerodon.*登录/u);
  assert.match(snapshot.warnings.join(" "), /2.*技能/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-details/u);
  config.members.sharing.tools["handbook/find_article"] = "a".repeat(64);
  await assert.rejects(discoverCapabilities(config, client, false));
  const scanning = await discoverCapabilities(config, { ...client, listInstalledPlugins: async () => [],
    listMcpServerStatuses: async () => { throw Error("private-details"); } });
  assert.match(scanning.snapshot.warnings.join(" "), /工具/u);
  assert.deepEqual(scanning.policy.tools, []);
  assert.doesNotMatch(JSON.stringify(scanning.snapshot), /private-details/u);
});

test("本机发现不授权，选中的只读工具全部原生注册，不强加认证或先后调用依赖", async t => {
  const { inspect, sharing, config } = await fixture(t);
  const { snapshot, policy } = await inspect();
  assert.deepEqual(policy.tools, []);
  assert.equal(snapshot.items.length, 3);
  assert.equal((await inspect(false)).snapshot.items.length, 0);
  for (const row of snapshot.items) {
    assert.equal(row.selected, false);
    assert.equal(row.verified, false);
    assert.equal(row.route, "native");
    assert.deepEqual(row.requires, []);
    assert.match(row.pin!, /^[a-f0-9]{64}$/u);
    sharing.tools[row.key] = row.pin!;
  }
  const checked = await inspect(false);
  assert.deepEqual(checked.policy.tools.map(x => x.name).sort(), ["find_article", "get_status_scheme", "marmot_module_list"]);
  assert.deepEqual(validateCapabilitySelections(config, checked.snapshot), { errors: [], warnings: [] });
  delete sharing.tools["choerodon/get_status_scheme"];
  assert.deepEqual(validateCapabilitySelections(config, (await inspect()).snapshot), { errors: [], warnings: [] });
  assert.match(validateCapabilitySelections(config, snapshot).errors[0]!, /不一致/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture|command|environment|args/u);
});

test("临时不可用、定义或启动来源变化仅停用相关选择，原选择仍能撤销", async t => {
  const { config, inspect, servers, raw, sharing } = await fixture(t);
  const key = "handbook/find_article";
  sharing.tools[key] = (await inspect()).snapshot.items.find(r => r.key === key)!.pin!;
  const previous = structuredClone(config);
  const check = async (count: number) => {
    const result = await inspect();
    assert.equal(result.policy.tools.length, count);
    const validation = validateCapabilitySelections(config, result.snapshot, previous);
    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 1 - count);
  };
  await check(1);
  servers[2]!.tools.marmot_module_list!.description = "dry";
  assert.ok((await inspect()).snapshot.items.find(r => r.source === "marmot-ops")!.pin);
  await check(1);
  raw.mcp_servers.handbook.command = "alternate";
  await check(0);
  raw.mcp_servers.handbook.command = "fixture";
  await check(1);
  servers[0]!.tools.find_article!.description = "changed";
  await check(1);
  servers[0]!.tools.find_article!.inputSchema = { type: "object", properties: { extra: { type: "string" } } };
  await check(0);
  servers.shift();
  await check(0);
  delete sharing.tools[key];
  assert.equal((await inspect()).snapshot.items.some(s => s.key === key), false);
});

test("显式询问、拒绝、远程环境、重复注册、未核实资源和独立服务缺少只读声明都不能挂载", async t => {
  const { inspect, servers, raw } = await fixture(t);
  const s = servers[0]!;
  const denied = async () => assert.equal((await inspect()).snapshot.items.find(i => i.source === "handbook")!.pin, null);
  for (const mode of ["deny", "unknown"]) {
    raw.mcp_servers.handbook.default_tools_approval_mode = mode;
    await denied();
  }
  raw.mcp_servers.handbook.default_tools_approval_mode = "approve";
  servers.push(s); await denied(); servers.pop();
  for (const change of [{ environmentId: "remote" }, { resources: [{}] }, { toolsError: "offline" }, { authStatus: "notLoggedIn" },
    { pluginId: "new@local" }, { runtimeStatus: "failed" }]) {
    servers[0] = Object.assign(structuredClone(s), change);
    await denied();
  }
  servers[0] = s;
  for (const annotations of [{}, { readOnlyHint: false }, { readOnlyHint: true, destructiveHint: true },
    { readOnlyHint: true, destructiveHint: null, openWorldHint: true }]) {
    s.tools.find_article!.annotations = annotations;
    await denied();
  }
});

test("技能路径只用于发现，定义漂移、同名冲突、错误来源和缺失依赖都不会扩大权限", async t => {
  const { dir, inspect, sharing, skills } = await fixture(t);
  sharing.skillRoot = dir;
  const folder = path.join(dir, ".agents", "skills", "catalog");
  await mkdir(folder, { recursive: true });
  const skill: SkillMetadata = { name: "catalog", description: "示例", enabled: true, scope: "repo",
    pluginId: null, path: path.join(folder, "SKILL.md") };
  await writeFile(skill.path, "示例内容");
  skills.push(skill);
  const row = async () => (await inspect()).snapshot.items.find(r => r.key === "repo/catalog")!;
  sharing.skills["repo/catalog"] = (await row()).pin!;
  assert.equal((await inspect(false)).policy.skills.length, 1);
  assert.equal(Object.keys(sharing.tools).length, 0);
  skills.push({ ...skill, path: path.join(dir, "conflict"), scope: "user" });
  assert.match((await row()).status, /冲突/u);
  skills.pop();
  await writeFile(skill.path, "变更内容");
  skill.description = "新版说明";
  assert.equal((await row()).verified, true);
  skill.dependencies = { tools: [{ type: "mcp", value: "handbook" }] };
  assert.equal((await row()).verified, false);
  sharing.skills["repo/catalog"] = (await row()).pin!;
  assert.match((await row()).status, /缺少/u);
  sharing.tools["handbook/find_article"] = (await inspect()).snapshot.items.find(r => r.source === "handbook")!.pin!;
  assert.equal((await row()).verified, true);
  skills.push({ ...skill, name: "sample-guide", path: path.join(dir, "sample-guide") });
  assert.match((await inspect()).snapshot.items.find(s => s.name === "sample-guide")!.status, /来源/u);
});

test("同一来源中已停用的同名技能不能覆盖可用技能，两份都启用时仍拒绝", async t => {
  const { dir, sharing, skills, inspect } = await fixture(t);
  sharing.skillRoot = dir;
  for (const folder of ["current", "archived"]) {
    const file = path.join(dir, ".agents", "skills", folder, "SKILL.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "示例");
    skills.push({ name: "guide", description: "示例", enabled: folder === "current", scope: "repo", pluginId: null, path: file });
  }
  const row = async () => (await inspect()).snapshot.items.find(item => item.key === "repo/guide")!;
  const pin = (await row()).pin;
  assert.ok(pin);
  sharing.skills["repo/guide"] = pin;
  const active = skills[0]!;
  skills.reverse();
  assert.equal((await row()).pin, pin);
  assert.deepEqual((await inspect(false)).policy.skills.map(s => s.path), [active.path]);
  skills[0]!.enabled = true;
  assert.match((await row()).status, /冲突/u);
  assert.deepEqual((await inspect(false)).policy.skills, []);
});

test("离线只读目录按序号提示，其他来源仍可选，重连后再次检查", async t => {
  const { dir, sharing, inspect } = await fixture(t);
  const missing = path.join(dir, "offline");
  sharing.readOnlyRoots = [dir, missing];
  const { snapshot } = await inspect();
  assert.deepEqual(snapshot.rootIssues, [{ index: 1, reason: "目录离线" }]);
  assert.ok(snapshot.items.some(row => row.source === "handbook" && row.pin));
  assert.match(snapshot.warnings.join(" "), /1 个只读目录不可用/u);
  assert.ok(!JSON.stringify(snapshot).includes(missing));
  await mkdir(missing);
  assert.equal((await inspect()).snapshot.rootIssues, undefined);
});

test("已共享目录内编辑参考文档不影响技能选择，撤下目录后不再沿用该授权", async t => {
  const { dir, inspect, sharing, skills } = await fixture(t);
  sharing.skillRoot = dir;
  const folder = path.join(dir, ".agents/skills/guide");
  const reference = path.join(folder, "references/steps.md");
  await mkdir(path.dirname(reference), { recursive: true });
  const file = path.join(folder, "SKILL.md");
  await writeFile(file, "入口");
  await writeFile(reference, "first");
  skills.push({ name: "guide", description: "示例", enabled: true, scope: "repo", pluginId: null, path: file });
  const pin = async () => (await inspect()).snapshot.items.find(row => row.key === "repo/guide")!.pin!;
  sharing.skills["repo/guide"] = await pin();
  sharing.readOnlyRoots = [dir];
  assert.deepEqual((await inspect(false)).policy.skills, [], "变更不自动确认");
  const approved = await pin();
  sharing.skills["repo/guide"] = approved;
  await writeFile(reference, "second");
  assert.equal((await inspect(false)).policy.skills[0]?.pin, approved);
  sharing.readOnlyRoots = [];
  assert.deepEqual((await inspect(false)).policy.skills, []);
});

test("原先经中转的读权限改为直连时须确认新摘要", async t => {
  const { inspect, sharing, config } = await fixture(t);
  const { canonicalDigest } = await import("../../src/config/canonical.js");
  const { originDigest, registration: sourceRegistration } = await import("../../src/adapters/codex/member-policy.js");
  const { definitionDigest } = await import("../../src/adapters/codex/tool-contract.js");
  for (const [i, name] of ["choerodon", "marmot-ops"].entries()) {
    const tool = samples[i]!, key = name + "/" + tool.name;
    const previous = { key, name: tool.name, server: name, pluginId: null, route: "scoped",
      registration: sourceRegistration({ mcp_servers: { [name]: registration } }, name, null, tool.name).pin,
      definition: definitionDigest(tool), environmentId: "local", origin: originDigest(server(name, tool)),
      requires: i === 0 ? ["choerodon/get_auth_status"] : [], description: tool.description, inputSchema: tool.inputSchema };
    sharing.tools[key] = canonicalDigest(previous);
  }
  const expired = await inspect(false);
  assert.deepEqual(expired.policy.tools, []);
  assert.equal(expired.snapshot.items.length, 2);
  for (const item of expired.snapshot.items) {
    assert.ok(item.pin && item.pin !== sharing.tools[item.key]);
    assert.equal(item.verified, false);
  }
  const current = expired.snapshot.items.find(i => i.source === "marmot-ops")!;
  sharing.tools[current.key] = current.pin!;
  const updated = await inspect(false);
  assert.deepEqual(updated.policy.tools.map(x => x.key), [current.key]);
  assert.equal(updated.snapshot.items.find(i => i.key === current.key)?.route, "native");
  assert.equal(validateCapabilitySelections(config, updated.snapshot).errors.length, 1);
});

test("原生工具按声明和维护者选择授权，说明编辑不影响授予的字段和参数名", async t => {
  const { inspect, servers, sharing } = await fixture(t);
  const source = servers[0]!;
  const article = source.tools.find_article!;
  const row = async () => (await inspect()).snapshot.items.find(r => r.source === source.name)!;
  const schema = (doc: string, field: string, value: string) => ({
    type: "object", title: doc, properties: { description: { type: field, description: doc },
      items: { type: "array", items: { anyOf: [{ type: "string", description: doc }, { const: { description: value } }] } } },
  });
  article.inputSchema = schema("初版", "string", "data");
  article.outputSchema = schema("初版", "string", "result");
  const first = await row();
  sharing.tools[first.key] = first.pin!;
  article.description = "说明调整";
  article.inputSchema = schema("新版", "string", "data");
  article.outputSchema = schema("新版", "string", "result");
  assert.equal((await row()).verified, true);
  article.inputSchema = schema("新版", "integer", "data");
  assert.equal((await row()).verified, false, "名为 description 的字段不能被忽略");
  article.inputSchema = schema("新版", "string", "changed");
  assert.equal((await row()).verified, false, "常量对象仍是数据");
  article.inputSchema = schema("新版", "string", "data");
  article.outputSchema = schema("新版", "integer", "result");
  assert.equal((await row()).verified, false);
  article.outputSchema = schema("新版", "string", "result");
  article.annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
  const changed = await row();
  assert.ok(changed.pin && !changed.verified);
  sharing.tools[first.key] = changed.pin;
  assert.equal((await row()).verified, true);
  article.annotations = { readOnlyHint: false, destructiveHint: false };
  assert.equal((await row()).pin, null);
});

test("首次和变更授权均须逐项确认继承询问的只读工具，草稿、旧确认和显式询问不能替代", async t => {
  const { config, raw, sharing, inspect, servers } = await fixture(t);
  const key = "handbook/find_article";
  const before = structuredClone(config);
  raw.mcp_servers.handbook.default_tools_approval_mode = "prompt";
  const current = async () => (await inspect()).snapshot.items.find(row => row.key === key)!;
  const first = await current();
  assert.ok(first.pin && !first.selected && first.review?.includes("免询问"));
  assert.equal(first.status, "需单独确认");
  assert.deepEqual((await inspect()).policy.tools, []);
  sharing.tools[key] = "a".repeat(64);
  const reviewed = await current();
  assert.ok(reviewed.pin && !reviewed.verified && reviewed.review?.includes("免询问"));
  assert.deepEqual((await inspect(false)).policy.tools, []);
  const prior = structuredClone(config);
  sharing.tools[key] = reviewed.pin;
  const result = await inspect(false);
  assert.equal(result.policy.tools.length, 1);
  assert.equal(result.policy.tools[0]?.serviceRead, true);
  assert.equal(validateCapabilitySelections(config, result.snapshot, before).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, result.snapshot, prior).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, result.snapshot, before, ["a".repeat(64)]).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, result.snapshot, before, [reviewed.pin]).errors.length, 0);
  assert.equal(validateCapabilitySelections(config, result.snapshot, prior, [reviewed.pin]).errors.length, 0);
  assert.deepEqual(validateCapabilitySelections(config, result.snapshot, structuredClone(config)), { errors: [], warnings: [] });
  Object.assign(raw.mcp_servers.handbook, { tools: { find_article: { approval_mode: "prompt" } } });
  assert.equal((await current()).pin, null);
  Object.assign(raw.mcp_servers.handbook, { tools: {} });
  Object.assign(raw.mcp_servers.handbook, { default_tools_approval_mode: undefined, enabled: true });
  assert.ok((await current()).review?.includes("免询问"));
  Object.assign(raw.mcp_servers.handbook, { enabled: false });
  assert.equal((await current()).pin, null);
  Object.assign(raw.mcp_servers.handbook, { enabled: true });
  servers[0]!.tools.find_article!.annotations = {};
  assert.equal((await current()).pin, null);
});

test("同一插件升级只核对变更的来源和契约，未标注只读的旧选择不能给同源新工具授权", async t => {
  const { config, dir, sharing } = await fixture(t);
  const pluginId = "guide@local", root = path.join(dir, "plugin");
  const folder = path.join(root, "skills", "intro");
  await mkdir(folder, { recursive: true });
  const summary = { id: pluginId, name: "guide", installed: true, enabled: true, localVersion: "1", version: "1",
    source: { type: "local" as const, path: root } };
  const plugin = { summary, marketplaceName: "local", marketplacePath: null };
  const manifest = async (other: string) => writeFile(path.join(root, ".mcp.json"),
    JSON.stringify({ mcpServers: { guide: { command: "./guide" }, other: { command: other } } }), { mode: 0o600 });
  await manifest("./other");
  const launcher = path.join(root, "guide");
  await writeFile(launcher, "synthetic executable", { mode: 0o700 });
  const manual: Tool = { ...handbook("manual"), annotations: null };
  const guide = { ...server("guide", manual), pluginId };
  guide.tools.extra = { ...manual, name: "extra" };
  const secondary = { ...server("other", handbook("search")), pluginId };
  const skill = { scope: "user" as const, pluginId, name: "guide:intro", enabled: true,
    path: path.join(folder, "SKILL.md"), description: "intro" };
  await writeFile(skill.path, "guide");
  const sources = { guide: registration, other: registration };
  const discover = () => discoverCapabilities(config, {
    readEffectiveConfig: async () => ({ plugins: { [pluginId]: { mcp_servers: sources } } }),
    listSkills: async () => [skill], listMcpServerStatuses: async () => [guide, secondary],
    listInstalledPlugins: async () => [plugin as InstalledPluginEntry],
  });
  const key = "guide/manual";
  const checked = async () => (await discover()).snapshot.items.find(i => i.key === key)!;
  const fresh = await discover();
  assert.deepEqual(fresh.policy.tools, []);
  assert.equal((await checked()).status, "需单独确认");
  const before = structuredClone(config);
  sharing.tools[key] = "a".repeat(64);
  const approval = await checked();
  assert.ok(approval.pin && !approval.verified && approval.review?.includes("未声明只读"));
  for (const item of (await discover()).snapshot.items) if (item.pin && !item.review) sharing[item.kind][item.key] = item.pin;
  sharing.tools[key] = approval.pin;
  const first = await discover();
  assert.deepEqual(first.policy.tools.map(t => t.key).sort(), [key, "other/search"]);
  assert.equal(first.policy.skills.length, 1);
  const sibling = first.snapshot.items.find(i => i.key === "guide/extra")!;
  assert.ok(sibling.review && sibling.pin && !sibling.selected && !sibling.verified);
  assert.equal(validateCapabilitySelections(config, first.snapshot, before).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, first.snapshot, before, [sibling.pin]).errors.length, 1);
  assert.equal(validateCapabilitySelections(config, first.snapshot, before, [approval.pin]).errors.length, 0);
  summary.version = summary.localVersion = "2";
  skill.description = "revised";
  await writeFile(skill.path, "second edition");
  await writeFile(path.join(root, "README.md"), "updates");
  const updated = await discover();
  assert.equal(updated.policy.tools.length, 2);
  assert.equal(updated.policy.skills[0]?.pin, first.policy.skills[0]?.pin);
  assert.notEqual(updated.policy.skills[0]?.bodyDigest, first.policy.skills[0]?.bodyDigest);
  await manifest("./replacement");
  const moved = await discover();
  assert.deepEqual(moved.policy.tools.map(t => t.key), [key]);
  assert.equal(moved.policy.skills.length, 1);
  await manifest("./other");
  await writeFile(launcher, "new executable");
  const replaced = await discover();
  assert.deepEqual(replaced.policy.tools.map(t => t.key), ["other/search"]);
  assert.equal(replaced.policy.skills.length, 1);
  for (const hints of [{ readOnlyHint: false }, { destructiveHint: true }, { readOnlyHint: true },
    { openWorldHint: true }, { readOnlyHint: true, destructiveHint: true }]) {
    guide.tools.manual!.annotations = hints;
    assert.equal((await checked()).pin, null);
  }
});
