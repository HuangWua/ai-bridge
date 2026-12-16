import { randomUUID } from "node:crypto";

export const STARTUP_PHASES = ["module-loading", "configuration", "runtime-validation", "build-validation", "database-recovery", "private-chat", "codex-identity", "codex-connect", "commit-wait", "wecom-connect", "ready", "failed"] as const;
export type StartupPhase = typeof STARTUP_PHASES[number];
export interface StartupProgress {
  attemptId: string;
  phase: StartupPhase;
  startedAt: string;
  phaseStartedAt: string;
}

/** Builtins only: the first marker must precede evaluation of the runtime dependency graph. */
export class StartupTrace {
  readonly attemptId = randomUUID();
  readonly startedAt = new Date().toISOString();
  private readonly began = performance.now();
  private phaseBegan = this.began;
  private phase: StartupPhase = "module-loading";
  private persist: ((value: StartupProgress) => Promise<void>) | undefined;
  private log: ((fields: Record<string, unknown>) => void) | undefined;

  constructor(private readonly emit = (fields: Record<string, unknown>) => {
    process.stderr.write(`${JSON.stringify(fields)}\n`);
  }) {}

  attach(persist: (value: StartupProgress) => Promise<void>, log: (fields: Record<string, unknown>) => void): void {
    this.persist = persist;
    this.log = log;
  }

  async enter(phase: StartupPhase): Promise<void> {
    const now = performance.now();
    const progress: StartupProgress = { attemptId: this.attemptId, phase, startedAt: this.startedAt, phaseStartedAt: new Date().toISOString() };
    const fields = { event: "runtime.startup.phase", timestamp: progress.phaseStartedAt, pid: process.pid,
      ...progress, previousPhase: this.phase, previousPhaseMs: Math.round(now - this.phaseBegan), elapsedMs: Math.round(now - this.began) };
    this.phase = phase;
    this.phaseBegan = now;
    (this.log ?? this.emit)(fields);
    // Diagnostics are advisory; they cannot override runtime/fence integrity or prevent cleanup.
    await this.persist?.(progress).catch(() => {
      (this.log ?? this.emit)({ event: "runtime.startup.progress_unavailable", attemptId: this.attemptId, phase });
    });
  }
}
