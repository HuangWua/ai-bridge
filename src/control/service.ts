import { readMaintenanceSnapshot } from "../runtime/maintenance.js";
import { CodexRuntimeManager } from "../codex-runtime/manager.js";
import { cliExecution, type RuntimeOperation } from "../codex-runtime/cli-selection.js";
import { checkCliUpdate } from "../codex-runtime/cli-update.js";
import type { BridgeConfig } from "../config/schema.js";
import type { CapabilityInventorySnapshot } from "../config/inventory.js";
import { CodexCapabilityInventory } from "../config/inventory.js";
import {
  ConfigManager,
  type ConfigApplyResult,
  type ConfigHistoryEntry,
  type ConfigPreview,
} from "../config/manager.js";
import { runDoctor, type DoctorCheck } from "../runtime/doctor.js";
import { inspectFileEnvironment } from "../compute/file-environment.js";
import { createLogger } from "../utils/logger.js";
import type { ControlRequest } from "./protocol.js";
import { LocalServiceController, type ServiceOperations, type ServiceStatusSnapshot } from "./local-service.js";
import { LocalDiagnosticsService } from "../diagnostics/service.js";
import type { DiagnosticAnalysis, DiagnosticBundleResult, DiagnosticHealth } from "../diagnostics/types.js";
import { readSessionContextSnapshot, type SessionContextSnapshot } from "../context/snapshot.js";
import {
  readInputBatchDiagnostics,
  type InputBatchDiagnosticsSnapshot,
} from "../input-batches/diagnostics.js";

export interface ConfigOperations {
  snapshot(): Promise<{ config: BridgeConfig; digest: string }>;
  inventoryConfig(draft: unknown, expectedRevision: number, expectedDigest: string): Promise<BridgeConfig>;
  preview(draft: unknown, expectedRevision: number, expectedDigest: string, reviewedToolPins?: readonly string[]): Promise<ConfigPreview>;
  apply(draft: unknown, expectedRevision: number, expectedDigest: string, confirmedChangeDigest?: string,
    reviewedToolPins?: readonly string[]): Promise<ConfigApplyResult>;
  history(): Promise<ConfigHistoryEntry[]>;
  rollback(targetRevision: number, expectedRevision: number, expectedDigest: string): Promise<ConfigApplyResult>;
}

type RuntimeOperations = Pick<CodexRuntimeManager, "enqueue" | "operationStatus"> & Partial<Pick<CodexRuntimeManager, "pendingCli">>;
export interface BridgeControlServiceOptions {
  runtime?: RuntimeOperations;
  service?: ServiceOperations;
  config?: ConfigOperations;
  inventory?: (config: BridgeConfig) => Promise<CapabilityInventorySnapshot>;
  doctor?: (configPath: string) => Promise<DoctorCheck[]>;
  diagnostics?: (config: BridgeConfig) => DiagnosticOperations;
  contexts?: (config: BridgeConfig) => Promise<SessionContextSnapshot>;
  inputBatchDiagnostics?: (config: BridgeConfig, limit: number) => Promise<InputBatchDiagnosticsSnapshot>;
}

export interface DiagnosticOperations {
  status(): Promise<DiagnosticHealth>;
  analyze(windowMinutes: number, taskId?: string | null): Promise<DiagnosticAnalysis>;
  exportBundle(windowMinutes: number, taskId?: string | null, includeScreenshot?: boolean): Promise<DiagnosticBundleResult>;
  setEnhanced(minutes: number | null): Promise<string | null>;
}

function operationSummary({ operationId, kind, state, phase, reason }: RuntimeOperation) {
  return { operationId, kind, state, phase, reason };
}

export interface ControlSnapshot {
  config: BridgeConfig;
  digest: string;
  service: ServiceStatusSnapshot;
  contexts: SessionContextSnapshot;
  canApply: boolean;
  maintenanceSnapshot?: { idle: boolean; blockers: string[] };
  runtimeManagement?: { capabilityVersion: number; cliUpdates?: boolean; pendingCli?: ReturnType<typeof operationSummary> | null };
}

async function configMaintenance(stateDir: string) {
  return readMaintenanceSnapshot(stateDir, { applyingConfig: true })
    .catch(() => ({ idle: false, blockers: ["STATE_NOT_INSPECTABLE"] }));
}

export class BridgeControlService {
  private readonly runtime: RuntimeOperations;
  private readonly service: ServiceOperations;
  private readonly config: ConfigOperations;
  private readonly inventory: (config: BridgeConfig) => Promise<CapabilityInventorySnapshot>;
  private readonly doctor: (configPath: string) => Promise<DoctorCheck[]>;
  private readonly diagnostics: (config: BridgeConfig) => DiagnosticOperations;
  private readonly contexts: (config: BridgeConfig) => Promise<SessionContextSnapshot>;
  private readonly inputBatchDiagnostics: (config: BridgeConfig, limit: number) => Promise<InputBatchDiagnosticsSnapshot>;

  constructor(readonly configPath: string, options: BridgeControlServiceOptions = {}) {
    this.service = options.service ?? new LocalServiceController(configPath);
    this.runtime = options.runtime ?? new CodexRuntimeManager(configPath);
    this.inventory = options.inventory ?? (async (config) => new CodexCapabilityInventory(config, createLogger(config.logging.level, {
      stateDir: config.stateDir, component: "inventory", filePrefix: "bridge", maxFileMiB: config.logging.maxFileMiB,
    })).inspect());
    this.config = options.config ?? new ConfigManager(configPath, {
      lifecycle: this.service,
      inventory: this.inventory,
      runtimePreflight: async (candidate) => { await cliExecution(candidate); },
    });
    this.doctor = options.doctor ?? runDoctor;
    this.diagnostics = options.diagnostics ?? ((config) => new LocalDiagnosticsService(config));
    this.contexts = options.contexts ?? readSessionContextSnapshot;
    this.inputBatchDiagnostics = options.inputBatchDiagnostics
      ?? ((config, limit) => readInputBatchDiagnostics(config, { limit }));
  }

  async handle(request: ControlRequest): Promise<unknown> {
    switch (request.command) {
      case "runtimeCheckCli": return checkCliUpdate((await this.config.snapshot()).config, request.expectedRevision, request.expectedDigest);
      case "runtimeUpdateCli": return operationSummary(await this.runtime.enqueue("CLI_UPDATE", request));
      case "runtimeRestoreCli": return operationSummary(await this.runtime.enqueue("CLI_ROLLBACK", request));
      case "runtimeOperationStatus": return operationSummary(await this.runtime.operationStatus(request.targetOperationId));
      case "snapshot": {
        const snapshot = await this.config.snapshot();
        // Runtime status and context state both inspect the same SQLite file.
        // Both are read-only; keep the inspection sequence deterministic.
        const service = await this.service.status();
        const contexts = await this.contexts(snapshot.config);
        const pending = await this.runtime.pendingCli?.(snapshot.config).catch(() => null);
        const maintenanceSnapshot = await configMaintenance(snapshot.config.stateDir);
        return {
          ...snapshot,
          service,
          contexts,
          runtimeManagement: { capabilityVersion: 1, cliUpdates: true,
            pendingCli: pending ? operationSummary(pending) : null },
          maintenanceSnapshot,
          canApply: service.runtime.tasks.queuedTasks === 0 && service.runtime.tasks.activeTasks === 0
            && maintenanceSnapshot.idle,
        } satisfies ControlSnapshot;
      }
      case "inventory": {
        const config = await this.config.inventoryConfig(request.draft, request.expectedRevision, request.expectedDigest);
        const inventory = await this.inventory(config);
        const latest = await this.config.snapshot();
        if (latest.config.revision !== request.expectedRevision || latest.digest !== request.expectedDigest) {
          throw new Error("能力扫描期间正式配置已发生变化，本次结果已丢弃，请同步后重新扫描");
        }
        return inventory;
      }
      case "preview":
        return this.config.preview(request.draft, request.expectedRevision, request.expectedDigest, request.reviewedToolPins);
      case "apply":
        return this.config.apply(
          request.draft,
          request.expectedRevision,
          request.expectedDigest,
          request.confirmedChangeDigest,
          request.reviewedToolPins,
        );
      case "history":
        return this.config.history();
      case "rollback":
        return this.config.rollback(request.targetRevision, request.expectedRevision, request.expectedDigest);
      case "doctor":
        return this.doctor(this.configPath);
      case "fileEnvironment":
        return inspectFileEnvironment();
      case "service":
        if (request.action === "status") {
          const { config } = await this.config.snapshot();
          const status = await this.service.status();
          return { ...status, maintenanceSnapshot: await configMaintenance(config.stateDir) };
        }
        if (request.action === "start") return this.service.requestStart ? this.service.requestStart() : this.service.start();
        if (request.action === "stop") return this.service.stop();
        if (request.action === "enable-login-autostart") return this.service.setLoginAutoStart(true);
        if (request.action === "disable-login-autostart") return this.service.setLoginAutoStart(false);
        if (this.service.requestRestart) return this.service.requestRestart();
        await this.service.restart();
        return this.service.status();
      case "diagnosticsStatus": {
        const { config } = await this.config.snapshot();
        return this.diagnostics(config).status();
      }
      case "diagnosticsAnalyze": {
        const { config } = await this.config.snapshot();
        return this.diagnostics(config).analyze(request.windowMinutes, request.taskId);
      }
      case "diagnosticsExport": {
        const { config } = await this.config.snapshot();
        return this.diagnostics(config).exportBundle(request.windowMinutes, request.taskId, request.includeScreenshot);
      }
      case "diagnosticsEnhanced": {
        const { config } = await this.config.snapshot();
        return { enhancedUntil: await this.diagnostics(config).setEnhanced(request.minutes) };
      }
      case "inputBatchDiagnostics": {
        const { config } = await this.config.snapshot();
        return this.inputBatchDiagnostics(config, request.limit);
      }
    }
  }
}
