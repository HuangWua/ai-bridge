#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { verifyRuntimeBundle } from "./runtime-bundle.mjs";

const exec = promisify(execFile);
const sourceRoots = ["src", "tests", "scripts", "schemas/codex",
  "docs/platform-evolution/evidence/topic-5-b0-capabilities-2026-09-29.json", "config.example.json", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.test.json"];
const testFiles = [
  "unit/conversation-prompt", "unit/conversation-stream", "unit/file-ack", "unit/assistant-answer", "unit/member-skills", "unit/task-mcp", "unit/member-policy",
  "integration/member-support", "integration/member-public-search", "integration/member-turn-error", "integration/codex-session-timing", "unit/inventory", "unit/native-sharing", "unit/member-warmup",
  "unit/attachment-workflow", "unit/attachment-service", "unit/attachments", "unit/commands", "unit/config-manager", "unit/control-service", "unit/database", "unit/diagnostics",
  "unit/input-batches", "unit/input-batch-coordinator", "unit/input-batch-attachment-routing", "unit/input-batch-diagnostics",
  "unit/retention", "unit/interactions", "unit/presentation", "unit/wecom-client", "unit/progress-reporter",
  "unit/outbox", "unit/native-message-probe", "unit/config", "unit/message-activity", "unit/message-capabilities", "unit/result-policy",
  "unit/message-routing", "integration/attachment-card", "integration/attachment-flow",
  "integration/artifact-card", "integration/controller", "integration/orchestrator", "integration/codex-client",
  "integration/input-batch-controller", "integration/input-batch-restart",
  "unit/channel-adapter-contract", "integration/channel-journey",
  "unit/codex-agent-adapter", "integration/agent-contract",
].map((name) => `tests/${name}.test.ts`);

// Explicit source roots only: never traverse config/state/auth or follow links.
export async function fingerprint(root, roots) {
  const hash = createHash("sha256");
  let files = 0;
  async function visit(relative) {
    const absolute = path.join(root, relative);
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new Error(`Refusing source symlink: ${relative}`);
    if (info.isDirectory()) {
      for (const name of (await readdir(absolute)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile()) {
      const contents = await readFile(absolute);
      hash.update(JSON.stringify([relative, contents.length]));
      hash.update(contents);
      files++;
    } else throw new Error(`Not a regular source file: ${relative}`);
  }
  for (const relative of [...roots].sort()) await visit(relative);
  return { sha256: hash.digest("hex"), files };
}

export async function checkMessages(projectRoot) {
  const results = path.join(projectRoot, ".local-test-results");
  await mkdir(results, { recursive: true, mode: 0o700 });
  const metadata = await lstat(results);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Results directory must not be a symlink");
  const run = await mkdtemp(path.join(results, "message-p6-"));
  const candidate = path.join(run, "candidate");
  const report = {
    status: "local-failed", startedAt: new Date().toISOString(), node: process.version,
    scope: "Message and Channel offline release gates; real WeCom acceptance deferred", productionReady: false, visualAcceptance: "not-verified",
    externalMessagesSent: false, installed: false, candidate, steps: [],
  };
  async function step(name, command, args, cwd = candidate) {
    process.stdout.write(`[P6] ${name}\n`);
    const start = Date.now();
    try {
      const result = await exec(command, args, { cwd, timeout: name === "message-tests" ? 600_000 : 300_000, maxBuffer: 16 * 1024 * 1024 });
      await writeFile(path.join(run, `${name}.log`), result.stdout + result.stderr, { mode: 0o600 });
      const testCount = /^# tests (\d+)$/m.exec(result.stdout)?.[1];
      report.steps.push({ name, status: "passed", durationMs: Date.now() - start, ...(testCount ? { tests: Number(testCount) } : {}) });
      return result.stdout;
    } catch (error) {
      await writeFile(path.join(run, `${name}.log`), `${error.stdout ?? ""}${error.stderr ?? ""}`, { mode: 0o600 });
      report.steps.push({ name, status: "failed", durationMs: Date.now() - start });
      throw new Error(`${name} failed; inspect its local log`);
    }
  }
  try {
    const before = await fingerprint(projectRoot, sourceRoots);
    report.source = before;
    report.sourceRoots = sourceRoots;
    report.gitHead = (await exec("git", ["rev-parse", "HEAD"], { cwd: projectRoot })).stdout.trim();
    // Include untracked work, but do not print or copy its contents by Git paths.
    report.dirtyWorktree = Boolean((await exec("git", ["status", "--porcelain"], { cwd: projectRoot })).stdout.trim());
    await mkdir(candidate, { mode: 0o700 });
    for (const relative of sourceRoots) {
      await cp(path.join(projectRoot, relative), path.join(candidate, relative), { recursive: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE });
    }
    if ((await fingerprint(candidate, sourceRoots)).sha256 !== before.sha256) throw new Error("Source changed while copying the candidate");
    const modules = await lstat(path.join(projectRoot, "node_modules"));
    if (!modules.isDirectory() || modules.isSymbolicLink()) throw new Error("node_modules must be a local directory");
    await cp(path.join(projectRoot, "node_modules"), path.join(candidate, "node_modules"), { recursive: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true });
    const pkg = JSON.parse(await readFile(path.join(candidate, "package.json"), "utf8"));
    report.topLevelDependencyVersions = {};
    for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      const installed = JSON.parse(await readFile(path.join(candidate, "node_modules", name, "package.json"), "utf8"));
      if (installed.version !== version) throw new Error(`Pinned dependency mismatch: ${name}`);
      report.topLevelDependencyVersions[name] = installed.version;
    }
    await step("typecheck", process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.test.json"]);
    // Start tests from an empty dist and include the pinned file adapter and file tools.
    await step("clean-build", "npm", ["run", "build"]);
    await step("message-tests", process.execPath, ["node_modules/tsx/dist/cli.mjs", "--disable-warning=ExperimentalWarning", "--test", "--test-reporter=tap", "--test-concurrency=2", ...testFiles]);
    await step("release-safety-tests", process.execPath, ["--test", "scripts/test-runtime-bundle.mjs", "scripts/test-deployment-storage.mjs", "scripts/test-install-recovery.mjs", "scripts/test-message-release-check.mjs"]);
    const versionModule = await import(pathToFileURL(path.join(candidate, "dist", "version.js")).href);
    report.bridgeVersion = versionModule.BRIDGE_VERSION;
    if (report.bridgeVersion !== pkg.version) {
      throw new Error(`Bridge version mismatch: runtime=${report.bridgeVersion}, package=${pkg.version}`);
    }
    report.identity = await verifyRuntimeBundle(candidate);
    await step("cli-help", process.execPath, ["--disable-warning=ExperimentalWarning", "dist/cli.js", "help", "--config", path.join(run, "not-a-real-config.json")]);
    const schema = await step("in-memory-schema", process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e",
      "import { BridgeDatabase } from './dist/storage/database.js'; const db = new BridgeDatabase(':memory:'); db.initialize(); db.initialize(); console.log(JSON.stringify(db.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(r => r.version))); db.close();"]);
    report.schemaVersions = JSON.parse(schema.trim());
    if (JSON.stringify(report.schemaVersions) !== JSON.stringify(Array.from({ length: 21 }, (_, index) => index + 1))) {
      throw new Error("Unexpected candidate schema versions");
    }
    await step("diff-check", "git", ["diff", "--check"], projectRoot);
    if ((await fingerprint(projectRoot, sourceRoots)).sha256 !== before.sha256 || (await fingerprint(candidate, sourceRoots)).sha256 !== before.sha256) {
      throw new Error("Source changed during acceptance; rerun the gate");
    }
    report.runtimeFiles = await fingerprint(candidate, ["dist", "scripts", "package.json", "package-lock.json"]);
    // Dependency versions + lockfile are recorded; this is not a supply-chain attestation.
    report.status = "local-passed";
  } catch (error) {
    report.error = error.message;
    process.exitCode = 1;
  } finally {
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(run, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`[P6] ${report.status}\n报告：${path.join(run, "report.json")}\n此命令只执行本地非部署门禁，不会安装、外发或改写正式配置；当前安装状态请以控制台与发布记录为准。\n`);
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) throw new Error("Offline gate accepts no config, send or deployment arguments");
  await checkMessages(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
}
