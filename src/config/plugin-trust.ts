import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants } from "node:fs";
import { access, lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginCapabilityRecord } from "../domain/types.js";
import { canonicalJson } from "./canonical.js";

const MAX_PLUGIN_FILES = 50_000;
const MAX_PLUGIN_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([
  ".git", ".hg", ".svn", ".venv", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
]);
const IDENTITY_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/u;

// Only these fixed explanations may cross the console boundary.
export class PluginSourceError extends Error {}

export interface TrustedPluginFingerprint {
  packageOrigin?: string;
  customManifest?: boolean;
  id: string;
  name: string;
  version: string;
  sourceType: "local";
  sourceRoot: string;
  sourcePathDigest: string;
  packageDigest: string;
  runtimeDigest: string;
  serverDigests: Record<string, string>;
  mcpServers: Record<string, Record<string, unknown>>;
}

/** Minimal trust input; protocol-specific plugin records are narrowed by the adapter. */
export interface LocalPluginCandidate {
  packageOrigin?: string;
  id: string;
  name: string;
  version: string | null;
  localVersion: string | null;
  source: { type: "local"; path: string } | { type: "git" | "npm" | "remote" };
}

function digestText(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function updateHashFromFile(
  hash: ReturnType<typeof createHash>,
  filePath: string,
  requiredUid?: number,
): Promise<number> {
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error("Plugin package entry is not a regular file");
  if (requiredUid !== undefined && info.uid !== requiredUid) throw new PluginSourceError("插件文件不属于当前用户");
  if ((info.mode & 0o022) !== 0) throw new PluginSourceError("插件文件允许其他用户写入");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return info.size;
}

async function inspectPackage(root: string) {
  const hash = createHash("sha256");
  const files = new Set<string>();
  let bytes = 0;

  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        hash.update(`D\0${relative}\0`);
        await visit(absolute);
        continue;
      }
      files.add(absolute);
      if (files.size > MAX_PLUGIN_FILES) throw new PluginSourceError("插件文件数量超出核对上限");
      if (entry.isSymbolicLink()) {
        throw new PluginSourceError("插件包中含有符号链接");
      }
      if (!entry.isFile()) throw new Error(`Unsupported plugin package entry: ${relative}`);
      const info = await lstat(absolute);
      hash.update(`F\0${relative}\0${info.mode & 0o777}\0${info.size}\0`);
      bytes += await updateHashFromFile(hash, absolute, typeof process.getuid === "function" ? process.getuid() : undefined);
      if (bytes > MAX_PLUGIN_BYTES) throw new PluginSourceError("插件大小超出核对上限");
      hash.update("\0");
    }
  };

  await visit(root);
  return { digest: `sha256:${hash.digest("hex")}`, files };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PluginSourceError("插件清单格式无效");
  return value as Record<string, unknown>;
}

async function readObject(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES || (info.mode & 0o022) !== 0
      || typeof process.getuid === "function" && info.uid !== process.getuid())
      throw new PluginSourceError("插件清单大小或文件权限异常");
    return object(JSON.parse(await handle.readFile("utf8")));
  } finally {
    await handle.close();
  }
}

async function readManifest(root: string, files: ReadonlySet<string>, candidate: LocalPluginCandidate) {
  const metadata = path.join(root, ".codex-plugin", "plugin.json");
  const manifest = files.has(metadata) ? await readObject(metadata) : {};
  if (((candidate.packageOrigin || manifest.name != null) && manifest.name !== candidate.name)
    || (candidate.packageOrigin && manifest.version != null && manifest.version !== candidate.localVersion))
    throw new PluginSourceError("插件安装包名称或版本与 Codex 不一致，请在 Codex 中检查安装");
  // A manifest reference is only data inside the already checked package.
  // The service list itself comes from Codex, never from filesystem discovery.
  const declared = manifest.mcpServers;
  const conventional = path.join(root, ".mcp.json");
  const file = typeof declared === "string" ? path.resolve(root, declared) : conventional;
  const inline = declared !== undefined && typeof declared !== "string";
  if (typeof declared === "string" && (!files.has(file) || path.isAbsolute(declared)))
    throw new PluginSourceError("插件引用的服务清单不在已核对的安装包中");
  const content = inline ? object(declared) : files.has(file) ? await readObject(file) : {};
  const wrapped = Object.hasOwn(content, "mcpServers");
  const servers = wrapped ? object(content.mcpServers) : content;
  const result: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [name, raw] of Object.entries(servers)) {
    if (!IDENTITY_PATTERN.test(name) || name === "*") throw new PluginSourceError("插件服务名称无效");
    const config = object(raw);
    if (typeof config.command !== "string" && typeof config.url !== "string")
      throw new PluginSourceError("插件服务缺少启动命令或地址");
    result[name] = config;
  }
  return { servers: result, customManifest: inline || file !== conventional || !wrapped && files.has(file) };
}

function expandRuntimePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value.replace(/^\$HOME(?=\/|$)/u, homedir());
}

async function resolveExecutable(command: string, root: string): Promise<string | null> {
  const expanded = expandRuntimePath(command);
  if (expanded.includes(path.sep)) {
    const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(root, expanded);
    try { return await realpath(candidate); } catch { return null; }
  }
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, expanded);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch { /* continue */ }
  }
  return null;
}

function executableReferences(root: string, transport: Record<string, unknown>, files: ReadonlySet<string>) {
  const references = new Set<string>();
  const cwd = typeof transport.cwd === "string" ? path.resolve(root, expandRuntimePath(transport.cwd)) : root;
  if (typeof transport.command === "string") {
    const local = path.resolve(cwd, expandRuntimePath(transport.command));
    references.add(transport.command.includes(path.sep) && files.has(local) ? local : transport.command);
  }
  const pathToken = /(?:\$HOME|~|\/)[A-Za-z0-9_@+.,:=/-]+/gu;
  for (const raw of Array.isArray(transport.args) ? transport.args : []) {
    if (typeof raw !== "string") continue;
    // An interpreter's script can be a bare filename or a relative path.
    // Match only regular files already verified in this package.
    const local = path.resolve(cwd, expandRuntimePath(raw));
    if (files.has(local)) {
      references.add(local);
      continue;
    }
    for (const match of raw.matchAll(pathToken)) {
      const value = match[0].replace(/[),;]+$/u, "");
      if (value) references.add(value);
    }
  }
  return [...references].sort();
}

async function serverDigest(root: string, transport: Record<string, unknown>, files: ReadonlySet<string>, packageOrigin?: string): Promise<string> {
  // The installed version directory is transient. Bind package-local paths to
  // their verified source and relative name, external executables to their path.
  const identity = (value: string) => digestText(packageOrigin && files.has(value) ? path.relative(root, value) : value);
  const references: Array<{ reference: string; resolved: string | null; digest: string | null }> = [];
  for (const reference of executableReferences(root, transport, files)) {
    const resolved = await resolveExecutable(reference, root);
    if (!resolved) {
      references.push({ reference: identity(reference), resolved: null, digest: null });
      continue;
    }
    const info = await stat(resolved);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) {
      references.push({ reference: identity(reference), resolved: identity(resolved), digest: null });
      continue;
    }
    const hash = createHash("sha256");
    await updateHashFromFile(hash, resolved);
    references.push({ reference: identity(reference), resolved: identity(resolved), digest: `sha256:${hash.digest("hex")}` });
  }
  return digestText(canonicalJson({ root: packageOrigin ?? root, transport, references }));
}

export async function fingerprintLocalPlugin(summary: LocalPluginCandidate): Promise<TrustedPluginFingerprint> {
  if (summary.source.type !== "local") throw new Error("Only local plugins can be trusted by this Bridge version");
  if (!path.isAbsolute(summary.source.path)) throw new PluginSourceError("插件路径无效");
  const sourceRoot = await realpath(summary.source.path);
  if (summary.packageOrigin && sourceRoot !== summary.source.path) throw new PluginSourceError("插件安装目录包含符号链接");
  const rootInfo = await lstat(sourceRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Plugin source must resolve to a regular directory");
  if ((rootInfo.mode & 0o022) !== 0) throw new PluginSourceError("插件目录允许其他用户写入");
  if (typeof process.getuid === "function" && rootInfo.uid !== process.getuid()) {
    throw new PluginSourceError("插件目录不属于当前用户");
  }
  const version = summary.localVersion ?? summary.version;
  if (!version) throw new PluginSourceError("Codex 未提供已安装版本，请检查插件安装");
  const { digest: packageFingerprint, files } = await inspectPackage(sourceRoot);
  const { servers, customManifest } = await readManifest(sourceRoot, files, summary);
  // The whole package invalidates discovery. Only a server's transport and
  // referenced executables bind its grants, independently of sibling Skills.
  const serverDigests: Record<string, string> = Object.create(null);
  for (const [name, config] of Object.entries(servers)) {
    const { enabled: _enabled, enabled_tools: _enabledTools, disabled_tools: _disabledTools, ...transport } = config;
    serverDigests[name] = await serverDigest(sourceRoot, transport, files, summary.packageOrigin);
  }
  return {
    ...(summary.packageOrigin ? { packageOrigin: summary.packageOrigin } : {}),
    customManifest,
    id: summary.id,
    name: summary.name,
    version,
    sourceType: "local",
    sourceRoot,
    sourcePathDigest: digestText(sourceRoot),
    packageDigest: packageFingerprint,
    runtimeDigest: digestText(canonicalJson({ packageFingerprint, serverDigests })),
    serverDigests,
    mcpServers: servers,
  };
}

export function assertTrustedPlugin(
  policy: PluginCapabilityRecord,
  fingerprint: TrustedPluginFingerprint,
): void {
  const expected = {
    enabled: true,
    sourceType: fingerprint.sourceType,
    version: fingerprint.version,
    sourcePathDigest: fingerprint.sourcePathDigest,
    packageDigest: fingerprint.packageDigest,
    runtimeDigest: fingerprint.runtimeDigest,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (policy[field as keyof PluginCapabilityRecord] !== value) {
      throw new Error(`Trusted plugin ${fingerprint.id} changed (${field}); review and authorize the new build in the local control app`);
    }
  }
}
