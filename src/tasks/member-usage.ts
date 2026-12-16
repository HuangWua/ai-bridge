import type { AgentTokenUsage } from "../agents/types.js";

export const zeroTokenUsage: AgentTokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };

/** Tracks only deltas within one acknowledged turn. The first unknown snapshot is a checkpoint, not usage. */
export class MemberTurnUsage {
  private latest: AgentTokenUsage | null;
  private measured: AgentTokenUsage | null = null;
  private observedAt: string | null = null;
  private isPartial: boolean;
  private accountingStopped = false;

  constructor(baseline: AgentTokenUsage | null) {
    this.latest = baseline;
    this.isPartial = baseline === null;
  }

  observe(total: AgentTokenUsage | null): void {
    this.observedAt ??= new Date().toISOString();
    if (this.accountingStopped) return;
    const previous = this.latest;
    this.latest = total;
    if (!total) {
      this.isPartial = true;
      this.accountingStopped = true;
      return;
    }
    if (!previous) return;

    const delta: AgentTokenUsage = {
      inputTokens: total.inputTokens - previous.inputTokens,
      cachedInputTokens: total.cachedInputTokens - previous.cachedInputTokens,
      outputTokens: total.outputTokens - previous.outputTokens,
      totalTokens: total.totalTokens - previous.totalTokens,
    };
    if (delta.inputTokens < 0 || delta.cachedInputTokens < 0 || delta.outputTokens < 0
      || delta.cachedInputTokens > delta.inputTokens) {
      // A regression invalidates the boundary. Do not count the regressed
      // snapshot, nor count an old high-water mark again if it is replayed.
      this.latest = null;
      this.isPartial = true;
      this.accountingStopped = true;
      return;
    }
    if (delta.totalTokens === 0) return;
    const usage = this.measured ?? zeroTokenUsage;
    this.measured = {
      inputTokens: usage.inputTokens + delta.inputTokens,
      cachedInputTokens: usage.cachedInputTokens + delta.cachedInputTokens,
      outputTokens: usage.outputTokens + delta.outputTokens,
      totalTokens: usage.totalTokens + delta.totalTokens,
    };
  }

  finish(confirmed: boolean) {
    return {
      observedAt: this.observedAt ?? new Date().toISOString(),
      measured: this.measured,
      isPartial: !confirmed || this.isPartial || this.measured === null,
      checkpoint: confirmed && this.observedAt ? this.latest : null,
    };
  }
}
