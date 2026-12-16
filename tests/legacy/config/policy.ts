import type { BridgeConfig } from "../config.js";
import type { ProjectRecord, SessionRecord, TaskMode } from "../../../src/domain/types.js";
import { canonicalDigest } from "../../../src/config/canonical.js";
import { effectiveModelSelection } from "../domain/models.js";

export function taskPolicyDigest(
  config: BridgeConfig,
  project: ProjectRecord,
  session: SessionRecord,
  mode: TaskMode,
  selection = effectiveModelSelection(config, session),
): string {
  const digest = canonicalDigest({
    auditVersion: 3,
    global: {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      subagentsEnabled: config.codex.subagentsEnabled,
    },
    project: {
      alias: project.alias,
      root: project.root,
      allowWrite: project.allowWrite,
      requireWorktreeForWrite: project.requireWorktreeForWrite,
      networkAccess: config.codex.networkAccess && project.networkAccess,
      skills: project.skills
        .filter((skill) => skill.enabled)
        .sort((left, right) => `${left.pluginId ?? ""}\u0000${left.name}`.localeCompare(`${right.pluginId ?? ""}\u0000${right.name}`)),
      mcpServers: Object.fromEntries(Object.entries(project.mcpServers).filter(([, policy]) => policy.enabled)),
      plugins: Object.fromEntries(Object.entries(project.plugins).filter(([, policy]) => policy.enabled)),
    },
    session: { selectedSkill: session.selectedSkill, selectedSkillPluginId: session.selectedSkillPluginId },
    task: { mode },
  });
  return `runtime-v3:${digest}`;
}

/**
 * Fingerprints the extension overlay that must be re-applied when a persisted
 * thread is resumed. A changed digest is diagnostic state, never permission to
 * discard the user's Codex conversation.
 */
export function extensionRuntimeDigest(
  project: ProjectRecord,
  session: SessionRecord,
): string {
  const digest = canonicalDigest({
    compatibilityVersion: 1,
    project: {
      alias: project.alias,
      root: project.root,
      skills: project.skills
        .filter((skill) => skill.enabled)
        .sort((left, right) => `${left.pluginId ?? ""}\u0000${left.name}`.localeCompare(`${right.pluginId ?? ""}\u0000${right.name}`)),
      mcpServers: Object.fromEntries(Object.entries(project.mcpServers).filter(([, policy]) => policy.enabled)),
      plugins: Object.fromEntries(Object.entries(project.plugins).filter(([, policy]) => policy.enabled)),
    },
    session: {
      selectedSkill: session.selectedSkill,
      selectedSkillPluginId: session.selectedSkillPluginId,
    },
  });
  return `extension-v1:${digest}`;
}
