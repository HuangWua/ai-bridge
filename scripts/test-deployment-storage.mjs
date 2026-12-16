import assert from "node:assert/strict";
import { access, chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  deploymentId,
  pruneDeploymentRecords,
  pruneTimestampedBackups,
  updateDeploymentManifest,
} from "./deployment-storage.mjs";
import { pruneCompletedDeployment, reviewedConfigPath, installPreparedComponents, recordReadyService, waitForMaintenanceReady, waitForServiceReady } from "./service-deployment.mjs";

function statusClock() {
  let time = 0;
  return { now: () => time, pause: async ms => { time += ms; } };
}

test("a cold boot can finish after one minute or on the final maintenance poll", async () => {
  for (const readyAt of [61_000, 180_000]) {
    const clock = statusClock();
    const candidate = { token: "new", maintenanceReadyAt: "ready" };
    const actual = await waitForMaintenanceReady(async () => {
      if (clock.now() === 0) return { token: "old", maintenanceReadyAt: "stale" };
      return clock.now() < readyAt ? { token: "new", maintenanceReadyAt: null } : candidate;
    }, "old", clock);
    assert.equal(actual, candidate);
    assert.equal(clock.now(), readyAt);
  }
});

test("maintenance polling expires on stale or missing receipts and propagates read errors", async () => {
  const clock = statusClock();
  await assert.rejects(waitForMaintenanceReady(async () => (
    clock.now() < 90_000 ? null : { token: "old", maintenanceReadyAt: "stale" }
  ), "old", clock), /启动超时.*180 秒/u);
  assert.equal(clock.now(), 180_000);
  const error = new Error("unreadable lock");
  await assert.rejects(waitForMaintenanceReady(async () => { throw error; }, "old", clock), e => e === error);
  assert.equal(clock.now(), 180_000);
});

const statusTimeout = () => Object.assign(new Error("status timeout"), { killed: true, signal: "SIGTERM", code: null });

test("a slow status probe after commit can recover within the original deadline", async () => {
  const clock = statusClock(), probes = [];
  await waitForServiceReady(async timeout => {
    probes.push(timeout);
    if (probes.length === 1) {
      await clock.pause(timeout);
      throw statusTimeout();
    }
    if (probes.length === 2) return { stdout: "状态：运行中\n就绪：否\n" };
    return { stdout: "状态：运行中\n就绪：是\n" };
  }, clock);
  assert.equal(probes.length, 3);
  assert.equal(probes[0], 3_000);
  assert.ok(probes[1] > probes[0]);
  assert.ok(clock.now() < 30_000);
});

test("repeated status timeouts share a single 30-second budget", async () => {
  const clock = statusClock();
  await assert.rejects(waitForServiceReady(async timeout => {
    assert.ok(timeout > 0 && timeout <= 30_000 - clock.now());
    await clock.pause(timeout);
    throw statusTimeout();
  }, clock), /30 秒/u);
  assert.equal(clock.now(), 30_000);
});

test("status errors other than an execFile timeout stop immediately", async () => {
  for (const error of [new Error("invalid config"), { ...statusTimeout(), killed: false },
    { ...statusTimeout(), code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }]) {
    const clock = statusClock();
    await assert.rejects(waitForServiceReady(async () => { throw error; }, clock), failure => failure === error);
    assert.equal(clock.now(), 0);
  }
});

test("paired install shares its id without a wrapper deadline and never retries a failed phase", () => {
  const id = deploymentId(123, 456);
  const configPath = "/fixture/config.json", projectRoot = "/fixture/checkout";
  const options = ["--release-upgrade=" + "a".repeat(64)];
  const params = { deploymentId: id, projectRoot, configPath, options };
  const expected = [
    [path.join(projectRoot, "scripts/install-launchagent.mjs"), configPath, "--deployment-id=" + id, ...options],
    [path.join(projectRoot, "scripts/install-control-app.mjs"), configPath, "--skip-build", "--deployment-id=" + id],
  ];
  for (const failAt of [0, 1, 2]) {
    const calls = [], failure = new Error("injected failure");
    const install = () => installPreparedComponents(params, (executable, args, settings) => {
      assert.equal(executable, process.execPath);
      assert.deepEqual(settings, { cwd: projectRoot, stdio: "inherit" });
      if (calls.push(args) === failAt) throw failure;
    });
    if (!failAt) install();
    else assert.throws(install, error => error.cause === failure && error.message.includes(id)
      && error.message.includes(failAt === 1 ? "未开始安装控制台" : "服务安装已完成"));
    assert.deepEqual(calls, expected.slice(0, failAt || 2));
  }
});

test("an unrecorded service commit preserves recovery files and cannot report service-ready", async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "bridge-receipt-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const launchAgents = path.join(stateDir, "fixture-agents");
  const runtime = path.join(stateDir, "runtime"), records = path.join(stateDir, "deployment-backups");
  const id = deploymentId(123, 456), receipt = path.join(records, id, "manifest.json");
  await mkdir(launchAgents);
  await mkdir(runtime);
  for (const timestamp of [1, 2, 3]) {
    await mkdir(path.join(runtime, "backup-" + timestamp));
    await writeFile(path.join(launchAgents, "com.openai.wecom-codex-bridge.plist.backup-" + timestamp), "fixture");
  }
  await mkdir(receipt, { recursive: true, mode: 0o700 }); // A conflicting directory blocks the manifest write.
  for (let i = 1; i <= 10; i++) await mkdir(path.join(records, deploymentId(i, 456)));
  const service = { version: "3.0.0", digest: "a".repeat(64), runtimeBackup: "backup-3" };
  const params = { stateDir, launchAgents, deploymentId: id, configRevision: 51, service };
  await assert.rejects(recordReadyService(params), error => error.message.includes(id)
    && error.message.includes("已提交并就绪") && /not a safe regular file/u.test(error.cause.message));
  assert.equal((await readdir(runtime)).length, 3);
  assert.equal((await readdir(launchAgents)).length, 3);
  assert.equal((await readdir(records)).length, 11);

  await rm(receipt, { recursive: true });
  const result = await recordReadyService(params);
  assert.equal(result, receipt);
  const manifest = JSON.parse(await readFile(receipt, "utf8"));
  assert.equal(manifest.status, "service-ready");
  assert.equal(manifest.configRevision, 51);
  assert.deepEqual(manifest.components.service, service);
  await assert.rejects(pruneCompletedDeployment({ stateDir, launchAgents, manifest }));
  assert.equal((await readdir(runtime)).length, 3);
  assert.equal((await readdir(launchAgents)).length, 3);
  const configs = path.join(stateDir, "config-backups");
  await mkdir(configs);
  manifest.components.service.priorConfig = "prior-release-" + "a".repeat(64) + ".json";
  for (const name of [manifest.components.service.priorConfig, "prior-release-" + "b".repeat(64) + ".json", "config-r1.json"]) {
    await writeFile(path.join(configs, name), "fixture");
  }
  manifest.status = "complete";
  manifest.components.controlApp = {runtimeDigest: service.digest};
  await pruneCompletedDeployment({ stateDir, launchAgents, manifest });
  assert.deepEqual((await readdir(configs)).sort(), ["config-r1.json", manifest.components.service.priorConfig]);
  assert.deepEqual(await readdir(runtime), ["backup-3"]);
  assert.deepEqual(await readdir(launchAgents), ["com.openai.wecom-codex-bridge.plist.backup-3"]);
  assert.equal((await readdir(records)).length, 10);
});

test("timestamped backup retention removes only old managed entries", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-retention-"));
  try {
    for (const timestamp of [10, 20, 30]) await writeFile(path.join(directory, `service.backup-${timestamp}`), "fixture");
    await writeFile(path.join(directory, "service.backup-manual"), "fixture");
    await symlink(path.join(directory, "service.backup-30"), path.join(directory, "service.backup-999"));
    const result = await pruneTimestampedBackups({
      directory,
      pattern: /^service\.backup-(\d+)$/u,
      kind: "file",
      keep: 1,
    });
    assert.deepEqual(result.removed.map((entry) => path.basename(entry)), ["service.backup-20", "service.backup-10"]);
    assert.deepEqual((await readdir(directory)).sort(), ["service.backup-30", "service.backup-999", "service.backup-manual"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("deployment manifest merges component records without copying state content", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "bridge-deployment-record-"));
  try {
    await chmod(stateDir, 0o700);
    const id = deploymentId(123, 456);
    const first = await updateDeploymentManifest(stateDir, id, {
      status: "service-ready",
      components: { service: { version: "2.4.0", runtimeBackup: "backup-1" } },
    });
    await updateDeploymentManifest(stateDir, id, {
      status: "complete",
      components: { controlApp: { installed: "Bridge.app" } },
    });
    const manifest = JSON.parse(await readFile(first, "utf8"));
    assert.equal(manifest.status, "complete");
    assert.equal(manifest.components.service.version, "2.4.0");
    assert.equal(manifest.components.controlApp.installed, "Bridge.app");
    assert.match(manifest.createdAt, /^\d{4}-/u);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("deployment record retention ignores manually named recovery directories", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "bridge-deployment-prune-"));
  try {
    await chmod(stateDir, 0o700);
    const root = path.join(stateDir, "deployment-backups");
    await mkdir(root, { mode: 0o700 });
    for (const timestamp of [1, 2, 3]) await mkdir(path.join(root, `deployment-${timestamp}-1`), { mode: 0o700 });
    await mkdir(path.join(root, "manual-recovery"));
    const result = await pruneDeploymentRecords(stateDir, 2);
    assert.deepEqual(result.removed.map((entry) => path.basename(entry)), ["deployment-1-1"]);
    await access(path.join(root, "manual-recovery"));
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("单独核对的新配置只适用于带预览摘要的正式切换，拒绝缺省、相对路径和重复参数", () => {
  const plan = "--release-upgrade=" + "c".repeat(64);
  const file = "--reviewed-config=/tmp/fixture.json";
  assert.equal(reviewedConfigPath([plan]), undefined);
  assert.equal(reviewedConfigPath([plan, file]), "/tmp/fixture.json");
  for (const args of [[file], [file, plan, file], [plan, "--reviewed-config=relative"], ["--release-upgrade=fake", file]])
    assert.throws(() => reviewedConfigPath(args));
});
