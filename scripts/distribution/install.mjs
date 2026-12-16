// Runs only inside the unpacked release, using the bundled Node binary.
// The GUI never passes bot credentials on a command line or in the environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readPrivateText, writePrivateJson } from "./dist/codex-runtime/files.js";
import { AdminOperationCoordinator, processIdentity } from "./dist/runtime/admin-operation.js";
import { assertInstallSettled } from "./dist/runtime/install-fence.js";
import { readLock } from "./dist/runtime/single-instance.js";
import { bridgeBuildDigestAt } from "./dist/codex-runtime/fingerprint.js";
import { canonicalDigest } from "./dist/config/canonical.js";
import { checkInstallation, credentialIdentity, initialConfiguration, setupFailure, verifyRepairRecord } from "./first-install.mjs";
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
const check = (allowRepair = false) => checkInstallation({
  home, state, agent, current: layout.current, existingControlApp, allowRepair,
});
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const readReceipt = async file => JSON.parse(await readPrivateText(file));

// The controller must point to the permanent signed Node, never the mounted DMG.
function useInstalledNode() {
  if (!fs.lstatSync(node).isFile() || fs.realpathSync(node) !== node) throw Error();
  run("/usr/bin/cmp", ["-s", node, process.execPath]);
  run("/usr/bin/codesign", ["--verify", "--strict", node]);
  if (process.execPath === node) return false;
  try { run(node, [path.join(root, "install.mjs")], { stdio: "inherit" }); }
  catch { process.exitCode = 1; }
  return true;
}

async function prepareController(directory, digest) {
  const source = path.join(directory, controlApp), contents = path.join(source, "Contents");
  const info = readJson(path.join(directory, "controller.json"));
  Object.assign(info, { BridgeNodePath: node, BridgeControlHelperPath: layout.controlHelperPath,
    BridgeRuntimeDigest: digest, BridgeConfigPath: config, BridgeStateDir: state });
  run("/usr/bin/plutil", ["-convert", "xml1", "-o", path.join(contents, "Info.plist"), "-"],
    { input: JSON.stringify(info), stdio: ["pipe", "ignore", "ignore"] });
  const reader = fs.readFileSync(path.join(directory, "ConsoleRead.mjs"), "utf8");
  fs.writeFileSync(path.join(contents, "Resources/ConsoleRead.mjs"), bundledReader(reader, layout.controlHelperPath));
  run("/usr/bin/codesign", ["--force", "--sign", "-", source]);
  await verifySignature(source);
  await controlInfo(source, controlApp);
  return { source, info };
}

async function installController({ source, info }, cfg, deployment, complete = false) {
  failure = "CONTROL";
  progress("CONTROL");
  const result = await replaceControlApp({
    home, source, requireMissing: true,
    async verify(staged) {
      await verifySignature(staged);
      const actual = await controlInfo(staged, controlApp);
      await verifyInstalledHelper(actual, config, cfg, complete ? undefined : deployment);
    },
  });
  await verifySignature(result.app);
  // Preserve a completed deployment's original backup and rollback metadata.
  if (!complete) {
    await updateDeploymentManifest(state, deployment, { status: "complete", configRevision: cfg.revision, components: {
      controlApp: { installed: result.name, version: info.CFBundleShortVersionString,
        runtimeDigest: info.BridgeRuntimeDigest, backup: null, previousVersion: null },
    } });
    fs.unlinkSync(marker);
  }
  progress("DONE");
}

async function repairPlan() {
  failure = "RECOVERY";
  if (await check(true) !== "repair") throw Error();
  const fence = await assertInstallSettled(state);
  if (fence?.phase !== "COMMITTED" || !/^deployment-\d+-\d+$/u.test(fence.operationId)) throw Error();
  const record = await readReceipt(path.join(state, "deployment-backups", fence.operationId, "manifest.json"));
  if (!["service-ready", "complete"].includes(record.status)) throw Error();
  failure = "MISMATCH";
  const cfg = await loadConfig(config, { validatePaths: false });
  if (cfg.stateDir !== state || cfg.wecom.credentialsFile !== path.join(state, "credentials.json")) throw Error();
  const plist = JSON.parse(run("/usr/bin/plutil", ["-convert", "json", "-o", "-", agent], { stdio: ["ignore", "pipe", "ignore"] }));
  const args = [node, "--disable-warning=ExperimentalWarning", layout.cliPath, "start", "--config", config];
  if (plist.Label !== "com.openai.wecom-codex-bridge" || plist.WorkingDirectory !== layout.current
      || JSON.stringify(plist.ProgramArguments) !== JSON.stringify(args)) throw Error();
  const metadata = await readReceipt(path.join(layout.current, ".runtime-bundle.json"));
  const version = metadata.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) throw Error();
  const directory = version === readJson(path.join(root, "controller.json")).CFBundleShortVersionString
    ? root : path.join(root, "controllers", version);
  const digest = fs.readFileSync(path.join(directory, "digest"), "utf8");
  if (readJson(path.join(directory, "controller.json")).CFBundleShortVersionString !== version) throw Error();
  verifyRepairRecord({ fence, record, metadata, configRevision: cfg.revision, configDigest: canonicalDigest(cfg),
    buildDigest: await bridgeBuildDigestAt(layout.current), controllerDigest: digest,
    marker: exists(marker) ? await readPrivateText(marker) : null, installationId: cfg.installationId });
  // A leftover lock alone cannot prove liveness, readiness or which app to install.
  const boot = await readLock(state);
  const live = boot && boot.processIdentity && boot.processIdentity === await processIdentity(boot.pid);
  if (live && (boot.configPath !== config || boot.version !== version || (boot.readyAt &&
      (boot.configDigest !== fence.configDigest || boot.bridgeDigest !== fence.bridgeDigest)))) throw Error();
  return { directory, digest, version, cfg, deployment: fence.operationId, complete: record.status === "complete",
    identity: canonicalDigest({ fence, record, metadata, plist }), ready: Boolean(live && boot.readyAt) };
}

async function restoreController() {
  failure = "MISMATCH";
  if (useInstalledNode()) return;
  progress("CHECK");
  const plan = await repairPlan();
  const controller = await prepareController(plan.directory, plan.digest);
  await verifyInstalledHelper(controller.info, config, plan.cfg, plan.complete ? undefined : plan.deployment);
  progress(`REPAIR ${plan.version} ${plan.ready ? "READY" : "UNKNOWN"}`);
  failure = "RECOVERY";
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  if (input.action !== "repair" || input.version !== plan.version) throw Error();
  await new AdminOperationCoordinator(state).run(async () => {
    const current = await repairPlan();
    if (current.identity !== plan.identity) throw Error();
    await installController(controller, current.cfg, current.deployment, current.complete);
  });
}

async function start() {
  if (await check(true) === "repair") return restoreController();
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
  if (useInstalledNode()) return;
  failure = "DOWNLOAD";
  progress("CLI");
  if (!exists(path.join(state,"codex-runtimes/updates/active.json"))) command("scripts/prepare-cli.mjs","--config",config);
  const cli = await cliExecution(cfg);
  failure = "LOGIN";
  run(cli.executable,["login","status"],{timeout:30000});
  failure = "FILES";
  progress("CHECK");
  command("dist/cli.js","doctor","--offline","--config",config);
  const controller = await prepareController(root, digest.sha256);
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
  await installController(controller, cfg, deployment);
}
try { await start(); }
catch (error) { progress("ERROR_" + setupFailure(error, failure)); process.exitCode = 1; }
