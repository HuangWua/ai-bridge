import { canonicalDigest } from "../config/canonical.js";
import type { BridgeConfig } from "../config/schema.js";

// A logical conversation keeps its member alias. Only the physical context,
// attachment selections and deliveries are partitioned by granted access.
export function assistantScope(config: BridgeConfig): string {
  const { skillRoot, ...access } = config.members.sharing;
  return "assistant-native-" + canonicalDigest({ ...access,
    skillRoot: Object.keys(access.skills).length ? skillRoot : null,
    environment: config.codex.environmentPassthrough,
  }).slice(0, 24);
}

export function sharingSummary(config: BridgeConfig) {
  const { skills, tools, readOnlyRoots, readAttachments, createFiles, publicSearch } = config.members.sharing;
  return { skills: Object.keys(skills).length, tools: Object.keys(tools).length, readOnlyRoots: readOnlyRoots.length, readAttachments, createFiles, publicSearch };
}
