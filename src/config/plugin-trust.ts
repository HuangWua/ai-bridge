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

export interface TrustedPluginFingerprint {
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
  if (requiredUid !== undefined && info.uid !== requiredUid) throw new Error("Plugin package contains a file owned by another user");
  if ((info.mode & 0o022) !== 0) throw new Error("Plugin package contains a group/world-writable file");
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
      if (files.size > MAX_PLUGIN_FILES) throw new Error(`Plugin package exceeds ${MAX_PLUGIN_FILES} files`);
      if (entry.isSymbolicLink()) {
        throw new Error(`Plugin package cannot contain symbolic links: ${relative}`);
      }
      if (!entry.isFile()) throw new Error(`Unsupported plugin package entry: ${relative}`);
      const info = await lstat(absolute);
      hash.update(`F\0${relative}\0${info.mode & 0o777}\0${info.size}\0`);
      bytes += await updateHashFromFile(hash, absolute, typeof process.getuid === "function" ? process.getuid() : undefined);
      if (bytes > MAX_PLUGIN_BYTES) throw new Error(`Plugin package exceeds ${MAX_PLUGIN_BYTES} bytes`);
      hash.update("\0");
    }
  };

  await visit(root);
  return { digest: `sha256:${hash.digest("hex")}`, files };
}

async function readManifest(root: string): Promise<Record<string, Record<string, unknown>>> {
  const manifestPath = path.join(root, ".mcp.json");
  try {
    await access(manifestPath, constants.R_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const handle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error("Plugin .mcp.json cannot be a symbolic link");
    throw error;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw new Error("Plugin .mcp.json is invalid or too large");
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("Plugin .mcp.json must be owned by the current user");
    if ((info.mode & 0o022) !== 0) throw new Error("Plugin .mcp.json cannot be group/world writable");
    const parsed = JSON.parse(await handle.readFile("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Plugin .mcp.json must be an object");
    const servers = (parsed as Record<string, unknown>).mcpServers;
    if (servers === undefined) return {};
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("Plugin mcpServers must be an object");
    const result: Record<string, Record<string, unknown>> = {};
    for (const [name, raw] of Object.entries(servers)) {
      if (!IDENTITY_PATTERN.test(name) || name === "*") throw new Error("Plugin MCP server has an invalid name");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Plugin MCP server ${name} must be an object`);
      const { enabled: _enabled, enabled_tools: _enabledTools, disabled_tools: _disabledTools, ...transport } = raw as Record<string, unknown>;
      if (typeof transport.command !== "string" && typeof transport.url !== "string") {
        throw new Error(`Plugin MCP server ${name} has no command or URL transport`);
      }
      result[name] = transport;
    }
    return result;
  } finally {
    await handle.close();
  }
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

async function serverDigest(root: string, transport: Record<string, unknown>, files: ReadonlySet<string>): Promise<string> {
  const references: Array<{ reference: string; resolved: string | null; digest: string | null }> = [];
  for (const reference of executableReferences(root, transport, files)) {
    const resolved = await resolveExecutable(reference, root);
    if (!resolved) {
      references.push({ reference: digestText(reference), resolved: null, digest: null });
      continue;
    }
    const info = await stat(resolved);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) {
      references.push({ reference: digestText(reference), resolved: digestText(resolved), digest: null });
      continue;
    }
    const hash = createHash("sha256");
    await updateHashFromFile(hash, resolved);
    references.push({ reference: digestText(reference), resolved: digestText(resolved), digest: `sha256:${hash.digest("hex")}` });
  }
  return digestText(canonicalJson({ root, transport, references }));
}

export async function fingerprintLocalPlugin(summary: LocalPluginCandidate): Promise<TrustedPluginFingerprint> {
  if (summary.source.type !== "local") throw new Error("Only local plugins can be trusted by this Bridge version");
  const sourceRoot = await realpath(summary.source.path);
  if (!path.isAbsolute(sourceRoot)) throw new Error("Plugin source path must be absolute");
  const rootInfo = await lstat(sourceRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Plugin source must resolve to a regular directory");
  if ((rootInfo.mode & 0o022) !== 0) throw new Error("Plugin source cannot be group/world writable");
  if (typeof process.getuid === "function" && rootInfo.uid !== process.getuid()) {
    throw new Error("Plugin source must be owned by the current user");
  }
  const version = summary.localVersion ?? summary.version;
  if (!version) throw new Error("Plugin does not expose a pin-able local version");
  const servers = await readManifest(sourceRoot);
  const { digest: packageFingerprint, files } = await inspectPackage(sourceRoot);
  // The whole package invalidates discovery. Only a server's transport and
  // referenced executables bind its grants, independently of sibling Skills.
  const serverDigests: Record<string, string> = Object.create(null);
  for (const [name, transport] of Object.entries(servers)) serverDigests[name] = await serverDigest(sourceRoot, transport, files);
  return {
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
