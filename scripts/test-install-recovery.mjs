import assert from "node:assert/strict";
import test from "node:test";
import { recoverFailedInstall } from "./install-recovery.mjs";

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
