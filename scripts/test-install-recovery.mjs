import assert from "node:assert/strict";
import test from "node:test";
import { recoverFailedInstall } from "./install-recovery.mjs";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkInstallation, credentialIdentity, initialConfiguration, setupFailure } from "./distribution/first-install.mjs";

const changed = { mutationStarted: true, runtimeActivationAttempted: true, runtimeActivated: true, newPlistInstalled: true, plistBackup: true, candidateStartAttempted: false };
function operations(failAt) {
  const calls = [];
  const ops = Object.fromEntries(["stopCandidate", "quarantinePlist", "removeNewPlist", "restoreRuntime", "restorePlist", "restartPrevious"].map((name) => [name, async () => {
    calls.push(name);
    if (name === failAt) throw new Error("offline injected failure");
  }]));
  return { calls, ops };
}

test("failed preflight leaves the installed service alone", async () => {
  const { calls, ops } = operations();
  assert.equal((await recoverFailedInstall({ ...changed, mutationStarted: false }, ops)).mode, "unchanged");
  assert.deepEqual(calls, []);
});
test("a status timeout after durable commit preserves the deployed service and never invokes recovery",async()=>{
  const {calls,ops}=operations();
  assert.equal((await recoverFailedInstall({...changed,candidateStartAttempted:true,committed:true},ops)).mode,"committed-status-unconfirmed");
  assert.deepEqual(calls,[]);
});

for (const receipt of ["visible", "unknown", "absent"]) {
  test(`release write failed, receipt ${receipt}: stop only if conclusively absent`, async () => {
    const { calls, ops } = operations();
    ops.isCommitReleased = async () => {
      calls.push("verify");
      if (receipt === "unknown") throw new Error("cannot verify");
      return receipt === "visible";
    };
    const result = await recoverFailedInstall({ ...changed, candidateStartAttempted: true, releaseAttempted: true }, ops);
    assert.equal(result.mode, receipt === "absent" ? "manual-recovery" : "commit-unconfirmed");
    assert.deepEqual(calls, receipt === "absent" ? ["verify", "stopCandidate", "quarantinePlist"] : ["verify"]);
  });
}

test("failure before any candidate start restores old files before restart", async () => {
  const { calls, ops } = operations();
  assert.equal((await recoverFailedInstall(changed, ops)).mode, "restored-before-start");
  assert.deepEqual(calls, ["removeNewPlist", "restoreRuntime", "restorePlist", "restartPrevious"]);
});

test("uncertain runtime activation never restarts an unidentified snapshot", async () => {
  const { calls, ops } = operations();
  const result = await recoverFailedInstall({ ...changed, runtimeActivated: false, newPlistInstalled: false }, ops);
  assert.equal(result.mode, "manual-recovery");
  assert.deepEqual(result.failures, ["activateRuntime"]);
  assert.deepEqual(calls, []);
});

for (const failAt of [undefined, "stopCandidate", "quarantinePlist"]) {
  test(`candidate start attempted: preserve migrated state and never restore old code (${failAt ?? "stopped"})`, async () => {
    const { calls, ops } = operations(failAt);
    const result = await recoverFailedInstall({ ...changed, candidateStartAttempted: true }, ops);
    assert.equal(result.mode, "manual-recovery");
    assert.equal(result.stopConfirmed, failAt !== "stopCandidate");
    assert.equal(result.quarantined, failAt !== "quarantinePlist");
    assert.deepEqual(calls, ["stopCandidate", "quarantinePlist"]);
    assert.deepEqual(result.failures, failAt ? [failAt] : []);
  });
}

for (const failAt of ["removeNewPlist", "restoreRuntime", "restorePlist", "restartPrevious"]) {
  test(`pre-start recovery stops immediately on ${failAt} failure`, async () => {
    const { calls, ops } = operations(failAt);
    const result = await recoverFailedInstall(changed, ops);
    assert.equal(result.mode, "manual-recovery");
    assert.equal(calls.at(-1), failAt);
    assert.deepEqual(result.failures, [failAt]);
  });
}

test("pre-start fence is durably aborted before previous code can restart",async()=>{
  const {calls,ops}=operations(); ops.finishBeforeStart=async()=>{calls.push("finishBeforeStart");};
  assert.equal((await recoverFailedInstall(changed,ops)).mode,"restored-before-start");
  assert.deepEqual(calls,["removeNewPlist","restoreRuntime","restorePlist","finishBeforeStart","restartPrevious"]);
});

test("a failed fence abort cannot restart previous code",async()=>{
  const {calls,ops}=operations(); ops.finishBeforeStart=async()=>{calls.push("finishBeforeStart");throw new Error("offline failure");};
  const result=await recoverFailedInstall(changed,ops); assert.equal(result.mode,"manual-recovery");
  assert.deepEqual(result.failures,["finishBeforeStart"]); assert.ok(!calls.includes("restartPrevious"));
});

test("pre-start recovery restores config before abort and restart",async()=>{
  const {calls,ops}=operations();ops.restoreConfig=async()=>{calls.push("restoreConfig");};ops.finishBeforeStart=async()=>{calls.push("finishBeforeStart");};
  assert.equal((await recoverFailedInstall(changed,ops)).mode,"restored-before-start");
  assert.deepEqual(calls,["removeNewPlist","restoreRuntime","restorePlist","restoreConfig","finishBeforeStart","restartPrevious"]);
});
test("config restoration failure cannot restart the old Bridge",async()=>{
  const {calls,ops}=operations();ops.restoreConfig=async()=>{calls.push("restoreConfig");throw new Error("injected");};
  const result=await recoverFailedInstall(changed,ops);assert.equal(result.mode,"manual-recovery");assert.deepEqual(result.failures,["restoreConfig"]);assert.ok(!calls.includes("restartPrevious"));
});
test("candidate may have touched data: no old config restoration",async()=>{
  const {calls,ops}=operations();ops.restoreConfig=async()=>{calls.push("restoreConfig");};
  assert.equal((await recoverFailedInstall({...changed,candidateStartAttempted:true},ops)).mode,"manual-recovery");assert.ok(!calls.includes("restoreConfig"));
});

function firstInstall(t) {
  const home = mkdtempSync(path.join(tmpdir(), "bridge-first-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, "state");
  const agent = path.join(home, "agent.plist"), current = path.join(state, "runtime/current");
  const template = { revision: 1, members: { enabled: false } };
  const config = path.join(state, "config.json");
  const check = (existingControlApp = async () => null) => checkInstallation({ home, state, agent, current, existingControlApp });
  return { home, state, agent, current, config, check, template };
}

test("首次安装中断后沿用同一安装标记，忽略格式差异，保留原配置字节", t => {
  const { state, config, template } = firstInstall(t);
  mkdirSync(state, { mode: 0o700 });
  const id = initialConfiguration(state, template);
  const reordered = JSON.stringify({ installationId: id, ...template });
  writeFileSync(config, reordered);
  assert.equal(initialConfiguration(state, template), id);
  assert.equal(initialConfiguration(state, template, id), id);
  assert.equal(readFileSync(config, "utf8"), reordered);
  writeFileSync(config, JSON.stringify({ ...template, revision: 2, installationId: id }));
  assert.throws(() => initialConfiguration(state, template, id), /CHANGED/);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).revision, 2);
});

test("安装表单打开后核对标记、文件和目录，不能接管未知状态或重建已移走的配置", t => {
  const { state, config, template } = firstInstall(t);
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(config, "{}", { mode: 0o600 });
  assert.throws(() => initialConfiguration(state, template), /STATE/);
  assert.deepEqual(readdirSync(state), ["config.json"]);
  rmSync(config);
  const id = initialConfiguration(state, template);
  assert.throws(() => initialConfiguration(state, template, "different"), /CHANGED/);
  const cred = path.join(state, "credentials.json");
  symlinkSync(config, cred);
  assert.throws(() => initialConfiguration(state, template, id), /CREDENTIAL_FILE/);
  rmSync(cred);
  if (process.getuid() !== 0) {
    chmodSync(state, 0o500);
    try { assert.throws(() => initialConfiguration(state, template, id), /WRITE/); }
    finally { chmodSync(state, 0o700); }
  }
  rmSync(config);
  assert.throws(() => initialConfiguration(state, template, id), /CHANGED/);
  assert.deepEqual(readdirSync(state), [".first-install-426"]);
});

test("同时打开两个安装窗口时，拒绝覆盖另一窗口新增、替换或移走的凭据", t => {
  const { state, template } = firstInstall(t);
  initialConfiguration(state, template);
  const file = path.join(state, "credentials.json");
  const empty = credentialIdentity(state);
  assert.equal(empty, null);
  writeFileSync(file, "fixture", { mode: 0o600 });
  assert.throws(() => credentialIdentity(state, empty), /CREDENTIAL_FILE/);
  const original = credentialIdentity(state);
  assert.equal(credentialIdentity(state, original), original);
  rmSync(file);
  assert.throws(() => credentialIdentity(state, original), /CREDENTIAL_FILE/);
  writeFileSync(file, "second", { mode: 0o600 });
  assert.throws(() => credentialIdentity(state, original), /CREDENTIAL_FILE/);
});

test("提交时区分已有服务、数据库、应用冲突和凭据写入错误，且不输出原始异常", async t => {
  const { state, agent, current, check, template } = firstInstall(t);
  if (process.getuid() === 0) { await assert.rejects(check(), /ACCOUNT/); return; }
  initialConfiguration(state, template);
  await check();
  for (const [target, code] of [[agent, "SERVICE_EXISTS"], [current, "SERVICE_EXISTS"],
    [path.join(state, "bridge.sqlite"), "DATABASE"], [path.join(state, ".runtime/bridge.lock"), "RUNNING"]]) {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "unchanged");
    await assert.rejects(check(), error => setupFailure(error, "STATE") === code);
    assert.equal(readFileSync(target, "utf8"), "unchanged");
    rmSync(target);
  }
  await assert.rejects(check(async () => ({})), /EXISTING/);
  await assert.rejects(check(async () => { throw Error("fixture"); }), /APP_CONFLICT/);
  assert.equal(setupFailure({ code: "EACCES" }, "STATE"), "ACCESS");
  assert.equal(setupFailure({ code: "ENOSPC" }, "WRITE"), "SPACE");
  assert.equal(setupFailure(Error("private details"), "WRITE"), "WRITE");
});
