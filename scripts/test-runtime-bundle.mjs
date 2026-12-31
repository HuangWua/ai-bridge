#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertReleaseOutput, previousControllers } from "./distribution/release-inputs.mjs";
import {
  activateRuntimeBundle,
  discardStagingBundle,
  pruneRuntimeBackups,
  productionRuntimeDigest,
  runtimeBundleDigest,
  restoreRuntimeBundle,
  runtimeBundleMatchesCurrent,
  runtimeLayout,
  stageRuntimeBundle,
} from "./runtime-bundle.mjs";

test("分发包只配对目标之前的原版控制台，新版包括 4.2.12", () => {
  const old = previousControllers("4.2.12").map(([version]) => version);
  assert.deepEqual(old, ["4.2.6", "4.2.8", "4.2.9", "4.2.10"]);
  const next = previousControllers("4.2.13");
  assert.deepEqual(next.map(([version]) => version), [...old, "4.2.12"]);
  assert.ok(next.every(([, digest]) => /^[a-f0-9]{64}$/u.test(digest)));
});

test("DMG 构建拒绝没有对应源码的旧 JS、映射文件、声明和链接", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "release-output-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "dist"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src/index.ts"), "");
  await writeFile(path.join(root, "dist/index.js"), "");
  assert.doesNotThrow(() => assertReleaseOutput(root));
  for (const name of ["old.js", "old.js.map", "old.d.ts", "draft.txt"]) {
    const stray = path.join(root, "dist", name);
    await writeFile(stray, "");
    assert.throws(() => assertReleaseOutput(root), /没有对应源码/u);
    await rm(stray);
  }
  await symlink("index.js", path.join(root, "dist/linked.js"));
  assert.throws(() => assertReleaseOutput(root), /非普通文件/u);
});

test("编译后的目录探测程序能隔离缺失目录，空白账号缺少文件组件也能继续", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-install-components-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const data = execFileSync(process.execPath, ["--input-type=module", "-e", [
    'import { checkReadOnlyRoots } from "./dist/config/shared-directories.js";',
    'import { inspectFileEnvironment } from "./dist/compute/file-environment.js";',
    'import { realpath, mkdir } from "node:fs/promises";',
    'const root = await realpath(process.env.HOME) + "/Team";',
    'await mkdir(root);',
    'const result = await checkReadOnlyRoots([root + "/missing", root]);',
    'console.log(JSON.stringify([result.issues, result.available.length, await inspectFileEnvironment()]));',
  ].join("\n")], { env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" }, timeout: 15_000, encoding: "utf8" });
  const [issues, count, files] = JSON.parse(data);
  assert.deepEqual(issues, [{ index: 0, reason: "目录离线" }]);
  assert.equal(count, 1);
  assert.deepEqual(files.missing, ["Codex Python", "LibreOffice"]);
  assert.ok(files.available.includes("基础 Excel 和文档生成"));
});

test("the built service includes the fixed Python file helper byte for byte", async () => {
  const helper = "compute/file-tools.py";
  assert.deepEqual(await readFile(new URL("../dist/" + helper, import.meta.url)),
    await readFile(new URL("../src/" + helper, import.meta.url)));
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wecom-runtime-bundle-"));
  const projectRoot = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(path.join(projectRoot, "dist", "control"), { recursive: true });
  await mkdir(path.join(projectRoot, "node_modules", "fixture-package"), { recursive: true });
  await mkdir(path.join(projectRoot, "dist/compute"));
  await writeFile(path.join(projectRoot, "dist/compute/file-tools.py"), "pass");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(path.join(projectRoot, "dist", "cli.js"), "export {};\n");
  await writeFile(path.join(projectRoot, "dist", "control", "cli.js"), "export {};\n");
  await writeFile(path.join(projectRoot, "node_modules", "fixture-package", "index.js"), "export {};\n");
  await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "wecom-codex-bridge", version: "2.1.0" }));
  await writeFile(path.join(projectRoot, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/fixture-package": {} } }));
  return { directory, projectRoot, stateDir };
}

test("runtime bundle stages and atomically activates a self-contained snapshot", async () => {
  const env = await fixture();
  try {
    const prepared = await stageRuntimeBundle(env.projectRoot, env.stateDir);
    assert.equal(prepared.identity.version, "2.1.0");
    assert.equal(await readFile(path.join(prepared.candidate, "dist", "cli.js"), "utf8"), "export {};\n");
    const backup = await activateRuntimeBundle(prepared, 123);
    assert.equal(backup, null);
    assert.equal(await runtimeBundleMatchesCurrent(prepared), true);
    assert.equal(await readFile(runtimeLayout(env.stateDir).controlHelperPath, "utf8"), "export {};\n");
    assert.equal(JSON.parse(await readFile(path.join(runtimeLayout(env.stateDir).current, ".runtime-bundle.json"), "utf8")).digest, prepared.identity.digest);
    await discardStagingBundle(prepared);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime bundle preserves and restores the previous snapshot", async () => {
  const env = await fixture();
  try {
    const first = await stageRuntimeBundle(env.projectRoot, env.stateDir);
    await activateRuntimeBundle(first, 1);
    await discardStagingBundle(first);
    await writeFile(path.join(env.projectRoot, "dist", "cli.js"), "export const version = 2;\n");
    const second = await stageRuntimeBundle(env.projectRoot, env.stateDir);
    assert.equal(await runtimeBundleMatchesCurrent(second), false);
    const backup = await activateRuntimeBundle(second, 2);
    assert.ok(backup);
    assert.equal(await readFile(runtimeLayout(env.stateDir).cliPath, "utf8"), "export const version = 2;\n");
    await restoreRuntimeBundle(runtimeLayout(env.stateDir), backup);
    assert.equal(await readFile(runtimeLayout(env.stateDir).cliPath, "utf8"), "export {};\n");
    await discardStagingBundle(second);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime bundle digest detects dependency changes even when dist and lockfile are unchanged", async () => {
  const env = await fixture();
  try {
    const first = await stageRuntimeBundle(env.projectRoot, env.stateDir);
    await activateRuntimeBundle(first, 1);
    await discardStagingBundle(first);
    await writeFile(path.join(env.projectRoot, "node_modules", "fixture-package", "index.js"), "export const changed = true;\n");
    const second = await stageRuntimeBundle(env.projectRoot, env.stateDir);
    assert.equal(await runtimeBundleMatchesCurrent(second), false);
    await discardStagingBundle(second);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime backup retention keeps only the newest managed directories", async () => {
  const env = await fixture();
  try {
    const root = runtimeLayout(env.stateDir).root;
    await mkdir(root, { recursive: true });
    for (const timestamp of [1, 2, 3, 4]) await mkdir(path.join(root, `backup-${timestamp}`));
    await mkdir(path.join(root, "backup-manual"));
    await symlink(path.join(root, "backup-4"), path.join(root, "backup-999"));
    const result = await pruneRuntimeBackups(env.stateDir, 2);
    assert.deepEqual(result.removed.map((entry) => path.basename(entry)), ["backup-2", "backup-1"]);
    assert.deepEqual((await readdir(root)).sort(), ["backup-3", "backup-4", "backup-999", "backup-manual"]);
    await access(path.join(root, "backup-999"));
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("runtime bundle rejects a symlinked runtime directory", async () => {
  const env = await fixture();
  try {
    const outside = path.join(env.directory, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(env.stateDir, "runtime"));
    await assert.rejects(stageRuntimeBundle(env.projectRoot, env.stateDir), /可信普通目录/);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("production staging and app metadata use the lockfile without trimming runtime assets", async t => {
  const { projectRoot, stateDir } = await fixture();
  t.after(() => rm(path.dirname(projectRoot), { recursive: true, force: true }));
  const packages = { "": {}, "node_modules/fixture-package": {} };
  for (const [name, entry] of Object.entries({
    "@shared/runtime": { optional: true }, "@shared/compiler": { dev: true },
    "fixture-package/node_modules/shared": { devOptional: true },
    "fixture-package/node_modules/test": { dev: true }, stray: null,
  })) {
    const dir = path.join(projectRoot, "node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.js"), "export {};");
    if (entry) packages["node_modules/" + name] = entry;
  }
  await writeFile(path.join(projectRoot, "package-lock.json"), JSON.stringify({ packages }));
  const staged = await stageRuntimeBundle(projectRoot, stateDir);
  const modules = path.join(staged.candidate, "node_modules");
  assert.deepEqual(await readdir(path.join(modules, "@shared")), ["runtime"]);
  assert.deepEqual(await readdir(path.join(modules, "fixture-package/node_modules")), ["shared"]);
  await assert.rejects(access(path.join(modules, "stray")));
  await access(path.join(projectRoot, "node_modules/@shared/compiler/index.js"));
  assert.deepEqual(await runtimeBundleDigest(staged.candidate), await productionRuntimeDigest(projectRoot));
  await mkdir(path.join(modules, "stray"));
  await writeFile(path.join(modules, "stray/injected.js"), "");
  assert.notDeepEqual(await runtimeBundleDigest(staged.candidate), await productionRuntimeDigest(projectRoot));
  await rm(path.join(projectRoot, "dist/compute/file-tools.py"));
  await assert.rejects(stageRuntimeBundle(projectRoot, stateDir), /file-tools.py/);
});
