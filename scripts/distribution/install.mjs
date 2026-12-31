// Runs only inside the unpacked release, using the bundled Node binary.
// The GUI never passes bot credentials on a command line or in the environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readPrivateText, writePrivateJson } from "./dist/codex-runtime/files.js";
import { AdminOperationCoordinator, processIdentity } from "./dist/runtime/admin-operation.js";
import { assertInstallSettled, readInstallFence } from "./dist/runtime/install-fence.js";
import { readLock } from "./dist/runtime/single-instance.js";
import { bridgeBuildDigestAt } from "./dist/codex-runtime/fingerprint.js";
import { canonicalDigest } from "./dist/config/canonical.js";
import { checkInstallation, credentialIdentity, initialConfiguration, installationAction, lastAppliedDigest, setupFailure, verifyRepairRecord } from "./first-install.mjs";
import { execFileSync } from "node:child_process";
import { loadConfig } from "./dist/config/load.js";
import { inspectFileEnvironment } from "./dist/compute/file-environment.js";
import { cliExecution } from "./dist/codex-runtime/cli-selection.js";
import { newerVersion } from "./dist/codex-runtime/cli-release.js";
import { planReleaseUpgrade, assertReleaseConfig } from "./dist/codex-runtime/release-upgrade.js";
import { runtimeBundleDigest, runtimeLayout } from "./scripts/runtime-bundle.mjs";
import { controlInfo, controlApp, bundledReader, verifySignature, verifyInstalledHelper } from "./scripts/control-app-bundle.mjs";
import { existingControlApp, replaceControlApp, pruneControlBackups } from "./scripts/control-app-deployment.mjs";
import { deploymentId, updateDeploymentManifest } from "./scripts/deployment-storage.mjs";
import { pruneCompletedDeployment } from "./scripts/service-deployment.mjs";
import { installLaunchAgent } from "./scripts/install-launchagent.mjs";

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
async function checkFileEnvironment() {
  progress("FILE_CHECK");
  // The installer's line protocol is ASCII and can be split between any two bytes.
  const report = await inspectFileEnvironment().catch(() => null);
  progress("FILE_REPORT " + (report ? Buffer.from(JSON.stringify(report)).toString("base64") : "-"));
}
const run = (bin, args, opts = {}) => execFileSync(bin, args, { cwd: root, stdio: "ignore", ...opts });
const command = (script, ...args) => run(node, ["--disable-warning=ExperimentalWarning", script, ...args]);
let failure = "STATE";
const check = (allowRepair = false) => checkInstallation({
  home, state, agent, current: layout.current, existingControlApp, allowRepair,
});
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
const readReceipt = async file => JSON.parse(await readPrivateText(file));
const target = readJson(path.join(root, "controller.json")).CFBundleShortVersionString;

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

function controllerReceipt(result, info) {
  return { installed: result.name, version: info.CFBundleShortVersionString, runtimeDigest: info.BridgeRuntimeDigest,
    backup: result.backup ? path.basename(result.backup) : null, previousVersion: result.previousVersion };
}

async function appIdentity(app) {
  if (!app) return null;
  if (app.name !== controlApp) throw Error();
  await verifySignature(app.app);
  const dir = fs.lstatSync(app.app);
  const executable = fs.lstatSync(path.join(app.app, "Contents/MacOS/BridgeControlApp"));
  if (dir.uid !== process.getuid() || executable.uid !== process.getuid()) throw Error();
  return canonicalDigest([app.info, dir.dev, dir.ino, executable.ino, executable.ctimeMs]);
}

function requireClosed() {
  // Also check immediately before replacement in case the user reopened the
  // console after confirming. Never terminate a window with an unsaved draft.
  const binary = path.join(home, "Applications", controlApp, "Contents/MacOS/BridgeControlApp");
  const commands = run("/bin/ps", ["-ww", "-x", "-o", "comm="], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "en_US.UTF-8" } });
  if (commands.split("\n").some(line => line.trim() === binary)) {
    failure = "APP_OPEN";
    throw Error();
  }
}

async function installController({ source, info }, cfg, deployment, plan, activate) {
  failure = "CONTROL";
  progress("CONTROL");
  const result = await replaceControlApp({
    home, source, requireMissing: !plan || plan.missing,
    async checkPrevious(previous) {
      if (!plan) return;
      if (await appIdentity(previous) !== plan.app) throw Error();
      requireClosed();
    },
    async verify(staged) {
      await verifySignature(staged);
      const actual = await controlInfo(staged, controlApp);
      await verifyInstalledHelper(actual, config, cfg, activate || plan?.complete ? undefined : deployment);
    },
    async register(app, installed) {
      await verifySignature(app);
      if (!activate) return;
      // A failed receipt write is still inside replaceControlApp's rollback scope.
      await activate(controllerReceipt(installed, info));
    },
  });
  if (activate) return;
  // A same-build refresh must preserve the matched rollback pair.
  if (!plan?.complete) {
    await updateDeploymentManifest(state, deployment, { status: "complete", configRevision: cfg.revision,
      components: { controlApp: controllerReceipt(result, info) } });
    fs.unlinkSync(marker);
  } else if (result.backup && result.previousDigest === info.BridgeRuntimeDigest) {
    fs.rmSync(result.backup, { recursive: true });
  }
  progress("DONE");
}

async function existingPlan() {
  failure = "RECOVERY";
  const mode = await check(true);
  if (!mode) throw Error();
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
  if (newerVersion(version, target)) { failure = "NEWER"; throw Error(); }
  const directory = version === target ? root : path.join(root, "controllers", version);
  const digest = fs.readFileSync(path.join(directory, "digest"), "utf8");
  if (readJson(path.join(directory, "controller.json")).CFBundleShortVersionString !== version) throw Error();
  const previous = await existingControlApp(home);
  if (Boolean(previous) !== (mode === "installed") || (previous && record.status !== "complete")) throw Error();
  const app = await appIdentity(previous);
  const actual = await runtimeBundleDigest(layout.current);
  if (actual.sha256 !== digest || actual.files !== metadata.files) throw Error();
  if (previous) await verifyInstalledHelper(previous.info, config, cfg);

  // A leftover lock alone proves neither liveness nor service readiness.
  const boot = await readLock(state);
  const live = boot?.processIdentity && boot.processIdentity === await processIdentity(boot.pid);
  const ready = Boolean(live && boot.readyAt);
  if (live && (boot.configPath !== config || boot.version !== version || (ready &&
      (boot.configDigest !== canonicalDigest(cfg) || boot.bridgeDigest !== fence.bridgeDigest)))) throw Error();
  const initial = exists(marker) ? await readPrivateText(marker) : null;
  let attestedConfigDigest = ready ? boot.configDigest : null;
  if (!live && cfg.revision > record.configRevision) {
    const file = path.join(state, "bridge.sqlite");
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw Error();
    const { BridgeDatabase } = await import("./dist/storage/database.js");
    const db = new BridgeDatabase(file, { readOnly: true });
    try { attestedConfigDigest = lastAppliedDigest(db.db, cfg.revision); }
    finally { db.close(); }
  }
  verifyRepairRecord({ fence, record, metadata, configRevision: cfg.revision, configDigest: canonicalDigest(cfg),
    attestedConfigDigest, buildDigest: await bridgeBuildDigestAt(layout.current),
    controllerDigest: digest, marker: initial, installationId: cfg.installationId });
  const credentials = credentialIdentity(state);
  const identity = canonicalDigest({ fence, record, metadata, cfg, plist, app, initial, credentials, bootId: boot?.token ?? null, ready });
  return { directory, digest, version, target, cfg, deployment: fence.operationId, complete: record.status === "complete",
    identity, ready, app, missing: !previous, credentials, initial, canStart: ready || !exists(path.join(state, ".runtime/bridge.lock")) };
}

async function verifyPreview(plan) {
  const current = await existingPlan();
  if (current.identity !== plan.identity) { failure = "CHANGED"; throw Error(); }
  requireClosed();
}

async function upgrade(plan) {
  progress("UPGRADE");
  failure = "FILES";
  const candidate = fs.readFileSync(path.join(root, "digest"), "utf8");
  if ((await runtimeBundleDigest(root)).sha256 !== candidate) throw Error();
  const controller = await prepareController(root, candidate);
  const deployment = deploymentId();
  const { cfg } = plan;
  failure = "PREFLIGHT";
  try {
    await installLaunchAgent(config, ["--deployment-id=" + deployment, "--release-upgrade=" + plan.previewDigest], {
      async recheck(identity) {
        if (identity.digest !== candidate || identity.version !== target) throw Error();
        await verifyPreview(plan);
        failure = "PREFLIGHT";
      },
      async install(activate) {
        await installController(controller, cfg, deployment, plan, activate);
        failure = "RECOVERY";
        progress("RESTART");
      },
      async verifyRestored() {
        if ((await runtimeBundleDigest(layout.current)).sha256 !== plan.digest
            || await appIdentity(await existingControlApp(home)) !== plan.app) throw Error();
      },
      async verifyReady(token, release) {
        const boot = await readLock(state);
        if (!boot?.readyAt || boot.token !== token || boot.version !== target || boot.configPath !== config
            || boot.processIdentity !== await processIdentity(boot.pid) || boot.bridgeDigest !== release.bridgeDigest
            || boot.configDigest !== release.configDigest) throw Error();
        await assertReleaseConfig(config, cfg, release);
        credentialIdentity(state, plan.credentials);
        const app = await existingControlApp(home);
        if (!app || app.name !== controlApp) throw Error();
        await verifySignature(app.app);
        await verifyInstalledHelper(app.info, config, cfg);
      },
      async complete(file) {
        const { components: { service, controlApp: installed } } = await readReceipt(file);
        if (service.digest !== candidate || installed.runtimeDigest !== candidate || !/^backup-\d+$/u.test(service.runtimeBackup)
            || (await runtimeBundleDigest(path.join(layout.root, service.runtimeBackup))).sha256 !== plan.digest) throw Error();
        await updateDeploymentManifest(state, deployment, { status: "complete" });
        if (plan.initial && await readPrivateText(marker) === plan.initial) fs.unlinkSync(marker);
        // Rotate managed backups only after verifying the new pair and its rollback.
        try {
          if (installed.backup) await pruneControlBackups(home, installed.backup);
          await pruneCompletedDeployment({ stateDir: state, launchAgents: path.dirname(agent), manifest: await readReceipt(file) });
        } catch { progress("BACKUPS_KEPT"); }
      },
    });
  } catch (error) {
    if (error.code === "BRIDGE_RESTORED") failure = "RESTORED";
    else if (error.code === "BRIDGE_BUSY" || error.message?.startsWith("Bridge 维护切换被阻断")) failure = "BUSY";
    else {
      const fence = await readInstallFence(state).catch(() => null);
      if (!fence || fence.operationId === deployment) failure = fence?.phase === "COMMITTED" ? "UNCONFIRMED" : "RECOVERY";
    }
    throw error;
  }
  progress("DONE");
}

async function serviceExisting() {
  failure = "MISMATCH";
  if (useInstalledNode()) return;
  progress("CHECK");
  const plan = await existingPlan();
  if (plan.version !== target && plan.canStart && plan.credentials) {
    failure = "PREFLIGHT";
    try {
      plan.previewDigest = (await planReleaseUpgrade(plan.cfg, config)).previewDigest;
    } catch (error) {
      if (!plan.missing) throw error; // Local repair needs neither a live service nor CLI selection.
    }
  }
  if (!plan.missing && plan.version !== target && !plan.previewDigest) { failure = "NOT_READY"; throw Error(); }
  const action = plan.previewDigest ? "UPGRADE" : plan.missing ? "REPAIR" : "REINSTALL";
  await checkFileEnvironment();
  progress(["EXISTING", plan.version, plan.ready ? "READY" : plan.canStart ? "STOPPED" : "UNKNOWN",
    plan.missing ? "MISSING" : "PRESENT", action].join(" "));
  failure = "RECOVERY";
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  if (installationAction(plan, input) === "upgrade") return upgrade(plan);
  const controller = await prepareController(plan.directory, plan.digest);
  await new AdminOperationCoordinator(state).run(async () => {
    await verifyPreview(plan);
    await installController(controller, plan.cfg, plan.deployment, plan);
  });
}

async function start() {
  if (await check(true)) return serviceExisting();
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
  await checkFileEnvironment();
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
