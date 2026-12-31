import { AssistantController } from "../bridge/assistant-controller.js";
import { assistantScope } from "../domain/assistant.js";
import { StartupTrace } from "./startup-trace.js";
import { checkInstallBootstrap, waitForInstallCommit } from "./install-fence.js";
import type { Logger } from "pino";
import { fileAckAdapter } from "../adapters/wecom/sdk.js";
import { WeComBotClient } from "../adapters/wecom/client.js";
import { MaintenanceAdmissionGate, MaintenanceServer } from "./maintenance.js";
import { cliExecution, commitCliSelection, taskCliVersion } from "../codex-runtime/cli-selection.js";
import { bridgeBuildDigest } from "../codex-runtime/fingerprint.js";
import { canonicalDigest } from "../config/canonical.js";
import { concurrentUserLimit } from "../config/schema.js";
import { AttachmentService } from "../attachments/service.js";
import { loadConfig, readWeComCredentials } from "../config/load.js";
import { SessionService } from "../domain/sessions.js";
import { memberDeliveryAllowed } from "../delivery/target.js";
import { MemberSupport } from "../tasks/member-support.js";
import { memberAgentFactory } from "./member-agent.js";
import { OutboxWorker } from "../delivery/outbox.js";
import { RetentionService } from "../retention/service.js";
import { safeError } from "../security/redaction.js";
import { BridgeDatabase } from "../storage/database.js";
import { ArtifactService } from "../tasks/artifacts.js";
import { createLogger } from "../utils/logger.js";
import { diagnosticError, diagnosticRef } from "../diagnostics/error.js";
import { EnhancedDiagnosticsWatcher } from "../diagnostics/enhanced.js";
import { InstanceLock } from "./single-instance.js";
import { recordStartupFailure } from "./startup-failure.js";
import { SqliteInputBatchStore } from "../input-batches/store.js";

export class BridgeRuntime {
  private constructor(
    readonly logger: Logger,
    private readonly lock: InstanceLock,
    private readonly database: BridgeDatabase,
    private readonly wecom: WeComBotClient,
    private readonly controller: AssistantController,
    private readonly inputBatchStore: SqliteInputBatchStore,
    private readonly outbox: OutboxWorker,
    private readonly retention: RetentionService,
    private readonly enhancedDiagnostics: EnhancedDiagnosticsWatcher,
    private readonly maintenance: MaintenanceServer,
  ) {}

  static async start(configPath: string, trace = new StartupTrace()): Promise<BridgeRuntime> {
    await trace.enter("configuration");
    const config = await loadConfig(configPath, { createStateDir: true, retainedRoots: true });
    if (!config.wecom.enabled) throw new Error("start 命令需要启用 wecom；关闭状态仅用于离线测试");
    const logger = createLogger(config.logging.level, {
      stateDir: config.stateDir,
      component: "runtime",
      maxFileMiB: config.logging.maxFileMiB,
    });
    const enhancedDiagnostics = new EnhancedDiagnosticsWatcher(config, logger);
    enhancedDiagnostics.start();
    logger.info({ event: "runtime.starting", outcome: "started", configRevision: config.revision }, "Starting WeCom Codex Bridge");
    let lock: InstanceLock;
    try { lock = await InstanceLock.acquire(config.stateDir, configPath); }
    catch (error) {
      await recordStartupFailure(config.stateDir, configPath, trace.startedAt, error, {attemptId: trace.attemptId}).catch(() => undefined);
      enhancedDiagnostics.stop();
      throw error;
    }
    trace.attach((progress) => lock.markStartupPhase(progress), (fields) => logger.info(fields, "Bridge startup phase"));
    let database: BridgeDatabase | null = null;
    let wecom: WeComBotClient | null = null;
    let controller: AssistantController | null = null;
    let inputBatchStore: SqliteInputBatchStore | null = null;
    let outbox: OutboxWorker | null = null;
    let retention: RetentionService | null = null;
    let maintenance: MaintenanceServer | null = null;
    const gate = new MaintenanceAdmissionGate();
    try {
      // Authenticate the actual package before touching the durable store.
      await trace.enter("runtime-validation");
      await cliExecution(config);
      await trace.enter("build-validation");
      const buildDigest = await bridgeBuildDigest();
      const configuredDigest = canonicalDigest(config);
      const installation = await checkInstallBootstrap(config, buildDigest);
      if (installation) gate.close();
      await trace.enter("database-recovery");
      database = new BridgeDatabase(`${config.stateDir}/bridge.sqlite`);
      database.initialize();
      const recovered = database.recoverInterruptedTasks();
      const interruptedDeliveries = database.recoverInterruptedDeliveries();
      const interruptedAttachments = database.recoverInterruptedAttachments();
      inputBatchStore = new SqliteInputBatchStore(database);
      const inputBatchRecovery = inputBatchStore.recoverOnStartup(new Date().toISOString());
      if (interruptedAttachments) logger.warn({ interruptedAttachments }, "Interrupted attachment receipts rejected; original files must be resent");
      if (interruptedDeliveries) logger.warn({ interruptedDeliveries }, "Interrupted sends marked uncertain; no automatic replay");
      if (recovered > 0) logger.warn({ event: "runtime.tasks.recovered", recovered }, "Marked interrupted tasks for reconciliation after restart");
      if (inputBatchRecovery.examined > 0) {
        logger.warn({
          event: "runtime.input_batches.recovered",
          ...inputBatchRecovery,
        }, "Reconciled incomplete Input Batches without automatic execution");
      }
      await trace.enter("private-chat");
      const chat = config;
      const { botId, botSecret } = await readWeComCredentials(config);
      const store = database;
      const scope = assistantScope(chat);
      wecom = new WeComBotClient(chat, botId, botSecret, logger,
        (taskId, senderId) => memberDeliveryAllowed(chat, store, botId, taskId, senderId));
      const sessions = new SessionService(chat, store);
      const attachments = new AttachmentService(chat, store, undefined, logger, wecom, gate);
      const artifacts = new ArtifactService(chat, store);
      const members = chat.members?.enabled ? new MemberSupport(chat, store, sessions, wecom, artifacts, logger, {
        ...chat.members, projectAlias: scope, gate,
        taskCliVersion: () => taskCliVersion(chat),
        ...memberAgentFactory(chat, logger),
      }) : undefined;
      controller = new AssistantController(wecom, botId, chat.installationId, attachments, gate, members);
      outbox = new OutboxWorker(chat, store, wecom, logger, botId, gate);
      retention = new RetentionService(chat, store, logger, gate);
      // No personal Codex writer, project queue, worktree cleanup or legacy
      // thread recovery may run on behalf of the shared assistant.
      await lock.markMaintenanceReady(configuredDigest, buildDigest);
      await trace.enter("commit-wait");
      if (installation) {
        await waitForInstallCommit(config.stateDir,installation.operationId,lock.info.token);
        gate.reopen();
      }
      const deliveryWorker = outbox, retentionWorker = retention;
      maintenance = new MaintenanceServer(config.stateDir, lock.info.token, gate,
        async () => { await Promise.all([members?.pause(), deliveryWorker.pause(), retentionWorker.pause()]); },
        async () => { gate.reopen(); members?.resume(); deliveryWorker.resume(); retentionWorker.resume(); },
        id => commitCliSelection(config, lock.info.token, id));
      maintenance.start();
      controller.start();
      await trace.enter("wecom-connect");
      await wecom.start();
      outbox.start();
      retention.start();
      database.audit("runtime.started", null, null, { pid: process.pid, recovered, inputBatchRecovery });
      await trace.enter("ready");
      lock.info.maxConcurrentUsers = concurrentUserLimit(chat);
      lock.info.fileAckTimeoutMs = chat.wecom.fileAckTimeoutMs;
      lock.info.streamMaxLifetimeMs = chat.wecom.streamMaxLifetimeMs;
      lock.info.inlineMaxBytes = chat.wecom.inlineMaxBytes;
      lock.info.fileAckAdapter = fileAckAdapter;
      await lock.markReady();
      logger.info({ event: "runtime.started", outcome: "succeeded", pid: process.pid }, "WeCom Codex Bridge started");
      members?.warmup();
      return new BridgeRuntime(logger, lock, database, wecom, controller, inputBatchStore, outbox, retention, enhancedDiagnostics, maintenance);
    } catch (error) {
      await trace.enter("failed");
      logger.error({ event: "runtime.start_failed", outcome: "failed", error: diagnosticError(error) }, "WeCom Codex Bridge failed to start");
      await recordStartupFailure(config.stateDir, configPath, lock.info.startedAt, error, {attemptId: trace.attemptId, processIdentity: lock.info.processIdentity}).catch((diagnosticFailure) => {
        logger.warn({ event: "runtime.start_failure_record_failed", error: diagnosticError(diagnosticFailure) }, "Could not persist startup failure summary");
      });
      await maintenance?.stop().catch(() => undefined);
      controller?.stop();
      await controller?.drain().catch(() => undefined);
      try {
        inputBatchStore?.interruptForShutdown(new Date().toISOString());
      } catch (recoveryError) {
        logger.error({
          event: "runtime.input_batches.shutdown_reconcile_failed",
          error: diagnosticError(recoveryError),
        }, "Failed to reconcile Input Batches after startup failure");
      }
      await retention?.stop().catch(() => undefined);
      await outbox?.flush().catch(() => undefined);
      await outbox?.stop().catch(() => undefined);
      await wecom?.stop().catch(() => undefined);
      database?.close();
      await lock.release().catch(() => undefined);
      enhancedDiagnostics.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.logger.info({ event: "runtime.stopping", outcome: "started" }, "Stopping WeCom Codex Bridge");
    await this.maintenance.stop();
    this.controller.stop();
    await this.controller.drain();
    const interruptedInputBatches = this.inputBatchStore.interruptForShutdown(new Date().toISOString());
    if (interruptedInputBatches.examined > 0) {
      this.logger.warn({
        event: "runtime.input_batches.interrupted",
        ...interruptedInputBatches,
      }, "Interrupted unfinished Input Batches during shutdown");
    }
    await this.retention.stop();
    await this.outbox.flush().catch((error) => this.logger.warn({ error: safeError(error) }, "Final outbox flush failed during shutdown"));
    await this.outbox.stop();
    await this.wecom.stop().catch(() => undefined);
    this.database.audit("runtime.stopped", null, null, { pid: process.pid });
    this.database.close();
    await this.lock.release();
    this.enhancedDiagnostics.stop();
    this.logger.info({ event: "runtime.stopped", outcome: "succeeded" }, "WeCom Codex Bridge stopped");
    this.logger.flush();
  }
}
