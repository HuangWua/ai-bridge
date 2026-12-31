import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { isPathInside } from "../security/paths.js";
import { validateReadOnlyRoots } from "./shared-directories.js";
import { bridgeConfigSchema, type BridgeConfig } from "./schema.js";

const weComCredentialsSchema = z.object({
  botId: z.string().trim().min(1),
  botSecret: z.string().trim().min(1),
}).strict();

export interface WeComCredentials {
  botId: string;
  botSecret: string;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

function resolveFromConfig(configPath: string, value: string): string {
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(path.dirname(configPath), expanded);
}

function assertConcrete(value: string, label: string): void {
  if (/REPLACE_|<[^>]+>|\$\{/.test(value)) {
    throw new Error(`${label} still contains a placeholder`);
  }
}

async function readOwnerOnlyFile(filePath: string, label: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${label} must not be a symbolic link`);
    throw error;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${label} must be a regular file`);
    if (info.size > maxBytes) throw new Error(`${label} is unexpectedly large`);
    if ((info.mode & 0o077) !== 0) throw new Error(`${label} must only be accessible by its owner (chmod 600)`);
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${label} must be owned by the current user`);
    const content = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(content, "utf8") > maxBytes) throw new Error(`${label} is unexpectedly large`);
    return content;
  } finally {
    await handle.close();
  }
}

function assertBridgePathsSeparated(
  root: string | null, stateDir: string, credentialsFile: string | null, configFile: string, label = "skillRoot",
): void {
  if (!root) return;
  if (isPathInside(root, stateDir) || isPathInside(stateDir, root)) throw new Error(label + " and stateDir must not overlap");
  if (credentialsFile && isPathInside(root, credentialsFile)) throw new Error("wecom.credentialsFile must not be inside " + label);
  if (isPathInside(root, configFile)) throw new Error("Bridge config file must not be inside " + label);
}

async function physicalPath(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(value);
    if (parent === value) return value;
    return path.join(await physicalPath(parent), path.basename(value));
  }
}

type LoadOptions = { createStateDir?: boolean; validatePaths?: boolean; retainedRoots?: true | readonly string[];
  retainedSkillRoot?: string | null };
export async function loadConfig(configPath: string, options: LoadOptions = {}): Promise<BridgeConfig> {
  return (await loadConfigDocument(configPath, options)).config;
}

/** Keep the validated source and projection from one read. The original
 * document is for local migration/rollback only, never a control response. */
export async function loadConfigDocument(configPath: string, options: LoadOptions = {}) {
  const absoluteConfigPath = path.resolve(configPath);
  const sourceText = await readOwnerOnlyFile(absoluteConfigPath, "Bridge config file", 1024 * 1024);
  const raw = JSON.parse(sourceText) as unknown;
  if (!raw || typeof raw !== "object" || !("schemaVersion" in raw) || raw.schemaVersion !== 10)
    throw new Error("AI Bridge 只接受 schemaVersion=10 的配置，请使用已核对的新版配置。");
  // Discard the retired path when projecting a pre-upgrade V10 file. It
  // never reaches a control request, executable resolution or a new save.
  if ("codex" in raw && raw.codex && typeof raw.codex === "object" && "binary" in raw.codex) Reflect.deleteProperty(raw.codex, "binary");
  const parsed = bridgeConfigSchema.parse(raw);
  const stateDir = resolveFromConfig(absoluteConfigPath, parsed.stateDir);
  const credentialsFile = parsed.wecom.credentialsFile === null
    ? null
    : resolveFromConfig(absoluteConfigPath, parsed.wecom.credentialsFile);
  const skillRoot = parsed.members.sharing.skillRoot === null ? null
    : resolveFromConfig(absoluteConfigPath, parsed.members.sharing.skillRoot);

  assertConcrete(stateDir, "stateDir");
  if (credentialsFile) assertConcrete(credentialsFile, "wecom.credentialsFile");
  if (skillRoot) assertConcrete(skillRoot, "members.sharing.skillRoot");
  assertBridgePathsSeparated(skillRoot, stateDir, credentialsFile, absoluteConfigPath);
  const roots = parsed.members.sharing.readOnlyRoots;
  if (options.validatePaths !== false && (roots.length || skillRoot)) {
    const physicalState = await physicalPath(stateDir);
    const credentials = credentialsFile ? await physicalPath(credentialsFile) : null;
    const file = await realpath(absoluteConfigPath);
    for (const root of roots) {
      assertBridgePathsSeparated(root, stateDir, credentialsFile, absoluteConfigPath, "共享只读目录");
      assertBridgePathsSeparated(root, physicalState, credentials, file, "共享只读目录");
    }
    await validateReadOnlyRoots(roots, options.retainedRoots);
    // A saved skill source is never followed at startup. Discovery must
    // verify the directory without following aliases before reading a skill.
    if (skillRoot) {
      const retained = options.retainedRoots === true || options.retainedSkillRoot === skillRoot;
      assertBridgePathsSeparated(retained ? skillRoot : await physicalPath(skillRoot), physicalState, credentials, file);
    }
  }
  if (options.createStateDir) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const info = await lstat(stateDir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("stateDir must be a regular directory, not a symlink");
    if ((info.mode & 0o077) !== 0) throw new Error("stateDir must only be accessible by its owner (chmod 700)");
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("stateDir must be owned by the current user");
  }
  const config: BridgeConfig = { ...parsed, stateDir, wecom: { ...parsed.wecom, credentialsFile },
    members: { ...parsed.members, sharing: { ...parsed.members.sharing, skillRoot } } };
  return { config, sourceText };
}

export async function readWeComCredentials(config: BridgeConfig): Promise<WeComCredentials> {
  if (config.wecom.credentialsFile) {
    const content = await readOwnerOnlyFile(config.wecom.credentialsFile, "WeCom credentials file", 16 * 1024);
    const raw = JSON.parse(content) as unknown;
    const credentials = weComCredentialsSchema.parse(raw);
    assertConcrete(credentials.botId, "credentials.botId");
    assertConcrete(credentials.botSecret, "credentials.botSecret");
    return credentials;
  }
  const botId = process.env[config.wecom.botIdEnv];
  const botSecret = process.env[config.wecom.botSecretEnv];
  if (!botId?.trim() || !botSecret?.trim()) {
    throw new Error(`Set wecom.credentialsFile or both ${config.wecom.botIdEnv} and ${config.wecom.botSecretEnv}`);
  }
  const credentials = { botId: botId.trim(), botSecret: botSecret.trim() };
  assertConcrete(credentials.botId, config.wecom.botIdEnv);
  assertConcrete(credentials.botSecret, config.wecom.botSecretEnv);
  return credentials;
}
