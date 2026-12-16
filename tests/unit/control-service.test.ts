import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../../src/config/manager.js";
import { canonicalDigest } from "../../src/config/canonical.js";
import type { ServiceOperations, ServiceStatusSnapshot } from "../../src/control/local-service.js";
import { readLaunchAgentAutoStart, writeLaunchAgentAutoStart } from "../../src/control/launch-agent.js";
import { parseControlRequest } from "../../src/control/protocol.js";
import { BridgeControlService } from "../../src/control/service.js";
import { testConfig } from "../helpers.js";

function stoppedStatus(): ServiceStatusSnapshot {
  return {
    launchAgentInstalled: false,
    launchAgentLoaded: false,
    loginAutoStartEnabled: null,
    runtime: {
      running: false,
      ready: false,
      pid: null,
      startedAt: null,
      readyAt: null,
      runtimeVersion: null,
      configRevision: 1,
      sharing: { skills: 0, tools: 0, readOnlyRoots: 0, readAttachments: true, createFiles: true, publicSearch: false },
      defaultModel: null,
      defaultReasoningEffort: null,
      wecomEnabled: false,
      proactiveSend: false,
      tasks: {
        totalTasks: 0,
        queuedTasks: 0,
        activeTasks: 0,
        pendingOutbox: 0,
        waitingInput: 0,
      },
      inputBatches: {
        enabled: false,
        quietWindowMs: 5_000,
        hardWindowMs: 20_000,
        mediaWaitMs: 30_000,
        maxItems: 20,
        open: 0,
        waitingMedia: 0,
        sealed: 0,
        failedLast24Hours: 0,
        interruptedLast24Hours: 0,
        healthIssues: 0,
      },
      messageOutput: {
        fileAckTimeoutMs: 30_000, activeFileAckTimeoutMs: 15_000, activeFileAckAdapter: "1.0.7-1",
        followUpTtlMs: 86_400_000, streamMaxLifetimeMs: 300_000,
        inlineMaxBytes: 20_480, activeStreamMaxLifetimeMs: 300_000, activeInlineMaxBytes: 20_480,
      },
    },
  };
}

class FakeService implements ServiceOperations {
  starts = 0;
  stops = 0;
  restarts = 0;
  autoStartChanges: boolean[] = [];
  readonly value = stoppedStatus();

  async status(): Promise<ServiceStatusSnapshot> { return this.value; }
  async isRunning(): Promise<boolean> { return false; }
  async healthCheck(): Promise<void> {}
  async start(): Promise<ServiceStatusSnapshot> { this.starts += 1; return this.value; }
  async stop(): Promise<ServiceStatusSnapshot> { this.stops += 1; return this.value; }
  async restart(): Promise<void> { this.restarts += 1; }
  async setLoginAutoStart(enabled: boolean): Promise<ServiceStatusSnapshot> {
    this.autoStartChanges.push(enabled);
    this.value.loginAutoStartEnabled = enabled;
    return this.value;
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-control-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  const configPath = path.join(directory, "config.json");
  await mkdir(project, { mode: 0o700 });
  const config = testConfig(project, state);
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
  return { directory, configPath };
}

async function invokeControlCli(configPath: string, request: unknown): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", "src/control/cli.ts", "--config", configPath], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(request));
  });
}

test("control protocol rejects paths, unknown fields and non-whitelisted actions", () => {
  assert.throws(() => parseControlRequest({ command: "snapshot", configPath: "/tmp/other" }), /unrecognized|Unrecognized/i);
  assert.throws(() => parseControlRequest({ command: "shell", value: "whoami" }), /Invalid discriminator value/);
  assert.throws(() => parseControlRequest({ command: "service", action: "install" }), /Invalid option/);
  assert.equal(parseControlRequest({ command: "service", action: "enable-login-autostart" }).command, "service");
  assert.equal(parseControlRequest({ command: "service", action: "disable-login-autostart" }).command, "service");
  assert.throws(() => parseControlRequest({
    command: "apply",
    expectedRevision: 1,
    expectedDigest: "a".repeat(64),
    draft: {},
  }), /confirmedChangeDigest/);
  assert.throws(() => parseControlRequest({ command: "inventory" }), /expectedRevision|expectedDigest|draft/);
  assert.throws(() => parseControlRequest({ command: "diagnosticsExport", windowMinutes: 60, taskId: null, outputPath: "/tmp/export.zip" }), /unrecognized|Unrecognized/i);
  assert.throws(() => parseControlRequest({ command: "diagnosticsAnalyze", windowMinutes: 15, taskId: null }), /Invalid input/i);
  const exportRequest = parseControlRequest({ command: "diagnosticsExport", windowMinutes: 60, taskId: null });
  assert.equal(exportRequest.command, "diagnosticsExport");
  if (exportRequest.command === "diagnosticsExport") assert.equal(exportRequest.includeScreenshot, false);
  const inputBatchRequest = parseControlRequest({ command: "inputBatchDiagnostics" });
  assert.equal(inputBatchRequest.command, "inputBatchDiagnostics");
  if (inputBatchRequest.command === "inputBatchDiagnostics") assert.equal(inputBatchRequest.limit, 50);
  assert.throws(() => parseControlRequest({ command: "inputBatchDiagnostics", limit: 101 }), /Too big|less than or equal/i);
});

test("login autostart updates the fixed LaunchAgent keys atomically without following symlinks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-launch-agent-"));
  const plistPath = path.join(directory, "com.openai.wecom-codex-bridge.plist");
  const linkedPath = path.join(directory, "linked.plist");
  const enabledPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.openai.wecom-codex-bridge</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
`;
  try {
    await writeFile(plistPath, enabledPlist, { mode: 0o600 });
    assert.equal(await readLaunchAgentAutoStart(plistPath), true);

    await writeLaunchAgentAutoStart(plistPath, false);
    assert.equal(await readLaunchAgentAutoStart(plistPath), false);
    const disabled = await readFile(plistPath, "utf8");
    assert.match(disabled, /<key>RunAtLoad<\/key><false\/>/u);
    assert.match(disabled, /<key>KeepAlive<\/key><false\/>/u);
    assert.equal((await lstat(plistPath)).mode & 0o777, 0o600);

    await writeLaunchAgentAutoStart(plistPath, true);
    assert.equal(await readLaunchAgentAutoStart(plistPath), true);
    assert.match(await readFile(plistPath, "utf8"), /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/u);

    await symlink(plistPath, linkedPath);
    await assert.rejects(writeLaunchAgentAutoStart(linkedPath, false), /符号链接/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("control service exposes only fixed local diagnostic operations", async () => {
  const env = await fixture();
  const service = new FakeService();
  const manager = new ConfigManager(env.configPath, { lifecycle: service });
  const calls: string[] = [];
  const diagnostics = {
    async status() {
      calls.push("status");
      return {
        capturedAt: "2026-09-12T00:00:00.000Z",
        state: "healthy" as const,
        logRoot: env.directory,
        totalBytes: 0,
        retentionDays: 14,
        maxFileMiB: 8,
        maxTotalMiB: 200,
        enhancedUntil: null,
        sources: [],
        warnings: [],
      };
    },
    async analyze(windowMinutes: number, taskId: string | null = null) {
      calls.push(`analyze:${windowMinutes}:${taskId ?? "all"}`);
      return {
        generatedAt: "2026-09-12T00:00:00.000Z",
        windowMinutes,
        taskId,
        eventsRead: 0,
        malformedLines: 0,
        errors: 0,
        warnings: 0,
        findings: [],
        summary: "ok",
      };
    },
    async exportBundle(windowMinutes: number, taskId: string | null = null, includeScreenshot = false) {
      calls.push(`export:${windowMinutes}:${taskId ?? "all"}:${includeScreenshot ? "screenshot" : "logs"}`);
      const analysis = await this.analyze(windowMinutes, taskId);
      return {
        bundleId: "D-test",
        createdAt: "2026-09-12T00:00:00.000Z",
        filePath: path.join(env.directory, "D-test.zip"),
        sizeBytes: 1,
        sha256: "a".repeat(64),
        screenshotIncluded: includeScreenshot,
        analysis,
      };
    },
    async setEnhanced(minutes: number | null) {
      calls.push(`enhanced:${minutes ?? "off"}`);
      return minutes === null ? null : "2026-09-12T00:10:00.000Z";
    },
  };
  const control = new BridgeControlService(env.configPath, {
    service,
    config: manager,
    diagnostics: () => diagnostics,
    inputBatchDiagnostics: async (_config, limit) => {
      calls.push(`input-batches:${limit}`);
      return {
        capturedAt: "2026-09-12T00:00:00.000Z",
        summary: {
          open: 0,
          waitingMedia: 0,
          sealed: 0,
          failedLast24Hours: 0,
          interruptedLast24Hours: 0,
          healthIssues: 0,
        },
        healthy: true,
        issueCounts: {
          OPEN_OVERDUE: 0,
          MEDIA_OVERDUE: 0,
          SEALED_STALE: 0,
          TASK_LINK_MISSING: 0,
          TASK_LINK_DUPLICATE: 0,
          TASK_STATUS_MISMATCH: 0,
          INBOUND_MULTI_BATCH: 0,
        },
        entries: [],
      };
    },
  });
  try {
    await control.handle({ command: "diagnosticsStatus" });
    await control.handle({ command: "diagnosticsAnalyze", windowMinutes: 10, taskId: null });
    await control.handle({ command: "diagnosticsExport", windowMinutes: 60, taskId: "T-1", includeScreenshot: true });
    await control.handle({ command: "diagnosticsEnhanced", minutes: 10 });
    await control.handle({ command: "diagnosticsEnhanced", minutes: null });
    await control.handle({ command: "inputBatchDiagnostics", limit: 25 });
    assert.deepEqual(calls, [
      "status",
      "analyze:10:all",
      "export:60:T-1:screenshot",
      "analyze:60:T-1",
      "enhanced:10",
      "enhanced:off",
      "input-batches:25",
    ]);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("capability inventory is generated from the validated draft and carries provenance", async () => {
  const env = await fixture();
  const service = new FakeService();
  const manager = new ConfigManager(env.configPath, { lifecycle: service });
  const extraRoot = path.join(env.directory, "extra-project");
  await mkdir(extraRoot, { mode: 0o700 });
  let inspectedSource: string | null = null;
  const control = new BridgeControlService(env.configPath, {
    service,
    config: manager,
    inventory: async (config) => {
      inspectedSource = config.members.sharing.skillRoot;
      return {
        capturedAt: new Date().toISOString(),
        sourceRevision: config.revision,
        sourceDigest: canonicalDigest(config),
        items: [],
        warnings: [],
      };
    },
  });
  try {
    const snapshot = await manager.snapshot();
    const draft = structuredClone(snapshot.config);
    draft.members.sharing.skillRoot = extraRoot;
    const result = await control.handle({
      command: "inventory",
      expectedRevision: snapshot.config.revision,
      expectedDigest: snapshot.digest,
      draft,
    }) as { sourceRevision: number; sourceDigest: string };
    assert.equal(inspectedSource, extraRoot);
    assert.equal(result.sourceRevision, snapshot.config.revision);
    assert.match(result.sourceDigest, /^[a-f0-9]{64}$/u);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("capability inventory is rejected when formal config changes during a scan", async () => {
  const env = await fixture();
  const service = new FakeService();
  const manager = new ConfigManager(env.configPath, { lifecycle: service });
  const control = new BridgeControlService(env.configPath, {
    service,
    config: manager,
    inventory: async (config) => {
      const changed = structuredClone(config);
      changed.revision += 1;
      changed.updatedAt = new Date(Date.now() + 1_000).toISOString();
      changed.members.model = "Changed during scan";
      await writeFile(env.configPath, `${JSON.stringify(changed, null, 2)}\n`, { mode: 0o600 });
      return {
        capturedAt: new Date().toISOString(),
        sourceRevision: config.revision,
        sourceDigest: canonicalDigest(config),
        items: [],
        warnings: [],
      };
    },
  });
  try {
    const snapshot = await manager.snapshot();
    await assert.rejects(control.handle({
      command: "inventory",
      expectedRevision: snapshot.config.revision,
      expectedDigest: snapshot.digest,
      draft: snapshot.config,
    }), /扫描期间正式配置已发生变化/);
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("control service snapshots, previews and applies only the confirmed change set", async () => {
  const env = await fixture();
  const service = new FakeService();
  const manager = new ConfigManager(env.configPath, { lifecycle: service });
  const control = new BridgeControlService(env.configPath, { service, config: manager });
  try {
    const snapshot = await control.handle({ command: "snapshot" }) as Awaited<ReturnType<typeof manager.snapshot>> & { canApply: boolean };
    assert.equal(snapshot.config.revision, 1);
    assert.equal(snapshot.canApply, true);

    const draft = structuredClone(snapshot.config);
    draft.members.model = "controlled-model";
    const preview = await control.handle({
      command: "preview",
      expectedRevision: snapshot.config.revision,
      expectedDigest: snapshot.digest,
      draft,
    }) as Awaited<ReturnType<typeof manager.preview>>;
    assert.deepEqual(preview.changes.map((change) => change.path), ["/members/model"]);

    await assert.rejects(control.handle({
      command: "apply",
      expectedRevision: snapshot.config.revision,
      expectedDigest: snapshot.digest,
      confirmedChangeDigest: "0".repeat(64),
      draft,
    }), /已确认预览不一致/);

    const result = await control.handle({
      command: "apply",
      expectedRevision: snapshot.config.revision,
      expectedDigest: snapshot.digest,
      confirmedChangeDigest: preview.changeDigest,
      draft,
    }) as Awaited<ReturnType<typeof manager.apply>>;
    assert.equal(result.applied, true);
    assert.equal((await manager.snapshot()).config.members.model, "controlled-model");
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("control service routes only fixed service actions", async () => {
  const env = await fixture();
  const service = new FakeService();
  const manager = new ConfigManager(env.configPath, { lifecycle: service });
  const control = new BridgeControlService(env.configPath, { service, config: manager });
  try {
    await control.handle({ command: "service", action: "start" });
    await control.handle({ command: "service", action: "stop" });
    await control.handle({ command: "service", action: "restart" });
    await control.handle({ command: "service", action: "disable-login-autostart" });
    await control.handle({ command: "service", action: "enable-login-autostart" });
    assert.deepEqual({ starts: service.starts, stops: service.stops, restarts: service.restarts, autoStartChanges: service.autoStartChanges }, {
      starts: 1,
      stops: 1,
      restarts: 1,
      autoStartChanges: [false, true],
    });
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});

test("control CLI exchanges exactly one JSON response over stdin and stdout", async () => {
  const env = await fixture();
  try {
    const valid = await invokeControlCli(env.configPath, { command: "snapshot" });
    assert.equal(valid.code, 0);
    assert.equal(valid.stderr, "");
    const response = JSON.parse(valid.stdout) as { ok: boolean; data?: { config?: { schemaVersion?: number }; canApply?: boolean } };
    assert.equal(response.ok, true);
    assert.equal(response.data?.config?.schemaVersion, 10);
    assert.equal(response.data?.canApply, true);

    const rejected = await invokeControlCli(env.configPath, { command: "snapshot", configPath: "/tmp/not-allowed" });
    assert.equal(rejected.code, 1);
    const failure = JSON.parse(rejected.stdout) as { ok: boolean; error?: { code?: string } };
    assert.equal(failure.ok, false);
    assert.equal(failure.error?.code, "INVALID_REQUEST");
  } finally {
    await rm(env.directory, { recursive: true, force: true });
  }
});
