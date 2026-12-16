import { realpath } from "node:fs/promises";
import path from "node:path";
import { canonicalDirectory } from "../../../src/security/paths.js";
import { runSafeGit } from "../worktree/git.js";
import type { BridgeConfig } from "../config.js";
import type { ProjectRecord } from "../../../src/domain/types.js";

async function validateWritableRepository(alias: string, root: string): Promise<void> {
  try {
    const topLevel = await realpath(await runSafeGit(root, ["rev-parse", "--show-toplevel"], {
      timeout: 15_000, maxBuffer: 1024 * 1024,
    }));
    if (topLevel !== root) throw new Error("configured path is not the repository root");
    await runSafeGit(root, ["rev-parse", "--verify", "HEAD"], {
      timeout: 15_000, maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`Writable project '${alias}' must be a Git repository root with an initial commit: ${detail}`);
  }
}

export class ProjectRegistry {
  private constructor(private readonly projects: Map<string, ProjectRecord>, readonly defaultAlias: string) {}

  static async create(config: BridgeConfig): Promise<ProjectRegistry> {
    const entries = await Promise.all(Object.entries(config.projects).map(async ([alias, item]) => {
      const root = item.enabled ? await canonicalDirectory(item.root) : path.resolve(item.root);
      if (item.enabled && item.allowWrite) await validateWritableRepository(alias, root);
      const record: ProjectRecord = {
        alias,
        displayName: item.displayName,
        root,
        enabled: item.enabled,
        allowWrite: item.allowWrite,
        requireWorktreeForWrite: item.requireWorktreeForWrite,
        networkAccess: item.networkAccess,
        skills: item.extensions.skills.map((skill) => ({ ...skill })),
        mcpServers: Object.fromEntries(Object.entries(item.extensions.mcpServers).map(([name, policy]) => [
          name,
          {
            ...policy,
            tools: Object.fromEntries(Object.entries(policy.toolOverrides).map(([tool, toolPolicy]) => [tool, { ...toolPolicy }])),
          },
        ])),
        plugins: Object.fromEntries(Object.entries(item.extensions.plugins).map(([name, policy]) => {
          const local = config.localExtensions.plugins[name];
          return [name, {
            enabled: policy.enabled,
            sourceType: local?.sourceType ?? null,
            version: local?.version ?? null,
            sourcePathDigest: local?.sourcePathDigest ?? null,
            packageDigest: local?.packageDigest ?? null,
            runtimeDigest: local?.runtimeDigest ?? null,
          }];
        })),
      };
      return [alias, record] as const;
    }));
    return new ProjectRegistry(new Map(entries), config.defaultProject);
  }

  get(alias: string): ProjectRecord {
    const project = this.projects.get(alias);
    if (!project) throw new Error(`Project '${alias}' is not configured`);
    if (!project.enabled) throw new Error(`Project '${alias}' is disabled`);
    return project;
  }

  has(alias: string): boolean {
    return this.projects.get(alias)?.enabled === true;
  }

  list(): ProjectRecord[] {
    return this.listAll().filter((project) => project.enabled);
  }

  getConfigured(alias: string): ProjectRecord | undefined {
    return this.projects.get(alias);
  }

  hasConfigured(alias: string): boolean {
    return this.projects.has(alias);
  }

  listAll(): ProjectRecord[] {
    return [...this.projects.values()].sort((a, b) => a.alias.localeCompare(b.alias));
  }
}
