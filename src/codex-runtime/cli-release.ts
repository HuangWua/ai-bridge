import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, statfs } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { canonicalLocalPath, fileDigest, privateDirectory, syncDirectory, treeIdentity } from "./files.js";
import { runtimeDigestSchema } from "./types.js";

const run = promisify(execFile);
const OPENAI_SIGNATURE_TEAM = "2DC432GLL2";
const assetName = "codex-package-aarch64-apple-darwin.tar.gz";
const env = { PATH: "/usr/bin:/bin", HOME: "/var/empty", LC_ALL: "C" };
const maxArchive = 384 * 1024 * 1024;
const stable = z.string().regex(/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/u);
export const releaseSchema = z.strictObject({
  version: stable, archiveDigest: runtimeDigestSchema, size: z.int().positive().max(maxArchive),
});
export type Release = z.infer<typeof releaseSchema>;
export const cliBuildSchema = releaseSchema.extend({ packageDigest: runtimeDigestSchema });
export type CliBuild = z.infer<typeof cliBuildSchema>;
const url = (version: string) => "https://github.com/openai/codex/releases/download/rust-v" + stable.parse(version) + "/" + assetName;
const curlFlags = ["-q", "--fail", "--silent", "--proto", "=https", "--connect-timeout", "12", "--tlsv1.2"];

export function newerVersion(next: string, current: string): boolean {
  const a = stable.parse(next).split(".").map(Number), b = stable.parse(current).split(".").map(Number);
  const i = a.findIndex((v, index) => v !== b[index]);
  return i >= 0 && a[i]! > b[i]!;
}

export function parseLatest(data: unknown): Release {
  const result = z.object({ tag_name: z.string().startsWith("rust-v"), draft: z.literal(false), prerelease: z.literal(false),
    assets: z.array(z.object({ name: z.string() }).passthrough()) }).parse(data);
  const version = stable.parse(result.tag_name.slice(6));
  const [asset] = z.tuple([z.object({ browser_download_url: z.literal(url(version)), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    size: z.number(), state: z.literal("uploaded") })]).parse(result.assets.filter(a => a.name === assetName));
  return releaseSchema.parse({ version, archiveDigest: asset.digest.slice(7), size: asset.size });
}

export async function latestRelease(signal?: AbortSignal): Promise<Release> {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("CLI_PLATFORM");
  const { stdout } = await run("/usr/bin/curl", [...curlFlags, "--max-time", "20", "--header", "Accept: application/vnd.github+json",
    "https://api.github.com/repos/openai/codex/releases/latest"], { env, timeout: 22_000, maxBuffer: 2 * 1024 ** 2, signal })
    .catch(() => { throw new Error("CLI_NETWORK"); });
  try { return parseLatest(JSON.parse(stdout)); } catch { throw new Error("CLI_METADATA"); }
}

export function cliDirectory(stateDir: string, release: Release) {
  return path.join(canonicalLocalPath(stateDir), "codex-runtimes", "updates", "versions", runtimeDigestSchema.parse(release.archiveDigest));
}

// The archive is authenticated before listing it. Reject links, special files,
// duplicate paths, unexpected executables and changes in the public package layout.
export function validateArchive(list: string) {
  const seen = new Set<string>();
  let total = 0;
  for (const line of list.trimEnd().split("\n")) {
    const match = /^([d-])\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+([A-Za-z0-9_.+/-]+)$/u.exec(line);
    const name = match?.[3]?.replace(/\/$/u, "") ?? "";
    if (!match || !/^(?:codex-package\.json|bin|bin\/codex(?:-code-mode-host|-exec-server)?|codex-path(?:\/rg)?|codex-resources(?:\/.+)?)$/u.test(name)
      || name.split("/").some(piece => !piece || piece === "." || piece === "..") || seen.has(name.toLowerCase())
      || (total += Number(match[2])) > 1024 ** 3 || seen.size >= 2048) throw new Error("CLI_ARCHIVE");
    seen.add(name.toLowerCase());
  }
  if (!seen.has("bin/codex") || !seen.has("codex-package.json")) throw new Error("CLI_ARCHIVE");
}

async function signature(file: string, identifier: string) {
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "' + OPENAI_SIGNATURE_TEAM + '" and identifier "' + identifier + '"';
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + requirement, file],
    { env, timeout: 30_000, maxBuffer: 16384 }).catch(() => { throw new Error("CLI_SIGNATURE"); });
}

export async function inspectCli(root: string, target: Release, expected?: CliBuild): Promise<CliBuild> {
  if (process.platform !== "darwin" || process.arch !== "arm64" || await realpath(root) !== canonicalLocalPath(root)) throw new Error("CLI_PLATFORM");
  const metadata = path.join(root, "codex-package.json");
  const info = await lstat(metadata);
  if (!info.isFile() || info.size > 16384) throw new Error("CLI_METADATA");
  z.object({ layoutVersion: z.literal(1), version: z.literal(target.version), target: z.literal("aarch64-apple-darwin"),
    variant: z.literal("codex"), entrypoint: z.literal("bin/codex"), execServer: z.literal("bin/codex-exec-server"),
    resourcesDir: z.literal("codex-resources"), pathDir: z.literal("codex-path") }).parse(JSON.parse(await readFile(metadata, "utf8")));
  for (const file of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!file.isDirectory() && !file.isFile()) throw new Error("CLI_ARCHIVE");
  }
  for (const name of ["codex", "codex-code-mode-host", "codex-exec-server", "rg"]) {
    const file = path.join(root, name === "rg" ? "codex-path" : "bin", name);
    await access(file, constants.X_OK);
    await signature(file, name === "rg" ? "com.openai.codex.rg" : name);
  }
  const packageDigest = (await treeIdentity(root)).digest;
  if (expected && expected.packageDigest !== packageDigest) throw new Error("CLI_CHANGED");
  return cliBuildSchema.parse({ version: target.version, archiveDigest: target.archiveDigest, size: target.size, packageDigest });
}

export async function unpackRelease(archive: string, root: string, target: Release, signal: AbortSignal) {
  if ((await lstat(archive)).size !== target.size || await fileDigest(archive) !== target.archiveDigest) throw new Error("CLI_DIGEST");
  const options = { env, signal, timeout: 60_000, maxBuffer: 1024 ** 2 };
  const list = await run("/usr/bin/tar", ["-tvzf", archive], options);
  validateArchive(list.stdout);
  await mkdir(root, { mode: 0o700 });
  await run("/usr/bin/tar", ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", root], options);
  return inspectCli(root, target);
}

export async function stageRelease(stateDir: string, target: Release, signal: AbortSignal, progress: (phase: string) => Promise<void>) {
  const directory = cliDirectory(stateDir, target);
  const parent = path.dirname(directory);
  await privateDirectory(parent);
  const free = await statfs(parent);
  if (free.bavail * free.bsize < 2 * 1024 ** 3 + target.size) throw new Error("CLI_SPACE");
  const tmp = await mkdtemp(path.join(parent, ".stage-"));
  try {
    const archive = path.join(tmp, "release.tar.gz");
    await progress("CLI_DOWNLOADING");
    await run("/usr/bin/curl", [...curlFlags, "--location", "--proto-redir", "=https", "--max-redirs", "3", "--max-time", "240",
      "--max-filesize", String(target.size), "--output", archive, url(target.version)], { env, signal, timeout: 245_000, maxBuffer: 16384 })
      .catch(() => { throw new Error("CLI_DOWNLOAD"); });
    await progress("CLI_VERIFYING");
    const unpacked = path.join(tmp, "package");
    const verified = await unpackRelease(archive, unpacked, target, signal);
    signal.throwIfAborted();
    const exists = await lstat(directory).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; return null; });
    if (exists) return await inspectCli(directory, target, verified);
    await rename(unpacked, directory);
    await syncDirectory(parent);
    return verified;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
