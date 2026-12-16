import timers from "node:timers/promises";
import type { Logger } from "pino";
import { AgentOperationError, isAgentConversationMissingError, type AgentAdapter } from "../agents/types.js";
import { diagnosticError } from "../diagnostics/error.js";
import type { AgentConversationBinding, SessionRecord, SessionThreadBinding, TaskRecord } from "../domain/types.js";
import type { BridgeDatabase } from "../storage/database.js";
import { opaqueId } from "../utils/ids.js";

export interface AgentConversationOperations {
  freshConversation?: boolean;
  restoreArchived?: boolean;
  writerWait?: { signal: AbortSignal; timeoutMs: number; onWait(): void };
  start(): Promise<string>;
  resume(conversationId: string): Promise<string>;
}

export interface AcquiredConversation {
  binding: AgentConversationBinding;
  task: TaskRecord;
  conversationId: string;
  resolution: "CREATED" | "RESUMED" | "RECOVERED";
}

export interface AgentConversationPort {
  acquire(task: TaskRecord, session: SessionRecord, cwd: string, runtimeDigest: string,
    operations: AgentConversationOperations): Promise<AcquiredConversation>;
  releaseForTask(task: TaskRecord, terminalConfirmed: boolean, archiveWhenIdle?: boolean): Promise<void>;
  reconcileAfterRuntimeRestart(): number;
}

/**
 * Owns the durable Bridge Session -> Agent Conversation relationship.
 * A task borrows the current subscription for one turn. Only a confirmed
 * missing conversation may implicitly advance the binding generation.
 */
export class ThreadBindingService implements AgentConversationPort {
  private readonly agentInstanceId: string;
  constructor(
    private readonly database: BridgeDatabase,
    private readonly agent: AgentAdapter,
    private readonly logger: Logger,
  ) {
    const capabilities = agent.capabilities();
    if (capabilities.kind !== agent.kind) throw new Error("Agent identity and capability kind differ");
    this.agentInstanceId = database.ensureAgentInstance(agent.kind, capabilities.adapterVersion, capabilities.protocolVersion);
  }

  reconcileAfterRuntimeRestart(): number {
    return this.database.reconcileThreadSubscriptionsAfterRestart();
  }

  async acquire(
    task: TaskRecord,
    session: SessionRecord,
    cwd: string,
    runtimeDigest: string,
    operations: AgentConversationOperations,
  ): Promise<AcquiredConversation> {
    let binding = this.database.currentAgentConversationBinding(session.id);
    const legacyThreadId = binding ? null : session.codexThreadId;

    if (operations.freshConversation) {
      // Explicit, evidence-gated user recovery. Do not interrupt/release/archive
      // the previous external conversation: another client may still own it.
      binding = await this.startAndPersist(task, session, cwd, runtimeDigest, operations, "RECOVERED", "user-requested-preflight-recovery");
      return { binding, task: this.database.bindTaskThread(task.id, binding.id, "RECOVERED", cwd, runtimeDigest),
        conversationId: binding.externalConversationId, resolution: "RECOVERED" };
    }

    if (binding) {
      this.assertCompatibleBinding(binding);
      this.database.recordTaskThreadAttempt(task.id, binding.id, cwd, runtimeDigest);
      try {
        const resumedId = await this.resumeOriginal(task, binding.externalConversationId, binding, operations);
        if (resumedId !== binding.externalConversationId) {
          throw new Error("Codex 恢复返回了不同的 Thread 编号，已停止以避免会话串联。");
        }
        const boundTask = this.database.bindTaskThread(task.id, binding.id, "RESUMED", cwd, runtimeDigest);
        return { binding: this.database.getAgentConversationBinding(binding.id)!, task: boundTask, conversationId: resumedId, resolution: "RESUMED" };
      } catch (error) {
        if (!isAgentConversationMissingError(error)) throw error;
        this.database.endThreadBinding(binding.id, "BROKEN", "rollout-missing");
        this.database.audit("thread.binding.broken", task.senderId, task.id, {
          bindingId: binding.id,
          generation: binding.generation,
          reason: "rollout-missing",
        });
        binding = await this.startAndPersist(task, session, cwd, runtimeDigest, operations, "RECOVERED", "rollout-missing");
        return {
          binding,
          task: this.database.bindTaskThread(task.id, binding.id, "RECOVERED", cwd, runtimeDigest),
          conversationId: binding.externalConversationId,
          resolution: "RECOVERED",
        };
      }
    }

    if (legacyThreadId) {
      try {
        const resumedId = await this.resumeOriginal(task, legacyThreadId, null, operations);
        if (resumedId !== legacyThreadId) {
          throw new Error("Codex 恢复返回了不同的 Thread 编号，已停止以避免会话串联。");
        }
        binding = this.persistBinding(task, session, resumedId, cwd, runtimeDigest, "RESUMED");
        return {
          binding,
          task: this.database.bindTaskThread(task.id, binding.id, "RESUMED", cwd, runtimeDigest),
          conversationId: resumedId,
          resolution: "RESUMED",
        };
      } catch (error) {
        if (!isAgentConversationMissingError(error)) throw error;
        binding = await this.startAndPersist(task, session, cwd, runtimeDigest, operations, "RECOVERED", "legacy-rollout-missing");
        return {
          binding,
          task: this.database.bindTaskThread(task.id, binding.id, "RECOVERED", cwd, runtimeDigest),
          conversationId: binding.externalConversationId,
          resolution: "RECOVERED",
        };
      }
    }

    binding = await this.startAndPersist(task, session, cwd, runtimeDigest, operations, "CREATED");
    return {
      binding,
      task: this.database.bindTaskThread(task.id, binding.id, "CREATED", cwd, runtimeDigest),
      conversationId: binding.externalConversationId,
      resolution: "CREATED",
    };
  }

  async releaseForTask(task: TaskRecord, terminalConfirmed: boolean, archiveWhenIdle = false): Promise<void> {
    if (!task.threadBindingId) return;
    const binding = this.database.getAgentConversationBinding(task.threadBindingId);
    if (!binding) return;
    try {
      this.assertCompatibleBinding(binding);
      if (archiveWhenIdle && terminalConfirmed && await this.archiveTaskThread(task, binding)) return;
      if (!terminalConfirmed) {
        const status = await this.agent.readConversationStatus(binding.externalConversationId);
        if (status === "active" || status === "systemError") {
          this.database.setThreadBindingSubscription(binding.id, "RELEASE_PENDING");
          this.logger.warn({
            event: "codex.thread.release_deferred",
            taskId: task.id,
            bindingId: binding.id,
            threadStatus: status,
          }, "Codex thread release was deferred until terminal state is known");
          return;
        }
        if (status === "notLoaded") {
          this.database.setThreadBindingSubscription(binding.id, "RELEASED");
          return;
        }
      }
      const result = await this.agent.releaseConversation(binding.externalConversationId);
      this.database.setThreadBindingSubscription(binding.id, "RELEASED");
      this.database.audit("thread.subscription.released", task.senderId, task.id, {
        bindingId: binding.id,
        generation: binding.generation,
        result,
      });
    } catch (error) {
      this.database.setThreadBindingSubscription(binding.id, "RELEASE_PENDING");
      this.logger.warn({
        event: "codex.thread.release_failed",
        taskId: task.id,
        bindingId: binding.id,
        error: diagnosticError(error),
      }, "Codex thread subscription release will be reconciled before the next turn");
    }
  }

  // Only retry acquisition of this exact thread. Never retry a turn or steal a writer.
  private async resumeOriginal(task: TaskRecord, id: string, binding: AgentConversationBinding | null,
    operations: AgentConversationOperations): Promise<string> {
    const taskId = task.id;
    const wait = operations.writerWait;
    const delays = [250, 750, 2_000, 5_000, 10_000];
    let blocked: AgentOperationError | undefined;
    let restoreAttempted = false;
    let deadline = 0;
    for (let attempt = 1; ; attempt++) {
      wait?.signal.throwIfAborted();
      let resuming = false;
      try {
        if (binding) await this.prepareForResume(binding);
        wait?.signal.throwIfAborted();
        resuming = true;
        return await operations.resume(id);
      } catch (error) {
        if (error instanceof AgentOperationError && error.kind === "conversation-archived") {
          if (!binding || !operations.restoreArchived || restoreAttempted) throw error;
          restoreAttempted = true;
          await this.restoreTaskThread(task, binding, wait?.signal);
          continue;
        } else if (error instanceof AgentOperationError && error.kind === "active-writer") {
          wait?.signal.throwIfAborted();
          if (!blocked) {
            blocked = error;
            deadline = Date.now() + (wait?.timeoutMs ?? 1_000);
            wait?.onWait();
          }
        } else if (isAgentConversationMissingError(error)) {
          wait?.signal.throwIfAborted();
          if (restoreAttempted) {
            throw new AgentOperationError("conversation-archived", "恢复后未能核对原 Codex 会话", { cause: error });
          }
          // An owner may briefly move the rollout while releasing it. Only an
          // initial, definitive resume failure may create a replacement.
          if (!blocked && resuming) throw error;
          if (!blocked) throw new Error("无法确认原会话状态，已保留原会话。", { cause: error });
        } else throw error;
        const remaining = deadline - Date.now();
        // Recovery inside an already-started turn keeps the short retry limit.
        if (remaining > 0 && (wait || attempt < 3)) {
          const delayMs = Math.min(remaining, delays[attempt - 1] ?? 15_000);
          this.logger.info({ event: "codex.thread.resume_retry", outcome: "retrying", taskId, attempt,
            nextAttempt: attempt + 1, delayMs, reason: "active-writer" }, "Waiting to resume the original thread");
          await timers.setTimeout(delayMs, undefined, wait && { signal: wait.signal });
          if (!wait || Date.now() < deadline) continue;
        }
        this.logger.warn({ event: "codex.thread.resume_blocked", taskId, attempts: attempt, reason: "active-writer",
          outcome: "failed" }, "Original thread remained unavailable");
        throw blocked;
      }
    }
  }

  private settledTurn(task: TaskRecord, binding: AgentConversationBinding): { cwd: string; turnId: string } | null {
    const session = this.database.getSession(task.sessionId);
    if (!session || session.lifecycleState !== "ACTIVE" || session.senderId !== task.senderId
      || session.projectAlias !== task.projectAlias || binding.sessionId !== session.id
      || session.activeThreadBindingId !== binding.id || session.codexThreadId !== binding.externalConversationId
      || task.threadBindingId !== binding.id || task.codexThreadId !== binding.externalConversationId
      || !task.executionCwd || task.executionCwd !== binding.lastCwd || !task.codexTurnId
      || !task.finishedAt || !["SUCCEEDED", "FAILED", "CANCELLED"].includes(task.status)) return null;
    return { cwd: task.executionCwd, turnId: task.codexTurnId };
  }

  private async archiveTaskThread(task: TaskRecord, binding: AgentConversationBinding): Promise<boolean> {
    const turn = this.settledTurn(task, binding);
    if (!turn || !this.agent.setBridgeConversationArchived) return false;
    try {
      const signal = AbortSignal.timeout(5_000);
      const archived = await this.agent.setBridgeConversationArchived(
        binding.externalConversationId, turn.cwd, turn.turnId, true, signal,
      );
      if (!archived) return false;
      this.database.setThreadBindingSubscription(binding.id, "RELEASED");
      this.database.audit("owner.thread.archived", task.senderId, task.id, { bindingId: binding.id });
      return true;
    } catch (error) {
      this.logger.warn({ event: "owner.thread.archive_unconfirmed", taskId: task.id, bindingId: binding.id,
        error: diagnosticError(error) }, "Owner archive not confirmed");
      return false;
    }
  }

  private async restoreTaskThread(task: TaskRecord, binding: AgentConversationBinding, signal?: AbortSignal): Promise<void> {
    const previous = this.database.latestTaskForSessionThread(task.sessionId, binding.externalConversationId, task.id);
    const turn = previous && previous.senderId === task.senderId ? this.settledTurn(previous, binding) : null;
    if (!turn || !this.agent.setBridgeConversationArchived) {
      throw new AgentOperationError("conversation-archived", "无法核对归档会话与上次任务的绑定");
    }
    try {
      const timeout = AbortSignal.timeout(5_000);
      const restored = await this.agent.setBridgeConversationArchived(
        binding.externalConversationId, turn.cwd, turn.turnId, false,
        signal ? AbortSignal.any([timeout, signal]) : timeout,
      );
      // A false response means it is no longer archived. Still only resume this ID.
      if (restored) this.database.audit("owner.thread.restored", task.senderId, task.id, { bindingId: binding.id });
    } catch (error) {
      throw new AgentOperationError("conversation-archived", "未能确认原 Codex 会话已恢复", { cause: error });
    }
  }

  private async prepareForResume(binding: AgentConversationBinding): Promise<void> {
    // A prior process may have marked its local subscription released while an
    // external writer was still active. Check the provider on every resume.
    const status = await this.agent.readConversationStatus(binding.externalConversationId).catch(error => {
      // A fresh app-server can fail the read before it loads the thread. The
      // resume of this same ID still checks for an active writer.
      if (error instanceof AgentOperationError && error.kind === "conversation-not-loaded") return null;
      throw error;
    });
    if (status === null) return;
    if (status === "notLoaded") {
      if (binding.subscriptionState !== "RELEASED") this.database.setThreadBindingSubscription(binding.id, "RELEASED");
      return;
    }
    if (status === "idle") {
      await this.agent.releaseConversation(binding.externalConversationId);
      this.database.setThreadBindingSubscription(binding.id, "RELEASED");
      return;
    }
    if (status === "active") {
      throw new AgentOperationError("active-writer", "原 Codex 会话仍有活动执行者；已保留同一 Thread，不会静默创建新会话。请稍后重试。");
    }
    throw new Error("原 Codex 会话处于系统错误状态；已保留同一 Thread 等待人工检查。");
  }

  private assertCompatibleBinding(binding: AgentConversationBinding): void {
    if (binding.agentKind !== this.agent.kind
      || (binding.agentInstanceId !== null && binding.agentInstanceId !== this.agentInstanceId)
      || (binding.agentInstanceId === null && (binding.instanceOrigin !== "LEGACY_UNRECORDED" || this.agent.kind !== "codex"))) {
      throw new Error("Agent 会话归属与当前适配器实例不匹配，已保留原 Binding 等待人工核对。");
    }
  }

  private async startAndPersist(
    task: TaskRecord,
    session: SessionRecord,
    cwd: string,
    runtimeDigest: string,
    operations: AgentConversationOperations,
    resolution: "CREATED" | "RECOVERED",
    supersedeReason?: string,
  ): Promise<AgentConversationBinding> {
    const threadId = await operations.start();
    try {
      return this.persistBinding(task, session, threadId, cwd, runtimeDigest, resolution, supersedeReason);
    } catch (error) {
      await this.agent.releaseConversation(threadId).catch(() => undefined);
      await this.agent.archiveConversation(threadId).catch(() => undefined);
      throw error;
    }
  }

  private persistBinding(
    task: TaskRecord,
    session: SessionRecord,
    threadId: string,
    cwd: string,
    runtimeDigest: string,
    resolution: "CREATED" | "RESUMED" | "RECOVERED",
    supersedeReason?: string,
  ): AgentConversationBinding {
    const now = new Date().toISOString();
    const record: SessionThreadBinding = {
      id: `B-${opaqueId()}`,
      sessionId: session.id,
      generation: this.database.nextThreadGeneration(session.id),
      codexThreadId: threadId,
      state: "CURRENT",
      subscriptionState: "LOADED",
      createdByTaskId: task.id,
      runtimeDigest,
      initialCwd: cwd,
      lastCwd: cwd,
      supersedeReason: null,
      createdAt: now,
      lastUsedAt: now,
      releasedAt: null,
      endedAt: null,
    };
    const binding = this.database.createThreadBinding(record, supersedeReason ?? resolution.toLowerCase(), {
      agentKind: this.agent.kind,
      agentInstanceId: this.agentInstanceId,
      capabilities: this.agent.capabilities(),
    });
    this.database.audit("thread.binding.activated", task.senderId, task.id, {
      bindingId: binding.id,
      generation: binding.generation,
      resolution,
    });
    return this.database.getAgentConversationBinding(binding.id)!;
  }
}
