import { assertInstallSettled } from "../runtime/install-fence.js";
import { AdminOperationCoordinator, type AdminOperationContext } from "../runtime/admin-operation.js";
import { ConfigWarmupError, readMaintenanceSnapshot, requestMaintenance } from "../runtime/maintenance.js";
import { setTimeout as delay } from "node:timers/promises";
import { readLock } from "../runtime/single-instance.js";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { loadConfig, loadConfigDocument } from "./load.js";
import { bridgeConfigSchema, type BridgeConfig } from "./schema.js";
import { canonicalDigest, prettyCanonicalJson } from "./canonical.js";
import { diffConfigs, type ConfigChange } from "./diff.js";
import {
  type CapabilityInventorySnapshot,
  validateCapabilitySelections,
} from "./inventory.js";
import { BridgeDatabase } from "../storage/database.js";
import { safeError } from "../security/redaction.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const CONFIG_ACTOR = "local-control-app";

export interface ConfigServiceLifecycle {
  isRunning(): Promise<boolean>;
  restart(context?: AdminOperationContext): Promise<void>;
  healthCheck(expectedConfigDigest?: string): Promise<void>;
}

export interface ConfigManagerOptions {
  runtimePreflight?: (candidate: BridgeConfig) => Promise<void>;
  inventory?: (config: BridgeConfig) => Promise<CapabilityInventorySnapshot>;
  lifecycle?: ConfigServiceLifecycle;
  maintenance?: (operationId: string, action: "PAUSE" | "RESUME") => Promise<void>;
}

export interface ConfigPreview {
  currentRevision: number;
  nextRevision: number;
  currentDigest: string;
  candidateDigest: string;
  candidate: BridgeConfig;
  changes: ConfigChange[];
  changeDigest: string;
  configurationWarnings: string[];
  inventoryWarnings: string[];
}

export interface ConfigApplyResult extends ConfigPreview {
  applied: boolean;
  serviceRestarted: boolean;
  backupFile: string | null;
}

export interface ConfigHistoryEntry {
  revision: number;
  updatedAt: string | null;
  digest: string;
  createdAt: string;
  fileName: string;
}

const inactiveLifecycle: ConfigServiceLifecycle = {
  async isRunning() { return false; },
  async restart() {},
  async healthCheck() {},
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readOwnerOnlyText(filePath: string, label: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${label} 不能是符号链接`);
    throw error;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${label} 必须是普通文件`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${label} 超过 1 MiB 上限`);
    if ((info.mode & 0o077) !== 0) throw new Error(`${label} 必须为 0600`);
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${label} 必须属于当前用户`);
    return handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureOwnerOnlyDirectory(directory: string, label: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} 必须是普通目录，不能是符号链接`);
  if ((info.mode & 0o077) !== 0) throw new Error(`${label} 必须为 0700`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${label} 必须属于当前用户`);
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  const directory = path.dirname(filePath);
  const temporary = path.join(directory, `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, filePath);
    await syncDirectory(directory);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

// Removals must work even when an entire provider is offline.
function needsInventory(current: BridgeConfig, candidate: BridgeConfig): boolean {
  const old = current.members.sharing;
  const next = candidate.members.sharing;
  return (["tools", "skills"] as const).some(kind => Object.entries(next[kind]).some(([key, pin]) =>
    old[kind][key] !== pin || (kind === "skills" && old.skillRoot !== next.skillRoot)
    || (!current.members.enabled && candidate.members.enabled)
    || canonicalDigest(current.codex.environmentPassthrough) !== canonicalDigest(candidate.codex.environmentPassthrough)));
}

export class ConfigManager {
  private readonly lifecycle: ConfigServiceLifecycle;

  constructor(readonly configPath: string, private readonly options: ConfigManagerOptions = {}) {
    this.configPath = path.resolve(configPath);
    this.lifecycle = options.lifecycle ?? inactiveLifecycle;
  }

  async snapshot() {
    const { config } = await loadConfigDocument(this.configPath, { validatePaths: false });
    return { config, digest: canonicalDigest(config) };
  }

  async preview(draft: unknown, expectedRevision: number, expectedDigest: string, reviewedToolPins?: readonly string[]): Promise<ConfigPreview> {
    const current = await loadConfig(this.configPath, { validatePaths: false });
    this.assertExpected(current, expectedRevision, expectedDigest);
    return this.prepare(current, draft, expectedRevision, reviewedToolPins);
  }

  async inventoryConfig(draft: unknown, expectedRevision: number, expectedDigest: string): Promise<BridgeConfig> {
    const current = await loadConfig(this.configPath, { validatePaths: false });
    this.assertExpected(current, expectedRevision, expectedDigest);
    const candidate = await this.normalizeDraft(current, draft, expectedRevision, false);
    return candidate;
  }

  async apply(
    draft: unknown,
    expectedRevision: number,
    expectedDigest: string,
    confirmedChangeDigest?: string,
    reviewedToolPins?: readonly string[],
  ): Promise<ConfigApplyResult> {
    const initial = await loadConfig(this.configPath, { validatePaths: false });
    this.assertExpected(initial, expectedRevision, expectedDigest);
    await this.ensureStateDirectory(initial.stateDir);
    return new AdminOperationCoordinator(initial.stateDir).run(async (context) => {
      const { config: current, sourceText } = await loadConfigDocument(this.configPath, { validatePaths: false });
      this.assertExpected(current, expectedRevision, expectedDigest);
      await assertInstallSettled(current.stateDir);
      await this.assertIdle(current.stateDir);
      const preview = await this.prepare(current, draft, expectedRevision, reviewedToolPins);
      if (confirmedChangeDigest !== undefined && preview.changeDigest !== confirmedChangeDigest) {
        throw new Error("待应用的变更与已确认预览不一致，请重新预览");
      }
      if (preview.changes.length === 0) {
        return { ...preview, applied: false, serviceRestarted: false, backupFile: null };
      }

      // Protect the running service if the selected package is no longer usable.
      try { await this.options.runtimePreflight?.(preview.candidate); }
      catch (error) { throw new Error(`配置预检未通过，原配置未改动：${safeError(error)}`, { cause: error }); }

      const originalText = await readOwnerOnlyText(this.configPath, "配置文件");
      if (originalText !== sourceText) throw new Error("配置源文件已改变，请刷新后重新确认");
      let backupFile: string | undefined;
      const serviceWasRunning = await this.lifecycle.isRunning();
      const operationId = randomUUID();
      const boot = await readLock(current.stateDir);
      const maintenance = async (action: "PAUSE" | "RESUME") => {
        if (this.options.maintenance) return this.options.maintenance(operationId, action);
        if (!boot) throw new Error("Bridge boot 未确认，配置应用被阻断");
        // Older services reject unknown actions. Keep their stricter PAUSE.
        if (action !== "PAUSE" || boot.supportsConfigPause !== true) {
          return requestMaintenance(current.stateDir, boot.token, operationId, action);
        }
        const deadline = performance.now() + 60_000;
        for (;;) {
          try { return await requestMaintenance(current.stateDir, boot.token, operationId, "PAUSE_CONFIG"); }
          catch (error) {
            if (!(error instanceof ConfigWarmupError) || performance.now() >= deadline) throw error;
            await delay(1_000);
            if (performance.now() >= deadline) throw error;
            if ((await readLock(current.stateDir))?.token !== boot.token) throw new Error("服务已重新启动，请同步后再应用配置");
            await this.assertIdle(current.stateDir);
          }
        }
      };
      if (serviceWasRunning) await maintenance("PAUSE");
      let configWritten = false;
      let stage = "暂停后复核空闲状态";
      try {
        if (serviceWasRunning) await this.assertIdle(current.stateDir);
        stage = "记录应用审计";
        this.recordAudit(current.stateDir, "config.apply.started", {
          fromRevision: current.revision,
          toRevision: preview.candidate.revision,
          fromDigest: preview.currentDigest,
          toDigest: preview.candidateDigest,
          changes: preview.changes,
        });

        stage = "写入候选配置";
        if (await readOwnerOnlyText(this.configPath, "配置文件") !== originalText) throw new Error("配置源文件已改变，请刷新后重新确认");
        backupFile = await this.writeBackup(current, originalText);
        await atomicWrite(this.configPath, prettyCanonicalJson(preview.candidate));
        configWritten = true;
        if (serviceWasRunning) {
          stage = "重启服务";
          await this.lifecycle.restart(context);
          stage = "检查服务就绪";
          await this.lifecycle.healthCheck(preview.candidateDigest);
        }
        stage = "记录完成审计";
        this.recordAudit(current.stateDir, "config.applied", {
          fromRevision: current.revision,
          toRevision: preview.candidate.revision,
          digest: preview.candidateDigest,
          serviceRestarted: serviceWasRunning,
        });
      } catch (error) {
        let restoredService = !serviceWasRunning;
        if (configWritten) {
          await atomicWrite(this.configPath, originalText);
          let recoveryFailure: { recoveryStage: string; recoveryReason: string } | undefined;
          if (serviceWasRunning) {
            let recoveryStage = "重启服务";
            try {
              await this.lifecycle.restart(context);
              recoveryStage = "检查服务就绪";
              await this.lifecycle.healthCheck(preview.currentDigest);
              restoredService = true;
            } catch (recoveryError) {
              recoveryFailure = { recoveryStage, recoveryReason: safeError(recoveryError) };
            }
          }
          this.recordAudit(current.stateDir, "config.rolled_back_after_failure", {
            restoredRevision: current.revision,
            failedRevision: preview.candidate.revision,
            stage,
            restoredService,
            reason: safeError(error),
            ...recoveryFailure,
          });
        }
        if (serviceWasRunning && (await readLock(current.stateDir))?.token === boot?.token) await maintenance("RESUME");
        if (backupFile && (!configWritten || restoredService)) await unlink(backupFile).catch(() => undefined);
        const recovery = configWritten ? `已恢复上一修订${restoredService ? "" : "，服务恢复未确认，请查看诊断中心"}` : "原配置未改动";
        throw new Error(`配置应用失败（${stage}），${recovery}：${safeError(error)}`, { cause: error });
      }

      if (serviceWasRunning && (await readLock(current.stateDir))?.token === boot?.token) await maintenance("RESUME");
      await this.pruneBackups(current.stateDir, backupFile);
      return {
        ...preview,
        applied: true,
        serviceRestarted: serviceWasRunning,
        backupFile: path.basename(backupFile),
      };
    });
  }

  async history(): Promise<ConfigHistoryEntry[]> {
    const current = await loadConfig(this.configPath, { validatePaths: false });
    const directory = this.backupDirectory(current.stateDir);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
        || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
        throw new Error("配置备份目录必须是当前用户所有的 0700 普通目录");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const entries: ConfigHistoryEntry[] = [];
    for (const fileName of names.filter((name) => /^config-r\d+-\d+-[a-f0-9]{12}\.json$/u.test(name))) {
      const filePath = path.join(directory, fileName);
      try {
        const parsed = bridgeConfigSchema.parse(JSON.parse(await readOwnerOnlyText(filePath, "配置备份")) as unknown);
        const info = await stat(filePath);
        entries.push({
          revision: parsed.revision,
          updatedAt: parsed.updatedAt,
          digest: canonicalDigest(parsed),
          createdAt: info.mtime.toISOString(),
          fileName,
        });
      } catch {
        // Ignore malformed backup entries; they remain on disk for manual inspection.
      }
    }
    return entries.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async rollback(targetRevision: number, expectedRevision: number, expectedDigest: string): Promise<ConfigApplyResult> {
    const current = await loadConfig(this.configPath, { validatePaths: false });
    this.assertExpected(current, expectedRevision, expectedDigest);
    const entry = (await this.history()).find((candidate) => candidate.revision === targetRevision);
    if (!entry) throw new Error(`找不到修订 ${targetRevision} 的配置备份`);
    const raw = JSON.parse(await readOwnerOnlyText(path.join(this.backupDirectory(current.stateDir), entry.fileName), "配置备份")) as unknown;
    const target = bridgeConfigSchema.parse(raw);
    const draft: BridgeConfig = {
      ...target,
      installationId: current.installationId,
      stateDir: current.stateDir,
      revision: current.revision,
      updatedAt: current.updatedAt,
    };
    return this.apply(draft, expectedRevision, expectedDigest);
  }

  private async prepare(current: BridgeConfig, draft: unknown, expectedRevision: number,
    reviewedToolPins?: readonly string[]): Promise<ConfigPreview> {
    const candidate = await this.normalizeDraft(current, draft, expectedRevision, true);
    const changes = diffConfigs(current, candidate);
    const configurationWarnings: string[] = [];
    let inventoryWarnings: string[] = [];
    if (needsInventory(current, candidate)) {
      if (!this.options.inventory) throw new Error("启用 Skill 或 MCP 前必须先完成 Codex 能力清单验证");
      const inventory = await this.options.inventory(candidate);
      const { errors, warnings } = validateCapabilitySelections(candidate, inventory, current, reviewedToolPins);
      inventoryWarnings = [...inventory.warnings, ...warnings];
      if (errors.length > 0) throw new Error(errors.join("；"));
    }
    const changeDigest = canonicalDigest({ changes, sharing: candidate.members.sharing });
    if (changes.length === 0) {
      return {
        currentRevision: current.revision,
        nextRevision: current.revision,
        currentDigest: canonicalDigest(current),
        candidateDigest: canonicalDigest(current),
        candidate: current,
        changes,
        changeDigest,
        configurationWarnings,
        inventoryWarnings,
      };
    }
    return {
      currentRevision: current.revision,
      nextRevision: candidate.revision,
      currentDigest: canonicalDigest(current),
      candidateDigest: canonicalDigest(candidate),
      candidate,
      changes,
      changeDigest,
      configurationWarnings,
      inventoryWarnings,
    };
  }

  private async normalizeDraft(
    current: BridgeConfig,
    draft: unknown,
    expectedRevision: number,
    advanceRevision: boolean,
  ): Promise<BridgeConfig> {
    if (!draft || typeof draft !== "object" || Array.isArray(draft) || (draft as Record<string, unknown>).schemaVersion !== 10) {
      throw new Error("控制台只接受 schemaVersion=10 的完整配置草稿");
    }
    const parsedDraft = bridgeConfigSchema.parse(draft);
    if (parsedDraft.revision !== expectedRevision) throw new Error("配置草稿的修订号与预期修订不一致");
    const provisional: BridgeConfig = {
      ...parsedDraft,
      revision: advanceRevision ? current.revision + 1 : current.revision,
      updatedAt: advanceRevision ? new Date().toISOString() : current.updatedAt,
    };
    const candidate = await this.validateCandidateDocument(provisional, current.members.sharing);
    if (candidate.installationId !== current.installationId) throw new Error("控制台不允许修改 installationId");
    if (candidate.stateDir !== current.stateDir) throw new Error("控制台不允许迁移 stateDir");
    return candidate;
  }

  private assertExpected(current: BridgeConfig, expectedRevision: number, expectedDigest: string): void {
    if (current.revision !== expectedRevision || canonicalDigest(current) !== expectedDigest) {
      throw new Error("配置已被其他操作更新，请刷新后重新确认");
    }
  }

  private async validateCandidateDocument(candidate: BridgeConfig, existing: BridgeConfig["members"]["sharing"]): Promise<BridgeConfig> {
    const directory = path.dirname(this.configPath);
    const temporary = path.join(directory, `.${path.basename(this.configPath)}.validate-${process.pid}-${randomUUID()}`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(prettyCanonicalJson(candidate), "utf8");
      await handle.sync();
      await handle.close();
      return await loadConfig(temporary, { retainedRoots: existing.readOnlyRoots, retainedSkillRoot: existing.skillRoot });
    } finally {
      await handle.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
    }
  }

  private async ensureStateDirectory(stateDir: string): Promise<void> {
    await ensureOwnerOnlyDirectory(stateDir, "stateDir");
  }

  private async assertIdle(stateDir: string): Promise<void> {
    const summary = await readMaintenanceSnapshot(stateDir, { applyingConfig: true });
    if (!summary.idle) throw new Error(`仍有排队任务、活动任务或待结算处理（${summary.blockers.join("、")}），配置暂不能应用`);
  }

  private recordAudit(stateDir: string, eventType: string, detail: unknown): void {
    const database = new BridgeDatabase(path.join(stateDir, "bridge.sqlite"));
    try {
      database.initialize();
      database.audit(eventType, CONFIG_ACTOR, null, detail);
    } finally {
      database.close();
    }
  }

  private backupDirectory(stateDir: string): string {
    return path.join(stateDir, "config-backups");
  }

  private async writeBackup(config: BridgeConfig, originalText: string): Promise<string> {
    const directory = this.backupDirectory(config.stateDir);
    await ensureOwnerOnlyDirectory(directory, "配置备份目录");
    const digest = canonicalDigest(config);
    const filePath = path.join(directory, `config-r${config.revision}-${Date.now()}-${digest.slice(0, 12)}.json`);
    const handle = await open(filePath, "wx", 0o600);
    try {
      await handle.writeFile(originalText, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(directory);
    return filePath;
  }

  private async pruneBackups(stateDir: string, keep: string): Promise<void> {
    const directory = this.backupDirectory(stateDir);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^config-r\d+-\d+-[a-f0-9]{12}\.json$/u.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (file !== keep) await unlink(file);
    }
  }
}

export function formatConfigError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("；");
  }
  return error instanceof Error ? error.message : String(error);
}
