import path from "node:path";
import { z } from "zod";
import { canonicalDigest } from "../config/canonical.js";
import type { BridgeConfig } from "../config/schema.js";
import { processIdentity } from "../runtime/admin-operation.js";
import { cliBuildSchema, cliDirectory, inspectCli, newerVersion, type CliBuild, type Release } from "./cli-release.js";
import { readPrivateJson, writePrivateJson } from "./files.js";
import { runtimeDigestSchema } from "./types.js";

// The running CLI and its rollback are independent of the Bridge build, a
// machine's install path, and the operation log. Only signed packages run.
export const cliSelectionSchema = z.strictObject({ current: cliBuildSchema, previous: cliBuildSchema.nullable() });
export type CliSelection = z.infer<typeof cliSelectionSchema>;
export const selectionFile = (config: BridgeConfig) => path.join(config.stateDir, "codex-runtimes/updates/active.json");
export const readCliSelection = (config: BridgeConfig) => readPrivateJson(selectionFile(config), cliSelectionSchema);
export async function taskCliVersion(config: BridgeConfig) {
  const selection = await readCliSelection(config).catch(() => null);
  return selection ? "codex-cli " + selection.current.version : null;
}

export async function cliExecution(config: BridgeConfig, probe?: CliBuild) {
  const chosen = probe ?? (await readCliSelection(config).catch(() => {
    throw new Error("没有可核对的 CLI 选择，请检查安装。");
  })).current;
  const root = cliDirectory(config.stateDir, chosen);
  await inspectCli(root, chosen, chosen).catch(() => {
    throw new Error("CLI 包缺失、签名无效或内容已变化，请检查安装。");
  });
  return { executable: path.join(root, "bin/codex"), pathEntries: [path.join(root, "bin"), path.join(root, "codex-path")] };
}

// Only a pending change needs to reference the live service and preview.
// Nothing here decides whether an existing session can resume.
export const operationFile = (config: BridgeConfig) => path.join(config.stateDir, "codex-runtimes/updates/operation.json");
export const operationSchema = z.strictObject({
  operationId: z.uuid(), kind: z.enum(["CLI_UPDATE", "CLI_ROLLBACK"]),
  state: z.enum(["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"]), phase: z.string().max(64), reason: z.string().max(80).nullable(),
  expectedDigest: runtimeDigestSchema, confirmedPreviewDigest: runtimeDigestSchema,
  workerPid: z.int().positive(), workerIdentity: z.string().min(1).max(128),
  target: cliBuildSchema.nullable(),
});
export type RuntimeOperation = z.infer<typeof operationSchema>;
export type CliAction = RuntimeOperation["kind"];
export function cliPlanDigest(kind: CliAction, configDigest: string, bootId: string, active: CliSelection, next: Release) {
  const { version, archiveDigest, size } = next;
  return canonicalDigest({ kind, configDigest, bootId, active, target: { version, archiveDigest, size } });
}

// Only the active service, inside its idle gate, publishes a choice. A crash
// before the atomic rename leaves the old selection and all conversations intact.
export async function commitCliSelection(config: BridgeConfig, bootId: string, id: string, inspect = inspectCli) {
  const operation = await readPrivateJson(operationFile(config), operationSchema);
  const { kind, target, workerPid, workerIdentity } = operation;
  const active = await readCliSelection(config);
  if (!target || operation.operationId !== id || operation.state !== "RUNNING" || operation.phase !== "CLI_SWITCHING"
    || workerIdentity !== await processIdentity(workerPid)
    || operation.confirmedPreviewDigest !== cliPlanDigest(kind, canonicalDigest(config), bootId, active, target)
    || (kind === "CLI_UPDATE" ? !newerVersion(target.version, active.current.version)
      : canonicalDigest(active.previous) !== canonicalDigest(target))) throw new Error("CLI_STALE");
  // The worker finished its probe outside the idle gate. Publish only those same signed bytes.
  await inspect(cliDirectory(config.stateDir, target), target, target);
  await writePrivateJson(selectionFile(config), { current: target, previous: active.current });
}
