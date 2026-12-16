import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { unzipSync, strFromU8 } from "fflate";
import { diagnosticError } from "../../src/diagnostics/error.js";
import { LocalDiagnosticsService } from "../../src/diagnostics/service.js";
import { RotatingJsonlStream } from "../../src/diagnostics/rotating-stream.js";
import { createLogger } from "../../src/utils/logger.js";
import { testConfig } from "../helpers.js";

// Minimal historical read surface; exports must not migrate this fixture.
function diagnosticDatabase(stateDir: string, withDelivery: boolean) {
  const database = new DatabaseSync(path.join(stateDir, "bridge.sqlite"));
  database.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY, project_alias TEXT);
    CREATE TABLE task_events(task_id TEXT, status TEXT, phase TEXT, created_at TEXT);
    CREATE TABLE audit_events(event_type TEXT, task_id TEXT, detail_json TEXT, created_at TEXT);
    PRAGMA user_version=7;
  `);
  if (withDelivery) database.exec(`
    CREATE TABLE delivery_attempts(
      id TEXT PRIMARY KEY, task_id TEXT, artifact_id TEXT, channel_kind TEXT,
      outcome TEXT, started_at TEXT, finished_at TEXT, duration_ms INTEGER,
      intent_id TEXT, payload TEXT
    );
  `);
  return database;
}

test("delivery timeline preserves all attempt outcomes, task/time filters and metadata privacy", async () => {
  const env = await fixture();
  const database = diagnosticDatabase(env.stateDir, true);
  try {
    const timestamp = new Date(Date.now() - 1_000).toISOString();
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const insert = database.prepare("INSERT INTO delivery_attempts VALUES(?,?,?,?,?,?,?,?,?,?)");
    for (const status of ["SENDING", "ACKED", "NOT_SENT", "REJECTED", "UNCERTAIN"]) {
      insert.run(`D-${status}`, "T-selected", null, "reply-file", status, timestamp, status === "SENDING" ? null : timestamp, status === "SENDING" ? null : 12, "private-intent", "private-payload");
    }
    insert.run("D-other", "T-other", null, "reply-file", "ACKED", timestamp, timestamp, 9, "other", "other-body");
    insert.run("D-old", "T-selected", null, "reply-file", "ACKED", old, old, 9, "old", "old-body");
    insert.run("D-late", "T-selected", "R-late", "https://secret-host.invalid/private-query", "ACKED", old, timestamp, 10, "late", "secret-body");
    const service = new LocalDiagnosticsService(env.config);
    const bundle = await service.exportBundle(60, "T-selected");
    const archive = unzipSync(await readFile(bundle.filePath));
    const timeline = strFromU8(archive["timeline.jsonl"]!).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(timeline.length, 6, "same-millisecond attempts must not collapse");
    assert.ok(timeline.every((entry) => entry.taskId === "T-selected" && entry.event === "delivery.attempt"));
    const find = (status: string) => timeline.find((entry) => entry.attemptId === `D-${status}`)!;
    assert.equal(find("SENDING").outcome, "started");
    assert.equal(find("SENDING").durationMs, undefined);
    assert.equal(find("ACKED").outcome, "succeeded");
    assert.equal(find("ACKED").durationMs, 12);
    assert.equal(find("NOT_SENT").outcome, "discarded");
    assert.equal(find("REJECTED").outcome, "failed");
    assert.equal(find("UNCERTAIN").outcome, undefined);
    assert.equal(find("UNCERTAIN").level, "warn");
    assert.equal(find("UNCERTAIN").deliveryOutcome, "UNCERTAIN");
    assert.equal(find("late").channelKind, "unknown");
    assert.equal(find("late").artifactId, "R-late");
    assert.ok(!bundle.analysis.findings.some((item) => item.id === "discarded-result"), "unsent messages are not discarded configuration previews");
    const serialized = strFromU8(archive["timeline.jsonl"]!);
    assert.doesNotMatch(serialized, /D-old|T-other|private-intent|private-payload|secret-body|secret-host|private-query/u);
    assert.equal(database.prepare("PRAGMA user_version").get()!.user_version, 7);
    assert.equal(database.prepare("SELECT count(*) AS n FROM delivery_attempts").get()!.n, 8);
  } finally { database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("pre-ledger diagnostic database remains readable without migration or discarded task events", async () => {
  const env = await fixture();
  const database = diagnosticDatabase(env.stateDir, false);
  try {
    database.prepare("INSERT INTO tasks VALUES(?,?)").run("T-old", "test");
    database.prepare("INSERT INTO task_events VALUES(?,?,?,?)").run("T-old", "SUCCEEDED", "done", new Date().toISOString());
    const service = new LocalDiagnosticsService(env.config);
    const bundle = await service.exportBundle(60, "T-old");
    const archive = unzipSync(await readFile(bundle.filePath));
    const timeline = strFromU8(archive["timeline.jsonl"]!).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(timeline.map((entry) => entry.event), ["task.state.changed"]);
    assert.equal(database.prepare("SELECT 1 FROM sqlite_master WHERE name='delivery_attempts'").get(), undefined);
    assert.equal(database.prepare("PRAGMA user_version").get()!.user_version, 7);
  } finally { database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

test("diagnostic exports preserve bounded correlation fields without merging same-time attachments", async () => {
  const env = await fixture();
  try {
    const directory = path.join(env.stateDir, "logs", "bridge");
    await mkdir(directory, { recursive: true });
    const common = {
      schema: "local-diagnostics/v1", timestamp: new Date().toISOString(), level: "info", component: "bridge",
      event: "attachment.input.claimed", taskId: "T-links", messageRef: "9".repeat(24), snapshotId: "snapshot-id",
      eventRef: "a".repeat(24), channelAccountRef: "b".repeat(24), batchRef: "c".repeat(24),
      scopeRef: "d".repeat(24), taskRef: "e".repeat(24), receiptRef: "f".repeat(24),
      attachmentCount: 2, sizeBytes: 10, deduplicated: false, retryable: false,
      prompt: "private-prompt", originalName: "private-name", url: "https://private.invalid/file?token=secret-canary",
      reason: "private-free-form-reason",
    };
    await writeFile(path.join(directory, "bridge.links.jsonl"), [
      { ...common, attachmentId: "F-one", receiptId: "F-one" },
      { ...common, attachmentId: "F-two", receiptId: "F-two", messageRef: "raw-message-id", eventRef: "raw-provider-id",
        channelAccountRef: "raw-account-id" },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const bundle = await new LocalDiagnosticsService(env.config).exportBundle(60, "T-links");
    const archive = unzipSync(await readFile(bundle.filePath));
    const serialized = strFromU8(archive["timeline.jsonl"]!);
    const timeline = serialized.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(timeline.map((entry) => entry.attachmentId).sort(), ["F-one", "F-two"]);
    assert.ok(timeline.every((entry) => entry.snapshotId === "snapshot-id" && entry.attachmentCount === 2 && entry.deduplicated === false && entry.retryable === false));
    const safe = timeline.find((entry) => entry.attachmentId === "F-one");
    assert.equal(safe.messageRef, common.messageRef);
    assert.deepEqual([safe.eventRef, safe.channelAccountRef, safe.batchRef, safe.scopeRef, safe.taskRef, safe.receiptRef],
      [common.eventRef, common.channelAccountRef, common.batchRef, common.scopeRef, common.taskRef, common.receiptRef]);
    const unsafe = timeline.find((entry) => entry.attachmentId === "F-two");
    assert.equal(unsafe.messageRef, undefined);
    assert.equal(unsafe.eventRef, undefined);
    assert.equal(unsafe.channelAccountRef, undefined);
    assert.doesNotMatch(serialized, /private-prompt|private-name|private\.invalid|secret-canary|private-free-form-reason/u);
    assert.doesNotMatch(serialized, /raw-message-id|raw-provider-id|raw-account-id/u);
  } finally { await rm(env.directory, { recursive: true, force: true }); }
});

test("task output diagnostics explain routing without exporting result content", async () => {
  const env = await fixture();
  const database = diagnosticDatabase(env.stateDir, false);
  try {
    const directory = path.join(env.stateDir, "logs", "bridge");
    await mkdir(directory, { recursive: true });
    const timestamp = new Date().toISOString();
    const common = {
      schema: "local-diagnostics/v1",
      timestamp,
      level: "info",
      service: "wecom-codex-bridge",
      component: "task-output",
      taskId: "T-output-policy",
      policyVersion: "result-policy/v1",
      routingMode: "adaptive-v1",
    };
    await writeFile(path.join(directory, "bridge.output-policy.jsonl"), [
      {
        ...common,
        event: "task.result.delivery_planned",
        carrier: "summary-file",
        resultBytes: 18_600,
        resultLines: 96,
        summaryBytes: 1_420,
        reasons: ["INLINE_BYTE_LIMIT", "TABLE_COLUMN_LIMIT", "not-an-allowed-reason"],
        prompt: "private task prompt",
        resultText: "private full result",
        filePath: "/private/result.md",
        url: "https://private.invalid/result?token=secret-canary",
      },
      {
        ...common,
        event: "task.stream.document_planned",
        streamAgeMs: 42_000,
        frameBytes: 7_200,
        reasons: ["TABLE_COLUMN_LIMIT"],
      },
      {
        ...common,
        event: "task.stream.handoff_completed",
        streamAgeMs: 570_000,
        outcome: "succeeded",
      },
      {
        ...common,
        event: "delivery.attempt",
        level: "warn",
        channelKind: "reply-file",
        deliveryOutcome: "UNCERTAIN",
      },
      {
        ...common,
        event: "outbox.delivery.blocked",
        level: "warn",
        reason: "invalid-target",
        channelTargetJson: "private-target-material",
      },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    database.prepare("INSERT INTO audit_events VALUES(?,?,?,?)").run(
      "task.stream.snapshot_acked",
      "T-output-policy",
      JSON.stringify({
        policyVersion: "result-policy/v1",
        outcome: "succeeded",
        revision: 3,
        frameBytes: 8_100,
        prompt: "private audit prompt",
        filePath: "/private/audit-result.md",
      }),
      timestamp,
    );

    const bundle = await new LocalDiagnosticsService(env.config).exportBundle(60, "T-output-policy");
    const archive = unzipSync(await readFile(bundle.filePath));
    const timelineText = strFromU8(archive["timeline.jsonl"]!);
    const timeline = timelineText.trim().split("\n").map((line) => JSON.parse(line));
    const planned = timeline.find((entry) => entry.event === "task.result.delivery_planned");
    assert.equal(planned.carrier, "summary-file");
    assert.equal(planned.resultBytes, 18_600);
    assert.equal(planned.resultLines, 96);
    assert.equal(planned.summaryBytes, 1_420);
    assert.deepEqual(planned.reasons, ["INLINE_BYTE_LIMIT", "TABLE_COLUMN_LIMIT"]);
    const auditSnapshot = timeline.find((entry) => entry.event === "task.stream.snapshot_acked");
    assert.equal(auditSnapshot.revision, 3);
    assert.equal(auditSnapshot.frameBytes, 8_100);
    assert.equal(auditSnapshot.outcome, "succeeded");
    assert.equal(timeline.find((entry) => entry.event === "outbox.delivery.blocked")?.reason, "invalid-target");
    assert.doesNotMatch(timelineText, /private task prompt|private full result|private audit prompt|private\.invalid|secret-canary|private-target-material|\/private\/(?:audit-)?result\.md/u);
    assert.ok(bundle.analysis.findings.some((finding) => finding.id === "task-output-routing"));
    assert.ok(bundle.analysis.findings.some((finding) => finding.id === "uncertain-output-delivery" && finding.severity === "high"));

    const configSummary = JSON.parse(strFromU8(archive["config-summary.json"]!));
    assert.deepEqual(configSummary.messageOutput, { fileAckTimeoutMs: 30000, followUpTtlMs: 86400000,
      streamMaxLifetimeMs: 300000, inlineMaxBytes: 20480 });
  } finally { database.close(); await rm(env.directory, { recursive: true, force: true }); }
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-diagnostics-"));
  const project = path.join(directory, "project");
  const stateDir = path.join(directory, "state");
  await mkdir(project, { mode: 0o700 });
  await mkdir(stateDir, { mode: 0o700 });
  const config = testConfig(project, stateDir, { logging: {
    level: "info",
    maxFileMiB: 1,
    maxTotalMiB: 16,
    diagnosticBundleDays: 7,
    wecomCliCapture: true,
  } });
  return { directory, stateDir, config };
}

test("structured logger writes private, redacted local JSONL events", async () => {
  const env = await fixture();
  try {
    const logger = createLogger("info", { stateDir: env.stateDir, maxFileMiB: 1 });
    logger.info({
      event: "test.redaction.completed",
      operationId: "069ac65e-679f-4d5f-8f34-635520143773",
      secret: "do-not-write",
      prompt: "private user prompt",
      nested: { authorization: "Bearer abcdefghijklmnopqrstuvwxyz123456" },
    }, "safe fixed message Bearer message-secret-that-must-not-leak");
    logger.flush();
    const directory = path.join(env.stateDir, "logs", "bridge");
    const names = await readdir(directory);
    assert.equal(names.length, 1);
    const filePath = path.join(directory, names[0]!);
    const content = await readFile(filePath, "utf8");
    const event = JSON.parse(content) as Record<string, unknown>;
    assert.equal(event.schema, "local-diagnostics/v1");
    assert.equal(event.event, "test.redaction.completed");
    assert.equal(event.secret, "[REDACTED]");
    assert.equal(event.prompt, "[REDACTED]");
    assert.doesNotMatch(content, /do-not-write|private user prompt|abcdefghijklmnopqrstuvwxyz|message-secret-that-must-not-leak/u);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("rotating stream starts a new bounded file without following symlinks", async () => {
  const env = await fixture();
  try {
    const directory = path.join(env.stateDir, "logs", "rotation");
    const stream = new RotatingJsonlStream({ directory, prefix: "test", maxFileBytes: 64 * 1024 });
    const payload = `${"x".repeat(8_000)}\n`;
    for (let index = 0; index < 12; index += 1) stream.write(payload);
    stream.end();
    const names = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
    assert.ok(names.length >= 2);
    for (const name of names) assert.ok((await stat(path.join(directory, name))).size <= 72 * 1024);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("diagnostic analyzer identifies discarded operations and exports a sanitized bundle", async () => {
  const env = await fixture();
  try {
    const logger = createLogger("info", { stateDir: env.stateDir, maxFileMiB: 1 });
    logger.warn({
      event: "control.inventory.discarded",
      outcome: "discarded",
      operationId: "492351fc-79cc-40e2-b73a-adb5906e4216",
      prompt: "must-not-enter-bundle",
    }, "Inventory result discarded");
    logger.error({
      event: "control.inventory.failed",
      outcome: "failed",
      operationId: "492351fc-79cc-40e2-b73a-adb5906e4216",
      error: diagnosticError(new Error("Bearer secret-value-that-is-long-enough-to-redact")),
    }, "Inventory failed");
    logger.flush();

    const service = new LocalDiagnosticsService(env.config);
    const health = await service.status();
    assert.equal(health.sources.find((source) => source.source === "bridge")?.files, 1);
    const analysis = await service.analyze(60);
    assert.ok(analysis.findings.some((finding) => finding.id === "discarded-result"));
    assert.ok(analysis.errors >= 1);

    const enhancedUntil = await service.setEnhanced(10);
    assert.ok(enhancedUntil && Date.parse(enhancedUntil) > Date.now());
    assert.equal((await service.status()).enhancedUntil, enhancedUntil);
    await service.setEnhanced(null);
    assert.equal((await service.status()).enhancedUntil, null);

    const bundle = await service.exportBundle(60);
    assert.match(bundle.bundleId, /^D-/u);
    assert.equal(bundle.screenshotIncluded, false);
    assert.equal((await stat(bundle.filePath)).mode & 0o777, 0o600);
    const archive = unzipSync(await readFile(bundle.filePath));
    assert.ok(archive["manifest.json"]);
    assert.ok(archive["summary.md"]);
    assert.ok(archive["timeline.jsonl"]);
    const healthDocument = JSON.parse(strFromU8(archive["health.json"]!)) as { logRoot?: unknown };
    assert.equal(healthDocument.logRoot, "logs");
    const combined = Object.values(archive).map((value) => strFromU8(value)).join("\n");
    assert.doesNotMatch(combined, /must-not-enter-bundle|secret-value-that-is-long-enough-to-redact/u);
    assert.doesNotMatch(combined, new RegExp(env.stateDir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    assert.match(combined, /发现操作结果被丢弃/u);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("diagnostic bundles retain distinct task stages and do not mistake approval waits for stuck operations", async () => {
  const env = await fixture();
  try {
    const directory = path.join(env.stateDir, "logs", "bridge");
    await mkdir(directory, { recursive: true });
    const timestamp = new Date(Date.now() - 120_000).toISOString();
    const common = {
      schema: "local-diagnostics/v1", timestamp, level: "info", component: "runtime", service: "wecom-codex-bridge",
      taskId: "T-stages", configRevision: 8, event: "codex.session.stage.completed", outcome: "succeeded", durationMs: 12,
    };
    await writeFile(path.join(directory, "bridge.stages.jsonl"), [
      { ...common, stageId: "first", phase: "config/read", sessionOperation: "resume", overlayAttempt: 1 },
      { ...common, stageId: "second", phase: "skills/list", sessionOperation: "resume", overlayAttempt: 1 },
      { ...common, stageId: "third", phase: "capability-approval-wait", event: "task.preparation.stage.started", outcome: "started" },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const service = new LocalDiagnosticsService(env.config);
    const bundle = await service.exportBundle(60, "T-stages");
    const archive = unzipSync(await readFile(bundle.filePath));
    const timeline = strFromU8(archive["timeline.jsonl"]!).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(timeline.length, 3);
    assert.deepEqual(timeline.map((entry) => entry.stageId).sort(), ["first", "second", "third"]);
    assert.deepEqual(timeline.filter((entry) => entry.sessionOperation === "resume").map((entry) => entry.phase).sort(), ["config/read", "skills/list"]);
    assert.ok(timeline.every((entry) => entry.configRevision === 8 && entry.taskId === "T-stages"));
    assert.ok(!bundle.analysis.findings.some((finding) => finding.id === "unfinished-operation"));
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("diagnostic screenshot requires the fixed private PNG handoff and is removed after export", async () => {
  const env = await fixture();
  try {
    const service = new LocalDiagnosticsService(env.config);
    const diagnosticDir = path.join(env.stateDir, "diagnostics");
    await mkdir(diagnosticDir, { recursive: true, mode: 0o700 });
    const pending = path.join(diagnosticDir, "pending-control-app-screenshot.png");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(pending, png, { mode: 0o600 });
    const bundle = await service.exportBundle(10, null, true);
    assert.equal(bundle.screenshotIncluded, true);
    const archive = unzipSync(await readFile(bundle.filePath));
    assert.deepEqual(Buffer.from(archive["control-app-screenshot.png"]!), png);
    await assert.rejects(stat(pending), (error: NodeJS.ErrnoException) => error.code === "ENOENT");

    await assert.rejects(
      service.exportBundle(10, null, true),
      /未找到可用的控制台截图/u,
    );
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});
