import { seedCli } from "../fakes/cli.js";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { CodexAgentAdapter } from "../../src/adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../../src/adapters/codex/client.js";
import { sharedSkill } from "../../src/adapters/codex/member-skills.js";
import type { AgentAdapter } from "../../src/agents/types.js";
import type { MemberRun, VerifiedScope } from "../../src/agents/member-engine.js";
import { discoverCapabilities } from "../../src/config/inventory.js";
import { handbook, registration, server } from "../fakes/shared-tools.js";
import type { SkillMetadata } from "../../src/generated/codex/v2/SkillMetadata.js";
import { memberAgentFactory, probeSharedConversation } from "../../src/runtime/member-agent.js";
import { captureLogger, testConfig, waitFor } from "../helpers.js";

const run: MemberRun = { tools: [], skills: [],
  signal: new AbortController().signal, current: () => true };

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "member-warmup-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, dir);
  config.members.enabled = true;
  const { logger } = captureLogger();
  const client = CodexAppServerClient.prototype;
  const start = t.mock.method(client, "start", async () => {});
  const stop = t.mock.method(client, "stop", async () => {});
  t.mock.method(client, "startThread", async () => assert.fail("预热不应创建会话"));
  t.mock.method(client, "startTurn", async () => assert.fail("预热不应提交任务"));
  const raw: Record<string, unknown> = {};
  t.mock.method(client, "readEffectiveConfig", async () => raw);
  t.mock.method(client, "listInstalledPlugins", async () => []);
  const skills: SkillMetadata[] = [];
  t.mock.method(client, "listSkills", async () => skills);
  const live: ReturnType<typeof server>[] = [];
  const statuses = t.mock.method(client, "listMcpServerStatuses", async () => live);
  await seedCli(config);
  const factory = memberAgentFactory(config, logger);
  return { factory, config, dir, start, stop, statuses, skills, raw, live, logger };
}

test("预热、并发首问和后续输入只查一次目录，各任务使用独立客户端", async t => {
  const { factory, start, stop, statuses } = await fixture(t);
  const [, a, b, skills] = await Promise.all([factory.warmup(), factory.createAgent(run), factory.createAgent(run), factory.listSkills()]);
  assert.notEqual(a, b);
  assert.deepEqual(skills, []);
  assert.notEqual(a, await factory.createAgent(run));
  assert.equal(statuses.mock.callCount(), 0, "仅本机技能无需全量扫描 MCP");
  for (const method of [start, stop]) assert.equal(method.mock.callCount(), 1);
  await factory.warmup();
  assert.equal(start.mock.callCount(), 1, "预热和恢复接单复用已核实的清单");
});

test("提问已经刷新过来源时，迟到的预热不会二次启动发现客户端", async t => {
  const { factory, config, dir, start } = await fixture(t);
  config.members.sharing.skillRoot = dir;
  config.members.sharing.skills["repo/absent"] = "b".repeat(64);
  await factory.warmup();
  await mkdir(path.join(dir, ".agents/skills"), { recursive: true });
  await factory.listSkills();
  assert.equal(start.mock.callCount(), 2);
  await factory.warmup();
  assert.equal(start.mock.callCount(), 2, "即使部分来源无法核对也不重复扫描");
});

test("预热失败释放客户端，下一任务重新发现，停用助手无权探测", async t => {
  const { factory, config, start, stop, statuses } = await fixture(t);
  config.members.sharing.tools["fixture/tool"] = "a".repeat(64);
  statuses.mock.mockImplementationOnce(async () => { throw new Error("fixture"); });
  await assert.rejects(factory.warmup(), /fixture/u);
  assert.equal(stop.mock.callCount(), 1);
  await factory.createAgent(run);
  assert.equal(start.mock.callCount(), 2);
  config.members.enabled = false;
  await assert.rejects(factory.createAgent(run));
  assert.equal(start.mock.callCount(), 2);
});

test("同一来源后台复核期间沿用已核实项，复核失败不拖住私聊，新的授权不能使用旧清单", async t => {
  const { factory, config, start, statuses } = await fixture(t);
  config.members.sharing.tools["fixture/tool"] = "a".repeat(64);
  await factory.warmup();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  statuses.mock.mockImplementationOnce(async () => { await pending; throw new Error("offline"); });
  const refresh = assert.rejects(factory.warmup(true), /offline/);
  await waitFor(() => statuses.mock.callCount() === 2);
  let finished = false;
  const chat = factory.createAgent(run).then(async agent => { await agent.stop(); finished = true; });
  try {
    await waitFor(() => finished, 1000);
    assert.equal(start.mock.callCount(), 2);
  } finally { release(); await Promise.allSettled([refresh, chat]); }
  await refresh;
  await chat;
  assert.deepEqual(await factory.listSkills(), []);
  assert.equal(start.mock.callCount(), 2);
  delete config.members.sharing.tools["fixture/tool"];
  await factory.listSkills();
  assert.equal(start.mock.callCount(), 3);
});

test("部分来源暂时不可用时合并后续后台复核，普通问答无需等待", async t => {
  const { factory, config, start, dir } = await fixture(t);
  config.members.sharing.skills["repo/absent"] = "b".repeat(64);
  config.members.sharing.skillRoot = dir;
  const time = performance.now();
  const clock = t.mock.method(performance, "now", () => time);
  await factory.warmup();
  let requests = 0;
  const dispose = factory.watchSources!(retry => { assert.equal(retry, true); requests++; });
  try {
    clock.mock.mockImplementation(() => time + 61_000);
    const before = requests;
    await Promise.all([factory.listSkills(), factory.listSkills()]);
    await (await factory.createAgent(run)).stop();
    assert.equal(requests - before, 1);
    assert.equal(start.mock.callCount(), 1);
  } finally { dispose(); }
});

test("同来源技能更新后自动读取新内容，调用权限变化时单独停用", async t => {
  const { factory, config, dir, start, skills } = await fixture(t);
  const folder = path.join(dir, ".agents/skills/fixture");
  await mkdir(folder, { recursive: true });
  config.members.sharing.skillRoot = dir;
  const skill: SkillMetadata = { name: "fixture", description: "demo", enabled: true, pluginId: null,
    scope: "repo", path: path.join(folder, "SKILL.md") };
  skills.push(skill);
  await writeFile(skill.path, "first");
  const approved = await sharedSkill(skill, dir);
  config.members.sharing.skills[approved.key] = approved.pin;
  await factory.warmup();
  assert.equal((await factory.listSkills()).length, 1);
  await writeFile(skill.path, "edited");
  await (await factory.createAgent(run)).stop();
  assert.equal(start.mock.callCount(), 2);
  const [updated] = await factory.listSkills();
  assert.equal(updated?.path, skill.path);
  assert.equal((updated as typeof approved).pin, approved.pin);
  assert.notEqual((updated as typeof approved).bodyDigest, approved.bodyDigest);
  await writeFile(skill.path, "disable-model-invocation: true");
  await (await factory.createAgent(run)).stop();
  assert.deepEqual(await factory.listSkills(), []);
  await assert.rejects(factory.createAgent({ ...run, skills: [approved] }));
  await writeFile(skill.path, "first");
  await factory.warmup(true);
  assert.equal((await factory.listSkills()).length, 1);
});

test("技能目录与网盘重叠时，无权限不会沿用预热的技能或读取器，重连后仅恢复原授权", async t => {
  const { factory, config, dir, skills } = await fixture(t);
  const mount = path.join(dir, "Team"), other = path.join(dir, "Local");
  const folder = path.join(mount, ".agents/skills/guide");
  await mkdir(folder, { recursive: true });
  await mkdir(other);
  const skill: SkillMetadata = { name: "guide", description: "demo", enabled: true, pluginId: null,
    scope: "repo", path: path.join(folder, "SKILL.md") };
  skills.push(skill);
  await writeFile(skill.path, "sample");
  const sharing = config.members.sharing;
  sharing.skillRoot = mount;
  sharing.readOnlyRoots = [mount, other];
  const approved = await sharedSkill(skill, mount, undefined, sharing.readOnlyRoots);
  sharing.skills[approved.key] = approved.pin;
  await factory.warmup();
  assert.equal((await factory.listSkills()).length, 1);
  await chmod(mount, 0);
  try {
    const agent = await factory.createAgent(run);
    try {
      assert.ok(agent instanceof CodexAgentAdapter && agent["client"] instanceof CodexAppServerClient);
      const policy = agent["client"]["options"].memberTools!;
      assert.deepEqual(policy.readOnlyRoots, [other]);
      assert.deepEqual(policy.skills, []);
      assert.equal(policy.task, undefined);
    } finally { await agent.stop(); }
    await assert.rejects(factory.createAgent({ ...run, skills: [approved] }));
  } finally { await chmod(mount, 0o700); }
  assert.deepEqual((await factory.listSkills()).map(s => s.path), [skill.path]);
  assert.deepEqual(sharing.readOnlyRoots, [mount, other]);
});

test("已授权目录离线后不进入只读档案，恢复须再核对真实路径，附件模式始终隔离", async t => {
  const { factory, config, dir } = await fixture(t);
  const first = path.join(dir, "offline"), other = path.join(dir, "other");
  await mkdir(other);
  const roots = config.members.sharing.readOnlyRoots = [first, other];
  async function permissions(attachmentsOnly = false) {
    const agent = await factory.createAgent({ ...run, attachmentsOnly });
    assert.ok(agent instanceof CodexAgentAdapter);
    const client = agent["client"];
    assert.ok(client instanceof CodexAppServerClient);
    const policy = client["options"].memberTools!;
    await agent.stop();
    return policy.readOnlyRoots;
  }
  assert.deepEqual(await permissions(), [other]);
  assert.deepEqual(roots, [first, other]);
  assert.deepEqual(await permissions(true), []);
  await mkdir(first);
  assert.deepEqual(await permissions(), roots);
  await chmod(first, 0);
  try { assert.deepEqual(await permissions(), [other], "无权读取时只暂停该目录"); }
  finally { await chmod(first, 0o700); }
  await rm(first, { recursive: true });
  await writeFile(first, "not a directory");
  assert.deepEqual(await permissions(), [other]);
  await rm(first);
  await symlink(other, first);
  assert.deepEqual(await permissions(), [other], "原目录被替换为链接时拒绝该路径，其他目录仍可用");
  config.members.sharing.readOnlyRoots = [first];
  assert.deepEqual(await permissions(), [], "只剩失效目录时不授予读取权限");
  assert.deepEqual(await permissions(true), []);
});

test("搜索由共享开关决定，显式仅附件从不提供搜索", async t => {
  const { factory, config, start } = await fixture(t);
  const create = async (attachmentsOnly: boolean) => {
    const agent = await factory.createAgent({ ...run, attachmentsOnly });
    assert.ok(agent instanceof CodexAgentAdapter);
    const client = agent["client"];
    assert.ok(client instanceof CodexAppServerClient);
    const policy = client["options"].memberTools!;
    await agent.stop();
    return policy;
  };
  config.members.sharing.publicSearch = false;
  const off = await create(false);
  assert.equal(off.publicSearch, false);
  config.members.sharing.publicSearch = true;
  const on = await create(false);
  assert.equal(on.publicSearch, true);
  const policy = await create(true);
  assert.equal(policy.publicSearch, false);
  assert.deepEqual([policy.tools, policy.skills, policy.readOnlyRoots], [[], [], []]);
  assert.equal(start.mock.callCount(), 1);
});

test("控制台使用普通私聊授权，不用空问题或用户历史探测，不启动模型回合", async t => {
  const { config } = await fixture(t);
  const calls: string[] = [];
  const result = await probeSharedConversation(config, {
    async createAgent(input) {
      assert.equal("text" in input, false);
      assert.equal("messages" in input, false);
      assert.deepEqual(input.tools, []);
      assert.deepEqual(input.skills, []);
      return {
        async start() { calls.push("start"); },
        async createConversation(options) {
          assert.equal(options.ephemeral, true);
          assert.equal(options.networkAccess, false);
          input.verified!({ tools: 3, skills: 1, toolKeys: ["lib/read", "lib/list"], skillKeys: ["repo/book"],
            unavailable: ["lib/missing"] });
          return "scope";
        },
        async releaseConversation(id) { calls.push(id); return "unsubscribed"; },
        async stop() { calls.push("stop"); },
      } as AgentAdapter;
    }
  });
  assert.deepEqual(calls, ["start", "scope", "stop"]);
  assert.deepEqual(result.tools, ["lib/read", "lib/list"]);
  assert.deepEqual(result.skills, ["repo/book"]);
  assert.deepEqual(result.unavailable, ["lib/missing"]);
});

test("预热后契约变化在提交前重新发现，旧进程先结束，原线程仅使用仍符合授权的工具", async t => {
  const { factory, config, raw, live, logger, start, stop } = await fixture(t);
  Object.assign(raw, { web_search: "disabled", mcp_servers: { a: registration, b: registration } });
  live.push(server("a", handbook("first")), server("b", handbook("second")));
  const inspect = new CodexAppServerClient(config, logger, { providerOnly: true });
  const { snapshot } = await discoverCapabilities(config, inspect);
  for (const item of snapshot.items) config.members.sharing.tools[item.key] = item.pin!;
  const grants = structuredClone(config.members.sharing);
  const evidence: VerifiedScope[] = [];
  const agent = await factory.createAgent({ ...run, verified: scope => evidence.push(scope) });
  assert.ok(agent instanceof CodexAgentAdapter);
  const client = agent["client"];
  assert.ok(client instanceof CodexAppServerClient);
  const cwd = client["options"].memberTools!.cwd;
  const resume = () => agent.resumeConversation("existing", { cwd, mode: "analyze", networkAccess: false,
    model: null, reasoningEffort: null, allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {} });
  const rpc = client as unknown as { request(method: string, params: Record<string, unknown>): Promise<unknown> };
  t.mock.method(rpc, "request", async (method: string, params: Record<string, unknown>) => {
    assert.equal(method, "thread/resume");
    assert.equal(params.threadId, "existing");
    return { thread: { id: "existing" }, cwd, approvalPolicy: "never", model: "fixture", instructionSources: [],
      sandbox: { type: "readOnly", networkAccess: false } };
  });
  try {
    await agent.start();
    live[1]!.tools.second!.inputSchema = { type: "object", required: ["new"] };
    await assert.rejects(resume(), { kind: "member-tools-changed" });
    assert.equal(evidence.length, 0);
    await agent.restart();
    assert.deepEqual(start.mock.calls.map(c => c.this === client), [false, true, false, true]);
    assert.deepEqual(stop.mock.calls.map(c => c.this === client), [false, true, false]);
    assert.deepEqual(client["options"].memberTools!.tools.map(t => t.key), ["a/first"]);
    live.pop(); // This thread only registers the verified source.
    assert.equal(await resume(), "existing");
    assert.deepEqual(evidence.map(s => [s.toolKeys, s.unavailable]), [[["a/first"], ["b/second"]]]);
    assert.deepEqual(config.members.sharing, grants);
  } finally { await agent.stop(); }
});
