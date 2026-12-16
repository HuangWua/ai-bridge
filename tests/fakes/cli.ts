import type { BridgeConfig } from "../../src/config/schema.js";
import { selectionFile } from "../../src/codex-runtime/cli-selection.js";
import { writePrivateJson } from "../../src/codex-runtime/files.js";

// Metadata only. There is deliberately no executable or personal profile.
export const syntheticCli = {
  version: "0.99.9", archiveDigest: "1".repeat(64), size: 123,
  packageDigest: "3".repeat(64),
};
export const seedCli = (config: BridgeConfig) =>
  writePrivateJson(selectionFile(config), { current: syntheticCli, previous: null });
