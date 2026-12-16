import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import { dueInputBatchSealReason, evaluateInputBatchCapacity } from "./policy.js";
import { assembleInputBatchPrompt } from "./prompt.js";
import type {
  AcceptInboundCommand,
  AcceptInboundResult,
  InputBatchStore,
  SealInputBatchCommand,
} from "./store.js";
import type { Clock, TimerHandle } from "./clock.js";
import type {
  InputBatchAggregate,
  InputBatchDispatchOutcome,
  InputBatchScope,
  InputBatchSealReason,
  InputBatchTerminalReason,
} from "./types.js";

const UNBOUNDED_PROMPT_LIMIT = Number.MAX_SAFE_INTEGER;

export class InputBatchCoordinatorStoppedError extends Error {
  constructor() {
    super("Input Batch Coordinator is stopped");
    this.name = "InputBatchCoordinatorStoppedError";
  }
}

export type InputBatchMediaDecision =
  | { readonly kind: "READY" }
  | {
      readonly kind: "PENDING";
      readonly readyCount: number;
      readonly pendingCount: number;
      readonly failedCount: number;
    }
  | {
      readonly kind: "FAILED";
      readonly reason: Extract<InputBatchTerminalReason, "ATTACHMENT_REJECTED" | "PARTIAL_ATTACHMENT_FAILURE">;
    };

/** Narrow port implemented by the attachment integration in T1.5. */
export interface InputBatchMediaGate {
  inspect(aggregate: InputBatchAggregate): InputBatchMediaDecision;
}

/** Narrow port implemented by the Task adapter in T1.7. It must not invoke an Agent directly. */
export interface InputBatchDispatcher {
  dispatch(aggregate: InputBatchAggregate): Promise<InputBatchDispatchOutcome>;
}

export type InputBatchCoordinatorEvent =
  | {
      readonly name: "accepted";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly created: boolean;
    }
  | {
      readonly name: "timer_scheduled";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly timerKind: "INTAKE" | "MEDIA";
      readonly deadlineAt: string;
    }
  | {
      readonly name: "sealed";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly status: "WAITING_MEDIA" | "SEALED";
      readonly reason: InputBatchSealReason;
    }
  | {
      readonly name: "finalized";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly status: "STORED" | "FAILED" | "CANCELLED";
      readonly reason: InputBatchTerminalReason | null;
    }
  | {
      readonly name: "dispatch_requested";
      readonly batchId: string;
      readonly scopeKeyHash: string;
    }
  | {
      readonly name: "dispatched";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly taskId: string;
      readonly replayed: boolean;
    }
  | {
      readonly name: "callback_failed";
      readonly batchId: string;
      readonly scopeKeyHash: string;
      readonly error: unknown;
    };

export interface InputBatchObserver {
  onEvent(event: InputBatchCoordinatorEvent): void;
}

export interface InputBatchCoordinatorOptions {
  readonly admissionGate?: MaintenanceAdmissionGate;
  readonly maxPromptChars: number;
  readonly clock: Clock;
  readonly mediaGate?: InputBatchMediaGate;
  readonly dispatcher?: InputBatchDispatcher;
  readonly observer?: InputBatchObserver;
}

export interface CoordinatedAcceptInput {
  readonly command: AcceptInboundCommand;
  readonly immediateSealReason?: Extract<InputBatchSealReason, "EXPLICIT_RUN" | "EXPLICIT_EDIT">;
}

export type CoordinatedAcceptResult =
  | Extract<AcceptInboundResult, { kind: "ACCEPTED" | "DUPLICATE" }>
  | { readonly kind: "REJECTED"; readonly reason: "PROMPT_TOO_LARGE" | "ITEM_LIMIT" };

export type CoordinatedSealResult =
  | { readonly kind: "NO_ACTIVE" }
  | { readonly kind: "UNCHANGED"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "SEALED"; readonly aggregate: InputBatchAggregate };

export type CoordinatedCancelResult =
  | { readonly kind: "NO_ACTIVE" }
  | { readonly kind: "NOT_CANCELLABLE"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "CANCELLED"; readonly aggregate: InputBatchAggregate }
  | { readonly kind: "CONFLICT"; readonly aggregate: InputBatchAggregate };

type PostSealAction =
  | { readonly kind: "WAIT" }
  | { readonly kind: "DISPATCH" }
  | {
      readonly kind: "STORE";
      readonly reason: Extract<InputBatchTerminalReason, "PARTIAL_ATTACHMENT_FAILURE"> | null;
    }
  | { readonly kind: "FAIL"; readonly reason: InputBatchTerminalReason };

interface PreparedSeal {
  readonly command: SealInputBatchCommand;
  readonly postSealAction: PostSealAction;
}

interface ScheduledBatchTimer {
  readonly batchId: string;
  readonly scopeKeyHash: string;
  readonly kind: "INTAKE" | "MEDIA";
  readonly deadlineAtMs: number;
  readonly handle: TimerHandle;
}

const pendingMediaGate: InputBatchMediaGate = {
  inspect(aggregate) {
    return aggregate.items.some((item) => item.kind === "ATTACHMENT")
      ? { kind: "PENDING", readyCount: 0, pendingCount: 1, failedCount: 0 }
      : { kind: "READY" };
  },
};

/**
 * Owns process-local ordering and wake-up timers. SQLite revision CAS remains
 * the authority for every persisted transition.
 */
export class InputBatchCoordinator {
  private readonly maxPromptChars: number;
  private readonly clock: Clock;
  private readonly mediaGate: InputBatchMediaGate;
  private readonly dispatcher: InputBatchDispatcher | null;
  private readonly observers = new Set<InputBatchObserver>();
  private readonly scopeTails = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ScheduledBatchTimer>();
  private accepting = true;
  private paused = false;
  private readonly pausedBatchIds = new Set<string>();
  private readonly admissionGate: MaintenanceAdmissionGate | undefined;
  private stopPromise: Promise<void> | null = null;

  constructor(
    private readonly store: InputBatchStore,
    options: InputBatchCoordinatorOptions,
  ) {
    if (!Number.isSafeInteger(options.maxPromptChars) || options.maxPromptChars < 1) {
      throw new RangeError("maxPromptChars must be a positive safe integer");
    }
    this.admissionGate = options.admissionGate;
    this.maxPromptChars = options.maxPromptChars;
    this.clock = options.clock;
    this.mediaGate = options.mediaGate ?? pendingMediaGate;
    this.dispatcher = options.dispatcher ?? null;
    if (options.observer) this.observers.add(options.observer);
  }

  subscribe(observer: InputBatchObserver): () => void {
    this.observers.add(observer);
    return () => { this.observers.delete(observer); };
  }

  accept(input: CoordinatedAcceptInput): Promise<CoordinatedAcceptResult> {
    const { scope, scopeKeyHash } = input.command.batch;
    return this.runExclusive(scopeKeyHash, async () => {
      this.assertAccepting();
      if (input.command.rollover) throw new Error("Input Batch rollover is owned by the Coordinator");
      const priorInbound = this.store.findInboundClaim(input.command.inbound.uniqueKey);
      if (priorInbound) {
        if (priorInbound.batchId) {
          const duplicateBatch = this.store.getById(priorInbound.batchId);
          if (duplicateBatch) this.schedule(duplicateBatch);
        }
        return {
          kind: "DUPLICATE",
          inboundUniqueKey: input.command.inbound.uniqueKey,
          batchId: priorInbound.batchId,
        };
      }
      const incomingPrompt = this.promptFromDraft(input.command);
      if (incomingPrompt === "TOO_LARGE") return { kind: "REJECTED", reason: "PROMPT_TOO_LARGE" };

      const openRecord = this.store.getOpenByScope(scope, scopeKeyHash);
      const open = openRecord ? this.store.getById(openRecord.id) : null;
      if (openRecord && !open) throw new Error("OPEN Input Batch disappeared during accept");

      let rollover: PreparedSeal | null = null;
      if (open) {
        const acceptedAtMs = parseTimestamp(input.command.acceptedAt, "acceptedAt");
        const dueReason = this.dueReason(open, acceptedAtMs);
        const currentPrompt = this.promptFromAggregate(open);
        const capacity = evaluateInputBatchCapacity({
          currentEventCount: open.eventCount,
          currentPromptChars: currentPrompt.charCount,
          incomingPromptChars: incomingPrompt.charCount,
          maxItems: open.batch.configSnapshot.maxItems,
          maxPromptChars: this.maxPromptChars,
        });
        if (capacity.kind === "REJECT_INCOMING") return { kind: "REJECTED", reason: capacity.reason };
        const rolloverReason = dueReason ?? (capacity.kind === "SEAL_CURRENT" ? "CAPACITY" : null);
        if (rolloverReason) rollover = this.prepareSeal(open, rolloverReason, input.command.acceptedAt);
      }

      let accepted = this.store.acceptInbound({
        ...input.command,
        ...(rollover ? { rollover: rollover.command } : {}),
      });
      if (accepted.kind === "REQUIRES_SEAL") {
        rollover = this.prepareSeal(accepted.aggregate, accepted.reason, input.command.acceptedAt);
        accepted = this.store.acceptInbound({ ...input.command, rollover: rollover.command });
      }
      if (accepted.kind === "REQUIRES_SEAL") {
        throw new Error("Input Batch accept still requires sealing after a coordinated retry");
      }
      if (accepted.kind === "DUPLICATE") {
        if (accepted.batchId) {
          const duplicateBatch = this.store.getById(accepted.batchId);
          if (duplicateBatch) this.schedule(duplicateBatch);
        }
        return accepted;
      }

      this.emit({
        name: "accepted",
        batchId: accepted.aggregate.batch.id,
        scopeKeyHash,
        created: accepted.created,
      });
      // Register the new Batch before any prior rollover dispatch is awaited.
      // A slow dispatcher can therefore never leave accepted input timerless.
      this.schedule(accepted.aggregate);

      if (accepted.rolledBatchId) {
        const rolled = this.store.getById(accepted.rolledBatchId);
        if (!rolled || !rollover) throw new Error("Rolled Input Batch is missing its seal plan");
        try {
          await this.afterSeal(rollover, rolled);
        } catch (error) {
          this.emit({
            name: "callback_failed",
            batchId: rolled.batch.id,
            scopeKeyHash: rolled.batch.scopeKeyHash,
            error,
          });
        }
      }

      let current = accepted.aggregate;
      if (input.immediateSealReason) {
        const sealed = await this.sealLoaded(current, input.immediateSealReason, this.clock.now().toISOString());
        if (sealed.kind === "SEALED" || sealed.kind === "UNCHANGED") current = sealed.aggregate;
      }
      return { ...accepted, aggregate: this.store.getById(current.batch.id) ?? current };
    });
  }

  forceSeal(
    scope: InputBatchScope,
    scopeKeyHash: string,
    reason: InputBatchSealReason,
  ): Promise<CoordinatedSealResult> {
    return this.runExclusive(scopeKeyHash, async () => {
      this.assertAccepting();
      const open = this.openAggregate(scope, scopeKeyHash);
      if (!open) {
        const current = this.store.getCurrentByScope(scope, scopeKeyHash);
        return current ? { kind: "UNCHANGED", aggregate: current } : { kind: "NO_ACTIVE" };
      }
      return this.sealLoaded(open, reason, this.clock.now().toISOString());
    });
  }

  cancel(scope: InputBatchScope, scopeKeyHash: string): Promise<CoordinatedCancelResult> {
    return this.runExclusive(scopeKeyHash, async () => {
      this.assertAccepting();
      const current = this.store.getCurrentByScope(scope, scopeKeyHash);
      if (!current) return { kind: "NO_ACTIVE" };
      if (current.batch.status !== "OPEN" && current.batch.status !== "WAITING_MEDIA") {
        return { kind: "NOT_CANCELLABLE", aggregate: current };
      }
      const result = this.store.finalize({
        batchId: current.batch.id,
        expectedRevision: current.batch.revision,
        targetStatus: "CANCELLED",
        terminalReason: null,
        terminalAt: this.clock.now().toISOString(),
      });
      if (result.kind === "NOT_FOUND") return { kind: "NO_ACTIVE" };
      if (result.kind === "CONFLICT") return { kind: "CONFLICT", aggregate: result.aggregate };
      this.clearTimer(current.batch.id);
      this.emit({
        name: "finalized",
        batchId: current.batch.id,
        scopeKeyHash,
        status: "CANCELLED",
        reason: null,
      });
      return { kind: "CANCELLED", aggregate: result.aggregate };
    });
  }

  status(scope: InputBatchScope, scopeKeyHash: string): Promise<InputBatchAggregate | null> {
    return this.runExclusive(scopeKeyHash, async () => this.store.getCurrentByScope(scope, scopeKeyHash));
  }

  latest(scope: InputBatchScope, scopeKeyHash: string): Promise<InputBatchAggregate | null> {
    return this.runExclusive(scopeKeyHash, async () => this.store.getLatestByScope(scope, scopeKeyHash));
  }

  /**
   * Attachment completion is only a wake-up signal. The persisted Batch and
   * all of its Receipts are re-read under the scope lock before any transition.
   */
  mediaSettled(batchId: string, receiptId: string): Promise<void> {
    const known = this.store.getById(batchId);
    if (!known || !this.accepting) return Promise.resolve();
    return this.runExclusive(known.batch.scopeKeyHash, async () => {
      if (!this.accepting) return;
      const aggregate = this.store.getById(batchId);
      if (!aggregate || aggregate.batch.scopeKeyHash !== known.batch.scopeKeyHash) return;
      if (!aggregate.items.some((item) => item.kind === "ATTACHMENT" && item.receiptId === receiptId)) {
        throw new Error("Attachment completion does not belong to the Input Batch");
      }
      if (aggregate.batch.status !== "WAITING_MEDIA") return;
      await this.reconcileWaitingMedia(aggregate, false);
    });
  }

  async pause(): Promise<void> {
    this.paused = true;
    for (const id of this.timers.keys()) this.pausedBatchIds.add(id);
    this.clearAllTimers();
    await Promise.allSettled([...this.scopeTails.values()]);
  }

  resume(): void {
    this.paused = false;
    for (const id of this.pausedBatchIds) {
      const aggregate = this.store.getById(id);
      if (aggregate) this.schedule(aggregate);
    }
    this.pausedBatchIds.clear();
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.accepting = false;
    this.clearAllTimers();
    this.stopPromise = (async () => {
      await Promise.allSettled([...this.scopeTails.values()]);
      this.clearAllTimers();
    })();
    return this.stopPromise;
  }

  private openAggregate(scope: InputBatchScope, scopeKeyHash: string): InputBatchAggregate | null {
    const record = this.store.getOpenByScope(scope, scopeKeyHash);
    if (!record) return null;
    const aggregate = this.store.getById(record.id);
    if (!aggregate) throw new Error("OPEN Input Batch disappeared during coordination");
    return aggregate;
  }

  private async sealLoaded(
    aggregate: InputBatchAggregate,
    reason: InputBatchSealReason,
    sealedAt: string,
  ): Promise<CoordinatedSealResult> {
    if (aggregate.batch.status !== "OPEN") return { kind: "UNCHANGED", aggregate };
    const prepared = this.prepareSeal(aggregate, reason, sealedAt);
    const result = this.store.trySeal(prepared.command);
    if (result.kind === "NOT_FOUND") return { kind: "NO_ACTIVE" };
    if (result.kind === "CONFLICT") {
      this.schedule(result.aggregate);
      return { kind: "UNCHANGED", aggregate: result.aggregate };
    }
    await this.afterSeal(prepared, result.aggregate);
    return { kind: "SEALED", aggregate: this.store.getById(aggregate.batch.id) ?? result.aggregate };
  }

  private prepareSeal(
    aggregate: InputBatchAggregate,
    reason: InputBatchSealReason,
    sealedAt: string,
  ): PreparedSeal {
    const sealedAtMs = parseTimestamp(sealedAt, "sealedAt");
    const prompt = this.promptFromAggregate(aggregate);
    const hasAttachments = aggregate.items.some((item) => item.kind === "ATTACHMENT");
    const media = hasAttachments ? this.mediaGate.inspect(aggregate) : { kind: "READY" } as const;

    let postSealAction: PostSealAction;
    let targetStatus: SealInputBatchCommand["targetStatus"] = "SEALED";
    let mediaDeadlineAt: string | null = null;
    if (prompt.charCount > this.maxPromptChars) {
      postSealAction = { kind: "FAIL", reason: "PROMPT_TOO_LARGE" };
    } else if (media.kind === "FAILED") {
      postSealAction = aggregate.batch.intentKind === "ATTACHMENT_ONLY"
        && media.reason === "PARTIAL_ATTACHMENT_FAILURE"
        ? { kind: "STORE", reason: "PARTIAL_ATTACHMENT_FAILURE" }
        : { kind: "FAIL", reason: media.reason };
    } else if (media.kind === "PENDING") {
      targetStatus = "WAITING_MEDIA";
      mediaDeadlineAt = new Date(sealedAtMs + aggregate.batch.configSnapshot.mediaWaitMs).toISOString();
      postSealAction = { kind: "WAIT" };
    } else if (prompt.prompt === null) {
      postSealAction = { kind: "STORE", reason: null };
    } else if (aggregate.batch.mode === null) {
      postSealAction = { kind: "FAIL", reason: "POLICY_CHANGED" };
    } else {
      postSealAction = { kind: "DISPATCH" };
    }

    return {
      command: {
        batchId: aggregate.batch.id,
        expectedRevision: aggregate.batch.revision,
        reason,
        targetStatus,
        promptText: prompt.prompt,
        mode: aggregate.batch.mode,
        mediaDeadlineAt,
        sealedAt,
      },
      postSealAction,
    };
  }

  private async afterSeal(prepared: PreparedSeal, aggregate: InputBatchAggregate): Promise<void> {
    this.clearTimer(aggregate.batch.id);
    this.emit({
      name: "sealed",
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
      status: prepared.command.targetStatus,
      reason: prepared.command.reason,
    });
    if (prepared.postSealAction.kind === "WAIT") {
      this.schedule(aggregate);
      return;
    }
    if (prepared.postSealAction.kind === "STORE") {
      this.finalizeSealed(aggregate, "STORED", prepared.postSealAction.reason);
      return;
    }
    if (prepared.postSealAction.kind === "FAIL") {
      this.finalizeSealed(aggregate, "FAILED", prepared.postSealAction.reason);
      return;
    }
    await this.dispatchSealed(aggregate);
  }

  private finalizeSealed(
    aggregate: InputBatchAggregate,
    targetStatus: "STORED" | "FAILED",
    terminalReason: InputBatchTerminalReason | null,
  ): void {
    this.clearTimer(aggregate.batch.id);
    const result = this.store.finalize({
      batchId: aggregate.batch.id,
      expectedRevision: aggregate.batch.revision,
      targetStatus,
      terminalReason,
      terminalAt: this.clock.now().toISOString(),
    });
    if (result.kind !== "FINALIZED") return;
    this.emit({
      name: "finalized",
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
      status: targetStatus,
      reason: terminalReason,
    });
  }

  private promptFromDraft(command: AcceptInboundCommand): { readonly prompt: string | null; readonly charCount: number } | "TOO_LARGE" {
    const result = assembleInputBatchPrompt(
      command.items
        .filter((item): item is Extract<(typeof command.items)[number], { kind: "TEXT" }> => item.kind === "TEXT")
        .map((item) => ({ ordinal: item.partIndex + 1, text: item.textContent })),
      this.maxPromptChars,
    );
    if (!result.ok) {
      if (result.reason === "PROMPT_TOO_LARGE") return "TOO_LARGE";
      throw new Error(`Invalid Input Batch item order: ${result.reason}`);
    }
    return { prompt: result.prompt, charCount: result.charCount };
  }

  private promptFromAggregate(aggregate: InputBatchAggregate): { readonly prompt: string | null; readonly charCount: number } {
    const result = assembleInputBatchPrompt(
      aggregate.items
        .filter((item) => item.kind === "TEXT")
        .map((item) => {
          if (item.textContent === null) throw new Error("Active Input Batch text was scrubbed before coordination");
          return { ordinal: item.ordinal, text: item.textContent };
        }),
      UNBOUNDED_PROMPT_LIMIT,
    );
    if (!result.ok) throw new Error(`Persisted Input Batch prompt is invalid: ${result.reason}`);
    return { prompt: result.prompt, charCount: result.charCount };
  }

  private dueReason(aggregate: InputBatchAggregate, nowMs: number): InputBatchSealReason | null {
    const deadlines = {
      firstReceivedAtMs: parseTimestamp(aggregate.batch.firstReceivedAt, "firstReceivedAt"),
      lastReceivedAtMs: parseTimestamp(aggregate.batch.lastReceivedAt, "lastReceivedAt"),
      quietDeadlineAtMs: parseTimestamp(aggregate.batch.quietDeadlineAt, "quietDeadlineAt"),
      hardDeadlineAtMs: parseTimestamp(aggregate.batch.hardDeadlineAt, "hardDeadlineAt"),
    };
    if (aggregate.batch.intentKind === "ATTACHMENT_ONLY") {
      return nowMs >= deadlines.hardDeadlineAtMs ? "HARD_TIMEOUT" : null;
    }
    return dueInputBatchSealReason(deadlines, nowMs);
  }

  private schedule(aggregate: InputBatchAggregate): void {
    this.clearTimer(aggregate.batch.id);
    if (!this.accepting) return;
    if (this.paused) { this.pausedBatchIds.add(aggregate.batch.id); return; }

    let kind: ScheduledBatchTimer["kind"];
    let deadlineAt: string;
    if (aggregate.batch.status === "OPEN") {
      kind = "INTAKE";
      deadlineAt = aggregate.batch.intentKind === "ATTACHMENT_ONLY"
        ? aggregate.batch.hardDeadlineAt
        : earlierTimestamp(aggregate.batch.quietDeadlineAt, aggregate.batch.hardDeadlineAt);
    } else if (aggregate.batch.status === "WAITING_MEDIA" && aggregate.batch.mediaDeadlineAt) {
      kind = "MEDIA";
      deadlineAt = aggregate.batch.mediaDeadlineAt;
    } else {
      return;
    }

    const deadlineAtMs = parseTimestamp(deadlineAt, "timerDeadlineAt");
    const delayMs = Math.max(0, deadlineAtMs - this.clock.now().getTime());
    let handle: TimerHandle;
    handle = this.clock.setTimeout(() => {
      const current = this.timers.get(aggregate.batch.id);
      if (!current || current.handle !== handle) return;
      this.timers.delete(aggregate.batch.id);
      if (this.paused || this.admissionGate?.paused) { this.pausedBatchIds.add(aggregate.batch.id); return; }
      void this.handleTimer(aggregate.batch.id, aggregate.batch.scopeKeyHash).catch((error: unknown) => {
        this.emit({
          name: "callback_failed",
          batchId: aggregate.batch.id,
          scopeKeyHash: aggregate.batch.scopeKeyHash,
          error,
        });
      });
    }, delayMs);
    this.timers.set(aggregate.batch.id, {
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
      kind,
      deadlineAtMs,
      handle,
    });
    this.emit({
      name: "timer_scheduled",
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
      timerKind: kind,
      deadlineAt,
    });
  }

  private handleTimer(batchId: string, scopeKeyHash: string): Promise<void> {
    if (!this.accepting) return Promise.resolve();
    return this.runExclusive(scopeKeyHash, async () => {
      if (!this.accepting) return;
      const aggregate = this.store.getById(batchId);
      if (!aggregate || aggregate.batch.scopeKeyHash !== scopeKeyHash) return;
      const now = this.clock.now();
      if (aggregate.batch.status === "OPEN") {
        const reason = this.dueReason(aggregate, now.getTime());
        if (!reason) {
          this.schedule(aggregate);
          return;
        }
        await this.sealLoaded(aggregate, reason, now.toISOString());
        return;
      }
      if (aggregate.batch.status === "WAITING_MEDIA" && aggregate.batch.mediaDeadlineAt) {
        const mediaDeadlineAtMs = parseTimestamp(aggregate.batch.mediaDeadlineAt, "mediaDeadlineAt");
        if (now.getTime() < mediaDeadlineAtMs) {
          this.schedule(aggregate);
          return;
        }
        await this.reconcileWaitingMedia(aggregate, true);
      }
    });
  }

  private async reconcileWaitingMedia(
    aggregate: InputBatchAggregate,
    deadlineExpired: boolean,
  ): Promise<void> {
    if (aggregate.batch.status !== "WAITING_MEDIA") return;
    const media = this.mediaGate.inspect(aggregate);
    if (media.kind === "PENDING") {
      if (!deadlineExpired) {
        this.schedule(aggregate);
        return;
      }
      if (aggregate.batch.intentKind === "ATTACHMENT_ONLY" && media.readyCount > 0) {
        this.finalizeSealed(aggregate, "STORED", "PARTIAL_ATTACHMENT_FAILURE");
        return;
      }
      this.finalizeSealed(aggregate, "FAILED", "MEDIA_TIMEOUT");
      return;
    }
    if (media.kind === "FAILED") {
      if (aggregate.batch.intentKind === "ATTACHMENT_ONLY"
        && media.reason === "PARTIAL_ATTACHMENT_FAILURE") {
        this.finalizeSealed(aggregate, "STORED", media.reason);
      } else {
        this.finalizeSealed(aggregate, "FAILED", media.reason);
      }
      return;
    }

    const resolved = this.store.resolveMedia({
      batchId: aggregate.batch.id,
      expectedRevision: aggregate.batch.revision,
      resolvedAt: this.clock.now().toISOString(),
    });
    if (resolved.kind === "NOT_FOUND") return;
    if (resolved.kind === "CONFLICT") {
      this.schedule(resolved.aggregate);
      return;
    }
    this.clearTimer(resolved.aggregate.batch.id);
    this.emit({
      name: "sealed",
      batchId: resolved.aggregate.batch.id,
      scopeKeyHash: resolved.aggregate.batch.scopeKeyHash,
      status: "SEALED",
      reason: resolved.aggregate.batch.sealReason ?? "HARD_TIMEOUT",
    });
    if (resolved.aggregate.batch.promptText === null) {
      this.finalizeSealed(resolved.aggregate, "STORED", null);
      return;
    }
    if (resolved.aggregate.batch.mode === null) {
      this.finalizeSealed(resolved.aggregate, "FAILED", "POLICY_CHANGED");
      return;
    }
    await this.dispatchSealed(resolved.aggregate);
  }

  private async dispatchSealed(aggregate: InputBatchAggregate): Promise<void> {
    // Once shutdown starts, a SEALED Batch is left for the explicit shutdown
    // reconciliation step. Do not turn queued timer/input work into a new Task.
    if (!this.dispatcher || !this.accepting) return;
    this.emit({
      name: "dispatch_requested",
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
    });
    const outcome = await this.dispatcher.dispatch(aggregate);
    if (outcome.kind === "REJECTED") {
      this.finalizeSealed(aggregate, "FAILED", outcome.reason);
      return;
    }
    this.emit({
      name: "dispatched",
      batchId: aggregate.batch.id,
      scopeKeyHash: aggregate.batch.scopeKeyHash,
      taskId: outcome.taskId,
      replayed: outcome.kind === "EXISTING",
    });
  }

  private runExclusive<T>(scopeKeyHash: string, operation: () => Promise<T>): Promise<T> {
    if (this.admissionGate) return this.admissionGate.run(() => this.runExclusiveAdmitted(scopeKeyHash, operation));
    return this.runExclusiveAdmitted(scopeKeyHash, operation);
  }

  private runExclusiveAdmitted<T>(scopeKeyHash: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.scopeTails.get(scopeKeyHash) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.scopeTails.set(scopeKeyHash, tail);
    void tail.finally(() => {
      if (this.scopeTails.get(scopeKeyHash) === tail) this.scopeTails.delete(scopeKeyHash);
    });
    return result;
  }

  private clearTimer(batchId: string): void {
    const timer = this.timers.get(batchId);
    if (!timer) return;
    this.clock.clearTimeout(timer.handle);
    this.timers.delete(batchId);
  }

  private clearAllTimers(): void {
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer.handle);
    this.timers.clear();
  }

  private assertAccepting(): void {
    if (!this.accepting) throw new InputBatchCoordinatorStoppedError();
  }

  private emit(event: InputBatchCoordinatorEvent): void {
    for (const observer of this.observers) {
      try {
        observer.onEvent(event);
      } catch {
        // Observability must never change a persisted coordination decision.
      }
    }
  }
}

function parseTimestamp(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new RangeError(`${field} must be a valid ISO timestamp`);
  return parsed;
}

function earlierTimestamp(left: string, right: string): string {
  return parseTimestamp(left, "leftDeadline") <= parseTimestamp(right, "rightDeadline") ? left : right;
}
