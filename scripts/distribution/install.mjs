// Runs only inside the unpacked release, using the bundled Node binary.
// The GUI never passes bot credentials on a command line or in the environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writePrivateJson } from "./dist/codex-runtime/files.js";
import { AdminOperationCoordinator } from "./dist/runtime/admin-operation.js";
import { assertInstallSettled } from "./dist/runtime/install-fence.js";
import { checkInstallation, credentialIdentity, initialConfiguration, setupFailure } from "./first-install.mjs";
import { execFileSync } from "node:child_process";
import { loadConfig } from "./dist/config/load.js";
import { cliExecution } from "./dist/codex-runtime/cli-selection.js";
import { runtimeBundleDigest, runtimeLayout } from "./scripts/runtime-bundle.mjs";
import { controlInfo, controlApp, bundledReader, verifySignature, verifyInstalledHelper } from "./scripts/control-app-bundle.mjs";
import { existingControlApp, replaceControlApp } from "./scripts/control-app-deployment.mjs";
import { deploymentId, updateDeploymentManifest } from "./scripts/deployment-storage.mjs";

process.umask(0o077);
const home = os.homedir(), root = import.meta.dirname;
const state = path.join(home, "Library/Application Support/wecom-codex-bridge");
const config = path.join(state, "config.json");
const marker = path.join(state, ".first-install-426");
const node = path.join(state, "node/bin/node");
const layout = runtimeLayout(state);
const agent = path.join(home, "Library/LaunchAgents/com.openai.wecom-codex-bridge.plist");
const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });
const progress = name => console.log(name);
const run = (bin, args, opts = {}) => execFileSync(bin, args, { cwd: root, stdio: "ignore", ...opts });
const command = (script, ...args) => run(node, ["--disable-warning=ExperimentalWarning", script, ...args]);
let failure = "STATE";
const check = () => checkInstallation({ home, state, agent, current: layout.current, existingControlApp });
async function start() {
  await check();
  const template = JSON.parse(fs.readFileSync(path.join(root,"config.example.json"),"utf8"));
  const id = initialConfiguration(state, template);
  const cfg = await loadConfig(config);
  if (cfg.stateDir !== state || cfg.members.enabled || cfg.wecom.credentialsFile !== path.join(state,"credentials.json")) throw Error();
  failure = "FILES";
  const digest = await runtimeBundleDigest(root);
  if (digest.sha256 !== fs.readFileSync(path.join(root,"digest"),"utf8")) throw Error();
  for (const sub of ["node","node/bin"]) {
    const dir = path.join(state,sub);
    if (!exists(dir)) fs.mkdirSync(dir,{mode:0o700});
    if (!fs.lstatSync(dir).isDirectory()) throw Error();
  }
  if (!exists(node)) {
    const temp = node + "." + randomUUID();
    fs.copyFileSync(process.execPath,temp,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temp,0o700);
    fs.renameSync(temp,node);
  }
  run("/usr/bin/cmp",["-s",node,process.execPath]);
  run("/usr/bin/codesign",["--verify","--strict",node]);
  // The service, LaunchAgent and controller must all use the permanent node path.
  if (process.execPath !== node) {
    try { run(node,[path.join(root,"install.mjs")],{stdio:"inherit"}); }
    catch { process.exitCode = 1; }
    return;
  }
  failure = "DOWNLOAD";
  progress("CLI");
  if (!exists(path.join(state,"codex-runtimes/updates/active.json"))) command("scripts/prepare-cli.mjs","--config",config);
  const cli = await cliExecution(cfg);
  failure = "LOGIN";
  run(cli.executable,["login","status"],{timeout:30000});
  failure = "FILES";
  progress("CHECK");
  command("dist/cli.js","doctor","--offline","--config",config);
  const source=path.join(root,controlApp), contents=path.join(source,"Contents");
  const info=JSON.parse(fs.readFileSync(path.join(root,"controller.json"),"utf8"));
  Object.assign(info,{ BridgeNodePath:node, BridgeControlHelperPath:layout.controlHelperPath, BridgeRuntimeDigest:digest.sha256,
    BridgeConfigPath:config, BridgeStateDir:state });
  run("/usr/bin/plutil",["-convert","xml1","-o",path.join(contents,"Info.plist"),"-"],{input:JSON.stringify(info),stdio:["pipe","ignore","ignore"]});
  const reader=fs.readFileSync(path.join(root,"ConsoleRead.mjs"),"utf8");
  fs.writeFileSync(path.join(contents,"Resources/ConsoleRead.mjs"),bundledReader(reader,layout.controlHelperPath));
  run("/usr/bin/codesign",["--force","--sign","-",source]);
  await verifySignature(source);
  await controlInfo(source,controlApp);
  failure = "STATE";
  await check();
  initialConfiguration(state, template, id);
  failure = "RECOVERY";
  await assertInstallSettled(state);
  const previousCredentials = credentialIdentity(state);
  failure = "INPUT";
  progress("READY");
  const {botId,botSecret}=JSON.parse(fs.readFileSync(0,"utf8"));
  if (![botId,botSecret].every(v=>typeof v==="string" && v.trim() && !/REPLACE_|<[^>]+>|\$\{|[\r\n]/.test(v))) throw Error();
  failure = "STATE";
  await check();
  initialConfiguration(state, template, id);
  // The launcher acquires the same lock itself. Release it after saving input.
  failure = "RECOVERY";
  await new AdminOperationCoordinator(state).run(async () => {
    await assertInstallSettled(state);
    failure = "STATE";
    await check();
    initialConfiguration(state, template, id);
    credentialIdentity(state, previousCredentials);
    failure = "WRITE";
    await writePrivateJson(cfg.wecom.credentialsFile, { botId: botId.trim(), botSecret: botSecret.trim() });
  });
  const deployment=deploymentId();
  failure="SERVICE";
  progress("SERVICE");
  command("scripts/install-launchagent.mjs",config,"--deployment-id="+deployment);
  failure="CONTROL";
  progress("CONTROL");
  const result=await replaceControlApp({
    home,source,
    async verify(staged) {
      await verifySignature(staged);
      const actual=await controlInfo(staged,controlApp);
      if (actual.BridgeNodePath!==node) throw Error();
      await verifyInstalledHelper(actual,config,cfg,deployment);
    },
    async register(file) {
      run("/System/Library/Frameworks/CoreServices.framework/Support/lsregister",["-f",file]);
    }
  });
  await updateDeploymentManifest(state,deployment,{status:"complete",configRevision:cfg.revision,components:{
    controlApp:{installed:result.name,version:info.CFBundleShortVersionString,runtimeDigest:digest.sha256,backup:null,previousVersion:null}
  }});
  fs.unlinkSync(marker);
  progress("DONE");
}
try { await start(); }
catch (error) { progress("ERROR_" + setupFailure(error, failure)); process.exitCode = 1; }
