import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodexAppServerClient } from "../adapters/codex/client.js";
import type { AgentModel } from "../agents/types.js";
import type { BridgeConfig } from "../config/schema.js";
import { canonicalDigest } from "../config/canonical.js";
import { validateModelSelection, type ModelSelection } from "../domain/models.js";
import { verifySharedAccess } from "../runtime/member-agent.js";
import { processIdentity } from "../runtime/admin-operation.js";
import { readMaintenanceSnapshot, requestMaintenance } from "../runtime/maintenance.js";
import { readLock } from "../runtime/single-instance.js";
import { createLogger } from "../utils/logger.js";
import { verifyCliProtocol } from "./cli-contract.js";
import { cliDirectory, inspectCli, latestRelease, newerVersion, stageRelease, type CliBuild, type Release } from "./cli-release.js";
import { cliPlanDigest, readCliSelection, type CliSelection, type RuntimeOperation } from "./cli-selection.js";

async function currentService(config: BridgeConfig, digest: string) {
  const lock = await readLock(config.stateDir);
  if (!lock?.readyAt || !lock.processIdentity || lock.processIdentity !== await processIdentity(lock.pid)
    || lock.configDigest !== digest) throw new Error("CLI_STALE");
  return lock;
}

export function updatePreview(digest: string, bootId: string, active: CliSelection, latest: Release | null, reason: string | null) {
  const currentVersion = active.current.version;
  const newer = latest && newerVersion(latest.version, currentVersion);
  return { currentVersion, latestVersion: latest?.version ?? null, downloadBytes: newer ? latest.size : null, reason,
    updateDigest: newer ? cliPlanDigest("CLI_UPDATE", digest, bootId, active, latest) : null,
    previousVersion: active.previous?.version ?? null,
    rollbackDigest: active.previous ? cliPlanDigest("CLI_ROLLBACK", digest, bootId, active, active.previous) : null };
}

// Only an explicit "Check for updates" contacts GitHub. A failed check must
// not hide recovery to the previously installed package.
export async function checkCliUpdate(config: BridgeConfig, expectedRevision: number, digest: string) {
  if (config.revision !== expectedRevision || canonicalDigest(config) !== digest) throw new Error("配置已变化，请同步后重新检查 CLI 更新。");
  const lock = await currentService(config, digest).catch(() => { throw new Error("服务尚未就绪或配置已变更，请刷新后重试。"); });
  const active = await readCliSelection(config).catch(() => { throw new Error("无法读取当前 CLI，请核对安装。"); });
  try { return updatePreview(digest, lock.token, active, await latestRelease(), null); }
  catch (e) {
    return updatePreview(digest, lock.token, active, null, e instanceof Error && e.message === "CLI_NETWORK" ? "CLI_NETWORK" : "CLI_METADATA");
  }
}

export function checkModels(models: AgentModel[], members: ModelSelection | undefined) {
  if (!models.length || models.some(m => !m.id || !m.model || m.hidden || !m.supportedReasoningEfforts?.length)
    || new Set(models.map(m => m.id)).size !== models.length) throw new Error("CLI_CATALOG");
  if (members?.model) {
    try { validateModelSelection(models, members); }
    catch { throw new Error("CLI_MODEL"); }
  }
  return models.length;
}

// The same resolver, read-only thread checks and model selection as the chat
// path. No turn/start, credential refresh, WeCom send or config write.
export async function verifyCliCatalog(config: BridgeConfig, target: CliBuild, signal: AbortSignal) {
  const cwd = await mkdtemp(path.join(tmpdir(), "bridge-cli-check-"));
  const client = new CodexAppServerClient({ ...config, logging: { ...config.logging, wecomCliCapture: false } },
    createLogger("silent"), { providerOnly: true, cliProbe: target });
  const stop = () => { void client.stop().catch(() => undefined); };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, { once: true });
    await client.start();
    signal.throwIfAborted();
    const count = checkModels(await client.listModels(), config.members);
    signal.throwIfAborted();
    // Enabled assistants exercise the actual shared thread in the next stage.
    if (config.members.enabled) return count;
    const thread = await client.startThread({ cwd, mode: "analyze", networkAccess: false, model: null, reasoningEffort: null,
      allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, ephemeral: true });
    if (!thread || await client.releaseThread(thread) !== "unsubscribed") throw new Error("CLI_THREAD");
    return count;
  } catch (error) {
    if (error instanceof Error && /^CLI_[A-Z_]+$/u.test(error.message)) throw error;
    throw new Error("CLI_CATALOG");
  } finally {
    signal.removeEventListener("abort", stop);
    try { await client.stop(); } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}

// Compare by identity, not count. Only probe the old version if the candidate
// could not verify a selected item. A pre-existing outage need not block repair.
export async function verifyCliSharing(config: BridgeConfig, current: CliBuild, target: CliBuild,
  signal: AbortSignal, inspect = verifySharedAccess) {
  if (!config.members.enabled) return;
  const logger = createLogger("silent");
  try {
    signal.throwIfAborted();
    const candidate = await inspect(config, logger, { cli: target, signal });
    if (candidate.unavailable.length) {
      signal.throwIfAborted();
      const baseline = await inspect(config, logger, { cli: current, signal });
      if (candidate.unavailable.some(key => !baseline.unavailable.includes(key))
        || baseline.tools.some(key => !candidate.tools.includes(key))
        || baseline.skills.some(key => !candidate.skills.includes(key))) throw new Error("CLI_SHARING");
    }
    signal.throwIfAborted();
  } catch {
    signal.throwIfAborted();
    throw new Error("CLI_SHARING");
  }
}

// Called by the update worker under the administrative lock. Only retire a
// previously verified package after reading the newly committed pair back.
export async function retireCli(config: BridgeConfig, retired: CliBuild, inspect = inspectCli) {
  const active = await readCliSelection(config);
  if ([active.current, active.previous].some(item => item?.archiveDigest === retired.archiveDigest)) return;
  const directory = cliDirectory(config.stateDir, retired);
  await inspect(directory, retired, retired);
  await rm(directory, { recursive: true });
}

// Retry only a confirmed non-commit during background discovery. When clear, the service
// rechecks SQLite, worker identity, signed package and preview under the gate.
// Lost acknowledgements go straight to the selection read-back below.
export async function requestCliSwitch(stateDir: string, bootId: string, id: string, signal: AbortSignal) {
  const deadline = performance.now() + 60_000;
  for (;;) {
    signal.throwIfAborted();
    try { return await requestMaintenance(stateDir, bootId, id, "SWITCH_CLI"); }
    catch (error) {
      if (!(error instanceof Error && error.message === "CLI_WARMUP") || performance.now() >= deadline) throw error;
      await delay(1000, undefined, { signal });
    }
  }
}

export async function executeCliUpdate(config: BridgeConfig, op: RuntimeOperation, signal: AbortSignal,
  progress: (phase: string, target?: CliBuild) => Promise<void>) {
  const { kind, expectedDigest: digest, operationId: id } = op;
  const lock = await currentService(config, digest);
  const active = await readCliSelection(config);
  const next = kind === "CLI_UPDATE" ? await latestRelease(signal) : active.previous;
  if (!next || op.confirmedPreviewDigest !== cliPlanDigest(kind, digest, lock.token, active, next)
    || (kind === "CLI_UPDATE" && !newerVersion(next.version, active.current.version))) throw new Error("CLI_STALE");
  if (!(await readMaintenanceSnapshot(config.stateDir, { switchingCli: true })).idle) throw new Error("CLI_BUSY");
  const target = kind === "CLI_UPDATE" ? await stageRelease(config.stateDir, next, signal, progress) : active.previous!;
  await progress("CLI_PROTOCOL");
  await verifyCliProtocol(cliDirectory(config.stateDir, target), target, signal)
    .catch(() => { throw new Error("CLI_PROTOCOL"); });
  await progress("CLI_CATALOG");
  const probe = { ...config, logging: { ...config.logging, wecomCliCapture: false } };
  await verifyCliCatalog(probe, target, signal);
  if (probe.members.enabled) {
    await progress("CLI_SHARING");
    await verifyCliSharing(probe, active.current, target, signal);
  }
  await progress("CLI_RESUME");
  await CodexAppServerClient.verifyContinuation(probe, createLogger("silent"), active.current, target, signal)
    .catch(() => { throw new Error("CLI_RESUME"); });
  signal.throwIfAborted();
  await progress("CLI_SWITCHING", target);
  signal.throwIfAborted();
  let failure: unknown;
  try { await requestCliSwitch(config.stateDir, lock.token, id, signal); }
  catch (error) { failure = error; }
  if (canonicalDigest((await readCliSelection(config)).current) !== canonicalDigest(target)) {
    if (failure instanceof Error && (failure.message === "CLI_BUSY" || failure.message === "CLI_WARMUP")) throw failure;
    throw new Error("CLI_STALE");
  }
  if (active.previous && kind === "CLI_UPDATE") {
    await retireCli(config, active.previous).catch(() => {
      process.stderr.write("CLI 已切换，未能清理旧包，已保留待核对。\n");
    });
  }
}
