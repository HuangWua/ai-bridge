import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { checkTurnContract } from "../../src/codex-runtime/cli-contract.js";
import { cliDirectory, newerVersion, parseLatest, unpackRelease, validateArchive, type CliBuild } from "../../src/codex-runtime/cli-release.js";
import { cliExecution, cliPlanDigest, commitCliSelection, readCliSelection, operationFile, selectionFile, taskCliVersion,
  type CliAction, type RuntimeOperation } from "../../src/codex-runtime/cli-selection.js";
import { seedCli, syntheticCli as initial } from "../fakes/cli.js";
import { retireCli, checkCliUpdate, checkModels, executeCliUpdate, updatePreview, verifyCliSharing } from "../../src/codex-runtime/cli-update.js";
import { writePrivateJson } from "../../src/codex-runtime/files.js";
import { canonicalDigest } from "../../src/config/canonical.js";
import { controlRequestSchema } from "../../src/control/protocol.js";
import { processIdentity } from "../../src/runtime/admin-operation.js";
import { MaintenanceAdmissionGate, MaintenanceServer, requestMaintenance } from "../../src/runtime/maintenance.js";
import { CodexAppServerClient } from "../../src/adapters/codex/client.js";
import { sharedProfile } from "../../src/adapters/codex/member-policy.js";
import { captureLogger, testConfig } from "../helpers.js";

const build: CliBuild = { version: "1.0.0", archiveDigest: "a".repeat(64), size: 167,
  packageDigest: "c".repeat(64) };
const asset = "codex-package-aarch64-apple-darwin.tar.gz";
const file = { name: asset, state: "uploaded", digest: "sha256:" + build.archiveDigest, size: build.size,
  browser_download_url: "https://github.com/openai/codex/releases/download/rust-v" + build.version + "/" + asset };
const latest = { tag_name: "rust-v" + build.version, draft: false, prerelease: false, assets: [file] };

test("CLI update accepts only one exact official, stable, bounded, digest-bearing package", () => {
  assert.deepEqual(parseLatest(latest), { version: build.version, archiveDigest: build.archiveDigest, size: build.size });
  for (const invalid of [{ draft: true }, { prerelease: true }, { tag_name: "rust-v0.177.3-beta" },
    { assets: [file, file] }, { assets: [] }, ...[{ name: "../" + asset }, { digest: null }, { state: "new" },
      { size: 2 ** 32 }, { browser_download_url: "https://example.test/" + asset }].map(patch => ({ assets: [{ ...file, ...patch }] }))]) {
    assert.throws(() => parseLatest({ ...latest, ...invalid }));
  }
  assert.ok(newerVersion("0.180.10", "0.180.9"));
  assert.ok(!newerVersion("0.177.3", "0.177.3"));
  assert.ok(!newerVersion("0.177.3", "1.0.0"));
  assert.throws(() => cliDirectory("/tmp", { ...build, archiveDigest: "../other" }));
});

test("CLI archive validation rejects duplicate names, traversal, links and special files before extraction", () => {
  const entry = (name: string, type = "-", size = 10) => type + "rwxr-xr-x  0 runner staff " + size + " Dec 12 07:04 " + name;
  const ok = [entry("bin/", "d"), entry("bin/codex"), entry("codex-package.json")].join("\n");
  validateArchive(ok);
  for (const item of [entry("bin/codex"), entry("codex-resources/../other"), entry("bin/codex-exec-server", "l"),
    entry("codex-path/rg", "p"), entry("codex-resources/big", "-", 2 ** 30), entry("/tmp/bad"), entry("bin/other")]) {
    assert.throws(() => validateArchive(ok + "\n" + item), /CLI_ARCHIVE/u);
  }
});

test("仅核对未实际启动的模型回合所需的协议字段，忽略额外方法和可选字段", async () => {
  const doc = async (name: string) => JSON.parse(await readFile(new URL("../../schemas/codex/" + name + ".json", import.meta.url), "utf8"));
  const requests = await doc("ClientRequest"), events = await doc("ServerNotification");
  checkTurnContract(requests, events);
  const turn = requests.definitions.TurnStartParams;
  turn.properties.newOption = { type: "string" };
  requests.oneOf.unshift({ properties: { method: { enum: ["other"] } } });
  delete requests.definitions.Model;
  checkTurnContract(requests, events);
  turn.required.push("newOption");
  assert.throws(() => checkTurnContract(requests, events), /CLI_PROTOCOL/);
  turn.required.pop();
  delete turn.properties.sandboxPolicy;
  assert.throws(() => checkTurnContract(requests, events), /CLI_PROTOCOL/);
  delete events.definitions.AgentMessageDeltaNotification.properties.delta;
  assert.throws(() => checkTurnContract(requests, events), /CLI_PROTOCOL/);
});

test("CLI catalog validation retains the configured model and dynamic effort, and blocks an incompatible restore", () => {
  const model = { id: "test", model: "test", displayName: "test", hidden: false, isDefault: true,
    defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "persistent" }] };
  const choice = { model: "test", reasoningEffort: "persistent" };
  assert.equal(checkModels([model], choice), 1);
  assert.throws(() => checkModels([], undefined), /CLI_CATALOG/u);
  assert.throws(() => checkModels([{ ...model, hidden: true }], choice), /CLI_CATALOG/u);
  assert.throws(() => checkModels([model, model], choice), /CLI_CATALOG/u);
  assert.throws(() => checkModels([model], { ...choice, model: "absent" }), /CLI_MODEL/u);
  assert.throws(() => checkModels([{ ...model, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], choice), /CLI_MODEL/u);
  assert.equal(choice.reasoningEffort, "persistent");
});

test("CLI control accepts only version preview confirmation, no URL, executable, token or flags", () => {
  const fields = { operationId: randomUUID(), expectedRevision: 1, expectedDigest: build.packageDigest };
  controlRequestSchema.parse({ ...fields, command: "runtimeCheckCli" });
  for (const command of ["runtimeUpdateCli", "runtimeRestoreCli"]) {
    const request = { command, ...fields, confirmedPreviewDigest: build.archiveDigest };
    controlRequestSchema.parse(request);
    assert.throws(() => controlRequestSchema.parse({ ...fields, command }));
    for (const extra of [{ binary: "/bin/sh" }, { url: "https://example.test" }, { args: ["-c"] }, { token: "test" }]) {
      assert.throws(() => controlRequestSchema.parse({ ...request, ...extra }));
    }
  }
});

async function fixture(t: TestContext) {
  const state = await mkdtemp(path.join(tmpdir(), "bridge-cli-unit-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const config = testConfig(state, state);
  const digest = canonicalDigest(config), boot = "boot";
  await seedCli(config);
  async function proposal(kind: CliAction, target: CliBuild) {
    const id = randomUUID(), active = await readCliSelection(config);
    const op: RuntimeOperation = { operationId: id, state: "RUNNING", phase: "CLI_SWITCHING", kind,
      expectedDigest: digest, confirmedPreviewDigest: cliPlanDigest(kind, digest, boot, active, target),
      workerPid: process.pid, workerIdentity: (await processIdentity(process.pid))!, reason: null, target };
    await writePrivateJson(operationFile(config), op);
    return { id, op };
  }
  const commit = (id: string) => commitCliSelection(config, boot, id, async (_root, _release, expected) => expected!);
  return { config, boot, state, digest, proposal, commit };
}

test("CLI bootstrap checks digest before tar and requires a matching live service", async t => {
  const { state, config, digest, proposal } = await fixture(t);
  const archive = path.join(state, "bad.tar.gz"), dest = path.join(state, "out");
  await writeFile(archive, Buffer.alloc(build.size));
  await assert.rejects(unpackRelease(archive, dest, build, new AbortController().signal), /CLI_DIGEST/u);
  await assert.rejects(checkCliUpdate(config, config.revision + 1, digest), /配置已变化/u);
  await assert.rejects(checkCliUpdate(config, config.revision, digest), /就绪/u);
  const { op } = await proposal("CLI_UPDATE", build);
  await assert.rejects(executeCliUpdate(config, op, new AbortController().signal, async () => assert.fail()), /CLI_STALE/u);
  await assert.rejects(cliExecution(config), /CLI 包缺失/u);
  assert.deepEqual((await readCliSelection(config)).current, initial);
});

test("切换前校验配置、服务、包和上一版，切换后无需历史凭证，离线仍可回退", async t => {
  const { config, digest, proposal, commit } = await fixture(t);
  const { id, op } = await proposal("CLI_UPDATE", build);
  const before = await readCliSelection(config);
  assert.equal(updatePreview(digest, "boot", before, build, null).updateDigest, op.confirmedPreviewDigest);
  assert.equal(updatePreview(digest, "boot", before, null, "CLI_NETWORK").previousVersion, null);
  await assert.rejects(commitCliSelection(config, "different", id), /CLI_STALE/u);
  await assert.rejects(commitCliSelection({ ...config, revision: 7 }, "boot", id), /CLI_STALE/u);
  for (const change of [{ state: "FAILED" }, { phase: "CLI_PROTOCOL" }, { target: { ...build, archiveDigest: "0".repeat(64) } },
    { workerIdentity: "different" }, { confirmedPreviewDigest: "0".repeat(64) }]) {
    await writePrivateJson(operationFile(config), { ...op, ...change });
    await assert.rejects(commit(id), /CLI_STALE/);
    assert.deepEqual(await readCliSelection(config), before);
  }
  await writePrivateJson(operationFile(config), op);
  // The approved target is absent from this fixture. Its preview alone cannot activate it.
  await assert.rejects(commitCliSelection(config, "boot", id), { code: "ENOENT" });
  assert.deepEqual(await readCliSelection(config), before);
  await commit(id);
  await assert.rejects(commit(id), /CLI_STALE/);
  await unlink(operationFile(config));
  const active = await readCliSelection(config);
  assert.deepEqual(active, { current: build, previous: initial });
  assert.equal(await taskCliVersion(config), "codex-cli " + build.version);
  const offline = updatePreview(digest, "boot", active, null, "CLI_NETWORK");
  assert.equal(offline.previousVersion, initial.version);
  assert.equal(offline.updateDigest, null);
  const other = await proposal("CLI_ROLLBACK", { ...initial, packageDigest: "7".repeat(64) });
  await assert.rejects(commit(other.id), /CLI_STALE/);
  assert.deepEqual(await readCliSelection(config), active);
  const restore = await proposal("CLI_ROLLBACK", initial);
  assert.equal(offline.rollbackDigest, restore.op.confirmedPreviewDigest);
  await commit(restore.id);
  assert.deepEqual(await readCliSelection(config), { current: initial, previous: build });
});

test("selection remains private and path-free, and damaged metadata never selects a fallback", async t => {
  const { config } = await fixture(t);
  const file = selectionFile(config);
  const entry = await readCliSelection(config);
  for (const invalid of [{ ...entry, binary: "/bin/sh" }, { ...entry, current: null },
    { ...entry, current: { ...build, archiveDigest: "../other" } }]) {
    await writePrivateJson(file, invalid);
    await assert.rejects(readCliSelection(config));
    assert.equal(await taskCliVersion(config), null);
  }
  await seedCli(config);
  await chmod(file, 0o644);
  await assert.rejects(readCliSelection(config));
  await unlink(file);
  await writePrivateJson(operationFile(config), entry);
  await symlink(operationFile(config), file);
  await assert.rejects(readCliSelection(config));
});

test("independent CLI switch rejects busy work, never releases another pause, and reopens admission after failed commit", async t => {
  const { config, state, boot, proposal, commit } = await fixture(t);
  const gate = new MaintenanceAdmissionGate();
  const server = new MaintenanceServer(state, boot, gate, async () => {}, async () => {}, commit);
  server.start();
  t.after(() => server.stop());
  const { id } = await proposal("CLI_UPDATE", build);
  const apply = () => requestMaintenance(state, boot, id, "SWITCH_CLI");
  await gate.run(async () => { await assert.rejects(apply(), /CLI_BUSY/u); });
  assert.equal(gate.paused, false);
  await requestMaintenance(state, boot, "other", "PAUSE");
  await assert.rejects(apply(), /CLI_BUSY/u);
  assert.equal(gate.paused, true);
  await requestMaintenance(state, boot, "other", "RESUME");
  await assert.rejects(requestMaintenance(state, boot, randomUUID(), "SWITCH_CLI"), /CLI_STALE/u);
  assert.equal(gate.paused, false);
  assert.deepEqual((await readCliSelection(config)).current, initial);
  await apply();
  assert.equal(gate.paused, false);
  assert.deepEqual((await readCliSelection(config)).current, build);
});

test("升级与回退按已授权的实际能力核对，原有故障不阻止恢复，新缺失和核验中断不允许切换", async t => {
  const { config } = await fixture(t);
  const stop = new AbortController();
  const calls: (CliBuild | null)[] = [];
  const good = { checkedAt: "now", tools: ["a/read"], skills: ["repo/info"], unavailable: [] as string[] };
  let next = good, previous = good;
  const verify = () => verifyCliSharing(config, initial, build, stop.signal, async (cfg, _logger, probe) => {
    assert.equal(cfg, config);
    assert.equal(probe?.signal, stop.signal);
    calls.push(probe!.cli);
    return probe!.cli === build ? next : previous;
  });
  config.members.enabled = false;
  await verify();
  assert.deepEqual(calls, []);
  config.members.enabled = true;
  await verify();
  assert.deepEqual(calls, [build], "完整时不额外探测当前版本");
  next = { ...good, tools: [], unavailable: ["a/read"] };
  await assert.rejects(verify(), /CLI_SHARING/);
  assert.deepEqual(calls.slice(-2), [build, initial]);
  previous = { ...good, skills: [], unavailable: ["repo/info"] };
  await assert.rejects(verify(), /CLI_SHARING/, "同数量的缺失不能互相抵销");
  previous = next;
  await verify();
  await assert.rejects(verifyCliSharing(config, build, initial, stop.signal, async () => {
    throw new Error("private diagnostics");
  }), { message: "CLI_SHARING" });
  stop.abort();
  const last = calls.length;
  await assert.rejects(verify(), { name: "AbortError" });
  assert.equal(calls.length, last);
});

test("升级与回退使用三个受限进程交接同一合成会话，续接校验原 ID、当次权限和释放，失败也移除测试资料", async t => {
  const { config } = await fixture(t);
  const { logger } = captureLogger();
  const client = CodexAppServerClient.prototype;
  const roots = new Set<string>();
  const calls: string[] = [];
  const id = randomUUID();
  let fault = "", profile = "";
  t.mock.method(client, "start", async function(this: CodexAppServerClient) {
    const root = this["continuityRoot"]!;
    assert.ok(root && root !== config.stateDir && this["options"].providerOnly);
    roots.add(root);
    await readFile(path.join(root, "home/.codex/config.toml")).then(() => assert.fail("不应复制个人配置"),
      e => assert.equal(e.code, "ENOENT"));
    const policy = this["options"].memberTools!;
    assert.equal(policy.cwd, root);
    assert.deepEqual([policy.skills, policy.tools, policy.readOnlyRoots], [[], [], [path.join(root, "shared")]]);
    const version = this["options"].cliProbe?.version ?? "base";
    policy.bundledSearchDir = path.join(root, version, "codex-path");
    profile = sharedProfile(policy).id;
    calls.push(version);
  });
  t.mock.method(client, "stop", async () => { calls.push("stop"); });
  t.mock.method(client, "readEffectiveConfig", async () => ({ web_search: "disabled" }));
  t.mock.method(client, "listMcpServerStatuses", async () => []);
  t.mock.method(client, "listSkills", async () => []);
  t.mock.method(client, "startTurn", async () => assert.fail("不能启动模型"));
  const rpc = client as unknown as { request(method: string, params: Record<string, unknown>): Promise<unknown> };
  t.mock.method(rpc, "request", async (method: string, params: Record<string, unknown>) => {
    calls.push(method);
    if (method === "thread/inject_items") {
      assert.equal(params.threadId, id);
      assert.equal((params.items as unknown[]).length, 1);
      return {};
    }
    if (method === "thread/unsubscribe") return { status: fault === "release" ? "notLoaded" : "unsubscribed" };
    const resume = method === "thread/resume";
    assert.ok(resume || method === "thread/start");
    if (resume) {
      assert.equal(params.threadId, id);
      assert.equal((params.config as { default_permissions: string }).default_permissions, profile);
    }
    return { thread: { id: resume && fault === "id" ? "wrong" : id, ephemeral: fault === "ephemeral" },
      activePermissionProfile: { id: resume && fault === "profile" ? "wrong" : profile },
      sandbox: { type: "readOnly", networkAccess: false }, model: "test", instructionSources: [],
      approvalPolicy: "never", cwd: params.cwd };
  });
  const run = () => CodexAppServerClient.verifyContinuation(config, logger, build, initial, new AbortController().signal);
  await run();
  assert.deepEqual(calls, [build.version, "thread/start", "thread/inject_items", "thread/unsubscribe", "stop",
    initial.version, "thread/resume", "thread/inject_items", "thread/unsubscribe", "stop",
    build.version, "thread/resume", "thread/unsubscribe", "stop"]);
  assert.equal(roots.size, 1);
  for (fault of ["id", "profile", "ephemeral", "release"]) await assert.rejects(run());
  assert.equal(roots.size, 5);
  for (const root of roots) await assert.rejects(readFile(root), { code: "ENOENT" });
});

test("只回收已退出当前和回退选择的完整旧 CLI，异常包原样保留", async t => {
  const { config } = await fixture(t);
  const prior = { ...build, archiveDigest: "e".repeat(64) };
  const directory = cliDirectory(config.stateDir, prior);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "file"), "test");
  await writePrivateJson(selectionFile(config), { current: build, previous: prior });
  const inspect = async () => prior;
  await retireCli(config, prior, inspect);
  await retireCli(config, build, async () => assert.fail());
  assert.equal(await readFile(path.join(directory, "file"), "utf8"), "test");
  await writePrivateJson(selectionFile(config), { current: initial, previous: build });
  await assert.rejects(retireCli(config, prior, async () => { throw Error("changed"); }), /changed/);
  assert.equal(await readFile(path.join(directory, "file"), "utf8"), "test");
  await retireCli(config, prior, inspect);
  await assert.rejects(readFile(path.join(directory, "file")), { code: "ENOENT" });
});
