import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileDigest, writePrivateJson } from "../../src/codex-runtime/files.js";
import { selectionFile, readCliSelection } from "../../src/codex-runtime/cli-selection.js";
import { assertReplacementIdentity, planReleaseUpgrade, switchRelease, restoreRelease, assertReleaseConfig } from "../../src/codex-runtime/release-upgrade.js";
import { MaintenanceAdmissionGate, MaintenanceServer, maintenanceSnapshot, requestMaintenance, readMaintenanceSnapshot } from "../../src/runtime/maintenance.js";
import { AdminOperationCoordinator, processIdentity } from "../../src/runtime/admin-operation.js";
import { assertInstallSettled, checkInstallBootstrap, writeInstallFence, waitForInstallCommit, type InstallFence } from "../../src/runtime/install-fence.js";
import { assertIsolatedWorkspace, CodexIsolationUnavailableError, sandboxPolicy } from "../../src/codex-runtime/isolation.js";
import { canonicalDigest } from "../../src/config/canonical.js";
import { loadConfig } from "../../src/config/load.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { seedCli } from "../fakes/cli.js";
import { testConfig } from "../helpers.js";
import { BRIDGE_VERSION } from "../../src/version.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-runtime-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  await mkdir(state, { mode: 0o700 });
  const config = testConfig(root, state), configPath = path.join(root, "config.json");
  await writePrivateJson(configPath, config);
  return { config, configPath, root, state };
}

test("maintenance drains admitted nested mutations and rejects inherited timers after their parent ends", async () => {
  const gate = new MaintenanceAdmissionGate(); let finish!: () => void; let timer!: Promise<boolean>;
  const operation = gate.run(async () => {
    timer = new Promise((resolve) => setTimeout(() => { gate.run(async () => {}).then(() => resolve(false), () => resolve(true)); }, 20));
    await new Promise<void>((resolve) => { finish = resolve; });
    await gate.run(async () => {});
  });
  gate.close(); await assert.rejects(gate.run(async () => { throw new Error("must not enter"); }), /输入未接收/);
  const draining = gate.drain(); finish(); await operation; await draining; assert.equal(await timer, true);
  assert.equal(gate.activeOperations, 0); gate.reopen(); await gate.run(async () => {});
});

test("administrative operation context prevents self-deadlock, excludes concurrent operations and rejects forged ownership", async (t) => {
  const f = await fixture(t); const lock = new AdminOperationCoordinator(f.state);
  await lock.run(async (context) => {
    assert.equal(await lock.run(async () => 7, context), 7);
    await assert.rejects(lock.run(async () => 0), /另一个管理操作/);
    await assert.rejects(lock.run(async () => 0, { ...context }), /上下文无效/);
  });
  assert.equal(await lock.run(async () => 8), 8);
});

test("read-only busy check handles actual V19 empty/history and does not initialize missing or old stores", async (t) => {
  const f = await fixture(t); assert.equal((await readMaintenanceSnapshot(f.state)).idle, true);
  assert.equal((await readdir(f.state)).includes("bridge.sqlite"), false);
  const db = new BridgeDatabase(path.join(f.state,"bridge.sqlite")); db.initialize(); assert.equal(maintenanceSnapshot(db).idle, true); db.close();
  const before = await fileDigest(path.join(f.state,"bridge.sqlite")); assert.equal((await readMaintenanceSnapshot(f.state)).idle,true);
  assert.equal(await fileDigest(path.join(f.state,"bridge.sqlite")),before);
  const old = path.join(f.root,"old"); await mkdir(old,{mode:0o700}); const legacy = new BridgeDatabase(path.join(old,"bridge.sqlite"));
  legacy.db.exec("CREATE TABLE tasks(id TEXT, status TEXT); INSERT INTO tasks VALUES('unfinished','RUNNING')"); legacy.close();
  const oldDigest = await fileDigest(path.join(old,"bridge.sqlite")); await assert.rejects(readMaintenanceSnapshot(old),/没有初始化或迁移/);
  assert.equal(await fileDigest(path.join(old,"bridge.sqlite")),oldDigest);
});

test("maintenance COUNT matrix includes uncertain/future retries but not unclicked card buttons or settled batches", async (t) => {
  const f = await fixture(t); const db = new BridgeDatabase(path.join(f.state,"matrix.sqlite")); t.after(() => db.close());
  // Purpose-built relational fixture for every read-only query (no business-data payload).
  db.db.exec(`CREATE TABLE tasks(id TEXT,status TEXT,input_batch_id TEXT,delivery_status TEXT,finished_at TEXT);
    CREATE TABLE approvals(id TEXT,task_id TEXT,status TEXT,resolved_at TEXT); CREATE TABLE approval_applications(approval_id TEXT,status TEXT);
    CREATE TABLE input_batches(id TEXT,status TEXT); CREATE TABLE attachment_receipts(status TEXT);
    CREATE TABLE attachment_input_snapshots(status TEXT); CREATE TABLE card_actions(status TEXT);
    CREATE TABLE outbox(status TEXT,attempts INTEGER); CREATE TABLE delivery_attempts(outcome TEXT,id TEXT,task_id TEXT,finished_at TEXT,channel_kind TEXT,artifact_id TEXT);
    CREATE TABLE session_workspaces(state TEXT); CREATE TABLE sessions(lifecycle_state TEXT);
    INSERT INTO tasks VALUES('settled','SUCCEEDED','done','SENT','now'); INSERT INTO input_batches VALUES('done','DISPATCHED');
    INSERT INTO card_actions VALUES('PENDING'); INSERT INTO outbox VALUES('FAILED',8);`);
  assert.equal(maintenanceSnapshot(db).idle,true);
  db.db.exec("INSERT INTO tasks VALUES('parked','WAITING_INPUT',NULL,'PENDING',NULL)");
  assert.equal(maintenanceSnapshot(db).idle, true, "普通重启应允许保留等待补充的任务");
  const replacement = maintenanceSnapshot(db, { replacingConfig: true });
  assert.equal(replacement.idle, false);
  assert.deepEqual(replacement.blockers, ["waitingReplies"]);
  db.db.exec("DELETE FROM tasks WHERE id='parked'");
  assert.equal(maintenanceSnapshot(db, { replacingConfig: true }).idle, true);
  const cases: Array<[string,string,string]> = [
    ["tasks","INSERT INTO tasks VALUES('pending','NEEDS_RECONCILIATION',NULL,'UNCERTAIN',NULL)","DELETE FROM tasks WHERE id='pending'"],
    ["approvals","INSERT INTO approvals VALUES('a','settled','PENDING',NULL)","DELETE FROM approvals"],
    ["approvalApplications","INSERT INTO approval_applications VALUES('missing','DISPATCHED')","DELETE FROM approval_applications"],
    ["batches","INSERT INTO input_batches VALUES('lost','DISPATCHED')","DELETE FROM input_batches WHERE id='lost'"],
    ["receivingAttachments","INSERT INTO attachment_receipts VALUES('VALIDATING')","DELETE FROM attachment_receipts"],
    ["waitingAttachmentSnapshots","INSERT INTO attachment_input_snapshots VALUES('WAITING')","DELETE FROM attachment_input_snapshots"],
    ["cardActions","INSERT INTO card_actions VALUES('CLAIMED')","DELETE FROM card_actions WHERE status='CLAIMED'"],
    ["outbox","INSERT INTO outbox VALUES('FAILED',1)","DELETE FROM outbox WHERE attempts=1"],
    ["deliveries","INSERT INTO delivery_attempts(outcome) VALUES('UNCERTAIN')","DELETE FROM delivery_attempts"],
    ["resources","INSERT INTO session_workspaces VALUES('CLEANING')","DELETE FROM session_workspaces"],
    ["archives","INSERT INTO sessions VALUES('ARCHIVING')","DELETE FROM sessions"],
  ];
  for (const [key,add,remove] of cases) { db.db.exec(add); const result=maintenanceSnapshot(db); assert.equal(result.idle,false,key); assert.equal(result.counts[key],1,key); db.db.exec(remove); }
  db.db.exec(`UPDATE tasks SET status='FAILED', delivery_status='UNCERTAIN' WHERE id='settled';
    INSERT INTO delivery_attempts VALUES('UNCERTAIN','d','settled','now','reply-final',NULL)`);
  assert.deepEqual(maintenanceSnapshot(db).blockers, ["tasks","batches","deliveries"]);
  const switchable = () => maintenanceSnapshot(db, { switchingCli: true }).idle;
  assert.equal(switchable(), true);
  for (const change of ["finished_at=NULL", "artifact_id='file'", "outcome='SENDING'", "channel_kind='upload'"]) {
    db.db.exec(`UPDATE delivery_attempts SET ${change}`);
    assert.equal(switchable(), false, change);
    db.db.exec("UPDATE delivery_attempts SET outcome='UNCERTAIN', finished_at='now', channel_kind='reply-final', artifact_id=NULL");
  }
  db.db.exec("DELETE FROM delivery_attempts; UPDATE tasks SET delivery_status='SENT'");
  assert.equal(maintenanceSnapshot(db).idle,true);
});
test("settled dispatched approvals do not block maintenance; incomplete or uncertain applications remain blocked without rewriting facts",async(t)=>{
  const f=await fixture(t),db=new BridgeDatabase(path.join(f.state,"bridge.sqlite"));db.initialize();t.after(()=>db.close());
  db.db.exec("PRAGMA foreign_keys=OFF");
  // Minimal relational facts; no request, sender, token or message contents.
  db.db.exec(`INSERT INTO tasks(id,session_id,sender_id,project_alias,prompt,mode,status,phase,delivery_status,created_at,updated_at,finished_at)
    VALUES('t','synthetic','synthetic','test','','analyze','SUCCEEDED','done','DELIVERED','now','now','now');
    INSERT INTO approvals(id,task_id,sender_id,server_request_id,request_type,summary,summary_hash,token_hash,status,created_at,expires_at,resolved_at)
    VALUES('a','t','synthetic','synthetic','synthetic','','synthetic','synthetic','APPROVED','now','now','now');
    INSERT INTO approval_applications(approval_id,status,updated_at) VALUES('a','DISPATCHED','now');`);
  assert.equal(maintenanceSnapshot(db).idle,true);assert.equal(db.approvalApplication('a'),'DISPATCHED');
  for(const status of ['PENDING','APPLYING','UNCERTAIN']){
    db.db.prepare("UPDATE approval_applications SET status=?").run(status);assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  }
  db.db.exec("UPDATE approval_applications SET status='DISPATCHED'");
  for(const status of ['RUNNING','FAILED','CANCELLED','INTERRUPTED','NEEDS_RECONCILIATION']){
    db.db.prepare("UPDATE tasks SET status=?").run(status);assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  }
  db.db.exec("UPDATE tasks SET status='SUCCEEDED',finished_at=NULL");assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  db.db.exec("UPDATE tasks SET finished_at='now';UPDATE approvals SET resolved_at=NULL");assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  db.db.exec("UPDATE approvals SET resolved_at='now',status='ORPHANED'");assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  db.db.exec("UPDATE approvals SET status='DENIED'");assert.equal(maintenanceSnapshot(db).idle,true);
  db.db.exec("UPDATE approvals SET task_id='missing'");assert.equal(maintenanceSnapshot(db).counts.approvalApplications,1);
  assert.equal(db.approvalApplication('a'),'DISPATCHED');
});

test("maintenance request/ack is fenced by boot and nonce; busy refusal resumes components", async (t) => {
  const f=await fixture(t); const gate=new MaintenanceAdmissionGate(); let paused=0,resumed=0;
  const server=new MaintenanceServer(f.state,"boot",gate,async()=>{paused++;},async()=>{resumed++;}); server.start(); t.after(()=>server.stop());
  await requestMaintenance(f.state,"boot","OP-a","PAUSE",2_000); assert.equal(gate.paused,true);
  await requestMaintenance(f.state,"boot","OP-a","RESUME",2_000); assert.equal(gate.paused,false); assert.equal(paused,1); assert.equal(resumed,1);
  await assert.rejects(requestMaintenance(f.state,"wrong-boot","OP-a","PAUSE",200),/ACK 未确认/); assert.equal(gate.paused,false);
  const db=new BridgeDatabase(path.join(f.state,"bridge.sqlite")); db.initialize(); db.db.exec("PRAGMA foreign_keys=OFF"); db.db.exec("INSERT INTO approval_applications(approval_id,status,updated_at) VALUES('missing','PENDING','now')"); db.close();
  await assert.rejects(requestMaintenance(f.state,"boot","OP-b","PAUSE",2_000),/被阻断/);
  await new Promise((resolve)=>setTimeout(resolve,100)); assert.equal(gate.paused,false); assert.equal(resumed,2);
});

test("isolation rejects daily profile overlap in either direction before any candidate spawn",()=>{
  const daily = ["/Users/synthetic", "/private/custom-codex"];
  for (const root of ["/Users/synthetic", "/Users/synthetic/tmp", "/Users", "/private/custom-codex/tmp", "/private"]) {
    assert.throws(() => assertIsolatedWorkspace(root, daily), CodexIsolationUnavailableError);
  }
  assert.doesNotThrow(() => assertIsolatedWorkspace("/private/tmp/unique-synthetic", daily));
  assert.doesNotThrow(() => assertIsolatedWorkspace("/Users/synthetic-other", daily));
  const policy = sandboxPolicy(["/code"], "/isolated");
  assert.ok(policy.includes('(allow file-read* (literal "/"))'));
  assert.ok(!policy.includes('(subpath "/")'));
});

test("owned process control rejects PID reuse, unconfirmed starts and unrelated native processes",async(t)=>{
  const f=await fixture(t); const {stopOwnedBridge}=await import("../../src/runtime/owned-process.js"); const lock=new AdminOperationCoordinator(f.state);
  let signalled=0; const base={pid:1234,token:"OWNED-BOOT",startedAt:new Date().toISOString(),configPath:f.configPath,version:BRIDGE_VERSION,readyAt:new Date().toISOString(),processIdentity:"kernel-start"};
  const file=path.join(f.state,".runtime/bridge.lock");
  const ops={identity:async()=>"reused-start",command:async()=>`/node /bridge/dist/cli.js start --config ${f.configPath}`,signal:()=>{signalled++;}};
  await lock.run(async(context)=>{
    await writePrivateJson(file,base); await assert.rejects(stopOwnedBridge(f.configPath,context,ops,1),/未发送信号/);
    ops.identity=async()=>"kernel-start"; ops.command=async()=>"/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
    await assert.rejects(stopOwnedBridge(f.configPath,context,ops,1),/未发送信号/);
    ops.command=async()=>`/node /bridge/dist/cli.js start --config ${f.configPath}extra`;
    await assert.rejects(stopOwnedBridge(f.configPath,context,ops,1),/未发送信号/); assert.equal(signalled,0);
    ops.command=async()=>`/node /bridge/dist/cli.js start --config ${f.configPath}`;
    let identities=0; const verified={...ops,identity:async()=>++identities<=2?"kernel-start":null};
    await stopOwnedBridge(f.configPath,context,verified,1); assert.equal(signalled,1);
  });
});


test("部署只等待本次安装的进程和提交，不需要历史 CLI 凭证", async t => {
  const { config, state } = await fixture(t);
  const build = "b".repeat(64);
  const fence: InstallFence = {
    schemaVersion: 1, operationId: "deployment-1-2", phase: "PREPARED", workerPid: process.pid,
    workerIdentity: (await processIdentity(process.pid))!, configDigest: canonicalDigest(config), bridgeDigest: build,
    newBootId: null, candidateStartAttempted: false, businessDbMayHaveChanged: false, nativeHomeMayHaveChanged: false,
    updatedAt: new Date().toISOString(), reason: null,
  };
  for (const phase of ["PREPARED", "ACTIVATING", "RECOVERY_REQUIRED"] as const) {
    await writeInstallFence(state, { ...fence, phase });
    await assert.rejects(assertInstallSettled(state));
    await assert.rejects(checkInstallBootstrap(config, build));
  }
  Object.assign(fence, { phase: "ACTIVATING", candidateStartAttempted: true, businessDbMayHaveChanged: true, nativeHomeMayHaveChanged: true });
  await writeInstallFence(state, fence);
  assert.equal((await checkInstallBootstrap(config, build))?.phase, "ACTIVATING");
  await assert.rejects(checkInstallBootstrap({ ...config, revision: config.revision + 1 }, build));
  await assert.rejects(checkInstallBootstrap(config, "a".repeat(64)));
  await assert.rejects(waitForInstallCommit(state, "another", "boot", 100));
  await writeInstallFence(state, { ...fence, phase: "COMMITTED", newBootId: "boot" });
  await assert.rejects(waitForInstallCommit(state, fence.operationId, "other", 100));
  await waitForInstallCommit(state, fence.operationId, "boot", 1000);
  await assertInstallSettled(state);
  assert.equal(await checkInstallBootstrap(config, "a".repeat(64)), null);
});

test("部署与回退不会修改运行 CLI，撤销配置替换按原字节恢复", async t => {
  const { root, config, configPath } = await fixture(t);
  const original = JSON.stringify({ ...config, codex: { ...config.codex, binary: "/removed/old/bin/codex" } });
  await writeFile(configPath, original);
  assert.deepEqual(await loadConfig(configPath), config);
  await seedCli(config);
  const bytes = () => readFile(selectionFile(config), "utf8");
  const cli = await bytes();
  const plain = await planReleaseUpgrade(config, configPath);
  await switchRelease(configPath, config, plain);
  assert.equal(await readFile(configPath, "utf8"), original);
  const reviewed = path.join(root, "next.json"), next = { ...config, revision: config.revision + 1 };
  for (const changed of [{ ...next, installationId: "other" }, config, { ...next, stateDir: root },
    { ...next, codex: { ...next.codex, environmentPassthrough: ["SECRET"] } },
    { ...next, wecom: { ...next.wecom, botIdEnv: "OTHER" } }]) assert.throws(() => assertReplacementIdentity(config, changed));
  await writePrivateJson(reviewed, next);
  const plan = await planReleaseUpgrade(next, configPath, reviewed);
  assert.notEqual(plan.previewDigest, plain.previewDigest);
  await writePrivateJson(reviewed, { ...next, revision: 3 });
  await assert.rejects(switchRelease(configPath, next, plan));
  assert.equal(await readFile(configPath, "utf8"), original);
  await writePrivateJson(reviewed, next);
  await switchRelease(configPath, next, plan);
  assert.deepEqual(await loadConfig(configPath), next);
  assert.equal((await readFile(configPath, "utf8")).includes("binary"), false);
  await restoreRelease(configPath, next, plan);
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.equal(await bytes(), cli);
  await writePrivateJson(configPath, { ...next, revision: 3 });
  await assert.rejects(restoreRelease(configPath, next, plan));
  await assert.rejects(assertReleaseConfig(configPath, next, plan));
  assert.equal((await loadConfig(configPath)).revision, 3);
});

test("选择文件和签名包目录不可经过符号链接", async t => {
  const { root, config, state } = await fixture(t);
  const other = path.join(root, "outside");
  await mkdir(other);
  await symlink(other, path.join(state, "codex-runtimes"));
  await assert.rejects(seedCli(config), /符号链接/);
  await assert.rejects(readCliSelection(config));
  assert.deepEqual(await readdir(other), []);
});
