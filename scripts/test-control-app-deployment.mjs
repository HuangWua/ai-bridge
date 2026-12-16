// All apps, shortcuts, runtime files and deployment records are synthetic.
// No Swift build, native application, launchd job or registration command is started.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bundledReader, controlApp, controlBundleId, legacyApp, previewApp, previewBundleId,
  verifyBuild, verifyInstalledHelper } from "./control-app-bundle.mjs";
import { disableControlApp, existingControlApp, pruneControlBackups, replaceControlApp } from "./control-app-deployment.mjs";
import { activateRuntimeBundle, discardStagingBundle, stageRuntimeBundle } from "./runtime-bundle.mjs";
import { updateDeploymentManifest } from "./deployment-storage.mjs";

const version = "3.0.0";
const deployment = "deployment-100-20";
const reader = "const dist = /* DIST_URL */ null;";

async function put(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof text === "string" ? text : JSON.stringify(text));
}

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-app-upgrade-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const applications = path.join(home, "Applications"), desktop = path.join(home, "Desktop");
  const stateDir = path.join(home, "state"), root = path.join(home, "checkout");
  const config = { stateDir, revision: 8 }, configPath = path.join(stateDir, "config.json");
  const manifest = { name: "wecom-codex-bridge", version };
  await mkdir(applications);
  await mkdir(desktop);
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  await put(path.join(root, "package.json"), manifest);
  await put(path.join(root, "package-lock.json"), { ...manifest, packages: { "": manifest } });
  for (const file of ["src/version.ts", "dist/version.js"]) {
    await put(path.join(root, file), 'export const BRIDGE_VERSION = "' + version + '";');
  }
  await put(path.join(root, "dist/compute/file-tools.py"), "pass");
  await put(path.join(root, "dist/control/cli.js"), "fixture-helper");
  await put(path.join(root, "dist/cli.js"), "fixture-service");
  await put(path.join(root, "control-app/ConsoleRead.mjs"), reader);
  await put(path.join(root, "scripts/conversation-samples.ts"), 'process.stdout.write("[]");');
  await put(path.join(root, "config.example.json"), { fixture: true });
  const runtime = await stageRuntimeBundle(root, stateDir);
  await activateRuntimeBundle(runtime);
  await discardStagingBundle(runtime);
  await updateDeploymentManifest(stateDir, deployment, { status: "service-ready", configRevision: 8,
    components: { service: { version, digest: runtime.identity.digest } } });
  const serviceLabel = "com.openai.wecom-codex-bridge";
  const launchAgent = path.join(home, "Library/LaunchAgents", serviceLabel + ".plist");
  await put(launchAgent, { Label: serviceLabel, ProgramArguments: [runtime.cliPath] });
  const settings = { BridgeConfigPath: configPath, BridgeStateDir: stateDir, BridgeNodePath: process.execPath,
    BridgeControlHelperPath: runtime.controlHelperPath, BridgeRuntimeDigest: runtime.identity.digest };
  async function bundle(name, overrides = {}) {
    const app = path.join(root, "build", name);
    const label = name.slice(0, -4), release = name === legacyApp ? "2.9.1" : version;
    await put(path.join(app, "Contents/Info.plist"), {
      CFBundleIdentifier: name === previewApp ? previewBundleId : controlBundleId, CFBundlePackageType: "APPL",
      CFBundleName: label, CFBundleDisplayName: label, CFBundleExecutable: "BridgeControlApp",
      CFBundleShortVersionString: release, CFBundleVersion: release.replaceAll(".", ""),
      ...(name === previewApp ? {} : settings), ...overrides,
    });
    await put(path.join(app, "Contents/MacOS/BridgeControlApp"), "fixture");
    await put(path.join(app, "Contents/Resources/AppIcon.icns"), "fixture");
    await put(path.join(app, "Contents/Resources/ConversationSamples.json"), "[]");
    if (name === previewApp) await put(path.join(app, "Contents/Resources/config.example.json"), { fixture: true });
    else await put(path.join(app, "Contents/Resources/ConsoleRead.mjs"), bundledReader(reader, runtime.controlHelperPath));
    return app;
  }
  const legacy = await bundle(legacyApp), source = await bundle(controlApp);
  async function verify(staged) {
    const info = await verifyBuild(root, staged);
    await verifyInstalledHelper(info, configPath, config, deployment);
  }
  const install = options => replaceControlApp({ home, source, verify, register: async () => {}, ...options });
  const oldInstall = (backup = legacy) => install({ source: backup, name: legacyApp, verify: async () => {} });
  return { home, applications, desktop, runtime, install, oldInstall, root, bundle, launchAgent, source, config, configPath };
}

test("temporary 2.9.1 → AI Bridge → 2.9.1 app migration keeps one entry and the existing launch agent", async t => {
  const f = await fixture(t);
  const original = await readFile(f.launchAgent);
  async function check(name) {
    assert.deepEqual((await readdir(f.applications)).filter(file => file.endsWith(".app")), [name]);
    assert.deepEqual(await readdir(f.desktop), [name]);
    assert.equal(await readlink(path.join(f.desktop, name)), path.join(f.applications, name));
    assert.deepEqual(await readdir(path.dirname(f.launchAgent)), [path.basename(f.launchAgent)]);
    assert.deepEqual(await readFile(f.launchAgent), original);
  }
  await f.oldInstall();
  await check(legacyApp);
  const updated = await f.install();
  await check(controlApp);
  assert.equal(updated.previousVersion, "2.9.1");
  assert.ok(updated.backup.startsWith(path.join(f.applications, legacyApp + ".backup-")));
  await f.oldInstall(updated.backup);
  await check(legacyApp);
  const disabled = await disableControlApp(f.home);
  assert.ok((await lstat(disabled)).isDirectory());
  assert.equal(await existingControlApp(f.home), null);
  assert.deepEqual(await readdir(f.desktop), []);
  assert.deepEqual(await readFile(f.launchAgent), original);
});

test("registration failure restores the previous app and its shortcut", async t => {
  const f = await fixture(t);
  await f.oldInstall();
  await assert.rejects(f.install({ register: async () => { throw new Error("simulated failure"); } }), /simulated failure/u);
  assert.deepEqual(await readdir(f.applications), [legacyApp]);
  assert.deepEqual(await readdir(f.desktop), [legacyApp]);
  assert.equal(await readlink(path.join(f.desktop, legacyApp)), path.join(f.applications, legacyApp));
});

test("DMG rechecks the exact previous App after staging and rolls it back if activation fails", async t => {
  const f = await fixture(t);
  const current = await f.install();
  const inode = (await lstat(current.app)).ino;
  const assertIntact = async () => {
    assert.equal((await lstat(current.app)).ino, inode);
    assert.equal(await readlink(current.link), current.app);
    assert.deepEqual(await readdir(f.applications), [controlApp]);
  };
  await assert.rejects(f.install({
    checkPrevious(previous) { assert.equal(previous.app, current.app); throw new Error("changed during preview"); },
    register() { assert.fail("a changed installation must not be moved"); },
  }), /changed during preview/);
  await assertIntact();
  await assert.rejects(f.install({
    checkPrevious(previous) { assert.equal(previous.info.CFBundleShortVersionString, version); },
    async register(app, receipt) {
      assert.equal(app, current.app);
      assert.notEqual((await lstat(app)).ino, inode);
      assert.equal((await lstat(receipt.backup)).ino, inode);
      throw new Error("failed to persist activation");
    },
  }), /failed to persist activation/);
  await assertIntact();
});

test("unrelated applications, symlinks and desktop items survive install and uninstall", async t => {
  const f = await fixture(t);
  const target = path.join(f.applications, controlApp);
  await put(target, "other");
  await assert.rejects(f.install(), /同名项目/u);
  await assert.rejects(disableControlApp(f.home), /同名项目/u);
  assert.equal(await readFile(target, "utf8"), "other");
  await rm(target);
  await symlink(f.source, target);
  await assert.rejects(f.install(), /同名项目/u);
  assert.equal(await readlink(target), f.source);
  await rm(target);
  await f.bundle(controlApp, { CFBundleIdentifier: "other.application" });
  await assert.rejects(f.install(), /身份/u);
  await f.bundle(controlApp);
  const other = path.join(f.desktop, controlApp);
  await put(other, "unrelated");
  await f.install();
  await disableControlApp(f.home);
  assert.equal(await readFile(other, "utf8"), "unrelated");
});

test("control helper, release revision and service digest must match before app replacement", async t => {
  const f = await fixture(t);
  await f.oldInstall();
  const info = await verifyBuild(f.root, f.source);
  await assert.rejects(verifyInstalledHelper({ ...info, BridgeControlHelperPath: path.join(f.root, "dist/control/cli.js") },
    f.configPath, f.config, deployment), /控制助手和配置/u);
  await assert.rejects(verifyInstalledHelper(info, f.configPath, { ...f.config, revision: 9 }, deployment), /本批次服务/u);
  await put(f.runtime.controlHelperPath, "same version, different build");
  await assert.rejects(f.install(), /构建不一致/u);
  assert.deepEqual(await readdir(f.applications), [legacyApp]);
});

test("retention keeps one matched app across migrations and never deletes an unidentified directory", async t => {
  const f = await fixture(t);
  await f.oldInstall();
  const { backup } = await f.install();
  for (let index = 0; index < 3; index++) await f.install();
  assert.equal((await pruneControlBackups(f.home, path.basename(backup))).removed.length, 3);
  assert.ok((await lstat(backup)).isDirectory());
  const other = path.join(f.applications, controlApp + ".backup-1");
  await mkdir(other);
  await assert.rejects(pruneControlBackups(f.home));
  assert.ok((await lstat(other)).isDirectory());
});

test("preview has a distinct identity, example resources only and no configured command", async t => {
  const f = await fixture(t);
  const preview = await f.bundle(previewApp);
  assert.notEqual((await verifyBuild(f.root, preview, true)).CFBundleIdentifier, controlBundleId);
  await assert.rejects(verifyBuild(f.root, preview), /身份/u);
  await f.bundle(previewApp, { BridgeNodePath: "/fixture/node" });
  await assert.rejects(verifyBuild(f.root, preview, true), /示例配置/u);
});

test("DMG 可以只补装缺失的控制台，无需外部注册命令，已有应用不会被替换", async t => {
  const f = await fixture(t);
  const options = { requireMissing: true, register: undefined };
  const { app, link } = await f.install(options);
  const first = await lstat(app);
  assert.ok(first.isDirectory());
  assert.equal(await readlink(link), app);
  await assert.rejects(f.install(options), /已有控制台/);
  assert.equal((await lstat(app)).ino, first.ino);
  assert.deepEqual(await readdir(f.applications), [controlApp]);
});

test("DMG 创建桌面快捷方式被拒绝时，应用程序目录中的控制台仍然可用", async t => {
  const f = await fixture(t);
  await chmod(f.desktop, 0o500);
  try {
    const { app } = await f.install({ requireMissing: true, register: undefined });
    assert.ok((await lstat(app)).isDirectory());
    if (process.getuid() !== 0) assert.deepEqual(await readdir(f.desktop), []);
  } finally {
    await chmod(f.desktop, 0o700);
  }
});
