import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { taskTool, ToolInputError } from "../../agents/task-tools.js";
import type { AgentSkill } from "../../agents/types.js";
import { canonicalDigest } from "../../config/canonical.js";
import { validSharingPart } from "../../config/schema.js";
import type { TrustedPluginFingerprint } from "../../config/plugin-trust.js";
import type { SkillMetadata } from "../../generated/codex/v2/SkillMetadata.js";
import { isPathInside } from "../../security/paths.js";
import { installedPluginRoot } from "./installed-plugin.js";

export class SkillSourceError extends Error {}

export interface SharedSkill extends AgentSkill {
  key: string;
  pin: string;
  origin: string;
  policyDigest: string;
  bodyDigest: string;
  references?: Record<string, string> | "shared-directory";
  root?: string;
  requires: string[];
}

const documentLimit = 64 * 1024;

async function readDocument(file: string, root: string, limit: number): Promise<string | null> {
  if (!isPathInside(root, file) || await realpath(file).catch(() => null) !== file) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const initial = await handle.stat();
    const entry = await lstat(file);
    if (!initial.isFile() || !entry.isFile() || initial.nlink !== 1 || initial.dev !== entry.dev || initial.ino !== entry.ino
      || initial.size > limit || await realpath(file).catch(() => null) !== file) return null;
    const buffer = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    const final = await handle.stat();
    if (initial.size !== final.size || initial.mtimeMs !== final.mtimeMs || initial.ctimeMs !== final.ctimeMs) return null;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}


async function sourcePolicy(file: string) {
  const policyFile = path.join(path.dirname(file), "agents", "openai.yaml");
  const found = await lstat(policyFile).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!found) return "";
  const contents = await readDocument(policyFile, path.dirname(file), documentLimit);
  if (contents === null) throw new SkillSourceError("无法核对技能调用设置");
  return contents;
}

async function verifiedBody(file: string, origin: string) {
  const body = await readDocument(file, path.dirname(file), documentLimit);
  if (!body || (origin !== file && await readDocument(origin, path.dirname(origin), documentLimit) !== body))
    throw new SkillSourceError("技能内容缺失、过大或与来源不符");
  const policy = await sourcePolicy(file);
  if (origin !== file && policy !== await sourcePolicy(origin)) throw new SkillSourceError("技能设置与来源不符");
  return { body, policy };
}

async function documentNames(folder: string) {
  const info = await lstat(folder).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!info) return [];
  if (!info.isDirectory() || await realpath(folder) !== folder)
    throw new SkillSourceError("技能参考目录不是本地实体目录");
  return (await readdir(folder)).sort();
}

// Enumerate local documents. SKILL.md can select a known name, never supply
// a filesystem path. The reader also verifies pins outside shared trees.
async function referenceNames(root: string, body: string) {
  const markdown = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.md$/u;
  const docs = (await documentNames(path.join(root, "references"))).filter(n => markdown.test(n)).map(n => "references/" + n);
  async function includeNamed(folder: string, pattern: RegExp) {
    if (!body.includes("`" + folder + "/")) return;
    for (const name of await documentNames(path.join(root, folder))) {
      const relative = folder + "/" + name;
      if (pattern.test(name) && body.includes("`" + relative + "`")) docs.push(relative);
    }
  }
  if (body.includes("`knowledge/")) {
    for (const topic of await documentNames(path.join(root, "knowledge"))) {
      if (/^[\p{L}\p{N}_-]+$/u.test(topic)) await includeNamed("knowledge/" + topic, markdown);
    }
  }
  await includeNamed("rules", /^[\p{L}\p{N}_-]+\.yaml$/u);
  return docs;
}

async function referencePins(file: string, origin: string, body: string) {
  const root = path.dirname(file);
  const docs = await referenceNames(root, body);
  const pins: Record<string, string> = {};
  for (const relative of docs) {
    const text = await readDocument(path.join(root, relative), root, documentLimit);
    if (!text || file !== origin && text !== await readDocument(path.join(path.dirname(origin), relative), path.dirname(origin), documentLimit))
      throw new SkillSourceError("无法核对技能参考文档");
    pins[relative] = canonicalDigest(text);
  }
  return Object.keys(pins).length ? pins : undefined;
}

export function skillKey(s: SkillMetadata) {
  return (s.pluginId ?? s.scope) + "/" + s.name;
}

const collectionPath = path.sep + path.join(".agents", "skills") + path.sep;

// Without a Git checkout Codex looks for .agents/skills under the given
// working directory. Use that base only for discovery, never for grants.
export function projectSkillSource(source: string) {
  const marker = (source + path.sep).lastIndexOf(collectionPath);
  if (marker >= 0) return { cwd: source.slice(0, marker) || path.parse(source).root, directory: source };
  const cwd = path.basename(source) === ".agents" ? path.dirname(source) : source;
  return { cwd, directory: path.join(cwd, ".agents", "skills") };
}

// Codex discovers skills recursively. Only accept its exact SKILL.md entry
// below a known root. verifiedBody also checks the real path and link count.
function localEntry(root: string, file: string) {
  if (!isPathInside(root, file) || path.resolve(file) !== file) return false;
  const marker = root.lastIndexOf(collectionPath);
  const collection = marker < 0 ? root : root.slice(0, marker + collectionPath.length);
  const parts = path.relative(collection, file).split(path.sep);
  if (parts.pop() !== "SKILL.md" || !parts.length) return false;
  return parts.every(part => /^[^\s./\\\p{Cc}][^/\\\p{Cc}]*$/u.test(part));
}

export async function sharedSkill(skill: SkillMetadata, project: string | null, plugin?: TrustedPluginFingerprint,
  readOnlyRoots: readonly string[] = []): Promise<SharedSkill> {
  const { name, pluginId, description } = skill;
  const short = name.split(":").at(-1)!;
  if (!skill.enabled) throw new SkillSourceError("技能已停用，请在 Codex 中启用后刷新");
  if (name.length > 128 || name.trim() !== name || !validSharingPart(name)
    || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. ()（）-]*(?::[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. ()（）-]*)?$/u.test(name))
    throw new SkillSourceError("技能标识无效，请检查 SKILL.md 的 name");
  const folder = path.basename(path.dirname(skill.path));
  if (!pluginId && (name === "data-repair" || folder === "data-repair")) throw new SkillSourceError("数据变更流程不在共享范围");
  const home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  const common = path.join(short, "SKILL.md");
  const repo = project && skill.scope === "repo" && !pluginId ? projectSkillSource(project).directory : undefined;
  let origin = skill.path;
  if (pluginId) {
    if (!plugin || plugin.id !== pluginId) throw new SkillSourceError("本地插件无法核对");
    origin = path.join(plugin.sourceRoot, "skills", common);
    const installed = path.join(installedPluginRoot(pluginId, plugin.version), "skills", common);
    if (skill.path !== origin && skill.path !== installed) throw new SkillSourceError("技能来源不匹配");
  } else {
    // Codex names come from front matter, not necessarily the folder name.
    // Both the physical entry and its name remain part of the reviewed pin.
    const local = skill.scope === "user" && [home, path.join(homedir(), ".agents")]
      .some(root => localEntry(path.join(root, "skills"), skill.path));
    if (!(repo ? localEntry(repo, skill.path) : local))
      throw new SkillSourceError("不在已选技能来源中，请选择项目或对应的 .agents/skills 目录");
  }
  const { body, policy } = await verifiedBody(skill.path, origin);
  // A separately shared tree already grants access to its live documents.
  // Other references remain a closed set of names, even after a content update.
  const references = !pluginId && readOnlyRoots.some(root => isPathInside(root, path.dirname(skill.path)))
    ? "shared-directory" : await referencePins(skill.path, origin, body);
  const explicitOnly = /allow_implicit_invocation/iu.test(policy) && !/^\s*allow_implicit_invocation:\s*true\s*$/imu.test(policy)
    || /^disable-model-invocation:\s*true\s*$/imu.test(body);
  const dependencies = (skill.dependencies?.tools ?? []).map(({ description: _, ...dep }) => dep);
  const requires = [...new Set(dependencies.map(item => item.value))].sort();
  if (requires.some(x => !/^[a-zA-Z0-9_-]+$/u.test(x))) throw new SkillSourceError("技能包含未核实的工具依赖");
  const key = skillKey(skill);
  // The cache version and wording can change. The origin, invocation mode,
  // dependency contracts and the readable files are the durable grant.
  const pin = canonicalDigest({ key, origin: plugin?.packageOrigin ?? origin, explicitOnly, dependencies: dependencies.map(canonicalDigest).sort(),
    references: references === "shared-directory" ? references : Object.keys(references ?? {}).sort() });
  return { key, pin, origin, name, description, pluginId, enabled: true, explicitOnly, requires,
    path: skill.path, ...(repo ? { root: repo } : {}), ...(references ? { references } : {}),
    policyDigest: canonicalDigest(policy), bodyDigest: canonicalDigest(body) };
}

export async function readSharedSkill(skill: SharedSkill): Promise<string> {
  const { body, policy } = await verifiedBody(skill.path, skill.origin);
  if (canonicalDigest(body) !== skill.bodyDigest || canonicalDigest(policy) !== skill.policyDigest
    || skill.references !== "shared-directory"
      && canonicalDigest(await referencePins(skill.path, skill.origin, body) ?? {}) !== canonicalDigest(skill.references ?? {}))
    throw new ToolInputError("技能已更新，需重新核对共享范围。");
  return body;
}

// No shell is needed. Resolve only a registered Skill and its exact references.
export function skillReader(skills: readonly SharedSkill[]) {
  return taskTool("read_skill", "按名称读取已共享 Skill 原文，本机路径受限时也可使用。读取随附文档时用 reference 传技能内相对路径。", z.strictObject({
    name: z.enum(skills.map(s => s.name)),
    reference: z.string().optional(),
  }), async ({ name, reference }) => {
    const matches = skills.filter(s => s.enabled && s.name === name);
    if (matches.length !== 1) throw new ToolInputError("该技能未共享或存在重名。");
    const skill = matches[0]!;
    if (reference === undefined) return readSharedSkill(skill);
    const root = path.dirname(skill.path);
    const refs = skill.references;
    const allowed = refs === "shared-directory"
      ? (await referenceNames(root, await readSharedSkill(skill))).includes(reference)
      : refs && Object.hasOwn(refs, reference);
    if (!allowed) throw new ToolInputError("该文档不在此技能的共享范围。");
    const text = await readDocument(path.join(root, reference), root, documentLimit);
    if (text === null || refs !== "shared-directory" && canonicalDigest(text) !== refs?.[reference])
      throw new ToolInputError("技能参考文档已变化，需重新核对。");
    return text;
  });
}
