import type { ReplyChannel } from "../channel.js";
import type { TaskOrchestrator } from "../tasks/orchestrator.js";
import type { InputBatchDispatcher } from "../../../src/input-batches/coordinator.js";
import type { InputBatchStore } from "../../../src/input-batches/store.js";
import type { InputBatchAggregate, InputBatchDispatchOutcome } from "../../../src/input-batches/types.js";

/**
 * Process-local hand-off for expiring WeCom reply capabilities. Raw envelopes,
 * response URLs and transport credentials never enter SQLite.
 */
export class InputBatchReplyBindings {
  private readonly channels = new Map<string, ReplyChannel>();

  bind(batchId: string, channel: ReplyChannel): void {
    this.channels.set(batchId, channel);
  }

  take(batchId: string): ReplyChannel | null {
    const channel = this.channels.get(batchId) ?? null;
    this.channels.delete(batchId);
    return channel;
  }

  release(batchId: string): void {
    this.channels.delete(batchId);
  }

  clear(): void {
    this.channels.clear();
  }

  has(batchId: string): boolean {
    return this.channels.has(batchId);
  }
}

export class InputBatchTaskDispatcher implements InputBatchDispatcher {
  constructor(
    private readonly orchestrator: TaskOrchestrator,
    private readonly store: InputBatchStore,
    private readonly bindings: InputBatchReplyBindings,
  ) {}

  async dispatch(aggregate: InputBatchAggregate): Promise<InputBatchDispatchOutcome> {
    const channel = this.bindings.take(aggregate.batch.id);
    if (!channel) throw new Error("Input Batch has no live reply binding for task dispatch");
    try {
      return await this.orchestrator.dispatchInputBatch(aggregate, channel, this.store);
    } catch (error) {
      // Keep an unexpected, still-process-local failure retryable without ever
      // persisting the reply capability. Expected policy rejections consume it.
      this.bindings.bind(aggregate.batch.id, channel);
      throw error;
    }
  }
}
