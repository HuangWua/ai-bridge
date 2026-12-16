import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBridgeStatus } from "../../src/runtime/status.js";
import { InstanceLock } from "../../src/runtime/single-instance.js";
import { writePrivateJson } from "../../src/codex-runtime/files.js";
import { processIdentity } from "../../src/runtime/admin-operation.js";
import { StartupTrace } from "../../src/runtime/startup-trace.js";
import { parseLaunchdStatus } from "../../src/control/launchd-status.js";
import { LocalServiceController } from "../../src/control/local-service.js";
import { testConfig } from "../helpers.js";

test("同时处理人数只显示已就绪进程的值，配置文件的变更不会冒充已生效", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "capacity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state"), file = path.join(root, "config.json");
  const config = testConfig(root, state);
  config.limits.maxConcurrentUsers = 8;
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const lock = await InstanceLock.acquire(state, file);
  lock.info.maxConcurrentUsers = 2;
  assert.equal((await readBridgeStatus(file)).members?.maxConcurrentUsers, undefined);
  await lock.markReady();
  assert.equal((await readBridgeStatus(file)).members?.maxConcurrentUsers, 2);
  await lock.release();
  assert.equal((await readBridgeStatus(file)).members?.maxConcurrentUsers, undefined);
});

test("a reused PID never reports ready or authorizes deleting its lock", async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),"startup-owner-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const state=path.join(root,"state"),config=path.join(root,"config.json");
  await writeFile(config,JSON.stringify(testConfig(path.join(root,"project"),state)),{mode:0o600});
  const lock={pid:process.pid,token:"test-token",startedAt:new Date().toISOString(),configPath:config,version:"test",readyAt:new Date().toISOString(),processIdentity:"old-owner"};
  await writePrivateJson(path.join(state,".runtime/bridge.lock"),lock);
  assert.equal((await readBridgeStatus(config)).ready,false);
  assert.equal((await readBridgeStatus(config)).ownership,"unverified");
  await assert.rejects(InstanceLock.acquire(state,config),/PID 身份已改变/u);
  await writePrivateJson(path.join(state,".runtime/bridge.lock"),{...lock,processIdentity:await processIdentity(process.pid)});
  assert.equal((await readBridgeStatus(config)).ready,true);
});

test("launchd-owned process is starting before Bridge creates its lock", async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),"startup-launchd-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const config=path.join(root,"config.json");await writeFile(config,JSON.stringify(testConfig(path.join(root,"project"),path.join(root,"state"))),{mode:0o600});
  const s=new LocalServiceController(config,{homeDirectory:root,readLaunchd:async()=>({loaded:true,state:"running",pid:321,owned:true,lastExitCode:null})});
  assert.equal((await s.status()).lifecycle,"STARTING");
  assert.equal((await s.requestStart()).actionOutcome,"SUBMITTED");
  const unknown=new LocalServiceController(config,{homeDirectory:root,readLaunchd:async()=>({loaded:true,state:"running",pid:321,owned:false,lastExitCode:null})});
  assert.equal((await unknown.status()).lifecycle,"UNKNOWN");
  await assert.rejects(unknown.requestStart(),/身份尚未确认/u);
});

test("launchd parser excludes nested state and never exposes environment",()=>{
  assert.deepEqual(parseLaunchdStatus('\tstate = running\n\tpid = 946\n\tlast exit code = (never exited)\n\tenvironment = {\n\t\tsecret = private-value\n\t\tstate = inactive\n\t}\n'),
    {loaded:true,state:"running",pid:946,owned:false,lastExitCode:null});
});

test("startup trace correlates early and runtime phases without delaying cleanup on diagnostic failure",async()=>{
  const events:Record<string,unknown>[]=[];const trace=new StartupTrace(fields=>events.push(fields));
  await trace.enter("module-loading");
  trace.attach(async()=>{throw new Error("private diagnostic path");},fields=>events.push(fields));
  await trace.enter("runtime-validation");await trace.enter("failed");
  assert.ok(events.every(e=>e.attemptId===trace.attemptId));
  assert.equal(events.filter(e=>e.event==="runtime.startup.phase").length,3);
  assert.doesNotMatch(JSON.stringify(events),/private diagnostic path/u);
});
