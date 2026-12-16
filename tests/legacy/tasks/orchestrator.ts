import type { HistoricalConfig as BridgeConfig } from "../config.js";
import { planTaskResult } from "../presentation/task-result.js";
import type { MaintenanceAdmissionGate } from "../../../src/runtime/maintenance.js";
import path from "node:path";
import { realpathSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Logger } from "pino";
import type { AgentAdapter, AgentConversationOptions, AgentEvent, AgentItem, AgentMessagePhase, AgentModel, AgentQuestion, AgentRequest, AgentSkill, AgentTurnStatus, ServiceTier } from "../../../src/agents/types.js";
import { AgentOperationError, AgentResponseFailure, isAgentAcknowledgementUncertain, isAgentActiveWriterError, requireAgentFeatures } from "../../../src/agents/types.js";
import type { AttachmentExtractor } from "../../../src/attachments/extract.js";
import { trackedSend } from "../../../src/delivery/tracker.js";
import { requireAccepted } from "../../../src/delivery/channel-send.js";
import { targetForTask } from "../delivery/target.js";
import { OutboxWorker } from "../delivery/outbox.js";
import { deliveryFailureKind, type ReplyChannel, type ChannelRuntimePort } from "../channel.js";
import { extensionRuntimeDigest, taskPolicyDigest } from "../config/policy.js";
import type { ApprovalRecord, ProjectRecord, SessionRecord, SessionWorkspace, TaskMessageSnapshot, TaskRecord, TaskStatus } from "../../../src/domain/types.js";
import type { ProjectRegistry } from "../domain/projects.js";
import { effectiveModelSelection, findModel, hasPartialModelOverride, resolveTurnServiceTier, supportedReasoningEfforts, validateModelSelection, type ModelSelection } from "../domain/models.js";
import type { InteractionService } from "../interactions/service.js";
import { ProgressReporter } from "../progress/reporter.js";
import { compactRows, inlineCode, renderProgressMessage, sectionStack, taskProgress } from "../presentation/markdown.js";
import { COMBINED_STREAM_CARD_CAPABILITY, resolveTaskMessageSnapshot } from "../presentation/message-routing.js";
import { planResultDelivery } from "../presentation/result-policy.js";
import { recordRuntimeActivity } from "../presentation/activity.js";
import { publicErrorMessage } from "../presentation/errors.js";
import { isPathInside } from "../../../src/security/paths.js";
import { redactText, safeError } from "../../../src/security/redaction.js";
import type { HistoricalDatabase as BridgeDatabase } from "../storage/database.js";
import type { ArtifactRecord } from "../../../src/storage/database.js";
import { approvalId, oneTimeCode, opaqueId, sha256, taskId } from "../../../src/utils/ids.js";
import { truncateUtf8 } from "../../../src/utils/text.js";
import type { WorktreeManager, WorktreeResult } from "../worktree/manager.js";
import { WorktreeCleanupService, type LegacyWorktreeCleanupPreview, type WorktreeCleanupResult } from "../worktree/cleanup.js";
import { SessionWorkspaceCleanupService, type SessionWorkspaceCleanupResult, type WorkspaceCleanupPreview } from "../worktree/session-cleanup.js";
import type { ArtifactService } from "./artifacts.js";
import { prepareTaskInput } from "./prompt.js";
import { parseWorkflowResult, TaskPreflightError, WORKFLOW_OUTPUT_SCHEMA, workflowPhase } from "./workflow.js";
import { preflightToolProviders, workflowSource } from "./preflight.js";
import { diagnosticError, diagnosticRef } from "../../../src/diagnostics/error.js";
import { measureDiagnosticStage } from "../../../src/diagnostics/timing.js";
import { ThreadBindingService, type AgentConversationPort } from "../../../src/context/thread-binding-service.js";
import { SessionWorkspaceService } from "../context/workspace-service.js";
import type { InputBatchStore } from "../../../src/input-batches/store.js";
import type { InputBatchAggregate, InputBatchDispatchOutcome } from "../../../src/input-batches/types.js";

interface SubmissionContext {
  channel: ReplyChannel;
  reporter: ProgressReporter;
}

interface TurnOutcome {
  status: AgentTurnStatus;
  error: string | null;
}

type McpToolCallItem = Extract<AgentItem, { type: "mcpToolCall" }>;

interface McpRecoveryState {
  server: string;
  tool: string;
  pluginId: string | null;
  interruptedTurnId: string;
  stopped: Promise<void>;
  resolveStopped: () => void;
}

interface RuntimeApproval {
  record: ApprovalRecord;
  request: AgentRequest;
  questions?: AgentQuestion[];
  timer: NodeJS.Timeout;
  failedAttempts: number;
}

interface TaskCapabilityApproval {
  record: ApprovalRecord;
  taskId: string;
  timer: NodeJS.Timeout;
  failedAttempts: number;
  settled: boolean;
  resolve: (allow: boolean) => void;
}

interface ActiveRuntime {
  structuredWorkflow?: boolean;
  selectedSkill?: AgentConversationOptions["selectedSkills"][number] | null;
  taskId: string;
  task: TaskRecord;
  session: SessionRecord;
  project: ProjectRecord;
  cwd: string;
  allowedImagePaths: Set<string>;
  threadId: string;
  turnId: string | null;
  serviceTierForTurn: ServiceTier | undefined;
  firstAgentActivityStartedAt: number | null;
  context: SubmissionContext | null;
  finalMessages: Map<string, { text: string; phase: AgentMessagePhase; completed: boolean }>;
  documentPlanned: boolean;
  activityItems: Map<string, string>;
  lastError: string | null;
  policyViolation: string | null;
  cancelRequested: boolean;
  pendingApprovals: Map<string, RuntimeApproval>;
  mcpRecoveryAttempted: boolean;
  mcpRecovery: McpRecoveryState | null;
  restartCodexAfterSettlement: boolean;
  done: Promise<TurnOutcome>;
  resolveDone: (outcome: TurnOutcome) => void;
  settled: boolean;
  terminalConfirmed: boolean;
}

class TaskExecutionCancelled extends Error {}

export interface ApprovalResult {
  ok: boolean;
  message: string;
  decisionRecorded?: boolean;
}

export interface TaskOrchestratorOptions {
  admissionGate?: MaintenanceAdmissionGate;
  runtimeGuard?: () => Promise<void>;
  turnReconciliationIntervalMs?: number;
  turnPersistedReconciliationDelayMs?: number;
  turnPersistedReconciliationIntervalMs?: number;
}

const TERMINAL_STATUSES: TaskStatus[] = ["SUCCEEDED", "FAILED", "CANCELLED", "NEEDS_RECONCILIATION"];

function approvalDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const seconds = (ms % 60_000) / 1000;
  return [minutes && minutes + " 分钟", seconds && seconds + " 秒"].filter(Boolean).join(" ");
}

function now(): string {
  return new Date().toISOString();
}

function isDefinitelyUndeliveredMcpFailure(item: AgentItem): item is McpToolCallItem {
  if (item.type !== "mcpToolCall" || item.status !== "failed" || item.result !== null || item.durationMs !== 0) return false;
  const message = item.error?.message.toLowerCase() ?? "";
  return /\btransport (?:is )?closed\b/u.test(message)
    || /\bchannel (?:is )?closed\b/u.test(message)
    || /\bmcp (?:server|transport).*(?:not running|not connected|already exited)\b/u.test(message);
}

function runtimeActivity(runtime: ActiveRuntime): string[] {
  const profile = runtime.task.messageSnapshot?.profile?.stream;
  if (!profile || profile.detailLevel !== "activity" || !profile.showToolActivity) return [];
  return [...runtime.activityItems.values()].slice(-profile.maxActivityItems);
}

function runtimeProgress(runtime: ActiveRuntime, detail?: string) {
  return taskProgress(runtime.task, detail, runtimeActivity(runtime));
}

function requestBelongsTo(runtime: ActiveRuntime, request: AgentRequest): boolean {
  if (request.conversationId !== runtime.threadId) return false;
  return !request.turnId || !runtime.turnId || request.turnId === runtime.turnId;
}

function notificationBelongsTo(runtime: ActiveRuntime, notification: AgentEvent): boolean {
  if (notification.conversationId && notification.conversationId !== runtime.threadId) return false;
  return !notification.turnId || !runtime.turnId || notification.turnId === runtime.turnId;
}

function phaseForItem(item: AgentItem): string | null {
  switch (item.type) {
    case "commandExecution": return "正在进行一项本地操作";
    case "fileChange": return "正在生成文件修改";
    case "mcpToolCall": return "正在调用工具";
    case "webSearch": return "正在检索公开资料";
    case "imageView": return "正在查看图片";
    case "contextCompaction": return "正在整理前文";
    case "agentMessage":
      if (item.phase === "partial_answer") return "已收到阶段性回答，正在继续处理";
      return item.phase === "final_answer" ? "正在整理最终结果" : "正在分析";
    default: return null;
  }
}

function finalText(runtime: ActiveRuntime): string {
  const messages = [...runtime.finalMessages.values()];
  const finals = messages.filter((item) => item.completed && item.phase === "final_answer").map((item) => item.text.trim()).filter(Boolean);
  if (finals.length > 0) return finals.at(-1)!;
  const unknown = messages.filter((item) => item.completed && item.phase === null).map((item) => item.text.trim()).filter(Boolean);
  return unknown.at(-1) ?? "本轮回复已结束，但 Codex 没有返回可展示的文字结果。";
}

function parseMultiAnswer(questions: AgentQuestion[], answer: string): Record<string, { answers: string[] }> {
  if (questions.length === 1) return { [questions[0]!.id]: { answers: [answer.trim()] } };
  const supplied = new Map<string, string>();
  for (const part of answer.split("|")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    supplied.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  const result: Record<string, { answers: string[] }> = {};
  for (const question of questions) {
    const value = supplied.get(question.id);
    if (!value) throw new Error(`缺少问题 ${question.id} 的回答；多问题格式为：问题ID=回答 | 问题ID=回答`);
    result[question.id] = { answers: [value] };
  }
  return result;
}

function secureHashEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function isAllowedRuntimePath(runtime: ActiveRuntime, candidate: string): boolean {
  const resolved = path.resolve(runtime.cwd, candidate);
  return isPathInside(path.resolve(runtime.cwd), resolved);
}

function isAllowedReadPath(runtime: ActiveRuntime, candidate: string): boolean {
  const resolved = path.resolve(runtime.cwd, candidate);
  if (isAllowedRuntimePath(runtime, resolved) || runtime.allowedImagePaths.has(resolved)) return true;
  try {
    return runtime.allowedImagePaths.has(realpathSync.native(resolved));
  } catch {
    return false;
  }
}

export class TaskOrchestrator {
  private accepting = true;
  private lastModels: AgentModel[] | undefined;
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private active: ActiveRuntime | null = null;
  private pendingResume: { taskId: string; controller: AbortController } | null = null;
  private readonly submissions = new Map<string, SubmissionContext>();
  private readonly taskCapabilityApprovals = new Map<string, TaskCapabilityApproval>();
  private unsubscribeAgent: (() => void) | null = null;
  private readonly worktreeCleanup: WorktreeCleanupService;
  private readonly threadBindings: AgentConversationPort;
  private readonly sessionWorkspaces: SessionWorkspaceService;
  private readonly workspaceCleanup: SessionWorkspaceCleanupService;
  private readonly turnReconciliationIntervalMs: number;
  private readonly turnPersistedReconciliationDelayMs: number;
  private readonly turnPersistedReconciliationIntervalMs: number;

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    private readonly projects: ProjectRegistry,
    private readonly agent: AgentAdapter,
    private readonly wecom: ChannelRuntimePort,
    private readonly extractor: AttachmentExtractor,
    private readonly worktrees: WorktreeManager,
    private readonly artifacts: ArtifactService,
    private readonly logger: Logger,
    worktreeCleanup?: WorktreeCleanupService,
    private readonly interactions?: InteractionService,
    private readonly options: TaskOrchestratorOptions = {},
  ) {
    this.worktreeCleanup = worktreeCleanup
      ?? new WorktreeCleanupService(config, database, projects, worktrees, logger);
    this.threadBindings = new ThreadBindingService(database, agent, logger);
    this.sessionWorkspaces = new SessionWorkspaceService(database, worktrees, logger);
    this.workspaceCleanup = new SessionWorkspaceCleanupService(config, database, projects, worktrees, logger);
    this.turnReconciliationIntervalMs = Math.max(10, options.turnReconciliationIntervalMs ?? 15_000);
    this.turnPersistedReconciliationDelayMs = Math.max(
      this.turnReconciliationIntervalMs,
      options.turnPersistedReconciliationDelayMs ?? 30_000,
    );
    this.turnPersistedReconciliationIntervalMs = Math.max(
      this.turnReconciliationIntervalMs,
      options.turnPersistedReconciliationIntervalMs ?? 60_000,
    );
  }

  start(): void {
    requireAgentFeatures(this.agent, ["conversation", "turn", "turnInspection", "interruption", "approvals", "userInput", "subscriptionRelease", "readOnlySandbox", "singleAgentEnforcement"]);
    const reconciledSubscriptions = this.threadBindings.reconcileAfterRuntimeRestart();
    if (reconciledSubscriptions > 0) {
      this.logger.info({
        event: "codex.thread.subscriptions_reconciled",
        outcome: "succeeded",
        count: reconciledSubscriptions,
      }, "Reconciled persisted Codex subscriptions after runtime restart");
    }
    this.unsubscribeAgent = this.agent.subscribe({ event: this.onNotification, request: this.onServerRequest, exit: this.onCodexExit });
    this.kickDrain();
  }

  reconcileInterruptedWorkspaces() {
    return this.workspaceCleanup.reconcileAfterRestart();
  }

  resumeAfterMaintenance(): void { this.kickDrain(); }

  async stop(): Promise<void> {
    this.accepting = false;
    this.pendingResume?.controller.abort();
    for (const pending of this.taskCapabilityApprovals.values()) this.settleTaskCapabilityApproval(pending, false, "ORPHANED");
    const runtime = this.active;
    if (runtime && !runtime.settled) {
      runtime.cancelRequested = true;
      if (runtime.turnId) await this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
      if (!runtime.settled) {
        runtime.settled = true;
        runtime.resolveDone({ status: "interrupted", error: null });
      }
    }
    await this.drainPromise;
    this.unsubscribeAgent?.();
    this.unsubscribeAgent = null;
  }

  async submit(...args: Parameters<TaskOrchestrator["submitAdmitted"]>): Promise<TaskRecord> {
    const operation = () => this.submitAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  async retryPreflight(session: SessionRecord, originalTaskId: string, freshConversation: boolean, channel: ReplyChannel): Promise<TaskRecord> {
    const operation = async () => {
      await this.options.runtimeGuard?.();
      const original = this.database.getTask(originalTaskId);
      if (!original) throw new Error("原任务不存在");
      this.database.assertPreflightRetryable(original, session);
      const selection = await this.taskModelSelection(session);
      const project = this.validateSubmissionPolicy(session, original.prompt, original.mode, { revalidateExtensions: true });
      if (this.database.queuedCount() > 0 || this.database.activeTasks().some(task =>
        !this.database.getSession(task.sessionId)?.sessionAlias.startsWith("member-"))) {
        throw new Error("请等当前任务结束后再恢复受阻任务。");
      }
      if (freshConversation && (original.mode !== "analyze" || this.database.activeWorkspace(session.id))) {
        throw new Error("已有编辑工作区时请先结束原会话占用，再用 /retry 原任务号 恢复；不会让两个 Codex 会话同时操作该工作区。");
      }
      const snapshot = resolveTaskMessageSnapshot(this.config, this.database.getMessageCapability(COMBINED_STREAM_CARD_CAPABILITY), Date.now(), this.wecom.declaredCapabilities());
      const record = this.buildTaskRecord(session, project, original.prompt, original.mode, snapshot, selection);
      if (record.policyDigest !== original.policyDigest) throw new Error("任务策略或模型选择已改变，请核对设置后重新提交请求。");
      this.database.createPreflightRetry(original, record, session, freshConversation);
      await this.activateSubmission(record, session, channel);
      return record;
    };
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async submitAdmitted(
    session: SessionRecord,
    prompt: string,
    mode: "analyze" | "edit",
    channel: ReplyChannel,
    attachmentSnapshotId?: string,
    suppliedMessageSnapshot?: TaskMessageSnapshot,
  ): Promise<TaskRecord> {
    await this.options.runtimeGuard?.();
    const selection = await this.taskModelSelection(session);
    const project = this.validateSubmissionPolicy(session, prompt, mode);
    if (this.database.queuedCount() >= this.config.limits.maxQueuedTasks) throw new Error("任务队列已满，请稍后再试");
    if (mode === "edit" && !this.database.activeWorkspace(session.id)
      && this.database.retainedWorktreeCount() >= this.config.limits.maxRetainedWorktrees) {
      throw new Error(`可自动管理的隔离工作树达到 ${this.config.limits.maxRetainedWorktrees} 个上限；请先发送 /worktrees 检查，再按提示清理当前或升级前遗留工作树`);
    }
    const messageSnapshot = suppliedMessageSnapshot ?? resolveTaskMessageSnapshot(
      this.config,
      this.database.getMessageCapability(COMBINED_STREAM_CARD_CAPABILITY),
      Date.now(),
      this.wecom.declaredCapabilities(),
    );
    const record = this.buildTaskRecord(session, project, prompt, mode, messageSnapshot, selection);
    const snapshotId = attachmentSnapshotId ?? this.database.captureAttachmentInput(session.senderId, session.id).id;
    try {
      const inputs = this.database.snapshotAttachments(snapshotId, session.senderId, session.id);
      if (inputs.length > this.config.limits.maxAttachmentsPerTask || inputs.reduce((sum, item) => sum + item.sizeBytes, 0) > this.config.limits.maxTotalAttachmentBytes) {
        throw new Error("任务附件数量或总大小超过限制，请先查看 /attachments 并清理后重新提交。");
      }
      this.database.createTask(record, snapshotId);
      for (const input of inputs) {
        this.logger.info({
          event: "attachment.input.claimed", outcome: "succeeded", taskId: record.id,
          snapshotId, attachmentId: input.id, attachmentCount: inputs.length,
        }, "Attachment bound to task input snapshot");
      }
    } catch (error) {
      this.database.abortAttachmentInput(snapshotId);
      throw error;
    }
    await this.activateSubmission(record, session, channel);
    return record;
  }

  async dispatchInputBatch(...args: Parameters<TaskOrchestrator["dispatchInputBatchAdmitted"]>): Promise<InputBatchDispatchOutcome> {
    const operation = () => this.dispatchInputBatchAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async dispatchInputBatchAdmitted(
    aggregate: InputBatchAggregate,
    channel: ReplyChannel,
    store: InputBatchStore,
  ): Promise<InputBatchDispatchOutcome> {
    await this.options.runtimeGuard?.();
    if (!this.accepting) return { kind: "REJECTED", reason: "SERVICE_STOPPED" };
    if (aggregate.batch.status !== "SEALED" || !aggregate.batch.promptText || !aggregate.batch.mode) {
      return { kind: "REJECTED", reason: "POLICY_CHANGED" };
    }
    const scope = aggregate.batch.scope;
    const session = this.database.getSession(scope.bridgeSessionId);
    if (!session
      || session.installationId !== scope.installationId
      || session.botId !== scope.channelAccountId
      || session.senderId !== scope.senderIdentityId
      || session.channelKey !== scope.conversationScopeId
      || session.projectAlias !== scope.projectAlias) {
      return { kind: "REJECTED", reason: "POLICY_CHANGED" };
    }

    const selection = await this.taskModelSelection(session);
    let project: ProjectRecord;
    try {
      project = this.validateSubmissionPolicy(
        session,
        aggregate.batch.promptText,
        aggregate.batch.mode,
        { revalidateExtensions: true },
      );
    } catch (error) {
      this.logger.warn({
        event: "input_batch.policy_rejected",
        outcome: "discarded",
        batchRef: diagnosticRef("input-batch", aggregate.batch.id, this.config.installationId),
        error: safeError(error),
      }, "Input Batch no longer satisfies the current task policy");
      return { kind: "REJECTED", reason: "POLICY_CHANGED" };
    }

    const messageSnapshot = resolveTaskMessageSnapshot(
      this.config,
      this.database.getMessageCapability(COMBINED_STREAM_CARD_CAPABILITY),
      Date.now(),
      this.wecom.declaredCapabilities(),
    );
    const record = this.buildTaskRecord(
      session,
      project,
      aggregate.batch.promptText,
      aggregate.batch.mode,
      messageSnapshot,
      selection,
      aggregate.batch.id,
    );
    const result = store.dispatch({
      batchId: aggregate.batch.id,
      expectedRevision: aggregate.batch.revision,
      task: record,
      dispatchedAt: now(),
      admission: {
        maxQueuedTasks: this.config.limits.maxQueuedTasks,
        maxAttachmentsPerTask: this.config.limits.maxAttachmentsPerTask,
        maxTotalAttachmentBytes: this.config.limits.maxTotalAttachmentBytes,

      },
    });
    if (result.kind === "REJECTED") return { kind: "REJECTED", reason: result.reason };
    if (result.kind === "NOT_EXECUTABLE") return { kind: "REJECTED", reason: "POLICY_CHANGED" };
    if (result.kind === "NOT_FOUND") throw new Error("Input Batch disappeared during atomic task dispatch");
    if (result.kind === "CONFLICT") throw new Error(`Input Batch dispatch conflicted in state ${result.aggregate.batch.status}`);
    if (result.kind === "EXISTING") return { kind: "EXISTING", taskId: result.task.id };

    await this.activateSubmission(result.task, session, channel);
    return { kind: "DISPATCHED", taskId: result.task.id };
  }

  private validateSubmissionPolicy(
    session: SessionRecord,
    prompt: string,
    mode: "analyze" | "edit",
    options: { revalidateExtensions?: boolean } = {},
  ): ProjectRecord {
    if (!this.accepting) throw new Error("服务正在停止，暂不接收新任务");
    if (session.sessionAlias.startsWith("member-")) throw new Error("普通用户会话不能进入个人执行器");
    if (prompt.length > this.config.limits.maxPromptChars) {
      throw new Error(`任务说明超过 ${this.config.limits.maxPromptChars} 字符上限`);
    }
    const project = this.projects.get(session.projectAlias);
    if (mode === "edit" && !project.allowWrite) {
      throw new Error(`项目 ${project.alias} 未允许写入；/run 仍可正常使用`);
    }
    if (options.revalidateExtensions) {
      if (session.selectedSkillPluginId && !project.plugins[session.selectedSkillPluginId]?.enabled) {
        throw new Error(`技能来源 ${session.selectedSkillPluginId} 已被项目关闭`);
      }
      const standaloneSkill = session.selectedSkill && session.selectedSkillPluginId === null
        ? project.skills.find((item) => item.name === session.selectedSkill && item.pluginId === null)
        : null;
      if (standaloneSkill?.enabled === false) {
        throw new Error(`技能 ${session.selectedSkill} 已被项目关闭`);
      }
    }
    return project;
  }

  private buildTaskRecord(
    session: SessionRecord,
    project: ProjectRecord,
    prompt: string,
    mode: "analyze" | "edit",
    messageSnapshot: TaskMessageSnapshot,
    selection: ModelSelection,
    inputBatchId?: string,
  ): TaskRecord {
    const createdAt = now();
    const runtimeDigest = taskPolicyDigest(this.config, project, session, mode, selection);
    return {
      id: taskId(),
      inputBatchId: inputBatchId ?? null,
      sessionId: session.id,
      senderId: session.senderId,
      projectAlias: session.projectAlias,
      prompt,
      mode,
      status: "QUEUED",
      phase: "等待单智能体执行",
      codexThreadId: null,
      codexTurnId: null,
      threadBindingId: null,
      workspaceId: null,
      executionCwd: null,
      runtimePolicyDigest: runtimeDigest,
      extensionRuntimeDigest: extensionRuntimeDigest(project, session),
      threadResolution: "NONE",
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      configRevision: this.config.revision,
      policyDigest: runtimeDigest,
      messageSnapshot,
      worktreePath: null,
      worktreeBaseCommit: null,
      resultText: null,
      errorText: null,
      deliveryStatus: "NOT_STARTED",
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
    };
  }

  private async activateSubmission(
    record: TaskRecord,
    session: SessionRecord,
    channel: ReplyChannel,
  ): Promise<void> {
    const messageSnapshot = record.messageSnapshot ?? resolveTaskMessageSnapshot(
      this.config,
      this.database.getMessageCapability(COMBINED_STREAM_CARD_CAPABILITY),
      Date.now(),
      this.wecom.declaredCapabilities(),
    );
    const initialCard = this.config.wecom.taskCards && messageSnapshot.route !== "stream-only"
      ? this.interactions?.taskAcknowledgement(record, session)
      : undefined;
    const reporter = new ProgressReporter(this.config, channel, taskProgress(record), initialCard, this.database, messageSnapshot);
    this.submissions.set(record.id, { channel, reporter });
    await reporter.open().catch((error) => {
      this.logger.warn({ taskId: record.id, error: safeError(error) }, "Initial task acknowledgement failed; task remains queued");
    });
    this.database.audit("task.submitted", session.senderId, record.id, {
      mode: record.mode,
      messageMode: messageSnapshot.mode,
      messageRoute: messageSnapshot.route,
      messageTemplateVersion: messageSnapshot.templateVersion,
      project: session.projectAlias,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
    });
    this.logger.info({
      event: "task.submitted",
      outcome: "succeeded",
      taskId: record.id,
      channelKind: this.wecom.kind,
      channelAccountRef: diagnosticRef("channel-account", session.botId, session.installationId),
      ...(record.inputBatchId ? { batchRef: diagnosticRef("input-batch", record.inputBatchId, session.installationId) } : {}),
      project: record.projectAlias,
      mode: record.mode,
      messageMode: messageSnapshot.mode,
      messageRoute: messageSnapshot.route,
      messageTemplateVersion: messageSnapshot.templateVersion,
      attachmentCount: this.database.taskAttachments(record.id).length,
    }, "Task submitted to the single-agent queue");
    this.kickDrain();
  }

  async listSkills(session: SessionRecord): Promise<AgentSkill[]> {
    requireAgentFeatures(this.agent, ["skills"]);
    const project = this.projects.get(session.projectAlias);
    await this.agent.start();
    const available = await this.agent.listSkills(project.root);
    return available.filter((skill) => (
      skill.pluginId === null
        ? project.skills.find((policy) => policy.name === skill.name && policy.pluginId === null)?.enabled ?? skill.enabled
        : project.plugins[skill.pluginId]?.enabled ?? skill.enabled
    ));
  }

  async listModels(): Promise<AgentModel[]> {
    requireAgentFeatures(this.agent, ["modelSelection"]);
    await this.agent.start();
    this.lastModels = await this.agent.listModels();
    return this.lastModels;
  }

  currentModelSelection(session: SessionRecord) {
    return effectiveModelSelection(this.config, session, this.lastModels);
  }

  private async taskModelSelection(session: SessionRecord) {
    // Reuse the last catalog for the queue snapshot. Execution always revalidates live.
    if (!this.lastModels && hasPartialModelOverride(session) && this.currentModelSelection(session).reasoningEffort) {
      await this.listModels();
    }
    return this.currentModelSelection(session);
  }

  async configureModel(
    session: SessionRecord,
    requested: string | null,
  ): Promise<{ session: SessionRecord; model: AgentModel | null; effortAdjusted: boolean }> {
    const models = await this.listModels();
    const targetName = requested ?? this.config.codex.model;
    const model = targetName === null ? null : findModel(models, targetName);
    if (targetName !== null && (!model || model.hidden)) throw new Error(`Codex 模型 ${targetName} 当前不可用`);

    let selectedEffort = session.selectedReasoningEffort;
    const effectiveEffort = selectedEffort ?? this.config.codex.reasoningEffort;
    let effortAdjusted = false;
    if (!model && effectiveEffort !== null) {
      selectedEffort = null;
      effortAdjusted = true;
    } else if (model && effectiveEffort !== null && !supportedReasoningEfforts(model).includes(effectiveEffort)) {
      selectedEffort = model.defaultReasoningEffort;
      effortAdjusted = true;
    }
    const updated = this.database.setSessionModelSelection(
      session.id,
      requested === null ? null : model!.model,
      selectedEffort,
    );
    return { session: updated, model, effortAdjusted };
  }

  async configureReasoningEffort(
    session: SessionRecord,
    requested: string | null,
  ): Promise<{ session: SessionRecord; model: AgentModel | null }> {
    const models = await this.listModels();
    const selection = requested === null
      ? this.currentModelSelection({ ...session, selectedReasoningEffort: null })
      : { model: session.selectedModel ?? this.config.codex.model, reasoningEffort: requested };
    const model = validateModelSelection(models, selection);
    const updated = this.database.setSessionReasoningEffort(session.id, requested);
    return { session: updated, model };
  }

  listWorktrees(senderId: string): TaskRecord[] {
    return this.worktreeCleanup.list(senderId);
  }

  cleanupWorktrees(senderId: string): Promise<WorktreeCleanupResult> {
    return this.worktreeCleanup.cleanupForUser(senderId);
  }

  previewLegacyWorktreeCleanup(session: SessionRecord): LegacyWorktreeCleanupPreview {
    return this.worktreeCleanup.previewLegacy(session);
  }

  confirmLegacyWorktreeCleanup(session: SessionRecord, token: string): Promise<WorktreeCleanupResult> {
    return this.worktreeCleanup.confirmLegacy(session, token);
  }

  currentWorkspace(session: SessionRecord): SessionWorkspace | null {
    return this.workspaceCleanup.current(session);
  }

  previewWorkspaceCleanup(session: SessionRecord): Promise<WorkspaceCleanupPreview> {
    return this.workspaceCleanup.preview(session);
  }

  confirmWorkspaceCleanup(session: SessionRecord, token: string): Promise<SessionWorkspaceCleanupResult> {
    return this.workspaceCleanup.confirm(session, token);
  }

  async cancel(...args: Parameters<TaskOrchestrator["cancelAdmitted"]>): Promise<TaskRecord> {
    const operation = () => this.cancelAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async cancelAdmitted(senderId: string, requestedTaskId?: string): Promise<TaskRecord> {
    const task = requestedTaskId ? this.database.getTask(requestedTaskId) : this.database.currentTask(senderId);
    if (!task || task.senderId !== senderId) throw new Error("任务不存在或不属于当前用户");
    const selection = requestedTaskId ? "explicit" : task.status === "QUEUED" ? "latest-queued"
      : TERMINAL_STATUSES.includes(task.status) ? "latest-terminal" : "active";
    if (TERMINAL_STATUSES.includes(task.status)) {
      this.logger.info({
        event: "task.cancel.ignored", outcome: "discarded", taskId: task.id, selection, status: task.status,
      }, "Cancel request targeted a task that was already terminal");
      return task;
    }
    if (task.status === "QUEUED") {
      const cancelled = this.database.updateTask(task.id, {
        status: "CANCELLED",
        phase: "已在队列中取消",
        finishedAt: now(),
      });
      const context = this.submissions.get(task.id);
      if (context) await context.reporter.finish(taskProgress(cancelled), "任务已取消。").catch(() => undefined);
      this.submissions.delete(task.id);
      const summary = this.database.runtimeSummary();
      this.logger.info({
        event: "task.cancel.completed", outcome: "cancelled", taskId: task.id, selection,
        previousStatus: task.status, activeTasks: summary.activeTasks, queuedTasks: summary.queuedTasks,
      }, "Queued task cancelled");
      return cancelled;
    }
    const updated = this.database.updateTask(task.id, { status: "CANCEL_REQUESTED", phase: "正在请求 Codex 停止" });
    const summary = this.database.runtimeSummary();
    this.logger.info({
      event: "task.cancel.requested", outcome: "started", taskId: task.id, selection,
      previousStatus: task.status, activeTasks: summary.activeTasks, queuedTasks: summary.queuedTasks,
    }, "Active task cancellation requested");
    if (this.pendingResume?.taskId === task.id) this.pendingResume.controller.abort();
    const taskApproval = [...this.taskCapabilityApprovals.values()].find((pending) => pending.taskId === task.id);
    if (taskApproval) {
      this.settleTaskCapabilityApproval(taskApproval, false, "ORPHANED");
      return updated;
    }
    const runtime = this.active?.taskId === task.id ? this.active : null;
    if (runtime) {
      runtime.cancelRequested = true;
      for (const pending of runtime.pendingApprovals.values()) {
        clearTimeout(pending.timer);
        await this.respondToApproval(pending, false).catch(() => undefined);
      }
      runtime.pendingApprovals.clear();
      this.database.orphanPendingApprovals(task.id);
      if (runtime.turnId) await this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
      runtime.context?.reporter.update(taskProgress(updated));
    }
    return updated;
  }

  async approve(...args: Parameters<TaskOrchestrator["approveAdmitted"]>): Promise<ApprovalResult> {
    const operation = () => this.approveAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async approveAdmitted(senderId: string, id: string, code: string, allow: boolean): Promise<ApprovalResult> {
    const taskCapability = this.taskCapabilityApprovals.get(id);
    if (taskCapability) {
      const record = this.database.getApproval(id);
      if (!record || record.senderId !== senderId || record.taskId !== taskCapability.taskId) {
        return { ok: false, message: "审批不存在、已失效或不属于当前用户。" };
      }
      if (record.summaryHash !== sha256(record.summary)) return { ok: false, message: "审批摘要校验失败，已拒绝处理。" };
      if (new Date(record.expiresAt).getTime() <= Date.now()) {
        this.settleTaskCapabilityApproval(taskCapability, false, "EXPIRED");
        return { ok: false, message: "审批已过期并自动拒绝。" };
      }
      const suppliedHash = sha256(`${id}:${code}`);
      if (!secureHashEqual(suppliedHash, record.tokenHash)) {
        taskCapability.failedAttempts += 1;
        if (taskCapability.failedAttempts >= 5) {
          this.settleTaskCapabilityApproval(taskCapability, false, "EXPIRED");
          return { ok: false, message: "一次性码连续错误次数过多，审批已自动拒绝。" };
        }
        return { ok: false, message: "一次性码错误。" };
      }
      if (!this.database.resolveApproval(id, senderId, record.tokenHash, allow ? "APPROVED" : "DENIED")) {
        return { ok: false, message: "一次性码错误，或审批已处理。" };
      }
      return this.applyRecordedApproval(record, () => this.settleTaskCapabilityApproval(taskCapability, allow), true);
    }
    const pending = this.active?.pendingApprovals.get(id);
    const record = this.database.getApproval(id);
    if (!pending || !record || record.senderId !== senderId || record.taskId !== this.active?.taskId) {
      return { ok: false, message: "审批不存在、已失效或不属于当前用户。" };
    }
    if (record.requestType === "user-input") return { ok: false, message: "该请求需要使用 /answer 回答，不能用 /approve。" };
    if (record.summaryHash !== sha256(record.summary)) return { ok: false, message: "审批摘要校验失败，已拒绝处理。" };
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      await this.expireApproval(pending);
      return { ok: false, message: "审批已过期并自动拒绝。" };
    }
    const suppliedHash = sha256(`${id}:${code}`);
    if (!secureHashEqual(suppliedHash, record.tokenHash)) {
      pending.failedAttempts += 1;
      if (pending.failedAttempts >= 5) {
        await this.expireApproval(pending);
        return { ok: false, message: "一次性码连续错误次数过多，审批已自动拒绝。" };
      }
      return { ok: false, message: "一次性码错误。" };
    }
    const resolved = this.database.resolveApproval(id, senderId, record.tokenHash, allow ? "APPROVED" : "DENIED");
    if (!resolved) return { ok: false, message: "一次性码错误，或审批已处理。" };
    clearTimeout(pending.timer);
    this.active.pendingApprovals.delete(id);
    return this.applyRecordedApproval(record, async () => { await this.respondToApproval(pending, allow); this.resumeAfterApproval(); });
  }

  async approveFromCard(...args: Parameters<TaskOrchestrator["approveFromCardAdmitted"]>): Promise<ApprovalResult> {
    const operation = () => this.approveFromCardAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async approveFromCardAdmitted(senderId: string, id: string, allow: boolean, onRecorded?: () => Promise<void>): Promise<ApprovalResult> {
    const taskCapability = this.taskCapabilityApprovals.get(id);
    if (taskCapability) {
      const record = this.database.getApproval(id);
      if (!record || record.senderId !== senderId || record.taskId !== taskCapability.taskId) {
        return { ok: false, message: "审批不存在、已失效或不属于当前用户。" };
      }
      if (record.summaryHash !== sha256(record.summary)) return { ok: false, message: "审批摘要校验失败，已拒绝处理。" };
      if (new Date(record.expiresAt).getTime() <= Date.now()) {
        this.settleTaskCapabilityApproval(taskCapability, false, "EXPIRED");
        return { ok: false, message: "审批已过期并自动拒绝。" };
      }
      if (!this.database.resolveApproval(id, senderId, record.tokenHash, allow ? "APPROVED" : "DENIED")) {
        return { ok: false, message: "审批已处理或已失效。" };
      }
      clearTimeout(taskCapability.timer);
      return this.applyRecordedApproval(record, () => this.settleTaskCapabilityApproval(taskCapability, allow), true, onRecorded);
    }
    const pending = this.active?.pendingApprovals.get(id);
    const record = this.database.getApproval(id);
    if (!pending || !record || record.senderId !== senderId || record.taskId !== this.active?.taskId) {
      return { ok: false, message: "审批不存在、已失效或不属于当前用户。" };
    }
    if (record.requestType === "user-input") return { ok: false, message: "该请求需要文字回答，不能使用审批按钮。" };
    if (record.summaryHash !== sha256(record.summary)) return { ok: false, message: "审批摘要校验失败，已拒绝处理。" };
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      await this.expireApproval(pending);
      return { ok: false, message: "审批已过期并自动拒绝。" };
    }
    const resolved = this.database.resolveApproval(id, senderId, record.tokenHash, allow ? "APPROVED" : "DENIED");
    if (!resolved) return { ok: false, message: "审批已处理或已失效。" };
    clearTimeout(pending.timer);
    this.active.pendingApprovals.delete(id);
    return this.applyRecordedApproval(record, async () => { await this.respondToApproval(pending, allow); this.resumeAfterApproval(); }, false, onRecorded);
  }

  private async applyRecordedApproval(
    record: ApprovalRecord,
    apply: () => void | Promise<void>,
    local = false,
    onRecorded?: () => Promise<void>,
  ): Promise<ApprovalResult> {
    // Decision and application are separate durable facts. Receipt failure
    // cannot revoke the user's already committed decision or cause replay.
    try { await onRecorded?.(); } catch (error) {
      this.logger.warn({ approvalId: record.id, error: safeError(error) }, "Approval receipt failed after recording decision");
    }
    if (!this.database.claimApprovalApplication(record.id)) return { ok: false, decisionRecorded: true, message: "决定已记录，不会重复应用；请查看任务状态。" };
    try {
      const current = this.database.getTask(record.taskId);
      if (!current || TERMINAL_STATUSES.includes(current.status) || current.status === "CANCEL_REQUESTED") {
        throw new AgentResponseFailure("Task ended before recorded decision could be submitted", "not-sent");
      }
      await apply();
      this.database.finishApprovalApplication(record.id, local ? "APPLIED" : "DISPATCHED");
      this.database.audit("approval.application", record.senderId, record.taskId, { approvalId: record.id, status: local ? "APPLIED" : "DISPATCHED" });
      return { ok: true, decisionRecorded: true, message: local ? "决定已应用于本任务工具授权；实际执行结果请查看任务状态。" : "决定已提交执行器；这不代表操作执行成功，请查看任务状态。" };
    } catch (error) {
      const status = error instanceof AgentResponseFailure && error.kind === "not-sent" ? "FAILED" : "UNCERTAIN";
      this.database.finishApprovalApplication(record.id, status);
      this.database.audit("approval.application", record.senderId, record.taskId, { approvalId: record.id, status });
      if (this.active?.taskId === record.taskId && !TERMINAL_STATUSES.includes(this.database.getTask(record.taskId)!.status)) {
        const task = this.database.updateTask(record.taskId, { phase: status === "FAILED" ? "审批决定未能提交执行器" : "审批决定提交结果待核对" });
        this.active.task = task;
        this.submissions.get(task.id)?.reporter.update(taskProgress(task));
      }
      return { ok: false, decisionRecorded: true, message: status === "FAILED" ? "决定已记录，但未能提交执行器。不会自动重试，请核对任务。" : "决定已记录，执行器是否接收尚不确定。不会重复提交，请核对任务。" };
    }
  }

  async answer(...args: Parameters<TaskOrchestrator["answerAdmitted"]>): Promise<ApprovalResult> {
    const operation = () => this.answerAdmitted(...args);
    return this.options.admissionGate ? this.options.admissionGate.run(operation) : operation();
  }

  private async answerAdmitted(senderId: string, id: string, code: string, answer: string): Promise<ApprovalResult> {
    const pending = this.active?.pendingApprovals.get(id);
    const record = this.database.getApproval(id);
    if (!pending || !pending.questions || !record || record.senderId !== senderId || record.taskId !== this.active?.taskId) {
      return { ok: false, message: "问题不存在、已失效或不属于当前用户。" };
    }
    if (answer.length > this.config.limits.maxPromptChars) return { ok: false, message: "回答内容过长。" };
    if (record.summaryHash !== sha256(record.summary)) return { ok: false, message: "问题摘要校验失败，已拒绝处理。" };
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      await this.expireApproval(pending);
      return { ok: false, message: "问题已过期。" };
    }
    let answers: Record<string, { answers: string[] }>;
    try {
      answers = parseMultiAnswer(pending.questions, answer);
    } catch (error) {
      return { ok: false, message: safeError(error) };
    }
    const suppliedHash = sha256(`${id}:${code}`);
    if (!secureHashEqual(suppliedHash, record.tokenHash)) {
      pending.failedAttempts += 1;
      if (pending.failedAttempts >= 5) {
        await this.expireApproval(pending);
        return { ok: false, message: "一次性码连续错误次数过多，问题已关闭。" };
      }
      return { ok: false, message: "一次性码错误。" };
    }
    const resolved = this.database.resolveApproval(id, senderId, record.tokenHash, "APPROVED");
    if (!resolved) return { ok: false, message: "一次性码错误，或问题已处理。" };
    clearTimeout(pending.timer);
    this.active.pendingApprovals.delete(id);
    return this.applyRecordedApproval(record, async () => { await this.agent.respondToRequest(pending.request, { decision: "answer", answers }); this.resumeAfterApproval(); });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.accepting && !this.options.admissionGate?.paused) {
        const task = this.database.nextQueuedTask();
        if (!task) break;
        const execute = async () => { await this.options.runtimeGuard?.(); await this.execute(task); };
        await (this.options.admissionGate ? this.options.admissionGate.run(execute) : execute());
      }
    } finally {
      this.draining = false;
    }
  }

  private kickDrain(): void {
    if (this.draining || this.drainPromise || this.options.admissionGate?.paused) return;
    const operation = this.drain();
    this.drainPromise = operation;
    void operation.finally(() => {
      if (this.drainPromise === operation) this.drainPromise = null;
      if (this.accepting && !this.options.admissionGate?.paused && this.database.nextQueuedTask()) this.kickDrain();
    }).catch((error) => this.logger.error({ error: safeError(error) }, "Task queue loop failed"));
  }

  private assertExecutionMayContinue(taskId: string): void {
    const task = this.database.getTask(taskId);
    if (!this.accepting || task?.status === "CANCEL_REQUESTED" || task?.status === "CANCELLED") {
      throw new TaskExecutionCancelled("任务在准备阶段被停止");
    }
  }

  private taskApprovalTools(project: ProjectRecord): string[] {
    const result: string[] = [];
    for (const [serverName, server] of Object.entries(project.mcpServers)) {
      if (!server.enabled) continue;
      if (server.approvalMode === "task") {
        result.push(`${serverName}/*`);
        continue;
      }
      for (const [toolName, tool] of Object.entries(server.tools)) {
        if (tool.enabled && tool.approvalMode === "task") result.push(`${serverName}/${toolName}`);
      }
    }
    return result.sort();
  }

  private async requestTaskCapabilityApproval(
    task: TaskRecord,
    session: SessionRecord,
    context: SubmissionContext | null,
    tools: string[],
  ): Promise<boolean> {
    if (tools.length === 0) return true;
    if (!context) throw new Error("任务需要外部工具审批，但当前没有可验证的企微回复通道");
    const id = approvalId();
    const code = oneTimeCode();
    const createdAt = now();
    const visibleTools = tools.slice(0, 20).map((tool) => inlineCode(tool));
    const summary = truncateUtf8(sectionStack([
      "**本任务请求使用需逐任务确认的外部工具**",
      visibleTools.join("、"),
      tools.length > visibleTools.length ? `另有 ${tools.length - visibleTools.length} 个工具，完整范围已写入任务策略摘要。` : null,
      "批准后本任务才会开始；拒绝或超时会停止任务。",
    ]), 4_000);
    const record: ApprovalRecord = {
      id,
      taskId: task.id,
      senderId: task.senderId,
      serverRequestId: `task-capabilities:${task.id}`,
      requestType: "task-capabilities",
      summary,
      summaryHash: sha256(summary),
      tokenHash: sha256(`${id}:${code}`),
      status: "PENDING",
      createdAt,
      expiresAt: new Date(Date.now() + this.config.limits.approvalTtlMs).toISOString(),
      resolvedAt: null,
    };
    this.database.createApproval(record);
    let resolve!: (allow: boolean) => void;
    const decision = new Promise<boolean>((done) => { resolve = done; });
    const timer = setTimeout(() => {
      const pending = this.taskCapabilityApprovals.get(id);
      if (pending) this.settleTaskCapabilityApproval(pending, false, "EXPIRED");
    }, this.config.limits.approvalTtlMs);
    timer.unref();
    const pending: TaskCapabilityApproval = {
      record, taskId: task.id, timer, failedAttempts: 0, settled: false, resolve,
    };
    this.taskCapabilityApprovals.set(id, pending);
    const waiting = this.database.updateTask(task.id, { status: "WAITING_APPROVAL", phase: "等待外部工具任务授权" });
    const command = compactRows([
      `允许　${inlineCode(`/approve ${id} ${code}`)}`,
      `拒绝　${inlineCode(`/deny ${id} ${code}`)}`,
    ]);
    const approvalMessage = sectionStack([
      summary,
      `**请在 ${approvalDuration(this.config.limits.approvalTtlMs)}内确认**  \n${command}`,
    ]);
    const card = this.interactions?.approval(record, session, summary);
    const approvalDelivery = await context.reporter.urgent(taskProgress(waiting, approvalMessage), card ?? undefined);
    this.database.audit("approval.delivery", null, task.id, { approvalId: id, ...approvalDelivery });
    let approvalDelivered = approvalDelivery.textAcked;
    let approvalDeliveryUncertain = !approvalDelivered && !context.reporter.fallbackSafe;
    if (!approvalDelivered && context.reporter.fallbackSafe && context.channel.hasFallback) {
      try {
        await trackedSend(this.database, { intentId: `approval:${id}:prompt`, taskId: task.id, artifactId: null, channelKind: "response-url-approval" }, () => context.channel.sendFallback(renderProgressMessage(taskProgress(waiting, approvalMessage), this.config.wecom.statusSymbols)));
        approvalDelivered = true;
      } catch (error) {
        approvalDeliveryUncertain = (deliveryFailureKind(error) ?? "uncertain") === "uncertain";
        this.logger.warn({ taskId: task.id, approvalId: id, error: safeError(error) }, "Could not deliver task capability approval through response URL");
      }
    }
    if (!approvalDelivered) {
      if (approvalDeliveryUncertain) {
        this.logger.warn({ taskId: task.id, approvalId: id }, "Task capability approval delivery is uncertain; waiting for expiry without duplicating it");
      } else if (this.config.wecom.proactiveSend) {
        try {
          const intentId = `approval:${id}:prompt`;
          const target = targetForTask(this.config, this.database, task.id, task.senderId);
          await trackedSend(this.database, { intentId, taskId: task.id, artifactId: null, channelKind: "proactive-approval" }, async () => {
            requireAccepted(await this.wecom.send({ kind: "proactive-markdown",
              target,
              tracking: { kind: "durable", intentId, taskId: task.id, artifactId: null },
              markdown: renderProgressMessage(taskProgress(waiting, approvalMessage), this.config.wecom.statusSymbols) }));
          });
        } catch (error) {
          this.logger.warn({ taskId: task.id, approvalId: id, error: safeError(error) }, "Could not deliver task capability approval");
          if ((deliveryFailureKind(error) ?? "uncertain") === "uncertain") {
            this.logger.warn({ taskId: task.id, approvalId: id }, "Task capability approval proactive delivery is uncertain; waiting for expiry without duplicating it");
          } else {
            this.settleTaskCapabilityApproval(pending, false, "EXPIRED");
          }
        }
      } else {
        this.settleTaskCapabilityApproval(pending, false, "EXPIRED");
      }
    }
    this.database.audit("approval.task_capabilities_requested", null, task.id, {
      approvalId: id,
      toolsDigest: sha256(tools.join("\n")),
      toolCount: tools.length,
    });
    return decision;
  }

  private settleTaskCapabilityApproval(
    pending: TaskCapabilityApproval,
    allow: boolean,
    unresolvedStatus?: "EXPIRED" | "ORPHANED",
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    clearTimeout(pending.timer);
    this.taskCapabilityApprovals.delete(pending.record.id);
    if (unresolvedStatus === "EXPIRED") this.database.expireApproval(pending.record.id);
    if (unresolvedStatus === "ORPHANED") this.database.orphanPendingApprovals(pending.taskId);
    pending.resolve(allow);
  }

  private async execute(initialTask: TaskRecord): Promise<void> {
    const executionStartedAt = Date.now();
    const timingLogger = this.logger.child({ taskId: initialTask.id, configRevision: initialTask.configRevision });
    const measure = <T>(phase: string, operation: () => Promise<T>): Promise<T> =>
      measureDiagnosticStage(timingLogger, "task.preparation.stage", phase, operation);
    this.logger.info({
      event: "task.execution.started",
      outcome: "started",
      taskId: initialTask.id,
      project: initialTask.projectAlias,
      mode: initialTask.mode,
    }, "Task execution started");
    const context = this.submissions.get(initialTask.id) ?? null;
    let runtime: ActiveRuntime | null = null;
    let resultArtifact: ArtifactRecord | null = null;
    let patchArtifact: ArtifactRecord | null = null;
    let worktree: WorktreeResult | null = null;
    let workspace: SessionWorkspace | null = null;
    let patchAttempted = false;
    let stopTurnReconciliation: (() => void) | null = null;
    let turnStartAttempted = false;
    const draftArtifacts: ArtifactRecord[] = [];
    try {
      let task = this.database.updateTask(initialTask.id, {
        status: "PREPARING",
        phase: "正在准备项目与附件",
        startedAt: now(),
      });
      context?.reporter.update(taskProgress(task));
      const session = this.database.getSession(task.sessionId);
      if (!session) throw new Error("任务会话不存在");
      const project = this.projects.get(task.projectAlias);
      requireAgentFeatures(this.agent, ["modelSelection", "skills", ...(task.mode === "edit" ? ["writeSandbox"] : [])]);
      if (this.config.codex.networkAccess && project.networkAccess) requireAgentFeatures(this.agent, ["networkPolicy"]);
      if (Object.values(project.mcpServers).some((server) => server.enabled)) requireAgentFeatures(this.agent, ["mcp"]);
      if (Object.values(project.plugins).some((plugin) => plugin.enabled)) requireAgentFeatures(this.agent, ["plugins"]);
      await measure("codex-initialize", () => this.agent.start());
      const models = await measure("model-list", () => this.agent.listModels());
      this.lastModels = models;
      const model = validateModelSelection(models, { model: task.model, reasoningEffort: task.reasoningEffort });
      const serviceTierForTurn = resolveTurnServiceTier(this.config.codex.serviceTier, model);
      if (this.config.codex.serviceTier === "priority" && serviceTierForTurn === "default") {
        timingLogger.warn({ event: "codex.service_tier.fast_unavailable", model: task.model }, "Using standard speed for this owner turn");
      }
      this.assertExecutionMayContinue(task.id);
      const taskApprovalTools = this.taskApprovalTools(project);
      if (taskApprovalTools.length > 0) {
        const approved = await measure("capability-approval-wait",
          () => this.requestTaskCapabilityApproval(task, session, context, taskApprovalTools));
        if (!approved) throw new TaskExecutionCancelled("本任务的外部工具授权被拒绝或已过期");
        this.assertExecutionMayContinue(task.id);
        task = this.database.updateTask(task.id, { status: "PREPARING", phase: "外部工具授权通过，正在继续准备" });
        context?.reporter.update(taskProgress(task));
      }
      const outputDir = this.artifacts.outputDirectory(task.id);
      task = this.database.updateTask(task.id, {
        phase: this.database.activeWorkspace(session.id)
          ? "正在验证并复用会话工作区"
          : task.mode === "edit" ? "正在创建会话编辑工作区" : "正在准备项目目录",
      });
      context?.reporter.update(taskProgress(task));
      const acquiredWorkspace = await measure("workspace-acquire",
        () => this.sessionWorkspaces.acquire(task, session, project));
      const cwd = acquiredWorkspace.cwd;
      workspace = acquiredWorkspace.workspace;
      worktree = acquiredWorkspace.worktree;
      const sourceDirty = worktree?.sourceDirty ?? false;
      const baseCommit = worktree?.baseCommit ?? null;
      task = this.database.getTask(task.id) ?? task;
      this.assertExecutionMayContinue(task.id);
      const discoveredSkills = await measure("skills-discovery", () => this.agent.listSkills(project.root));
      const workspaceNote = this.database.peekWorkspaceNote(session.id);
      const prepared = await measure("input-preparation", () => prepareTaskInput(
        this.config,
        task,
        session,
        project,
        this.database.taskAttachments(task.id),
        this.extractor,
        discoveredSkills,
        workspaceNote,
      ));
      const source = await workflowSource(project, cwd, prepared.skill);
      if (prepared.skill) requireAgentFeatures(this.agent, ["structuredOutput"]);
      if (source.note) prepared.inputs.push({ kind: "text", text: source.note });
      this.database.audit("task.workflow.source", session.senderId, task.id, {
        skillName: prepared.skill?.name ?? null, pluginId: prepared.skill?.pluginId ?? null,
        skillHash: source.skillHash, workspaceSkillHash: source.workspaceSkillHash,
        currentRulesHash: source.currentRulesHash, executionRulesHash: source.executionRulesHash,
      });
      if (prepared.inputs.some((input) => input.kind === "localImage")) requireAgentFeatures(this.agent, ["images"]);
      if (prepared.inputs.some((input) => input.kind === "skill")) requireAgentFeatures(this.agent, ["skills"]);
      this.assertExecutionMayContinue(task.id);
      task = this.database.updateTask(task.id, { phase: "正在连接会话的 Codex Thread" });
      context?.reporter.update(taskProgress(task, prepared.extracted.length ? `已加载 ${prepared.extracted.length} 个附件` : undefined));
      const selectedSkill = prepared.skill
        ? { name: prepared.skill.name, pluginId: prepared.skill.pluginId }
        : null;
      const retry = this.database.taskAuditDetail(task.id, "task.retry.requested");
      if (retry?.freshConversation === true) prepared.inputs.push({ kind: "text", text: `The user explicitly requested a new Codex conversation to recover preflight-blocked task ${String(retry.originalTaskId)}. Only its original request and attachments are replayed. Earlier conversation context is not present; ask for any required missing business context. Do not assume prior approvals carry over.` });
      const threadOptions: AgentConversationOptions = {
        diagnosticTaskId: task.id,
        cwd,
        skillSourceCwd: project.root,
        mode: task.mode,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        networkAccess: this.config.codex.networkAccess && project.networkAccess,
        allowedSkills: project.skills,
        selectedSkills: selectedSkill ? [selectedSkill] : [],
        allowedMcpServers: project.mcpServers,
        allowedPlugins: project.plugins,
      };
      let acquiredThread;
      const controller = new AbortController();
      this.pendingResume = { taskId: task.id, controller };
      try {
        acquiredThread = await this.threadBindings.acquire(
          task,
          session,
          cwd,
          task.runtimePolicyDigest ?? task.policyDigest,
          {
            freshConversation: retry?.freshConversation === true,
            restoreArchived: true,
            writerWait: {
              signal: controller.signal, timeoutMs: this.config.codex.turnTimeoutMs,
              onWait: () => {
                const waiting = this.database.updateTask(task.id, { phase: "正在等待原 Codex 会话释放" });
                context?.reporter.update(taskProgress(waiting, "释放后将自动继续，无需重发。可用 /cancel 取消等待。"));
              },
            },
            resume: (threadId) => measure("thread-resume", () => this.agent.resumeConversation(threadId, threadOptions)),
            start: () => measure("thread-start", () => this.agent.createConversation(threadOptions)),
          },
        );
      } catch (error) {
        if (controller.signal.aborted && !isAgentAcknowledgementUncertain(error)) throw new TaskExecutionCancelled();
        if (isAgentActiveWriterError(error)) {
          throw new TaskPreflightError("ACTIVE_WRITER_BEFORE_TURN",
            `原 Codex 会话被其他客户端占用，自动等待已超时，本条未启动模型。占用结束后发 /retry ${task.id} 可恢复原请求。${task.mode === "analyze" && !workspace ? `或发 /retry ${task.id} new 新建上下文（只携带本条请求及附件，原会话保留）。` : "原会话和工作区已保留。"}`);
        }
        if (error instanceof AgentOperationError && error.kind === "conversation-archived") {
          throw new TaskPreflightError("ARCHIVED_THREAD_RESTORE_FAILED",
            `无法自动恢复原 Codex 会话，本条未启动模型。原会话保留，可在 Codex 中核对归档状态后发 /retry ${task.id}。`);
        }
        throw error;
      } finally {
        this.pendingResume = null;
      }
      const threadId = acquiredThread.conversationId;
      task = acquiredThread.task;
      if (prepared.skill || Object.values(project.mcpServers).some((policy) => policy.enabled && policy.required)) {
        const providers = await measure("tool-preflight", () => preflightToolProviders(this.agent, threadId, project, {
          assertContinue: () => this.assertExecutionMayContinue(task.id),
        }));
        this.database.audit("task.capability.preflight", session.senderId, task.id, {
          providers: providers.map(({ name, pluginId, status, catalogFailed, toolNames }) => ({ name, pluginId, status, catalogFailed, toolCount: toolNames.length })),
        });
        prepared.inputs.push({ kind: "text", text: `Tool connection snapshot (not proof of business access): ${providers.length
          ? providers.map((item) => `${item.pluginId ?? "standalone"}::${item.name}: ${item.status}, ${item.toolNames.length} tools${item.catalogFailed ? ", catalog failed" : ""}`).join("; ")
          : "Inspection unavailable; do not assume that providers are connected"}. Use available first-party tools before considering a browser fallback. Do not bypass browser security or capability restrictions.` });
      }
      const confirmedSource = await workflowSource(project, cwd, prepared.skill);
      if (confirmedSource.skillHash !== source.skillHash || confirmedSource.currentRulesHash !== source.currentRulesHash) {
        throw new TaskPreflightError("WORKFLOW_SOURCE_CHANGED", "准备期间流程文件发生变化，本条尚未启动模型；请重试以读取当前版本。");
      }
      this.assertExecutionMayContinue(task.id);
      task = this.database.updateTask(task.id, { status: "RUNNING", phase: "Codex 正在执行" });
      context?.reporter.update(taskProgress(task));

      let resolveDone!: (outcome: TurnOutcome) => void;
      const done = new Promise<TurnOutcome>((resolve) => { resolveDone = resolve; });
      runtime = {
        structuredWorkflow: prepared.skill !== null,
        selectedSkill,
        taskId: task.id,
        task,
        session,
        project,
        cwd,
        allowedImagePaths: new Set(prepared.extracted.flatMap((item) => item.imagePath ? [path.resolve(item.imagePath)] : [])),
        threadId,
        turnId: null,
        serviceTierForTurn,
        firstAgentActivityStartedAt: performance.now(),
        context,
        finalMessages: new Map(),
        documentPlanned: false,
        activityItems: new Map(),
        lastError: null,
        policyViolation: null,
        cancelRequested: false,
        pendingApprovals: new Map(),
        mcpRecoveryAttempted: false,
        mcpRecovery: null,
        restartCodexAfterSettlement: false,
        done,
        resolveDone,
        settled: false,
        terminalConfirmed: false,
      };
      this.active = runtime;
      // Persist intent before calling the adapter: absence of turnId is never proof of non-execution.
      this.database.audit("task.turn.start_intent", session.senderId, task.id,
        serviceTierForTurn ? { serviceTierForTurn } : {});
      turnStartAttempted = true;
      const handle = await measure("turn-start", () => this.agent.beginTurn({
        diagnosticTaskId: task.id,
        conversationId: threadId,
        cwd,
        mode: task.mode,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        networkAccess: this.config.codex.networkAccess && project.networkAccess,
        allowedSkills: project.skills,
        selectedSkills: selectedSkill ? [selectedSkill] : [],
        allowedMcpServers: project.mcpServers,
        allowedPlugins: project.plugins,
        inputs: prepared.inputs,
        writableRoots: task.mode === "edit" ? [cwd] : [],
        ...(serviceTierForTurn ? { serviceTierForTurn } : {}),
        ...(prepared.skill ? { outputSchema: WORKFLOW_OUTPUT_SCHEMA } : {}),
      }));
      if (workspaceNote) this.database.acknowledgeWorkspaceNote(session.id, workspaceNote);
      runtime.turnId = handle.turnId;
      runtime.task = this.database.updateTask(task.id, { codexTurnId: handle.turnId });
      stopTurnReconciliation = this.startTurnTerminalReconciliation(runtime);
      if (runtime.cancelRequested || runtime.policyViolation) {
        await this.agent.interruptTurn(runtime.threadId, handle.turnId).catch(() => undefined);
      }

      const timeout = new Promise<TurnOutcome>((resolve) => {
        const timer = setTimeout(() => resolve({ status: "failed", error: "任务执行超时" }), this.config.codex.turnTimeoutMs);
        timer.unref();
        runtime!.done.finally(() => clearTimeout(timer)).catch(() => undefined);
      });
      let timedOut = false;
      let outcome = await Promise.race([runtime.done, timeout]);
      if (outcome.error === "任务执行超时" && !runtime.settled) {
        timedOut = true;
        runtime.cancelRequested = true;
        await this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
        let graceTimer: NodeJS.Timeout | null = null;
        const grace = new Promise<TurnOutcome>((resolve) => {
          graceTimer = setTimeout(() => resolve({ status: "failed", error: "任务执行超时，Codex 未及时确认停止" }), 10_000);
        });
        outcome = await Promise.race([
          runtime.done,
          grace,
        ]);
        if (graceTimer) clearTimeout(graceTimer);
      }

      if (outcome.status === "completed" && runtime.turnId
        && ![...runtime.finalMessages.values()].some((message) => message.completed && message.phase === "final_answer")) {
        const inspected = await this.agent.inspectTurn(runtime.threadId, runtime.turnId, "full").catch(() => null);
        if (inspected?.status === "completed") {
          for (const item of inspected.items) {
            const violation = this.policyViolation(runtime, item);
            if (violation) { runtime.policyViolation = violation; break; }
            if (item.type === "agentMessage") {
              runtime.finalMessages.set(item.id, { text: item.text, phase: item.phase, completed: true });
            }
          }
        }
      }
      const endedAt = now();
      let status: TaskStatus;
      let result: string;
      let errorText: string | null = null;
      let completedPhase = "回复已完成，请核对结果";
      if (runtime.policyViolation) {
        status = "FAILED";
        errorText = runtime.policyViolation;
        result = `任务因安全策略终止：${runtime.policyViolation}`;
      } else if (timedOut) {
        status = runtime.terminalConfirmed ? "FAILED" : "NEEDS_RECONCILIATION";
        errorText = publicErrorMessage(outcome.error ?? "任务执行超时");
        result = runtime.terminalConfirmed ? `任务未完成：${errorText}` : "任务停止状态尚未得到执行器确认，需核对后再继续；不会自动重试。";
      } else if (runtime.cancelRequested || outcome.status === "interrupted") {
        status = "CANCELLED";
        result = "任务已停止。会话编辑工作区（如已创建）会保留，便于继续处理或人工检查。";
      } else if (outcome.status === "completed") {
        status = "SUCCEEDED";
        result = finalText(runtime);
        if (runtime.structuredWorkflow) {
          const workflow = parseWorkflowResult(result);
          for (const file of workflow.artifacts) draftArtifacts.push(await this.artifacts.writeDraft(task.id, file.filename, file.content));
          completedPhase = workflowPhase(workflow.status);
          result = [workflow.summary, workflow.nextAction ? `下一步：${workflow.nextAction}` : "",
            draftArtifacts.length ? `已保存 ${draftArtifacts.length} 份草稿文件；草稿生成不表示已经提交或执行。` : ""].filter(Boolean).join("\n\n");
          this.database.audit("task.workflow.outcome", session.senderId, task.id, {
            status: workflow.status, source: "agent-report", artifactIds: draftArtifacts.map((file) => file.id),
          });
        }
      } else {
        status = "FAILED";
        errorText = publicErrorMessage(outcome.error ?? runtime.lastError ?? "Codex 执行失败");
        result = `任务未完成：${errorText}`;
      }
      task = this.database.updateTask(task.id, { status: "RUNNING", phase: "正在整理结果与本地产物" });
      runtime.task = task;
      context?.reporter.update(taskProgress(task));
      const completedTask: TaskRecord = {
        ...task,
        status,
        phase: status === "SUCCEEDED" ? completedPhase : status === "CANCELLED" ? "已停止" : "执行失败",
        resultText: result,
        errorText,
        finishedAt: endedAt,
        deliveryStatus: "PENDING",
        updatedAt: endedAt,
      };
      if (worktree && workspace && task.mode === "edit") {
        patchAttempted = true;
        try {
          const diff = await this.worktrees.createDiffArtifact(worktree, outputDir);
          if (diff) patchArtifact = await this.artifacts.registerFile(completedTask.id, diff.path, "text/x-diff");
          workspace = this.sessionWorkspaces.markSnapshot(
            workspace.id,
            completedTask.id,
            patchArtifact?.id ?? null,
            diff !== null,
          );
        } catch (error) {
          workspace = this.sessionWorkspaces.markNeedsReview(workspace.id, completedTask.id);
          throw error;
        }
      }
      resultArtifact = await this.artifacts.writeProjectResult(completedTask, result, [
        `Codex 线程：${threadId}`,
        `Codex 回合：${runtime.turnId ?? "未建立"}`,
        `Codex 模型：${task.model ?? "继承 Codex"}`,
        `推理强度：${task.reasoningEffort ?? "继承模型默认"}`,
        `配置修订：${task.configRevision}`,
        `策略摘要：${task.policyDigest}`,
        ...(workspace ? [
          `会话工作区：${workspace.path}`,
          `工作区状态：${workspace.state}`,
          `基线提交：${baseCommit ?? "未知"}`,
          `项目根目录${workspace.sourceDirtyAtCreate || sourceDirty ? "存在" : "不存在"}未提交修改`,
        ] : []),
      ]);
      task = this.database.updateTask(task.id, {
        status: completedTask.status,
        phase: completedTask.phase,
        resultText: completedTask.resultText,
        errorText: completedTask.errorText,
        finishedAt: completedTask.finishedAt,
        deliveryStatus: "PENDING",
      });
      runtime.task = task;
      await this.deliver(
        task,
        result,
        context,
        resultArtifact,
        patchArtifact,
        runtime.documentPlanned || context?.reporter.documentPlanned === true,
        draftArtifacts,
      );
      this.logger.info({
        event: "task.execution.completed",
        outcome: task.status === "SUCCEEDED" ? "succeeded" : task.status === "CANCELLED" ? "cancelled" : "failed",
        taskId: task.id,
        project: task.projectAlias,
        status: task.status,
        durationMs: Date.now() - executionStartedAt,
      }, "Task execution reached a terminal state");
    } catch (error) {
      if (error instanceof TaskPreflightError && !turnStartAttempted) {
        this.database.audit("task.preflight.blocked", initialTask.senderId, initialTask.id, { code: error.code, turnStartAttempted: false });
      }
      const publicError = publicErrorMessage(error);
      const current = this.database.getTask(initialTask.id);
      const uncertain = isAgentAcknowledgementUncertain(error);
      const cancelled = !uncertain && (error instanceof TaskExecutionCancelled || runtime?.cancelRequested || current?.status === "CANCEL_REQUESTED");
      if (cancelled) this.logger.info({
        event: "task.execution.cancelled",
        outcome: "cancelled",
        taskId: initialTask.id,
        project: initialTask.projectAlias,
        durationMs: Date.now() - executionStartedAt,
      }, "Task stopped during execution");
      else this.logger.error({
        event: "task.execution.failed",
        outcome: "failed",
        taskId: initialTask.id,
        project: initialTask.projectAlias,
        durationMs: Date.now() - executionStartedAt,
        error: diagnosticError(error),
      }, "Task execution failed");
      if (current && !TERMINAL_STATUSES.includes(current.status)) {
        const failed = this.database.updateTask(current.id, {
          status: uncertain ? "NEEDS_RECONCILIATION" : cancelled ? "CANCELLED" : "FAILED",
          phase: uncertain ? "执行器接收状态待核对" : cancelled ? "已停止" : error instanceof TaskPreflightError && !turnStartAttempted ? "准备受阻，尚未启动模型" : "执行失败",
          errorText: cancelled ? null : publicError,
          resultText: uncertain ? "任务提交结果待核对；不会自动重试，请检查原会话与执行器状态。" : cancelled ? "任务已停止。" : `任务未完成：${publicError}`,
          finishedAt: now(),
          deliveryStatus: "PENDING",
        });
        try {
          resultArtifact = await this.artifacts.writeProjectResult(failed, failed.resultText ?? "任务未完成");
          if (worktree && workspace && current?.mode === "edit" && !patchAttempted) {
            patchAttempted = true;
            try {
              const diff = await this.worktrees.createDiffArtifact(worktree, this.artifacts.outputDirectory(failed.id));
              if (diff) patchArtifact = await this.artifacts.registerFile(failed.id, diff.path, "text/x-diff");
              workspace = this.sessionWorkspaces.markSnapshot(
                workspace.id,
                failed.id,
                patchArtifact?.id ?? null,
                diff !== null,
              );
            } catch (patchError) {
              workspace = this.sessionWorkspaces.markNeedsReview(workspace.id, failed.id);
              this.logger.warn({ taskId: failed.id, error: safeError(patchError) }, "Could not create a patch for the failed task");
            }
          }
          await this.deliver(
            failed,
            failed.resultText ?? "任务未完成",
            context,
            resultArtifact,
            patchArtifact,
            (runtime?.documentPlanned ?? false) || context?.reporter.documentPlanned === true,
          );
        } catch (deliveryError) {
          this.logger.error({ taskId: failed.id, error: safeError(deliveryError) }, "Failed to persist or deliver failure result");
          this.database.updateTask(failed.id, { deliveryStatus: "FAILED" });
          context?.reporter.fail(taskProgress(failed), publicError).catch(() => undefined);
        }
      }
    } finally {
      stopTurnReconciliation?.();
      if (runtime) {
        for (const pending of runtime.pendingApprovals.values()) {
          clearTimeout(pending.timer);
          await this.respondToApproval(pending, false).catch(() => undefined);
        }
        this.database.orphanPendingApprovals(runtime.taskId);
      }
      const latestTask = this.database.getTask(initialTask.id);
      if (latestTask?.threadBindingId) {
        await this.threadBindings.releaseForTask(latestTask, runtime?.terminalConfirmed ?? false, true);
      }
      if (this.active?.taskId === initialTask.id) this.active = null;
      this.submissions.delete(initialTask.id);
      if (runtime?.restartCodexAfterSettlement && this.accepting) {
        await this.restartCodexAfterStaleTurn(initialTask.id);
      }
    }
  }

  private async deliver(
    task: TaskRecord,
    result: string,
    context: SubmissionContext | null,
    resultArtifact: ArtifactRecord,
    patchArtifact: ArtifactRecord | null,
    documentAlreadyPlanned = false,
    draftArtifacts: ArtifactRecord[] = [],
  ): Promise<void> {
    let textDelivered = false;
    let uncertain = false;
    let textDeliveryUncertain = false;
    let textQueuedForRetry = false;
    const draftNames = [...(patchArtifact ? [patchArtifact] : []), ...draftArtifacts].map(file => path.basename(file.safePath));
    const { resultPolicy, frameBudgetBytes, sizeOnly, sizeDecision, historicalPlan, resultNeedsFile, chatResult, payload: proactiveResult } =
      planTaskResult(task, result, draftNames, this.config.wecom.statusSymbols, documentAlreadyPlanned,
        this.config.wecom.proactiveSend
          ? "\n\n文件通过独立通道交付；请以文件消息或交付状态为准。"
          : `\n\n未开启主动文件发送，文件已保留；请发送 /artifacts ${task.id} 获取。`);
    this.logger.info({
      event: "task.result.delivery_planned",
      outcome: "succeeded",
      taskId: task.id,
      policyVersion: sizeOnly ? "result-policy/v2" : "result-policy/v1",
      routingMode: resultPolicy.routingMode,
      carrier: resultNeedsFile ? "file" : "inline",
      ...(sizeDecision
        ? {
            renderedBytes: sizeDecision.renderedBytes,
            limitBytes: sizeDecision.limitBytes,
            reason: sizeDecision.reason,
            documentPlanned: sizeDecision.documentPlanned,
          }
        : {
            resultBytes: historicalPlan?.analysis.utf8Bytes,
            resultLines: historicalPlan?.analysis.lineCount,
            reasons: historicalPlan?.reasons,
          }),
    }, "Task result delivery carrier selected");
    const files: ArtifactRecord[] = [
      ...(resultNeedsFile ? [resultArtifact] : []),
      ...(patchArtifact ? [patchArtifact] : []),
      ...draftArtifacts,
    ];
    const backgroundAllowed = this.config.wecom.proactiveSend && this.config.wecom.allowedUserIds.includes(task.senderId);
    // Persist the entire file batch before the final text can close its stream.
    // A restart can resume PENDING files; SENDING files are never replayed.
    if (backgroundAllowed) {
      this.database.transaction(() => {
        for (const artifact of files) {
          this.database.enqueueOutbox({
            id: opaqueId(), intentId: `${task.id}:file:${artifact.id}`,
            taskId: task.id, artifactId: artifact.id, senderId: task.senderId, kind: "file",
            payload: JSON.stringify({ path: artifact.safePath, filename: path.basename(artifact.safePath) }),
            nextAttemptAt: now(),
          });
          this.database.updateArtifactDelivery(artifact.id, "PENDING");
        }
      });
      if (resultNeedsFile) {
        this.logger.info({
          event: "task.result.document_enqueued",
          outcome: "succeeded",
          taskId: task.id,
          artifactCount: files.length,
          carrier: "file",
          reason: sizeDecision?.reason,
          reasons: historicalPlan?.reasons,
        }, "Task result document was queued for independent delivery");
      }
    }
    const finalIntent = { intentId: `${task.id}:final`, taskId: task.id, artifactId: resultNeedsFile ? null : resultArtifact.id };
    if (context) {
      try {
        await trackedSend(this.database, { ...finalIntent, channelKind: "reply-final" }, () => (
          sizeOnly
            ? context.reporter.finishPayload(taskProgress(task), proactiveResult)
            : context.reporter.finish(taskProgress(task), chatResult)
        ));
        textDelivered = true;
        if (!resultNeedsFile) this.database.updateArtifactDelivery(resultArtifact.id, "DELIVERED");
      } catch (error) {
        textDeliveryUncertain = (deliveryFailureKind(error) ?? "uncertain") === "uncertain";
        uncertain ||= textDeliveryUncertain;
        this.logger.warn({ taskId: task.id, error: safeError(error) }, "Reply-context text delivery failed");
        if (!textDeliveryUncertain && context.reporter.fallbackSafe && context.channel.hasFallback) {
          try {
            await trackedSend(this.database, { ...finalIntent, channelKind: "response-url-final" }, () => context.channel.sendFallback(proactiveResult));
            textDelivered = true;
            if (!resultNeedsFile) this.database.updateArtifactDelivery(resultArtifact.id, "DELIVERED");
          } catch (fallbackError) {
            textDeliveryUncertain = (deliveryFailureKind(fallbackError) ?? "uncertain") === "uncertain";
            uncertain ||= textDeliveryUncertain;
            this.logger.warn({ taskId: task.id, error: safeError(fallbackError) }, "Response URL text delivery failed");
          }
        }
      }
      // A completed/expired task stream is not a background media channel.
    }
    if (backgroundAllowed) {
      if (!textDelivered && !textDeliveryUncertain) {
        try {
          const outboundResult = sizeOnly ? proactiveResult : truncateUtf8(proactiveResult, frameBudgetBytes);
          const target = targetForTask(this.config, this.database, task.id, task.senderId);
          await trackedSend(this.database, { ...finalIntent, channelKind: "proactive-final" }, async () => {
            requireAccepted(await this.wecom.send({ kind: "proactive-markdown",
              target,
              tracking: { kind: "durable", intentId: finalIntent.intentId, taskId: task.id, artifactId: finalIntent.artifactId },
              markdown: outboundResult }));
          });
          textDelivered = true;
          if (!resultNeedsFile) this.database.updateArtifactDelivery(resultArtifact.id, "DELIVERED");
        } catch (error) {
          const kind = deliveryFailureKind(error) ?? "uncertain";
          if (kind === "not-sent") {
            const textOutboxId = opaqueId();
            this.database.enqueueOutbox({
              id: textOutboxId, intentId: finalIntent.intentId, taskId: task.id, artifactId: resultNeedsFile ? null : resultArtifact.id,
              senderId: task.senderId, kind: "markdown",
              payload: sizeOnly ? proactiveResult : truncateUtf8(proactiveResult, frameBudgetBytes), nextAttemptAt: now(),
            });
            textQueuedForRetry = true;
          } else if (kind === "uncertain") {
            textDeliveryUncertain = true;
            uncertain = true;
          }
          this.logger.warn({ taskId: task.id, failureKind: kind, error: safeError(error) }, "Proactive text delivery failed");
        }
      }
    }
    // File delivery is independent from text acknowledgement. An ambiguous
    // text receipt must not prevent delivery of the separately identified file.
    if (backgroundAllowed && files.length) {
      await new OutboxWorker(this.config, this.database, this.wecom, this.logger).flush(task.id);
      textDelivered ||= this.database.hasAckedSend(finalIntent.intentId);
    }
    if (!resultNeedsFile && !textDelivered) {
      this.database.updateArtifactDelivery(
        resultArtifact.id,
        textDeliveryUncertain ? "UNCERTAIN" : textQueuedForRetry ? "PENDING" : "FAILED",
      );
    }
    const fileStates = this.database.listArtifacts(task.id).filter((artifact) => files.some((file) => file.id === artifact.id));
    uncertain ||= fileStates.some((artifact) => artifact.deliveryStatus === "UNCERTAIN");
    const delivered = textDelivered && fileStates.every((artifact) => artifact.deliveryStatus === "DELIVERED");
    const failed = fileStates.some((artifact) => artifact.deliveryStatus === "FAILED")
      || (!textDelivered && !textQueuedForRetry && !textDeliveryUncertain);
    const deliveryStatus = delivered ? "DELIVERED" : uncertain ? "UNCERTAIN" : failed ? "FAILED" : "PENDING";
    this.database.updateTask(task.id, { deliveryStatus });
    this.logger.info({
      event: "task.delivery.completed",
      outcome: delivered ? "succeeded" : uncertain ? "failed" : "failed",
      taskId: task.id,
      project: task.projectAlias,
      deliveryStatus,
      artifactCount: files.length,
    }, "Task delivery attempt completed");
  }

  private publishAnswerSnapshot(runtime: ActiveRuntime, text: string, completed: boolean): void {
    // Structured JSON (including draft content) is not a user-facing streaming answer.
    if (runtime.structuredWorkflow) return;
    const profile = runtime.task.messageSnapshot?.profile;
    if (!profile || profile.result.routingMode === "legacy" || !text) return;
    const wasDocumentPlanned = runtime.documentPlanned;
    if (profile.result.routingMode === "size-only-v1") {
      runtime.documentPlanned = runtime.context?.reporter.updateAnswerSnapshot(text, runtime.documentPlanned)
        ?? runtime.documentPlanned;
      if (!wasDocumentPlanned && runtime.documentPlanned) {
        this.logger.info({
          event: "task.result.document_planned",
          outcome: "succeeded",
          taskId: runtime.taskId,
          policyVersion: "result-policy/v2",
          routingMode: profile.result.routingMode,
          limitBytes: profile.stream.contentBudgetBytes,
          reason: "MESSAGE_BYTE_LIMIT",
        }, "Task result switched to document delivery");
      }
      return;
    }
    const plan = planResultDelivery(text, profile.result, {
      frameBudgetBytes: profile.stream.contentBudgetBytes,
      documentAlreadyPlanned: wasDocumentPlanned,
      partial: !completed,
    });
    runtime.documentPlanned ||= plan.documentPlanned;
    runtime.context?.reporter.updateAnswerSnapshot(text, runtime.documentPlanned);
    if (!wasDocumentPlanned && runtime.documentPlanned) {
      this.logger.info({
        event: "task.result.document_planned",
        outcome: "succeeded",
        taskId: runtime.taskId,
        routingMode: profile.result.routingMode,
        resultBytes: plan.analysis.utf8Bytes,
        resultLines: plan.analysis.lineCount,
        reasons: plan.reasons,
      }, "Task result switched to document delivery");
    } else if (completed) {
      this.logger.debug({
        event: "task.result.analyzed",
        outcome: "succeeded",
        taskId: runtime.taskId,
        routingMode: profile.result.routingMode,
        carrier: plan.carrier,
        resultBytes: plan.analysis.utf8Bytes,
        resultLines: plan.analysis.lineCount,
        reasons: plan.reasons,
      }, "Completed result was analyzed without recording body content");
    }
  }

  private startTurnTerminalReconciliation(runtime: ActiveRuntime): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;
    let consecutiveFailures = 0;
    let nextPersistedProbeAt = performance.now() + this.turnPersistedReconciliationDelayMs;
    const stop = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const schedule = () => {
      if (stopped || runtime.settled) return;
      timer = setTimeout(() => void reconcile(), this.turnReconciliationIntervalMs);
      timer.unref();
    };
    const reconcile = async () => {
      timer = null;
      if (stopped || runtime.settled || !runtime.turnId) return;
      try {
        const summary = await this.agent.inspectTurn(runtime.threadId, runtime.turnId, "summary");
        if (stopped || runtime.settled) return;
        consecutiveFailures = 0;
        let turn = summary;
        let terminalStatus = summary?.status ?? null;
        let source = "active-app-server";
        if (!summary || summary.status === "inProgress") {
          // Starting a second app-server while the primary still owns an active
          // turn can make that observer persist the live turn as interrupted.
          // The primary thread status is therefore the safety barrier: only an
          // idle thread may be inspected from an independent process.
          const threadStatus = await this.agent.readConversationStatus(runtime.threadId);
          if (stopped || runtime.settled) return;
          if (threadStatus !== "idle") {
            schedule();
            return;
          }
          const now = performance.now();
          if (now < nextPersistedProbeAt) {
            schedule();
            return;
          }
          turn = await this.agent.inspectPersistedTurn(runtime.threadId, runtime.turnId, "full");
          nextPersistedProbeAt = performance.now() + this.turnPersistedReconciliationIntervalMs;
          if (stopped || runtime.settled) return;
          terminalStatus = turn?.status ?? null;
          source = "independent-app-server";
          if (!turn || turn.status === "inProgress") {
            schedule();
            return;
          }
          runtime.restartCodexAfterSettlement = true;
        } else {
          turn = await this.agent.inspectTurn(runtime.threadId, runtime.turnId, "full") ?? summary;
          terminalStatus = summary.status;
        }
        if (stopped || runtime.settled) return;
        if (!turn || !terminalStatus || terminalStatus === "inProgress") {
          schedule();
          return;
        }
        for (const item of turn.items) {
          const violation = this.policyViolation(runtime, item);
          if (violation) {
            runtime.policyViolation = violation;
            break;
          }
          if (item.type !== "agentMessage") continue;
          runtime.finalMessages.set(item.id, {
            text: item.text,
            phase: item.phase,
            completed: true,
          });
          if (item.phase === "final_answer") this.publishAnswerSnapshot(runtime, item.text, true);
        }
        runtime.settled = true;
        runtime.terminalConfirmed = true;
        this.database.audit("codex.turn.terminal_reconciled", null, runtime.taskId, {
          outcome: "succeeded",
          status: terminalStatus,
          reason: "terminal-notification-missed",
          source,
          itemCount: turn.items.length,
        });
        this.logger.warn({
          event: "codex.turn.terminal_reconciled",
          outcome: "succeeded",
          taskId: runtime.taskId,
          status: terminalStatus,
          reason: "terminal-notification-missed",
          source,
          itemCount: turn.items.length,
        }, "Reconciled a persisted Codex terminal turn after its completion notification was missed");
        runtime.resolveDone({
          status: runtime.policyViolation ? "failed" : terminalStatus,
          error: turn.error?.message ?? summary?.error?.message ?? runtime.lastError,
        });
        stop();
      } catch (error) {
        consecutiveFailures += 1;
        const details = {
          event: "codex.turn.reconciliation_failed",
          outcome: "failed",
          taskId: runtime.taskId,
          attempt: consecutiveFailures,
          error: diagnosticError(error),
        };
        if (consecutiveFailures === 1) this.logger.warn(details, "Could not reconcile the active Codex turn; the notification path remains authoritative");
        else this.logger.debug(details, "Codex turn reconciliation remains unavailable");
        schedule();
      }
    };
    schedule();
    void runtime.done.finally(stop);
    return stop;
  }

  private async restartCodexAfterStaleTurn(taskId: string): Promise<void> {
    const startedAt = performance.now();
    try {
      await this.agent.restart();
      this.database.audit("codex.app-server.stale_state_recovered", null, taskId, {
        outcome: "succeeded",
        reason: "independent-terminal-state",
      });
      this.logger.warn({
        event: "codex.app-server.stale_state_recovered",
        outcome: "succeeded",
        taskId,
        reason: "independent-terminal-state",
        durationMs: Math.round(performance.now() - startedAt),
      }, "Restarted Codex app-server after an independent observer proved its turn state was stale");
    } catch (error) {
      this.accepting = false;
      await this.agent.stop().catch(() => undefined);
      this.database.audit("codex.app-server.stale_state_recovery_failed", null, taskId, {
        outcome: "failed",
        reason: "independent-terminal-state",
      });
      this.logger.error({
        event: "codex.app-server.stale_state_recovery_failed",
        outcome: "failed",
        taskId,
        reason: "independent-terminal-state",
        error: diagnosticError(error),
      }, "Could not safely reset stale Codex state; new task admission has been stopped");
    }
  }

  private readonly onNotification = (notification: AgentEvent): void => {
    const runtime = this.active;
    if (!runtime || !notificationBelongsTo(runtime, notification)) return;
    // A passive observable milestone, not a claim about when server-side inference began.
    const agentActivity = notification.type === "messageDelta"
      || notification.type === "activityObserved"
      || notification.type === "planUpdated"
      || (notification.type === "itemCompleted"
        && ["agentMessage", "reasoning", "commandExecution", "mcpToolCall"].includes(notification.item.type));
    if (!runtime.settled && runtime.firstAgentActivityStartedAt !== null && agentActivity) {
      const durationMs = Math.round(performance.now() - runtime.firstAgentActivityStartedAt);
      runtime.firstAgentActivityStartedAt = null;
      this.logger.info({
        event: "task.first_agent_activity.observed", outcome: "succeeded",
        taskId: runtime.taskId, configRevision: runtime.task.configRevision,
        phase: "first-agent-activity", durationMs,
      }, "First observable agent activity after submitting the initial turn");
    }
    switch (notification.type) {
      case "protocolInvalid": {
        runtime.policyViolation = "Agent 协议事件无效，任务已停止以保留待核对状态";
        if (runtime.turnId) void this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
        this.settleRuntimeFailure(runtime, new Error(runtime.policyViolation), "Invalid agent protocol event");
        break;
      }
      case "turnStarted": {
        runtime.turnId = notification.turnId;
        runtime.context?.reporter.update(runtimeProgress(runtime, "Codex 回合已启动"));
        if (runtime.cancelRequested) void this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
        break;
      }
      case "planUpdated": {
        const activeStep = notification.plan.find((step) => step.status === "inProgress")?.step;
        const completed = notification.plan.filter((step) => step.status === "completed").map((step) => step.step);
        runtime.context?.reporter.update({ ...runtimeProgress(runtime, activeStep ?? notification.explanation ?? undefined), completedSteps: completed });
        break;
      }
      case "skillsChanged": {
        this.logger.info({ event: "codex.local_extension.skills_changed", taskId: runtime.taskId }, "Codex Skill inventory changed; continuing with Codex-native resolution");
        break;
      }
      case "hookStarted":
      case "hookCompleted": {
        this.logger.debug({ event: "codex.native_hook.activity", taskId: runtime.taskId, method: notification.type }, "Observed Codex-native Hook activity");
        break;
      }
      case "itemStarted": {
        const violation = this.policyViolation(runtime, notification.item);
        if (violation) {
          void this.abortForPolicy(runtime, violation)
            .catch((error) => this.settleRuntimeFailure(runtime, error, "Failed to abort after a policy violation"));
          break;
        }
        if (notification.item.type === "agentMessage") {
          const previous = runtime.finalMessages.get(notification.item.id);
          const message = {
            text: previous?.text || notification.item.text,
            phase: notification.item.phase,
            completed: previous?.completed ?? false,
          };
          runtime.finalMessages.set(notification.item.id, message);
          if (message.phase === "final_answer") this.publishAnswerSnapshot(runtime, message.text, false);
        }
        recordRuntimeActivity(runtime, notification.item, "started");
        const phase = phaseForItem(notification.item);
        if (phase) runtime.context?.reporter.update(runtimeProgress(runtime, phase));
        break;
      }
      case "messageDelta": {
        const previous = runtime.finalMessages.get(notification.itemId) ?? { text: "", phase: null, completed: false };
        if (previous.completed) break;
        previous.text += notification.delta;
        runtime.finalMessages.set(notification.itemId, previous);
        if (previous.phase === "final_answer") this.publishAnswerSnapshot(runtime, previous.text, false);
        break;
      }
      case "itemCompleted": {
        const violation = this.policyViolation(runtime, notification.item);
        if (violation) {
          void this.abortForPolicy(runtime, violation)
            .catch((error) => this.settleRuntimeFailure(runtime, error, "Failed to abort after a policy violation"));
          break;
        }
        if (notification.item.type === "agentMessage") {
          runtime.finalMessages.set(notification.item.id, {
            text: notification.item.text,
            phase: notification.item.phase,
            completed: true,
          });
          if (notification.item.phase === "final_answer") {
            this.publishAnswerSnapshot(runtime, notification.item.text, true);
          }
        }
        recordRuntimeActivity(runtime, notification.item, "completed");
        if (runtimeActivity(runtime).length > 0) runtime.context?.reporter.update(runtimeProgress(runtime));
        if (isDefinitelyUndeliveredMcpFailure(notification.item)
          && !runtime.mcpRecoveryAttempted
          && runtime.turnId !== null) {
          runtime.mcpRecoveryAttempted = true;
          let resolveStopped!: () => void;
          const stopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
          runtime.mcpRecovery = {
            server: notification.item.server,
            tool: notification.item.tool,
            pluginId: notification.item.pluginId,
            interruptedTurnId: runtime.turnId,
            stopped,
            resolveStopped,
          };
          void this.recoverMcpTransport(runtime)
            .catch((error) => this.settleRuntimeFailure(runtime, error, "Failed to recover an unavailable MCP transport"));
        }
        break;
      }
      case "error": {
        runtime.lastError = safeError(notification.message);
        if (!notification.willRetry) runtime.context?.reporter.update(taskProgress(runtime.task, publicErrorMessage(runtime.lastError)));
        break;
      }
      case "turnCompleted": {
        if (runtime.mcpRecovery?.interruptedTurnId === notification.turnId) {
          runtime.mcpRecovery.resolveStopped();
          break;
        }
        if (!runtime.settled) {
          runtime.settled = true;
          runtime.terminalConfirmed = true;
          runtime.resolveDone({ status: notification.status, error: notification.error ?? runtime.lastError });
        }
        break;
      }
      default:
        break;
    }
  };

  private readonly onServerRequest = (request: AgentRequest): void => {
    void this.handleServerRequest(request).catch(async (error) => {
      this.logger.error({ error: safeError(error), kind: request.kind }, "Failed to handle agent request");
      await this.agent.rejectRequest(request, "Bridge could not safely handle this request").catch(() => undefined);
    });
  };

  private readonly onCodexExit = (): void => {
    const runtime = this.active;
    if (runtime?.mcpRecovery) return;
    if (runtime && !runtime.settled) {
      runtime.settled = true;
      runtime.resolveDone({ status: "failed", error: "Codex App Server 意外退出" });
    }
  };

  private codexThreadOptions(runtime: ActiveRuntime): AgentConversationOptions {
    const selectedSkill = runtime.selectedSkill ?? (runtime.session.selectedSkill
      ? { name: runtime.session.selectedSkill, pluginId: runtime.session.selectedSkillPluginId }
      : null);
    return {
      diagnosticTaskId: runtime.taskId,
      cwd: runtime.cwd,
      skillSourceCwd: runtime.project.root,
      mode: runtime.task.mode,
      model: runtime.task.model,
      reasoningEffort: runtime.task.reasoningEffort,
      networkAccess: this.config.codex.networkAccess && runtime.project.networkAccess,
      allowedSkills: runtime.project.skills,
      selectedSkills: selectedSkill ? [selectedSkill] : [],
      allowedMcpServers: runtime.project.mcpServers,
      allowedPlugins: runtime.project.plugins,
    };
  }

  private async recoverMcpTransport(runtime: ActiveRuntime): Promise<void> {
    const recovery = runtime.mcpRecovery;
    if (!recovery || runtime.settled) return;
    runtime.task = this.database.updateTask(runtime.taskId, { phase: `MCP 服务 ${recovery.server} 连接异常，正在恢复（1/1）` });
    runtime.context?.reporter.update(taskProgress(runtime.task));
    this.logger.warn({
      event: "codex.mcp.recovery.started",
      outcome: "started",
      taskId: runtime.taskId,
      server: recovery.server,
      tool: recovery.tool,
    }, "Recovering an MCP transport that was closed before dispatch");

    await this.agent.interruptTurn(runtime.threadId, recovery.interruptedTurnId).catch(() => undefined);
    let stoppedTimer: NodeJS.Timeout | null = null;
    await Promise.race([
      recovery.stopped,
      new Promise<void>((resolve) => {
        stoppedTimer = setTimeout(resolve, 5_000);
        stoppedTimer.unref();
      }),
    ]);
    if (stoppedTimer) clearTimeout(stoppedTimer);
    if (runtime.cancelRequested || runtime.policyViolation || runtime.settled || this.active !== runtime) return;

    let threadId = runtime.threadId;
    let restartRequired = false;
    try {
      const reloadResult = await this.agent.reloadToolProvider(threadId, recovery.server, recovery.pluginId);
      if (reloadResult === "authenticationRequired") {
        throw new Error(`MCP 服务 ${recovery.server} 需要重新认证，已停止自动恢复`);
      }
      restartRequired = reloadResult === "timedOut";
    } catch (reloadError) {
      if (safeError(reloadError).includes("需要重新认证")) throw reloadError;
      restartRequired = true;
      this.logger.warn({
        event: "codex.mcp.reload.failed",
        outcome: "failed",
        taskId: runtime.taskId,
        server: recovery.server,
        error: diagnosticError(reloadError),
      }, "MCP reload failed; restarting Codex app-server once");
    }
    if (restartRequired) {
      await this.agent.restart();
      const options = this.codexThreadOptions(runtime);
      const currentSession = this.database.getSession(runtime.session.id) ?? runtime.session;
      const acquired = await this.threadBindings.acquire(
        runtime.task,
        currentSession,
        runtime.cwd,
        runtime.task.runtimePolicyDigest ?? runtime.task.policyDigest,
        {
          resume: (candidate) => {
            this.assertExecutionMayContinue(runtime.taskId);
            return this.agent.resumeConversation(candidate, options);
          },
          start: () => this.agent.createConversation(options),
        },
      );
      threadId = acquired.conversationId;
      runtime.threadId = threadId;
      runtime.task = acquired.task;
      runtime.session = currentSession;
    }

    if (runtime.cancelRequested || runtime.policyViolation || runtime.settled || this.active !== runtime) return;
    for (const [id, message] of runtime.finalMessages) {
      if (message.phase === "final_answer") runtime.finalMessages.delete(id);
    }
    const options = this.codexThreadOptions(runtime);
    const handle = await this.agent.beginTurn({
      ...options,
      conversationId: threadId,
      inputs: [{
        kind: "text",
        text: `Bridge 已恢复 MCP 服务 ${recovery.server}。请仅重试此前未送达的 ${recovery.server}/${recovery.tool} 调用一次，然后继续原任务；不要重复已经完成的其他外部操作。`,
      }],
      writableRoots: runtime.task.mode === "edit" ? [runtime.cwd] : [],
      ...(runtime.serviceTierForTurn ? { serviceTierForTurn: runtime.serviceTierForTurn } : {}),
      ...(runtime.structuredWorkflow ? { outputSchema: WORKFLOW_OUTPUT_SCHEMA } : {}),
    });
    runtime.turnId = handle.turnId;
    runtime.mcpRecovery = null;
    runtime.task = this.database.updateTask(runtime.taskId, {
      codexThreadId: threadId,
      codexTurnId: handle.turnId,
      phase: `MCP 服务 ${recovery.server} 已恢复，正在继续任务`,
    });
    runtime.context?.reporter.update(taskProgress(runtime.task));
    this.logger.info({
      event: "codex.mcp.recovery.completed",
      outcome: "succeeded",
      taskId: runtime.taskId,
      server: recovery.server,
      tool: recovery.tool,
    }, "MCP transport recovery completed");
  }

  private async handleServerRequest(request: AgentRequest): Promise<void> {
    const runtime = this.active;
    if (!runtime || !requestBelongsTo(runtime, request)) {
      await this.denyUnmatched(request);
      return;
    }
    switch (request.kind) {
      case "permissionExtension":
        await this.agent.rejectRequest(request);
        runtime.context?.reporter.update(taskProgress(runtime.task, "已拒绝扩大沙箱权限"));
        return;
      case "mcpElicitation":
        this.database.audit("task.external_confirmation", null, runtime.taskId, {
          supported: request.confirmation != null, provider: request.confirmation?.provider ?? null,
        });
        if (request.confirmation) {
          await this.queueApproval(runtime, request, "mcp-elicitation", compactRows([
            `**外部工具确认**　${inlineCode(request.confirmation.provider)}：${inlineCode(redactText(request.confirmation.message).replace(/[\u0000-\u001f\u007f]/gu, " "))}`,
            `**服务**　${inlineCode(request.confirmation.provider)}`,
            "请核对请求说明后选择允许或拒绝；决定仅用于当前请求。",
          ]));
          return;
        }
        await this.agent.rejectRequest(request);
        runtime.context?.reporter.update(taskProgress(runtime.task, "外部服务要求填写信息或登录确认，当前企微通道暂不支持；请在 Codex 完成对应服务设置后继续"));
        return;
      case "dynamicTool":
        await this.agent.rejectRequest(request);
        return;
      case "credential":
        await this.agent.rejectRequest(request, "Credential and attestation callbacks are disabled");
        return;
      case "userInput": {
        if (request.questions.some((question) => question.isSecret)) {
          await this.agent.rejectRequest(request, "Secret answers are not accepted through WeCom");
          runtime.context?.reporter.update(taskProgress(runtime.task, "任务请求了敏感信息；企微通道已拒绝收集"));
          return;
        }
        const summary = compactRows(request.questions.map((question) => {
          const options = question.options?.map((option) => option.label).join(" / ");
          return `${question.id}：${question.question}${options ? `（选项：${options}）` : ""}`;
        }));
        await this.queueApproval(runtime, request, "user-input", summary, request.questions);
        return;
      }
      case "commandApproval": {
        if (request.cwd && !isAllowedRuntimePath(runtime, request.cwd)) {
          await this.agent.respondToRequest(request, { decision: "deny" });
          runtime.context?.reporter.update(taskProgress(runtime.task, "已拒绝在项目边界外执行命令"));
          return;
        }
        if (request.networkExtension) {
          await this.agent.respondToRequest(request, { decision: "deny" });
          runtime.context?.reporter.update(taskProgress(runtime.task, "已拒绝命令进程的联网扩权；外部访问仅允许受控网页检索或控制台精确授权的 MCP 工具"));
          return;
        }
        const command = redactText(request.command ?? "继续写入当前进程");
        const cwd = request.cwd ? redactText(request.cwd) : runtime.cwd;
        await this.queueApproval(runtime, request, "command", compactRows([
          `**命令**　${command}`,
          `**目录**　${cwd}`,
          `**原因**　${redactText(request.reason ?? "Codex 请求一次性授权")}`,
        ]));
        return;
      }
      case "fileChangeApproval":
        if (runtime.task.mode !== "edit") {
          await this.agent.respondToRequest(request, { decision: "deny" });
          runtime.context?.reporter.update(taskProgress(runtime.task, "已拒绝只读任务的文件修改请求"));
          return;
        }
        if (request.grantRoot && !isAllowedRuntimePath(runtime, request.grantRoot)) {
          await this.agent.respondToRequest(request, { decision: "deny" });
          return;
        }
        if (request.filePaths.some((file) => !isAllowedRuntimePath(runtime, file))) {
          await this.agent.respondToRequest(request, { decision: "deny" });
          return;
        }
        await this.queueApproval(runtime, request, "file-change", compactRows([
          `**范围**　${redactText(request.grantRoot ?? runtime.cwd)}`,
          ...(request.filePaths.length ? [`**文件**　${request.filePaths.map(redactText).join("、")}`] : []),
          `**原因**　${redactText(request.reason ?? "Codex 请求一次性授权")}`,
        ]));
        return;
      default:
        await this.agent.rejectRequest(request, "Unsupported server request denied by bridge policy");
        return;
    }
  }

  private async queueApproval(
    runtime: ActiveRuntime,
    request: AgentRequest,
    requestType: ApprovalRecord["requestType"],
    rawSummary: string,
    questions?: AgentQuestion[],
  ): Promise<void> {
    if (!runtime.context) {
      const temporary: RuntimeApproval = {
        record: {
          id: "unavailable",
          taskId: runtime.taskId,
          senderId: runtime.task.senderId,
          serverRequestId: String(request.id),
          requestType,
          summary: "No live WeCom reply context",
          summaryHash: "",
          tokenHash: "",
          status: "ORPHANED",
          createdAt: now(),
          expiresAt: now(),
          resolvedAt: now(),
        },
        request,
        ...(questions ? { questions } : {}),
        timer: setTimeout(() => undefined, 0),
        failedAttempts: 0,
      };
      clearTimeout(temporary.timer);
      await this.respondToApproval(temporary, false);
      return;
    }
    const id = approvalId();
    const code = oneTimeCode();
    const summary = truncateUtf8(rawSummary, 4_000);
    const createdAt = now();
    const record: ApprovalRecord = {
      id,
      taskId: runtime.taskId,
      senderId: runtime.task.senderId,
      serverRequestId: String(request.id),
      requestType,
      summary,
      summaryHash: sha256(summary),
      tokenHash: sha256(`${id}:${code}`),
      status: "PENDING",
      createdAt,
      expiresAt: new Date(Date.now() + this.config.limits.approvalTtlMs).toISOString(),
      resolvedAt: null,
    };
    this.database.createApproval(record);
    const timer = setTimeout(() => {
      const pending = runtime.pendingApprovals.get(id);
      if (pending) {
        void this.expireApproval(pending)
          .catch((error) => this.settleRuntimeFailure(runtime, error, "Failed to expire an approval"));
      }
    }, this.config.limits.approvalTtlMs);
    timer.unref();
    runtime.pendingApprovals.set(id, {
      record, request, ...(questions ? { questions } : {}), timer, failedAttempts: 0,
    });
    runtime.task = this.database.updateTask(runtime.taskId, { status: "WAITING_APPROVAL", phase: requestType === "user-input" ? "等待回答" : "等待一次性审批" });
    const command = requestType === "user-input"
      ? `回答　${inlineCode(`/answer ${id} ${code} ${questions && questions.length > 1 ? "问题ID=回答 | 问题ID=回答" : "回答"}`)}`
      : compactRows([
          `允许　${inlineCode(`/approve ${id} ${code}`)}`,
          `拒绝　${inlineCode(`/deny ${id} ${code}`)}`,
        ]);
    const approvalMessage = sectionStack([
      summary,
      `**请在 ${approvalDuration(this.config.limits.approvalTtlMs)}内确认**  \n${command}`,
    ]);
    const approvalCard = this.interactions?.approval(record, runtime.session, summary);
    const approvalDelivery = await runtime.context.reporter.urgent(taskProgress(runtime.task, approvalMessage), approvalCard ?? undefined);
    this.database.audit("approval.delivery", null, runtime.taskId, { approvalId: id, ...approvalDelivery });
    let approvalDelivered = approvalDelivery.textAcked;
    let approvalDeliveryUncertain = !approvalDelivered && !runtime.context.reporter.fallbackSafe;
    if (!approvalDelivered && runtime.context.reporter.fallbackSafe && runtime.context.channel.hasFallback) {
      try {
        await trackedSend(this.database, { intentId: `approval:${id}:prompt`, taskId: runtime.taskId, artifactId: null, channelKind: "response-url-approval" }, () => runtime.context!.channel.sendFallback(renderProgressMessage(taskProgress(runtime.task, approvalMessage), this.config.wecom.statusSymbols)));
        approvalDelivered = true;
      } catch (error) {
        approvalDeliveryUncertain = (deliveryFailureKind(error) ?? "uncertain") === "uncertain";
        this.logger.warn({ taskId: runtime.taskId, approvalId: id, error: safeError(error) }, "Could not deliver approval prompt through response URL");
      }
    }
    if (!approvalDelivered) {
      if (approvalDeliveryUncertain) {
        this.logger.warn({ taskId: runtime.taskId, approvalId: id }, "Approval delivery is uncertain; waiting for expiry without duplicating it");
      } else if (this.config.wecom.proactiveSend) {
        try {
          const intentId = `approval:${id}:prompt`;
          const target = targetForTask(this.config, this.database, runtime.taskId, runtime.task.senderId);
          await trackedSend(this.database, { intentId, taskId: runtime.taskId, artifactId: null, channelKind: "proactive-approval" }, async () => {
            requireAccepted(await this.wecom.send({ kind: "proactive-markdown",
              target,
              tracking: { kind: "durable", intentId, taskId: runtime.taskId, artifactId: null },
              markdown: renderProgressMessage(taskProgress(runtime.task, approvalMessage), this.config.wecom.statusSymbols) }));
          });
        } catch (error) {
          this.logger.warn({ taskId: runtime.taskId, approvalId: id, error: safeError(error) }, "Could not deliver approval prompt");
          if ((deliveryFailureKind(error) ?? "uncertain") === "uncertain") {
            this.logger.warn({ taskId: runtime.taskId, approvalId: id }, "Approval proactive delivery is uncertain; waiting for expiry without duplicating it");
          } else {
            await this.expireApproval(runtime.pendingApprovals.get(id)!);
          }
        }
      } else {
        this.logger.warn({ taskId: runtime.taskId, approvalId: id }, "Approval prompt has no live delivery path; denying it");
        await this.expireApproval(runtime.pendingApprovals.get(id)!);
      }
    }
    this.database.audit("approval.requested", null, runtime.taskId, { approvalId: id, type: requestType, summaryHash: record.summaryHash });
  }

  private async expireApproval(pending: RuntimeApproval): Promise<void> {
    clearTimeout(pending.timer);
    const runtime = this.active;
    runtime?.pendingApprovals.delete(pending.record.id);
    if (this.database.expireApproval(pending.record.id)) await this.respondToApproval(pending, false).catch(() => undefined);
    this.resumeAfterApproval();
  }

  private resumeAfterApproval(): void {
    const runtime = this.active;
    if (!runtime || runtime.pendingApprovals.size > 0) return;
    const current = this.database.getTask(runtime.taskId);
    if (!current || TERMINAL_STATUSES.includes(current.status) || current.status === "CANCEL_REQUESTED") return;
    runtime.task = this.database.updateTask(runtime.taskId, { status: "RUNNING", phase: "Codex 正在继续执行" });
    runtime.context?.reporter.update(taskProgress(runtime.task));
  }

  private async respondToApproval(pending: RuntimeApproval, allow: boolean): Promise<void> {
    if (pending.request.kind === "userInput") {
      await this.agent.rejectRequest(pending.request, "User input request expired or was cancelled");
    } else if (pending.request.kind === "commandApproval" || pending.request.kind === "fileChangeApproval"
      || (pending.request.kind === "mcpElicitation" && pending.request.confirmation)) {
      await this.agent.respondToRequest(pending.request, { decision: allow ? "approve" : "deny" });
    } else {
      await this.agent.rejectRequest(pending.request);
    }
  }

  private async denyUnmatched(request: AgentRequest): Promise<void> {
    await this.agent.rejectRequest(request, "No matching active task");
  }

  private policyViolation(runtime: ActiveRuntime, item: AgentItem): string | null {
    if (item.type === "unsupported") return `不支持的 Agent 活动类型：${item.sourceType}`;
    if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") return "检测到子智能体调用；个人版只允许单智能体";
    if (item.type === "imageView" && !isAllowedReadPath(runtime, item.path)) return "图片读取超出当前项目或任务附件范围";
    if (item.type === "fileChange") {
      if (runtime.task.mode !== "edit") return "只读任务尝试修改文件";
      if (item.changes.some((change) => !isAllowedRuntimePath(runtime, change.path))) return "文件修改超出隔离 Worktree 范围";
    }
    if (item.type === "mcpToolCall") {
      const configured = runtime.project.mcpServers[item.server];
      const policy = configured?.pluginId === item.pluginId ? configured : undefined;
      if (item.pluginId) {
        const plugin = runtime.project.plugins[item.pluginId];
        if (plugin?.enabled === false) return `本地插件 ${item.pluginId} 已被项目关闭`;
      }
      if (policy) {
        if (!policy.enabled) return `本地 MCP 服务 ${item.server} 已被项目关闭`;
        const toolPolicy = policy.tools[item.tool];
        if (toolPolicy?.enabled === false) return `本地 MCP 工具 ${item.server}/${item.tool} 已被项目关闭`;
        if (policy.toolMode === "allowlist" && !toolPolicy?.enabled) return `本地 MCP 工具 ${item.server}/${item.tool} 不在项目保留的工具白名单中`;
      }
      if (policy?.pluginId !== null && policy?.pluginId !== undefined) {
        const plugin = runtime.project.plugins[policy.pluginId];
        if (!plugin?.enabled) return `本地插件 ${policy.pluginId} 已被项目关闭`;
      }
    }
    if (item.type === "commandExecution") {
      if (!isAllowedRuntimePath(runtime, item.cwd)) return "命令工作目录超出当前项目范围";
      if (item.pluginId) {
        const plugin = runtime.project.plugins[item.pluginId];
        if (plugin && !plugin.enabled) return `本地插件 ${item.pluginId} 已被项目关闭`;
      }
    }
    return null;
  }

  private async abortForPolicy(runtime: ActiveRuntime, violation: string): Promise<void> {
    if (runtime.policyViolation) return;
    runtime.policyViolation = violation;
    runtime.task = this.database.updateTask(runtime.taskId, { status: "CANCEL_REQUESTED", phase: "安全策略正在终止任务" }, violation);
    runtime.context?.reporter.update(taskProgress(runtime.task, violation));
    if (runtime.turnId) await this.agent.interruptTurn(runtime.threadId, runtime.turnId).catch(() => undefined);
  }

  private settleRuntimeFailure(runtime: ActiveRuntime, error: unknown, message: string): void {
    const detail = safeError(error);
    this.logger.error({ taskId: runtime.taskId, error: detail }, message);
    if (!runtime.settled) {
      runtime.settled = true;
      runtime.resolveDone({ status: "failed", error: detail });
    }
  }
}
