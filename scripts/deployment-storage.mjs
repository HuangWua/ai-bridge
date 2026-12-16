import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEPLOYMENT_STORAGE_POLICY = Object.freeze({
  backups: 1,
  deploymentRecords: 10,
});

function safeChild(directory, name) {
  const root = path.resolve(directory);
  const target = path.resolve(root, name);
  if (path.dirname(target) !== root) throw new Error("Backup entry escaped its managed directory");
  return target;
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Managed backup path is not a regular directory: ${directory}`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`Managed backup path is not owned by the current user: ${directory}`);
  if ((info.mode & 0o077) !== 0) throw new Error(`Managed backup path must be owner-only: ${directory}`);
}

export async function pruneTimestampedBackups({ directory, pattern, kind, keep, preserve }) {
  if (!(pattern instanceof RegExp) || pattern.global || pattern.sticky) throw new Error("Backup pattern must be a stable regular expression");
  if (!Number.isInteger(keep) || keep < 0 || keep > 100) throw new Error("Backup retention must be between 0 and 100");
  const root = path.resolve(directory);
  const rootInfo = await lstat(root).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!rootInfo) return { removed: [], retained: [] };
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Backup root must be a regular directory");

  const candidates = [];
  for (const name of await readdir(root)) {
    const match = pattern.exec(name);
    if (!match) continue;
    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) continue;
    const target = safeChild(root, name);
    const info = await lstat(target);
    if (info.isSymbolicLink()) continue;
    if (kind === "directory" ? !info.isDirectory() : !info.isFile()) continue;
    candidates.push({ name, target, timestamp });
  }
  candidates.sort((left, right) => right.timestamp - left.timestamp || right.name.localeCompare(left.name));
  if (preserve) {
    const index = candidates.findIndex(entry => entry.name === preserve);
    if (index < 0 || !keep) throw new Error("待保留的备份不在已核实清单，停止清理");
    candidates.unshift(...candidates.splice(index, 1));
  }
  const retained = candidates.slice(0, keep).map((entry) => entry.target);
  const removed = [];
  for (const entry of candidates.slice(keep)) {
    await rm(entry.target, { recursive: kind === "directory", force: false });
    removed.push(entry.target);
  }
  return { removed, retained };
}

export function deploymentId(timestamp = Date.now(), pid = process.pid) {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !Number.isSafeInteger(pid) || pid < 0) {
    throw new Error("Invalid deployment identity");
  }
  return `deployment-${timestamp}-${pid}`;
}

function assertDeploymentId(value) {
  if (!/^deployment-\d+-\d+$/u.test(value)) throw new Error("Invalid deployment id");
  return value;
}

export async function updateDeploymentManifest(stateDir, id, patch) {
  const safeId = assertDeploymentId(id);
  const recordsRoot = path.join(path.resolve(stateDir), "deployment-backups");
  await ensurePrivateDirectory(recordsRoot);
  const recordDirectory = safeChild(recordsRoot, safeId);
  await ensurePrivateDirectory(recordDirectory);
  const manifestPath = path.join(recordDirectory, "manifest.json");
  let existing = {};
  const manifestInfo = await lstat(manifestPath).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (manifestInfo) {
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 128 * 1024) {
      throw new Error("Deployment manifest is not a safe regular file");
    }
    existing = JSON.parse(await readFile(manifestPath, "utf8"));
  }
  const now = new Date().toISOString();
  const manifest = {
    ...existing,
    ...patch,
    schemaVersion: 1,
    deploymentId: safeId,
    createdAt: typeof existing.createdAt === "string" ? existing.createdAt : now,
    components: { ...(existing.components ?? {}), ...(patch.components ?? {}) },
    updatedAt: now,
  };
  const temporary = path.join(recordDirectory, `.manifest-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, manifestPath);
  return manifestPath;
}

export async function pruneDeploymentRecords(stateDir, keep = DEPLOYMENT_STORAGE_POLICY.deploymentRecords) {
  return pruneTimestampedBackups({
    directory: path.join(path.resolve(stateDir), "deployment-backups"),
    pattern: /^deployment-(\d+)-\d+$/u,
    kind: "directory",
    keep,
  });
}
