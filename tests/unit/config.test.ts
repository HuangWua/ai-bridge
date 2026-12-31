import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, readWeComCredentials } from "../../src/config/load.js";
import { checkReadOnlyRoots, probeDirectory } from "../../src/config/shared-directories.js";
import { bridgeConfigSchema, concurrentUserLimit } from "../../src/config/schema.js";
import { assistantScope } from "../../src/domain/assistant.js";
import { testConfig } from "../helpers.js";

test("checked-in example tracks current schema and enables two-second input batching", async () => {
  const example = JSON.parse(await readFile(path.join(process.cwd(), "config.example.json"), "utf8")) as unknown;
  const parsed = bridgeConfigSchema.parse(example);
  assert.equal(parsed.schemaVersion, 10);
  assert.equal(parsed.limits.maxConcurrentUsers, 3);
  assert.deepEqual(parsed.members.sharing, { skillRoot: null, skills: {}, tools: {}, readOnlyRoots: [], readAttachments: true, createFiles: true, publicSearch: false });
  assert.equal(parsed.members.enabled, false);
  assert.deepEqual(parsed.inputBatch, {
    enabled: true,
    quietWindowMs: 2_000,
    hardWindowMs: 20_000,
    mediaWaitMs: 30_000,
    maxItems: 20,
  });
});

test("V10 的可变默认值按配置隔离，选择项必须精确且来源明确", () => {
  const first = testConfig("/tmp", "/tmp/state");
  const second = testConfig("/tmp", "/tmp/state");
  first.members.sharing.tools["foo/lookup"] = "b".repeat(64);
  first.wecom.trustedAttachmentHostSuffixes.push("mock.invalid");
  assert.deepEqual(second.members.sharing.tools, {});
  assert.ok(!second.wecom.trustedAttachmentHostSuffixes.includes("mock.invalid"));
  for (const key of ["*", "plain", "test/*", "test//foo", "__proto__/a", "test/constructor", "t/../a"]) {
    const draft = structuredClone(second);
    draft.members.sharing.tools[key] = "a".repeat(64);
    assert.equal(bridgeConfigSchema.safeParse(draft).success, false);
  }
  first.members.sharing.tools["foo/lookup"] = "auto";
  assert.equal(bridgeConfigSchema.safeParse(first).success, false);
});

test("WeCom credentials require an owner-only regular file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-credentials-"));
  const credentialsFile = path.join(directory, "credentials.json");
  await writeFile(credentialsFile, JSON.stringify({ botId: "bot-test", botSecret: "secret-test" }), { mode: 0o600 });
  const base = testConfig(directory, path.join(directory, "state"));
  const config = { ...base, wecom: { ...base.wecom, credentialsFile } };
  try {
    assert.deepEqual(await readWeComCredentials(config), { botId: "bot-test", botSecret: "secret-test" });
    await chmod(credentialsFile, 0o644);
    await assert.rejects(readWeComCredentials(config), /chmod 600/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("并发人数只接受 1 到 8 的整数，缺省为 3，不改旧配置、会话归属或排队上限", () => {
  const base = testConfig("/tmp", "/tmp/state");
  base.limits.maxQueuedTasks = 10;
  assert.equal(concurrentUserLimit(base), 3);
  assert.equal(Object.hasOwn(base.limits, "maxConcurrentUsers"), false);
  const parse = (maxConcurrentUsers: unknown) => bridgeConfigSchema.safeParse({
    ...base, limits: { ...base.limits, maxConcurrentUsers },
  });
  for (const n of [1, 2, 3, 8]) {
    const parsed = parse(n);
    assert.ok(parsed.success);
    assert.equal(concurrentUserLimit(parsed.data), n);
    assert.equal(parsed.data.limits.maxQueuedTasks, 10);
    assert.equal(assistantScope(parsed.data), assistantScope(base));
  }
  for (const invalid of [0, -1, 1.5, 9, "3", null, true]) assert.equal(parse(invalid).success, false);
});

test("只接受 V10。项目与审批、旧授权、旧成员并发、双模型和卡片配置一律明确报错", () => {
  const base = testConfig("/tmp", "/tmp/state");
  for (let schemaVersion = 1; schemaVersion <= 9; schemaVersion++)
    assert.equal(bridgeConfigSchema.safeParse({ ...base, schemaVersion }).success, false);
  for (const [part, retired] of [
    [null, ["projects", "defaultProject", "localExtensions", "messageDesign", "progress", "owner"]],
    ["codex", ["model", "reasoningEffort", "serviceTier", "networkAccess"]],
    ["members", ["concurrency", "srm", "sharedData", "skillGrants", "approvalMode"]],
    ["wecom", ["allowedUserIds", "approvalCards", "completionCards", "taskCards", "statusCards"]],
    ["limits", ["maxRetainedWorktrees", "approvalTtlMs"]],
    ["retention", ["worktreeDays"]],
  ] as const) for (const field of retired) {
    const draft = structuredClone(base);
    Object.assign(part ? draft[part] : draft, { [field]: false });
    assert.equal(bridgeConfigSchema.safeParse(draft).success, false, field);
  }
  for (const attack of [{ allowGroupChats: true }, { singleInstance: false }])
    assert.ok(!bridgeConfigSchema.safeParse({ ...base, wecom: { ...base.wecom, ...attack } }).success);
});

test("input batch configuration accepts only bounded windows with quiet before hard", () => {
  const base = testConfig(process.cwd(), path.join(os.tmpdir(), "bridge-config-input-batch-controls"));
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, enabled: true, quietWindowMs: 4_000, hardWindowMs: 5_000 },
  }).success, true);
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, quietWindowMs: 5_000, hardWindowMs: 5_000 },
  }).success, false);
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, quietWindowMs: 999 },
  }).success, false);
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, hardWindowMs: 60_001 },
  }).success, false);
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, mediaWaitMs: 120_001 },
  }).success, false);
  assert.equal(bridgeConfigSchema.safeParse({
    ...base,
    inputBatch: { ...base.inputBatch, maxItems: 51 },
  }).success, false);
});

test("runtime startup rejects a state directory exposed to other local users", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-state-mode-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  const configPath = path.join(directory, "config.json");
  await mkdir(project, { mode: 0o700 });
  await mkdir(state, { mode: 0o755 });
  await chmod(state, 0o755);
  const base = testConfig(project, state);
  await writeFile(configPath, JSON.stringify({
    ...base,
    stateDir: "state",
    members: { sharing: { skillRoot: "project" } },
  }), { mode: 0o600 });
  try {
    const resolved = await loadConfig(configPath, { validatePaths: false });
    assert.equal(resolved.stateDir, state);
    assert.equal(resolved.members.sharing.skillRoot, project);
    await chmod(configPath, 0o644);
    await assert.rejects(loadConfig(configPath, { validatePaths: false }), /Bridge config file.*chmod 600/);
    await chmod(configPath, 0o600);
    await assert.rejects(loadConfig(configPath, { createStateDir: true }), /chmod 700/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("project roots cannot overlap bridge state or contain credentials", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-path-isolation-"));
  const project = path.join(directory, "project");
  const configPath = path.join(directory, "config.json");
  await mkdir(project, { mode: 0o700 });
  try {
    await writeFile(configPath, JSON.stringify(testConfig(project, path.join(project, ".bridge-state"), { members: { sharing: { skillRoot: project } } })), { mode: 0o600 });
    await assert.rejects(loadConfig(configPath, { validatePaths: false }), /skillRoot and stateDir must not overlap/);

    const base = testConfig(project, path.join(directory, "state"), { members: { sharing: { skillRoot: project } } });
    await writeFile(configPath, JSON.stringify({
      ...base,
      wecom: { ...base.wecom, credentialsFile: path.join(project, "credentials.json") },
    }), { mode: 0o600 });
    await assert.rejects(loadConfig(configPath, { validatePaths: false }), /credentialsFile must not be inside/);

    const projectConfigPath = path.join(project, "bridge-config.json");
    await writeFile(projectConfigPath, JSON.stringify(base), { mode: 0o600 });
    await assert.rejects(loadConfig(projectConfigPath, { validatePaths: false }), /Bridge config file must not be inside/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("project and state isolation follows symlinked parent directories", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-physical-isolation-"));
  const project = path.join(directory, "project");
  const projectAlias = path.join(directory, "project-alias");
  const configPath = path.join(directory, "config.json");
  await mkdir(project, { mode: 0o700 });
  await symlink(project, projectAlias, "dir");
  await writeFile(configPath, JSON.stringify(testConfig(projectAlias, path.join(project, ".bridge-state"), { members: { sharing: { skillRoot: projectAlias } } })), { mode: 0o600 });
  try {
    await assert.rejects(loadConfig(configPath, { createStateDir: true }), /skillRoot and stateDir must not overlap/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("共用一个模型和速度设置，消息阈值独立调整，不改变已授权能力", () => {
  const base = testConfig("/tmp", "/tmp/state");
  const scope = assistantScope(base);
  for (const [key, low, high, initial] of [
    ["inlineMaxBytes", 4096, 20480, 20480],
    ["fileAckTimeoutMs", 5000, 120000, 30000],
    ["streamMaxLifetimeMs", 60000, 570000, 300000],
  ] as const) {
    assert.equal(base.wecom[key], initial);
    for (const value of [low, high]) {
      const parsed = bridgeConfigSchema.parse({ ...base, wecom: { ...base.wecom, [key]: value } });
      assert.equal(assistantScope(parsed), scope);
    }
    for (const value of [low - 1, high + 1])
      assert.equal(bridgeConfigSchema.safeParse({ ...base, wecom: { ...base.wecom, [key]: value } }).success, false);
  }
  for (const setting of [{ serviceTier: "priority" }, { reasoningEffort: "high" }]) {
    assert.equal(bridgeConfigSchema.safeParse({ ...base, members: setting }).success, false);
    assert.ok(bridgeConfigSchema.safeParse({ ...base, members: { ...setting, model: "known" } }).success);
  }
  base.members.sharing.createFiles = false;
  assert.notEqual(assistantScope(base), scope);
});

test("目录检查超时时跳过这一项，其他目录继续，恢复后总是重新核实", async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-nas-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const slow = path.join(dir, "slow"), good = path.join(dir, "good");
  await Promise.all([mkdir(slow), mkdir(good)]);
  // An expired deadline on an actual child simulates a stuck mount, without mounting anything.
  const late = probeDirectory(slow, 0);
  const { available, issues } = await checkReadOnlyRoots([slow, good]);
  assert.deepEqual(await late, { ok: false, reason: "连接超时" });
  assert.deepEqual(available, [good]);
  assert.deepEqual(issues, [{ index: 0, reason: "连接超时" }]);
  assert.deepEqual((await checkReadOnlyRoots([slow, good])).available, [slow, good]);
});

test("网盘只允许明确选择某个提供方下的实体资料目录，仍保护资料库、链接和凭据", async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-cloud-")));
  const oldHome = process.env.HOME;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const library = path.join(home, "Library"), cloud = path.join(library, "CloudStorage");
  const provider = path.join(cloud, "Example"), team = path.join(provider, "团队资料");
  await mkdir(team, { recursive: true });
  await mkdir(path.join(library, "Private"));
  await symlink(team, path.join(provider, "alias"));
  const file = path.join(home, "config.json");
  const config = testConfig(home, path.join(home, "state"));
  const use = async (dir: string) => {
    config.members.sharing.readOnlyRoots = [dir];
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    return loadConfig(file);
  };
  assert.deepEqual((await use(team)).members.sharing.readOnlyRoots, [team]);
  for (const root of [home, library, cloud, provider, path.join(library, "Private"), path.join(provider, "alias")])
    await assert.rejects(use(root));
  config.wecom.credentialsFile = path.join(team, "private.json");
  await assert.rejects(use(team), /credentialsFile/u);
});

test("只读目录使用真实绝对路径，不能共享凭据、状态或通配符，目录变更隔离会话", async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-share-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = path.join(dir, "Work"), state = path.join(dir, "state"), link = path.join(dir, "link");
  await mkdir(work);
  await mkdir(state);
  await symlink(work, link);
  const base = testConfig(dir, state);
  const filename = path.join(dir, "config.json");
  const withRoots = async (roots: string[], credentialsFile: string | null = null) => {
    const sharing = { ...base.members.sharing, readOnlyRoots: roots };
    await writeFile(filename, JSON.stringify({ ...base, wecom: { ...base.wecom, credentialsFile },
      members: { ...base.members, sharing } }), { mode: 0o600 });
    return loadConfig(filename);
  };
  const active = await withRoots([work, work]);
  assert.deepEqual(active.members.sharing.readOnlyRoots, [work]);
  assert.notEqual(assistantScope(active), assistantScope(base));
  for (const bad of ["relative", "/", os.homedir(), link, dir, state, work + "/**", work + "/../Work", work + "/[a]"])
    await assert.rejects(withRoots([bad]));
  await assert.rejects(withRoots([work], path.join(work, "private.json")));
  assert.deepEqual((await withRoots([])).members.sharing.readOnlyRoots, []);
});
