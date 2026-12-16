import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { LocalServiceController, type LocalServiceControllerOptions, type ServiceStatusSnapshot } from "../../src/control/local-service.js";
import { readBridgeStatus } from "../../src/runtime/status.js";
import { recordStartupFailure } from "../../src/runtime/startup-failure.js";
import { testConfig } from "../helpers.js";
import { writePrivateJson } from "../../src/codex-runtime/files.js";
import { canonicalDigest } from "../../src/config/canonical.js";
import { loadConfig } from "../../src/config/load.js";

class Harness extends LocalServiceController {
  statusReads = 0;
  readyAfterReads: number | null = null;
  constructor(configPath: string, readonly value: ServiceStatusSnapshot, options: LocalServiceControllerOptions) {
    super(configPath, options);
  }
  override async status() {
    this.statusReads += 1;
    if (this.readyAfterReads !== null && this.statusReads >= this.readyAfterReads) this.value.runtime.ready = true;
    return structuredClone(this.value);
  }
}

async function fixture(t: TestContext, compatible = true) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-local-service-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  const configPath = path.join(directory, "config.json");
  await mkdir(project);
  await mkdir(path.join(directory, "dist"));
  await writeFile(path.join(directory, "dist", "cli.js"), "// fake CLI; never executed\n");
  const config = testConfig(project, state);
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const value: ServiceStatusSnapshot = {
    launchAgentInstalled: true, launchAgentLoaded: true, loginAutoStartEnabled: true,
    runtime: await readBridgeStatus(configPath),
  };
  const commands: string[][] = [];
  const make = (run?: (args: string[]) => Promise<void>, options: LocalServiceControllerOptions = {}) => new Harness(configPath, value, {
    resolveCli: async () => {
      if (!compatible) throw new Error("CLI 包核验失败");
      return { executable: "fixture", pathEntries: [] };
    },
    projectRoot: directory, platform: "darwin", waitAttempts: 0, waitIntervalMs: 0,
    async runCommand(_file, args) { commands.push(args); await run?.(args); },
    ...options,
  });
  return { state, configPath, value, commands, make };
}

test("unverified CLI reports the package error before submitting launchctl", async (t) => {
  const f = await fixture(t, false);
  await assert.rejects(f.make().start(), /CLI 包核验失败/u);
  assert.deepEqual(f.commands, []);
});

test("failed package check on graceful restart preserves the healthy process", async (t) => {
  const f = await fixture(t, false);
  f.value.runtime.running = true;
  f.value.runtime.ready = true;
  await assert.rejects(f.make().restart(), /CLI 包核验失败/u);
  assert.deepEqual(f.commands, []);
  assert.equal(f.value.runtime.ready, true);
  assert.equal((await f.make().start()).runtime.ready, true);
});

test("compatible start returns readiness using only the fake launcher", async (t) => {
  const f = await fixture(t);
  const service = f.make(async (args) => {
    if (args[0] === "kickstart") { f.value.runtime.running = true; f.value.runtime.ready = true; }
  });
  assert.equal((await service.start()).runtime.ready, true);
  assert.deepEqual(f.commands.map((args) => args[0]), ["enable", "kickstart"]);
});

test("a current startup failure surfaces its sanitized cause immediately", async (t) => {
  const f = await fixture(t);
  const service = f.make(async (args) => {
    if (args[0] === "kickstart") await recordStartupFailure(f.state, f.configPath, new Date().toISOString(), new Error("startup connection failed token=private-value"));
  });
  await assert.rejects(service.start(), (error: Error) => {
    assert.match(error.message, /Bridge 启动失败：startup connection failed/u);
    assert.doesNotMatch(error.message, /private-value/u);
    return true;
  });
  assert.equal(service.statusReads, 2);
});

test("old failure records do not replace the current start timeout", async (t) => {
  const f = await fixture(t);
  await recordStartupFailure(f.state, f.configPath, "2000-01-01T00:00:00.000Z", new Error("old unrelated failure"));
  await assert.rejects(f.make().start(), /启动请求已提交，但 Bridge 未在 30 秒内就绪/u);
});

test("a live unready process keeps the timeout and does not surface an old failure", async (t) => {
  const f = await fixture(t);
  f.value.runtime.running = true;
  f.value.runtime.startedAt = new Date().toISOString();
  await recordStartupFailure(f.state, f.configPath, f.value.runtime.startedAt, new Error("different exited process"));
  await assert.rejects(f.make().start(), /Bridge 进程已启动，但未在 30 秒内就绪/u);
  assert.deepEqual(f.commands, []);
});

test("readiness may arrive after the old ten-second polling window", async (t) => {
  const f = await fixture(t);
  const service = f.make(async (args) => {
    if (args[0] === "kickstart") f.value.runtime.running = true;
  }, { readyWaitAttempts: 120 });
  service.readyAfterReads = 46;
  assert.equal((await service.start()).runtime.ready, true);
  assert.equal(service.statusReads, 46);
});

test("graceful restart surfaces a failure after stop and keeps the service stopped", async (t) => {
  const f = await fixture(t);
  f.value.runtime.running = true;
  f.value.runtime.ready = true;
  const service = f.make(async (args) => {
    if (args.includes("stop")) { f.value.runtime.running = false; f.value.runtime.ready = false; }
    if (args[0] === "kickstart") await recordStartupFailure(f.state, f.configPath, new Date().toISOString(), new Error("new runtime failed"));
  });
  await assert.rejects(service.restart(), /Bridge 启动失败：new runtime failed/u);
  assert.equal(f.value.runtime.running, false);
  assert.equal(f.commands.filter((args) => args.includes("stop")).length, 1);
});

test("console start acknowledges submission without claiming readiness; repeated click does not kickstart again", async (t) => {
  const f = await fixture(t);
  const service = f.make(async (args) => {
    if (args[0] === "kickstart") { f.value.lifecycle = "STARTING"; }
  });
  const submitted = await service.requestStart();
  assert.equal(submitted.actionOutcome, "SUBMITTED");
  assert.equal(submitted.runtime.ready, false);
  await service.requestStart();
  await service.requestRestart();
  assert.deepEqual(f.commands.map(x => x[0]), ["enable", "kickstart"]);
});

test("unknown process ownership prevents console start without invoking launchctl", async (t) => {
  const f = await fixture(t);
  f.value.lifecycle = "RECOVERY_REQUIRED";
  await assert.rejects(f.make().requestStart(), /身份尚未确认/u);
  assert.deepEqual(f.commands, []);
});

test("strict health gate still rejects a starting console submission", async (t) => {
  const f = await fixture(t);
  f.value.lifecycle = "STARTING";
  f.value.runtime.running = true;
  const s = f.make();
  assert.equal((await s.requestStart()).actionOutcome, "SUBMITTED");
  await assert.rejects(s.healthCheck(), /尚未就绪/u);
});

test("strict wait uses elapsed time including status latency, not only poll counts", async (t) => {
  const f = await fixture(t);
  f.value.runtime.running = true;
  let clock = 0;
  const s = f.make(undefined, {readyWaitAttempts:120,waitIntervalMs:250,now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const read = s.status.bind(s);
  s.status = async () => { clock += 12_000; return read(); };
  await assert.rejects(s.start(), /未在 30 秒内就绪/u);
  assert.ok(s.statusReads <= 4);
  assert.deepEqual(f.commands, []);
});

test("config restart waits for a cold launch beyond 30 seconds, with a bounded deadline", async t => {
  const f = await fixture(t);
  for (const readyAt of [37_000, 65_000]) {
    let clock = 0;
    const service = f.make(undefined, { readyWaitAttempts: 120, waitIntervalMs: 250, now: () => clock,
      sleep: async ms => { clock += ms; } });
    const read = service.status.bind(service);
    service.status = async () => {
      const status = await read();
      status.runtime.running = clock > 8_000;
      status.runtime.ready = clock >= readyAt;
      return status;
    };
    if (readyAt < 60_000) await service.restart();
    else await assert.rejects(service.restart(), /等待就绪超时/u);
    assert.equal(clock, Math.min(60_000, readyAt));
  }
});

test("restart waits for the previously owned launchd PID to clear and rejects an unknown replacement", async t => {
  const f = await fixture(t);
  for (const replacement of [null, 2323]) {
    f.commands.length = 0;
    Object.assign(f.value.runtime, { running: true, ready: true, pid: 2121 });
    let stale = 0;
    const service = f.make(async args => {
      if (args.includes("stop")) Object.assign(f.value.runtime, { running: false, ready: false, pid: null });
      if (args[0] === "kickstart") Object.assign(f.value.runtime, { running: true, ready: true });
    }, {waitAttempts: 5});
    const read = service.status.bind(service);
    service.status = async () => {
      const status = await read();
      if (!status.runtime.running) {
        const pid = stale++ < 3 ? 2121 : replacement;
        status.launchd = {loaded:true, state:"waiting", pid, owned:false, lastExitCode:0};
        status.lifecycle = pid === null ? "STOPPED" : "UNKNOWN";
      }
      return status;
    };
    if (replacement === null) await service.restart();
    else await assert.rejects(service.restart(), /身份尚未确认/u);
    assert.ok(stale >= 4);
    assert.equal(f.commands.filter(args => args.includes("stop")).length, 1);
    assert.equal(f.commands.filter(args => args[0] === "kickstart").length, replacement === null ? 1 : 0);
  }
});

test("config health requires the ready boot and on-disk config to match the expected digest", async t => {
  const f = await fixture(t);
  const expected = canonicalDigest(await loadConfig(f.configPath, { validatePaths: false }));
  const startedAt = new Date().toISOString();
  const lock = { pid: 1234, token: "fixture", configPath: f.configPath, startedAt, readyAt: startedAt, configDigest: expected };
  const file = path.join(f.state, ".runtime/bridge.lock");
  Object.assign(f.value.runtime, { running: true, ready: true, pid: lock.pid, startedAt });
  const service = f.make();
  for (const change of [{pid: 2345}, {startedAt: "other"}, {readyAt: null}, {configDigest: "stale"}]) {
    await writePrivateJson(file, {...lock, ...change});
    await assert.rejects(service.healthCheck(expected), /预期配置不一致/u);
  }
  await writePrivateJson(file, lock);
  await service.healthCheck(expected);
  await writePrivateJson(file, {...lock, configDigest: "other"});
  await assert.rejects(service.healthCheck("other"), /预期配置不一致/u);
});

for (const fail of ["enable", "bootstrap", "kickstart"]) {
  test(`console launch failure at ${fail} is not acknowledged as submitted`, async t => {
    const f = await fixture(t); f.value.launchAgentLoaded = false;
    await assert.rejects(f.make(async args => {if(args[0]===fail)throw new Error(`injected-${fail}`);}).requestStart(), new RegExp(`injected-${fail}`));
    assert.equal(f.commands.at(-1)?.[0], fail);
  });
}
