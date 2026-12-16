import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Logger } from "pino";

/** Only metadata is logged: never operation inputs, results, or raw errors. */
export async function measureDiagnosticStage<T>(
  logger: Logger,
  event: "task.preparation.stage" | "codex.session.stage",
  phase: string,
  operation: () => Promise<T>,
): Promise<T> {
  const stageId = randomUUID();
  const startedAt = performance.now();
  logger.info({ event: `${event}.started`, phase, stageId, outcome: "started" }, "Stage started");
  try {
    const result = await operation();
    logger.info({
      event: `${event}.completed`, phase, stageId, outcome: "succeeded",
      durationMs: Math.round(performance.now() - startedAt),
    }, "Stage completed");
    return result;
  } catch (error) {
    logger.warn({
      event: `${event}.failed`, phase, stageId, outcome: "failed",
      durationMs: Math.round(performance.now() - startedAt),
    }, "Stage failed");
    throw error;
  }
}
