import assert from "node:assert/strict";
import test from "node:test";
import { pino } from "pino";
import { measureDiagnosticStage } from "../../src/diagnostics/timing.js";

function capture() {
  const entries: Record<string, unknown>[] = [];
  const logger = pino({ level: "info", base: null }, {
    write(line: string) { entries.push(JSON.parse(line)); },
  }).child({ taskId: "T-timing", configRevision: 8 });
  return { entries, logger };
}

test("stage timing preserves return values and pairs metadata without logging payloads", async () => {
  const { logger, entries } = capture();
  const result = { privateResult: "do-not-log-result" };
  let resolve!: (value: typeof result) => void;
  const pending = measureDiagnosticStage(logger, "task.preparation.stage", "thread-start",
    () => new Promise<typeof result>((done) => { resolve = done; }));
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.outcome, "started");
  resolve(result);
  assert.equal(await pending, result);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]?.outcome, "succeeded");
  assert.equal(entries[1]?.stageId, entries[0]?.stageId);
  assert.equal(entries[1]?.taskId, "T-timing");
  assert.equal(entries[1]?.configRevision, 8);
  assert.equal(entries[1]?.phase, "thread-start");
  assert.ok(Number(entries[1]?.durationMs) >= 0);
  assert.doesNotMatch(JSON.stringify(entries), /do-not-log-result|privateResult/);
});

for (const synchronous of [false, true]) {
  test(`stage timing rethrows the same ${synchronous ? "synchronous" : "async"} failure without logging it`, async () => {
    const { logger, entries } = capture();
    const error = new Error("do-not-log-error");
    await assert.rejects(measureDiagnosticStage(logger, "codex.session.stage", "thread/resume", () => {
      if (synchronous) throw error;
      return Promise.reject(error);
    }), (received) => received === error);
    assert.deepEqual(entries.map((entry) => entry.outcome), ["started", "failed"]);
    assert.equal(entries[1]?.stageId, entries[0]?.stageId);
    assert.ok(Number(entries[1]?.durationMs) >= 0);
    assert.doesNotMatch(JSON.stringify(entries), /do-not-log-error/);
  });
}
