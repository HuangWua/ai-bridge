import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEPLOYMENT_STORAGE_POLICY, pruneTimestampedBackups } from "./deployment-storage.mjs";

const REQUIRED_DIRECTORIES = ["dist", "node_modules"];
const REQUIRED_FILES = ["package.json", "package-lock.json"];
const REQUIRED_RUNTIME_FILES = ["dist/cli.js", "dist/control/cli.js", "package.json"];
const RUNTIME_DIGEST_ROOTS = [...REQUIRED_DIRECTORIES, ...REQUIRED_FILES];
const RUNTIME_METADATA_FILE = ".runtime-bundle.json";

async function exists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`运行目录不是可信普通目录：${directory}`);
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) throw new Error(`运行目录不属于当前用户：${directory}`);
  if ((metadata.mode & 0o077) !== 0) await chmod(directory, 0o700);
}

async function requireRegularFile(filePath) {
  const metadata = await lstat(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`运行文件不是普通文件：${filePath}`);
}

export function runtimeLayout(stateDir) {
  const root = path.join(path.resolve(stateDir), "runtime");
  const current = path.join(root, "current");
  return {
    root,
    current,
    cliPath: path.join(current, "dist", "cli.js"),
    controlHelperPath: path.join(current, "dist", "control", "cli.js"),
  };
}

export async function verifyRuntimeBundle(bundlePath) {
  for (const relativePath of REQUIRED_RUNTIME_FILES) await requireRegularFile(path.join(bundlePath, relativePath));
  const metadata = JSON.parse(await readFile(path.join(bundlePath, "package.json"), "utf8"));
  if (metadata?.name !== "wecom-codex-bridge" || typeof metadata?.version !== "string") {
    throw new Error("运行快照的 package.json 身份无效");
  }
  const modules = await lstat(path.join(bundlePath, "node_modules"));
  if (!modules.isDirectory() || modules.isSymbolicLink()) throw new Error("运行快照的 node_modules 无效");
  return { name: metadata.name, version: metadata.version };
}

// Use npm's resolved production graph, including shared and optional dependencies.
// Both App metadata and staging must see exactly the same files. Installed trees
// are always verified in full, including unexpected additions.
async function productionFilter(root) {
  const { packages } = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  if (!packages?.[""]) throw new Error("缺少 npm 依赖锁定清单");
  if (!(await lstat(path.join(root, "node_modules"))).isDirectory()) throw new Error("依赖根目录无效");
  const allowed = new Set();
  for (const [name, entry] of Object.entries(packages)) {
    if (!name || entry.dev === true) continue;
    allowed.add(name);
    if (path.basename(path.dirname(name)).startsWith("@")) allowed.add(path.dirname(name));
  }
  return relative => {
    if (!relative.startsWith("node_modules/")) return true;
    const parent = path.basename(path.dirname(relative));
    // Only match package boundaries. Keep package assets, but omit npm's
    // development launchers, private install index and unlisted packages.
    return (parent !== "node_modules" && !(parent.startsWith("@") &&
      path.basename(path.dirname(path.dirname(relative))) === "node_modules")) || allowed.has(relative);
  };
}

export async function productionRuntimeDigest(root) {
  return runtimeBundleDigest(root, await productionFilter(root));
}

export async function runtimeBundleDigest(bundlePath, include = () => true) {
  const root = path.resolve(bundlePath);
  const hash = createHash("sha256");
  let files = 0;
  async function visit(relativePath) {
    if (!include(relativePath)) return;
    const absolutePath = path.join(root, relativePath);
    const info = await lstat(absolutePath);
    if (info.isSymbolicLink()) {
      hash.update(JSON.stringify([relativePath, "symlink", await readlink(absolutePath)]));
      return;
    }
    if (info.isDirectory()) {
      for (const name of (await readdir(absolutePath)).sort()) await visit(path.join(relativePath, name));
      return;
    }
    if (!info.isFile()) throw new Error(`运行快照摘要遇到非普通文件：${relativePath}`);
    const contents = await readFile(absolutePath);
    hash.update(JSON.stringify([relativePath, contents.length]));
    hash.update(contents);
    files += 1;
  }
  for (const relativePath of RUNTIME_DIGEST_ROOTS) await visit(relativePath);
  return { sha256: hash.digest("hex"), files };
}

export async function stageRuntimeBundle(projectRoot, stateDir) {
  const sourceRoot = path.resolve(projectRoot);
  const layout = runtimeLayout(stateDir);
  await ensurePrivateDirectory(layout.root);
  for (const name of [...REQUIRED_DIRECTORIES, ...REQUIRED_FILES]) await access(path.join(sourceRoot, name));

  const stagingRoot = await mkdtemp(path.join(layout.root, ".staging-"));
  const candidate = path.join(stagingRoot, "bundle");
  try {
    await mkdir(candidate, { mode: 0o700 });
    const include = await productionFilter(sourceRoot);
    for (const name of REQUIRED_DIRECTORIES) {
      await cp(path.join(sourceRoot, name), path.join(candidate, name), {
        recursive: true,
        filter: source => include(path.relative(sourceRoot, source)),
        force: false,
        errorOnExist: true,
        mode: constants.COPYFILE_FICLONE,
        verbatimSymlinks: true,
      });
    }
    for (const name of REQUIRED_FILES) {
      await cp(path.join(sourceRoot, name), path.join(candidate, name), {
        force: false,
        errorOnExist: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }
    const identity = await verifyRuntimeBundle(candidate);
    await requireRegularFile(path.join(candidate, "dist/compute/file-tools.py"));
    const digest = await runtimeBundleDigest(candidate);
    await writeFile(path.join(candidate, RUNTIME_METADATA_FILE), `${JSON.stringify({
      schemaVersion: 1,
      name: identity.name,
      version: identity.version,
      digest: digest.sha256,
      files: digest.files,
    }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return { ...layout, stagingRoot, candidate, identity: { ...identity, digest: digest.sha256, files: digest.files } };
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

export async function runtimeBundleMatchesCurrent(prepared) {
  const currentInfo = await lstat(prepared.current).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!currentInfo) return false;
  if (!currentInfo.isDirectory() || currentInfo.isSymbolicLink()) throw new Error("现有运行快照不是可信普通目录");
  await verifyRuntimeBundle(prepared.current);
  return (await runtimeBundleDigest(prepared.current)).sha256 === prepared.identity.digest;
}

export async function activateRuntimeBundle(prepared, timestamp = Date.now()) {
  let backup = null;
  if (await exists(prepared.current)) {
    const metadata = await lstat(prepared.current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("现有运行快照不是可信普通目录");
    backup = path.join(prepared.root, `backup-${timestamp}`);
    await rename(prepared.current, backup);
  }
  try {
    await rename(prepared.candidate, prepared.current);
    await verifyRuntimeBundle(prepared.current);
    return backup;
  } catch (error) {
    await rm(prepared.current, { recursive: true, force: true });
    if (backup) await rename(backup, prepared.current).catch(() => undefined);
    throw error;
  }
}

export async function restoreRuntimeBundle(layout, backup) {
  await rm(layout.current, { recursive: true, force: true });
  if (backup) await rename(backup, layout.current);
}

export async function discardStagingBundle(prepared) {
  await rm(prepared.stagingRoot, { recursive: true, force: true });
}

export async function pruneRuntimeBackups(stateDir, keep = DEPLOYMENT_STORAGE_POLICY.backups, preserve) {
  const layout = runtimeLayout(stateDir);
  return pruneTimestampedBackups({
    directory: layout.root,
    pattern: /^backup-(\d+)$/u,
    kind: "directory",
    keep, preserve,
  });
}
