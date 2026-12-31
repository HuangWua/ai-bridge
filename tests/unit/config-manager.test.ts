import { canonicalDigest } from "../../src/config/canonical.js";
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager, type ConfigServiceLifecycle } from "../../src/config/manager.js";
import type { CapabilityInventorySnapshot } from "../../src/config/inventory.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { InstanceLock } from "../../src/runtime/single-instance.js";
import { MaintenanceAdmissionGate, MaintenanceServer } from "../../src/runtime/maintenance.js";
import { setTimeout as delay } from "node:timers/promises";
import { testConfig } from "../helpers.js";
import { loadConfig } from "../../src/config/load.js";
import { runDoctor } from "../../src/runtime/doctor.js";

class FakeLifecycle implements ConfigServiceLifecycle {
  restarts = 0;
  readonly healthDigests: Array<string | undefined> = [];

  constructor(readonly running: boolean, private readonly failHealth = false) {}

  async isRunning(): Promise<boolean> { return this.running; }
  async restart(): Promise<void> { this.restarts += 1; }
  async healthCheck(expectedConfigDigest?: string): Promise<void> {
    this.healthDigests.push(expectedConfigDigest);
    if (this.failHealth) throw new Error("simulated health failure");
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-config-manager-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  const configPath = path.join(directory, "config.json");
  await mkdir(project, { mode: 0o700 });
  const config = testConfig(project, state);
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
  return { directory, project, state, configPath, config };
}

test("已有只读目录离线仍可启动、刷新工具和撤销，新的缺失目录不能获准", async t => {
  const { configPath, config, directory } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await realpath(directory);
  const missing = path.join(base, "offline");
  config.members.sharing.readOnlyRoots = [missing];
  await writeFile(configPath, JSON.stringify(config));
  const source = await readFile(configPath);
  const manager = new ConfigManager(configPath);
  const { config: current, digest } = await manager.snapshot();
  const revision = current.revision;
  assert.deepEqual((await loadConfig(configPath, { retainedRoots: true })).members.sharing.readOnlyRoots, [missing]);
  assert.deepEqual(await manager.inventoryConfig(current, revision, digest), current);
  const checks = await runDoctor(configPath, { offline: true });
  assert.ok(checks.find(c => c.name === "配置文件")?.ok);
  assert.ok(checks.some(c => c.name === "共享只读目录" && !c.ok && c.required && c.detail.includes("离线")));
  const draft = structuredClone(current);
  draft.members.sharing.readOnlyRoots = [missing, path.join(base, "another")];
  await assert.rejects(manager.inventoryConfig(draft, revision, digest));
  await assert.rejects(manager.preview(draft, revision, digest));
  draft.members.sharing.readOnlyRoots = [];
  const preview = await manager.preview(draft, revision, digest);
  assert.deepEqual(preview.candidate.members.sharing.readOnlyRoots, []);
  assert.deepEqual(await readFile(configPath), source);
});

test("人数可独立预览、应用与恢复，不修改共享清单或已有 V10 文件摘要", async t => {
  const env = await fixture();
  t.after(() => rm(env.directory, { recursive: true, force: true }));
  const manager = new ConfigManager(env.configPath);
  const base = await manager.snapshot();
  assert.equal(base.digest, canonicalDigest(env.config));
  const draft = structuredClone(base.config);
  draft.limits.maxConcurrentUsers = 3;
  assert.deepEqual((await manager.preview(draft, 1, base.digest)).changes, []);
  draft.limits.maxConcurrentUsers = 2;
  const preview = await manager.preview(draft, 1, base.digest);
  assert.deepEqual(preview.changes, [{ path: "/limits/maxConcurrentUsers", before: 3, after: 2, risk: "low" }]);
  await manager.apply(draft, 1, base.digest, preview.changeDigest);
  const applied = await manager.snapshot();
  assert.deepEqual(applied.config.limits, draft.limits);
  assert.deepEqual(applied.config.members, base.config.members);
  const restored = structuredClone(applied.config);
  delete restored.limits.maxConcurrentUsers;
  const reset = await manager.preview(restored, applied.config.revision, applied.digest);
  assert.deepEqual(reset.changes, [{ path: "/limits/maxConcurrentUsers", before: 2, after: 3, risk: "low" }]);
});

test("首装只确认接收私聊，未确认不写入，不发现来源，应用后回读修订与健康检查", async t => {
  const env = await fixture(), lifecycle = new FakeLifecycle(true);
  t.after(() => rm(env.directory, { recursive: true, force: true }));
  const template = JSON.parse(await readFile(new URL("../../config.example.json", import.meta.url), "utf8"));
  await writeFile(env.configPath, JSON.stringify({ ...template, stateDir: env.state,
    wecom: { ...template.wecom, credentialsFile: path.join(env.state, "fixture.json") } }));
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => {},
    inventory: async () => assert.fail("空白共享范围不能自动扫描") });
  const { config, digest } = await manager.snapshot(), original = await readFile(env.configPath);
  assert.equal(config.members.enabled, false);
  assert.deepEqual(config.members.sharing, template.members.sharing);
  const draft = structuredClone(config);
  draft.members.enabled = true;
  const preview = await manager.preview(draft, config.revision, digest);
  assert.deepEqual(preview.changes, [{ path: "/members/enabled", before: false, after: true, risk: "high" }]);
  assert.deepEqual(preview.candidate, { ...draft, revision: 2, updatedAt: preview.candidate.updatedAt });
  await assert.rejects(manager.apply(draft, config.revision, digest, "f".repeat(64)), /已确认预览不一致/u);
  assert.deepEqual(await readFile(env.configPath), original);
  assert.equal(lifecycle.restarts, 0);
  const result = await manager.apply(draft, config.revision, digest, preview.changeDigest);
  const saved = await manager.snapshot();
  assert.equal(result.applied && result.serviceRestarted, true);
  assert.equal(lifecycle.restarts, 1);
  assert.deepEqual(lifecycle.healthDigests, [saved.digest]);
  assert.deepEqual(saved.config, { ...draft, revision: 2, updatedAt: result.candidate.updatedAt });
  await assert.rejects(manager.apply(draft, config.revision, digest, preview.changeDigest), /配置已被其他操作更新/u);
  assert.equal(lifecycle.restarts, 1);
});

test("config apply is revisioned, audited, backed up and service-aware", async () => {
  const env = await fixture();
  const lifecycle = new FakeLifecycle(true);
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => {} });
  try {
    const snapshot = await manager.snapshot();
    const draft = structuredClone(snapshot.config);
    draft.members.model = "Bridge workspace";
    const preview = await manager.preview(draft, snapshot.config.revision, snapshot.digest);
    assert.equal(preview.nextRevision, 2);
    assert.deepEqual(preview.changes.map((change) => change.path), ["/members/model"]);

    const result = await manager.apply(draft, snapshot.config.revision, snapshot.digest);
    assert.equal(result.applied, true);
    assert.equal(result.serviceRestarted, true);
    assert.equal(lifecycle.restarts, 1);
    assert.deepEqual(lifecycle.healthDigests, [(await manager.snapshot()).digest]);
    assert.equal((await manager.snapshot()).config.revision, 2);
    assert.equal((await manager.snapshot()).config.members.model, "Bridge workspace");
    assert.equal((await lstat(env.configPath)).mode & 0o777, 0o600);
    assert.deepEqual((await manager.history()).map((entry) => entry.revision), [1]);

    const database = new BridgeDatabase(path.join(env.state, "bridge.sqlite"));
    try {
      database.initialize();
      const events = database.db.prepare("SELECT event_type FROM audit_events ORDER BY id").all() as Array<{ event_type: string }>;
      assert.deepEqual(events.map((event) => event.event_type), ["config.apply.started", "config.applied"]);
    } finally {
      database.close();
    }
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("config apply rejects stale snapshots and active task state", async () => {
  const env = await fixture();
  const manager = new ConfigManager(env.configPath);
  try {
    const snapshot = await manager.snapshot();
    const draft = structuredClone(snapshot.config);
    draft.members.model = "Stale test";
    await assert.rejects(manager.preview(draft, snapshot.config.revision, "wrong-digest"), /刷新后重新确认/);

    const database = new BridgeDatabase(path.join(env.state, "bridge.sqlite"));
    const timestamp = new Date().toISOString();
    try {
      database.initialize();
      database.createSession({
        id: "S-CONFIG", sessionKey: "config", installationId: "test-installation", botId: "bot", senderId: "user-1",
        channelKey: "user-1", projectAlias: "test", sessionAlias: "default", codexThreadId: null, selectedSkill: null, selectedSkillPluginId: null,
        selectedModel: null, selectedReasoningEffort: null, createdAt: timestamp, updatedAt: timestamp,
      });
      database.createTask({
        id: "T-CONFIG", sessionId: "S-CONFIG", senderId: "user-1", projectAlias: "test", prompt: "queued",
        mode: "analyze", status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null,
        model: null, reasoningEffort: null, configRevision: 1, policyDigest: "policy", worktreePath: null,
        worktreeBaseCommit: null, resultText: null, errorText: null, deliveryStatus: "NOT_STARTED",
        createdAt: timestamp, updatedAt: timestamp, startedAt: null, finishedAt: null,
      });
    } finally {
      database.close();
    }
    await assert.rejects(manager.apply(draft, snapshot.config.revision, snapshot.digest), /排队任务/);
    assert.equal((await manager.snapshot()).config.revision, 1);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

for (const incoming of [false, true]) {
  test(`配置只等待后台预热，等待时接单且新工作阻断应用 (incoming=${incoming})`, async t => {
    const env = await fixture(), lifecycle = new FakeLifecycle(true);
    const boot = await InstanceLock.acquire(env.state, env.configPath);
    const gate = new MaintenanceAdmissionGate();
    let pauses = 0, finishWarmup!: () => void, finishWork: (() => void) | undefined;
    const warming = gate.run(() => new Promise<void>(resolve => { finishWarmup = resolve; }), "warmup");
    const server = new MaintenanceServer(env.state, boot.info.token, gate, async () => { pauses++; }, async () => {});
    server.start();
    t.after(async () => {
      finishWarmup();
      finishWork?.();
      await server.stop();
      await boot.release();
      await rm(env.directory, { recursive: true, force: true });
    });
    const manager = new ConfigManager(env.configPath, { lifecycle });
    const base = await manager.snapshot(), draft = structuredClone(base.config);
    draft.limits.maxQueuedTasks = 11;
    const pending = manager.apply(draft, base.config.revision, base.digest);
    const file = path.join(env.state, ".runtime/maintenance-ack.json");
    let ack;
    for (let i = 0; i < 100 && !ack; i++) {
      await delay(30);
      ack = await readFile(file, "utf8").catch(() => undefined);
    }
    assert.deepEqual(JSON.parse(ack!).blockers, ["warmup"]);
    assert.equal(gate.paused, false);
    assert.equal(pauses, 0);
    const work = incoming ? gate.run(() => new Promise<void>(resolve => { finishWork = resolve; })) : undefined;
    finishWarmup();
    await warming;
    if (incoming) {
      await assert.rejects(pending, /inFlightOrUnknown/);
      assert.equal((await manager.snapshot()).digest, base.digest);
      finishWork?.();
      await work;
    } else {
      assert.equal((await pending).applied, true);
    }
    assert.equal(gate.paused, false);
    assert.equal(pauses, incoming ? 0 : 1);
    assert.equal(lifecycle.restarts, pauses);
  });
}

for (const changedBoot of [false, true]) {
  test(`failed idle recheck resumes only the paused boot (changed=${changedBoot})`, async t => {
    const env = await fixture(), lifecycle = new FakeLifecycle(true);
    t.after(() => rm(env.directory, { recursive: true, force: true }));
    let boot = await InstanceLock.acquire(env.state, env.configPath);
    const actions: string[] = [];
    const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async (operation, action) => {
      actions.push(action + "-" + operation);
      if (action === "PAUSE") {
        // The second read cannot prove idleness. Do not migrate or repair the incomplete database.
        await writeFile(path.join(env.state, "bridge.sqlite"), "", { mode: 0o600 });
        if (changedBoot) {
          await boot.release();
          boot = await InstanceLock.acquire(env.state, env.configPath);
        }
      }
    } });
    const original = await readFile(env.configPath, "utf8");
    const snapshot = await manager.snapshot(), draft = structuredClone(snapshot.config);
    draft.limits.maxQueuedTasks = 7;
    await assert.rejects(manager.apply(draft, snapshot.config.revision, snapshot.digest), /暂停后复核空闲状态.*原配置未改动/);
    assert.equal(await readFile(env.configPath, "utf8"), original);
    assert.equal(lifecycle.restarts, 0);
    assert.match(actions[0]!, /^PAUSE-/u);
    assert.deepEqual(actions.slice(1), changedBoot ? [] : [actions[0]!.replace("PAUSE-", "RESUME-")]);
  });
}

test("runtime preflight blocks config before backups, maintenance and restart", async () => {
  const env = await fixture(), lifecycle = new FakeLifecycle(true);
  let pauses = 0, preflights = 0;
  const original = await readFile(env.configPath, "utf8");
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => { pauses++; },
    runtimePreflight: async candidate => {
      preflights++;
      assert.equal(candidate.members.model, "Candidate");
      assert.equal(await readFile(env.configPath, "utf8"), original);
      throw new Error("CLI_SIGNATURE");
    } });
  try {
    const snapshot = await manager.snapshot(), draft = structuredClone(snapshot.config);
    draft.members.model = "Candidate";
    await assert.rejects(manager.apply(draft, snapshot.config.revision, snapshot.digest), /预检未通过.*原配置未改动.*CLI_SIGNATURE/);
    assert.equal(await readFile(env.configPath, "utf8"), original);
    assert.deepEqual(await manager.history(), []);
    assert.equal(preflights, 1); assert.equal(pauses, 0); assert.equal(lifecycle.restarts, 0);
  } finally { await rm(env.directory, { recursive: true, force: true }); }
});

test("config failure reports unconfirmed service recovery while restoring exact config", async () => {
  const env = await fixture(), lifecycle = new FakeLifecycle(true, true);
  const original = await readFile(env.configPath, "utf8");
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => {} });
  try {
    const snapshot = await manager.snapshot(), draft = structuredClone(snapshot.config);
    draft.members.model = "Health failure";
    await assert.rejects(manager.apply(draft, snapshot.config.revision, snapshot.digest), /检查服务就绪.*已恢复上一修订，服务恢复未确认/);
    assert.equal(await readFile(env.configPath, "utf8"), original);
  } finally { await rm(env.directory, { recursive: true, force: true }); }
});

for (const recoveryStage of ["重启服务", "检查服务就绪", null]) {
  test(`restart timeout preserves the original failure and audits recovery (${recoveryStage ?? "success"})`, async t => {
    const env = await fixture();
    t.after(() => rm(env.directory, { recursive: true, force: true }));
    let restarts = 0;
    const healthDigests: Array<string | undefined> = [];
    const manager = new ConfigManager(env.configPath, {
      maintenance: async () => {},
      lifecycle: {
        async isRunning() { return true; },
        async restart() {
          if (++restarts === 1) throw new Error("candidate timeout token=private-one");
          if (recoveryStage === "重启服务") throw new Error("restart failed token=private-two");
        },
        async healthCheck(digest) {
          healthDigests.push(digest);
          if (recoveryStage === "检查服务就绪") throw new Error("health failed token=private-three");
        },
      },
    });
    const snapshot = await manager.snapshot(), draft = structuredClone(snapshot.config);
    draft.members.model = "Candidate";
    await assert.rejects(manager.apply(draft, snapshot.config.revision, snapshot.digest), /重启服务.*candidate timeout/u);
    assert.equal(restarts, 2);
    assert.deepEqual(healthDigests, recoveryStage === "重启服务" ? [] : [snapshot.digest]);
    assert.equal((await manager.snapshot()).digest, snapshot.digest);
    const database = new BridgeDatabase(path.join(env.state, "bridge.sqlite"));
    try {
      const row = database.db.prepare("SELECT detail_json FROM audit_events WHERE event_type='config.rolled_back_after_failure'").get();
      assert.ok(row && typeof row.detail_json === "string");
      assert.doesNotMatch(row.detail_json, /private-/u);
      const audit = JSON.parse(row.detail_json);
      assert.equal(audit.stage, "重启服务");
      assert.equal(audit.reason, "candidate timeout token=[REDACTED]");
      assert.equal(audit.restoredService, recoveryStage === null);
      assert.equal(audit.recoveryStage, recoveryStage ?? undefined);
      assert.equal(audit.recoveryReason, recoveryStage === null ? undefined
        : recoveryStage === "重启服务" ? "restart failed token=[REDACTED]" : "health failed token=[REDACTED]");
    } finally { database.close(); }
  });
}

test("config apply restores the previous document when restart health fails", async () => {
  const env = await fixture();
  const original = await readFile(env.configPath, "utf8");
  const lifecycle = new FakeLifecycle(true, true);
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => {} });
  try {
    const snapshot = await manager.snapshot();
    const draft = structuredClone(snapshot.config);
    draft.members.model = "Should roll back";
    await assert.rejects(
      manager.apply(draft, snapshot.config.revision, snapshot.digest),
      /已恢复上一修订.*simulated health failure/,
    );
    assert.equal(await readFile(env.configPath, "utf8"), original);
    assert.equal((await manager.snapshot()).config.revision, 1);
    assert.equal(lifecycle.restarts, 2);
    assert.equal(lifecycle.healthDigests.length, 2);
    assert.notEqual(lifecycle.healthDigests[0], snapshot.digest);
    assert.equal(lifecycle.healthDigests[1], snapshot.digest);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("rollback restores a backup as a new monotonic revision", async () => {
  const env = await fixture();
  const manager = new ConfigManager(env.configPath);
  try {
    const first = await manager.snapshot();
    const draft = structuredClone(first.config);
    draft.members.model = "Revision two";
    await manager.apply(draft, first.config.revision, first.digest);

    const second = await manager.snapshot();
    const result = await manager.rollback(1, second.config.revision, second.digest);
    assert.equal(result.applied, true);
    assert.equal(result.candidate.revision, 3);
    const restored = await manager.snapshot();
    assert.equal(restored.config.revision, 3);
    assert.equal(restored.config.members.model, null);
    assert.deepEqual((await manager.history()).map(entry => entry.revision), [2]);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("选择必须匹配当前来源和定义，应用时再次检查，来源离线仍可撤销", async t => {
  const env = await fixture();
  t.after(() => rm(env.directory, { recursive: true, force: true }));
  const key = "team/a", pin = "a".repeat(64);
  let drift = false, scans = 0;
  const manager = new ConfigManager(env.configPath, { inventory: async draft => {
    scans++;
    const result: CapabilityInventorySnapshot = {
      capturedAt: new Date().toISOString(), sourceRevision: draft.revision, sourceDigest: canonicalDigest(draft), warnings: [],
      items: [{ key, source: "team", name: "a", pin, kind: "skills", selected: true, pluginId: null,
        status: drift ? "来源已变更" : "已核实", route: "native", requires: [], verified: !drift }],
    };
    return result;
  } });
  const base = await manager.snapshot();
  const draft = structuredClone(base.config);
  draft.members.sharing.skills = { [key]: pin };
  const preview = await manager.preview(draft, 1, base.digest);
  assert.equal(preview.changes[0]?.risk, "high");
  assert.equal(preview.changes[0]?.path, "/members/sharing/skills/team~1a");
  drift = true;
  await assert.rejects(manager.apply(draft, 1, base.digest, preview.changeDigest), /来源已变更/);
  assert.equal((await manager.snapshot()).config.revision, 1);
  drift = false;
  await manager.apply(draft, 1, base.digest, preview.changeDigest);
  const current = await manager.snapshot();
  const empty = structuredClone(current.config);
  empty.members.sharing.skills = {};
  drift = true;
  const before = scans;
  await manager.apply(empty, 2, current.digest);
  assert.equal(scans, before);
  assert.deepEqual((await manager.snapshot()).config.members.sharing.skills, {});
});

test("no-op and inventory-independent changes avoid discovery but preserve apply guards", async () => {
  const env = await fixture();
  let scans = 0;
  const lifecycle = new FakeLifecycle(true);
  env.config.members.sharing.skills = { "user/local-query": "1".repeat(64) };
  await writeFile(env.configPath, JSON.stringify(env.config), { mode: 0o600 });
  const manager = new ConfigManager(env.configPath, { lifecycle, maintenance: async () => {}, inventory: async () => {
    scans += 1;
    throw new Error("discovery unavailable");
  } });
  try {
    const base = await manager.snapshot();
    assert.equal((await manager.preview(base.config, 1, base.digest)).changes.length, 0);
    assert.equal((await manager.apply(base.config, 1, base.digest)).applied, false);
    const draft = structuredClone(base.config);
    draft.wecom.fileAckTimeoutMs = 45_000;
    draft.members.model = "new display name";
    const preview = await manager.preview(draft, 1, base.digest);
    await assert.rejects(manager.apply(draft, 1, base.digest, "incorrect-preview"), /预览不一致/);
    assert.equal((await manager.apply(draft, 1, base.digest, preview.changeDigest)).applied, true);
    assert.equal(scans, 0);
    assert.equal(lifecycle.restarts, 1);
    assert.deepEqual(lifecycle.healthDigests, [(await manager.snapshot()).digest]);
    await assert.rejects(manager.preview(draft, 1, base.digest), /刷新后重新确认/);

    const fresh = await manager.snapshot();
    for (const mutate of [
      (config: typeof fresh.config) => { config.members.sharing.tools["source/status"] = "3".repeat(64); },
      (config: typeof fresh.config) => { config.members.sharing.skills["user/new"] = "2".repeat(64); },
    ]) {
      const candidate = structuredClone(fresh.config);
      mutate(candidate);
      await assert.rejects(manager.preview(candidate, fresh.config.revision, fresh.digest), /discovery unavailable/);
    }
    assert.equal(scans, 2);

    const deliveryDraft = structuredClone(fresh.config);
    deliveryDraft.wecom.proactiveSend = true;
    const deliveryPreview = await manager.preview(deliveryDraft, fresh.config.revision, fresh.digest);
    assert.equal(deliveryPreview.changes.find((change) => change.path === "/wecom/proactiveSend")?.risk, "high");
    assert.deepEqual(deliveryPreview.configurationWarnings, []);
    assert.equal(scans, 2, "独立消息发送不应被无关的 Codex 能力扫描阻断");

    const timingDraft = structuredClone(fresh.config);
    timingDraft.codex.turnTimeoutMs = 3_600_000;
    timingDraft.limits.followUpTtlMs = 3_600_000;
    timingDraft.wecom.fileAckTimeoutMs = 37_000;
    timingDraft.wecom.inlineMaxBytes = 12_000;
    timingDraft.wecom.streamMaxLifetimeMs = 261_000;
    const timingPreview = await manager.preview(timingDraft, fresh.config.revision, fresh.digest);
    assert.deepEqual(
      timingPreview.changes.map((change) => change.path).sort(),
      ["/codex/turnTimeoutMs", "/limits/followUpTtlMs", "/wecom/fileAckTimeoutMs", "/wecom/inlineMaxBytes", "/wecom/streamMaxLifetimeMs"],
    );
    assert.equal(scans, 2, "消息时序调整不应被无关的 Codex 能力扫描阻断");
  } finally { await rm(env.directory, { recursive: true, force: true }); }
});

test("config preview rejects retired options and permits file ACK edits", async () => {
  const env = await fixture();
  const manager = new ConfigManager(env.configPath);
  try {
    const snapshot = await manager.snapshot();
    const draft = structuredClone(snapshot.config);
    await assert.rejects(manager.preview({ ...draft, wecom: { ...draft.wecom, approvalCards: true } }, snapshot.config.revision, snapshot.digest));
    await assert.rejects(manager.preview({ ...draft, schemaVersion: 8 }, snapshot.config.revision, snapshot.digest));
    draft.wecom.fileAckTimeoutMs = 45_000;
    const preview = await manager.preview(draft, snapshot.config.revision, snapshot.digest);
    assert.deepEqual(preview.configurationWarnings, []);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});
