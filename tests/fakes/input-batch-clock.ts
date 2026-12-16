import type { Clock, TimerHandle } from "../../src/input-batches/clock.js";

interface ScheduledTimer extends TimerHandle {
  readonly id: number;
  readonly dueAtMs: number;
  readonly order: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeInputBatchClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private nextOrder = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(startAtMs = 0) {
    if (!Number.isSafeInteger(startAtMs) || startAtMs < 0) throw new RangeError("startAtMs must be a non-negative safe integer");
    this.currentMs = startAtMs;
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new RangeError("delayMs must be a non-negative safe integer");
    const timer: ScheduledTimer = {
      id: this.nextId++,
      dueAtMs: this.currentMs + delayMs,
      order: this.nextOrder++,
      callback,
      cancelled: false,
    };
    this.timers.set(timer.id, timer);
    return timer;
  }

  clearTimeout(handle: TimerHandle): void {
    const id = (handle as Partial<ScheduledTimer>).id;
    if (typeof id !== "number") return;
    const timer = this.timers.get(id);
    if (!timer) return;
    timer.cancelled = true;
    this.timers.delete(id);
  }

  pendingTimerCount(): number {
    return this.timers.size;
  }

  advanceBy(milliseconds: number): void {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
      throw new RangeError("milliseconds must be a non-negative safe integer");
    }
    this.advanceTo(this.currentMs + milliseconds);
  }

  advanceTo(targetMs: number): void {
    if (!Number.isSafeInteger(targetMs) || targetMs < this.currentMs) {
      throw new RangeError("targetMs must be a safe integer not earlier than now");
    }
    while (true) {
      const next = [...this.timers.values()]
        .filter((timer) => !timer.cancelled && timer.dueAtMs <= targetMs)
        .sort((left, right) => left.dueAtMs - right.dueAtMs || left.order - right.order)[0];
      if (!next) break;
      this.timers.delete(next.id);
      this.currentMs = next.dueAtMs;
      next.callback();
    }
    this.currentMs = targetMs;
  }
}
