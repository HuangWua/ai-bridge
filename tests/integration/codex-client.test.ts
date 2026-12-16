import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sharedSkill, readSharedSkill } from "../../src/adapters/codex/member-skills.js";
import type { ServerNotification } from "../../src/generated/codex/ServerNotification.js";
import type { ServerRequest } from "../../src/generated/codex/ServerRequest.js";
import { CodexAgentAdapter } from "../../src/adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../../src/adapters/codex/client.js";
import { CodexResponseFailure } from "../../src/adapters/codex/types.js";
import { fingerprintLocalPlugin } from "../../src/config/plugin-trust.js";
import type { PluginSummary } from "../../src/generated/codex/v2/PluginSummary.js";
import { createLogger } from "../../src/utils/logger.js";
import { testConfig } from "../helpers.js";

test("a response to a stopped Codex client is definitely not sent", async () => {
  const client = new CodexAppServerClient(testConfig(process.cwd(), process.cwd()), createLogger("silent"));
  await assert.rejects(client.respond("closed-response", { decision: "accept" }), (error: unknown) =>
    error instanceof CodexResponseFailure && error.kind === "not-sent");
});

const FAKE_SERVER = `#!/usr/bin/env node
import readline from "node:readline";
const unload = process.argv.indexOf("thread_unload_delay_secs=0");
if (unload < 1 || process.argv[unload - 1] !== "-c") throw new Error("Expected process-local idle release");
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ id: message.id, result: { userAgent: "fake" } });
  else if (message.method === "getAuthStatus") {
    if (message.params.includeToken !== false || message.params.refreshToken !== false) throw new Error("Unexpected auth request");
    send({ id: message.id, result: { authMethod: "chatgpt", authToken: null, requiresOpenaiAuth: true } });
  }
  else if (message.method === "account/rateLimits/read") {
    if (message.params.excludeResetCreditDetails !== true) throw new Error("Unexpected reset detail request");
    send({ id: message.id, result: { rateLimits: { limitId: "codex", primary: { usedPercent: 57, windowDurationMins: 10080, resetsAt: 1797010303 } } } });
  }
  else if (message.method === "config/read") send({id:message.id,result:{config:{web_search:"disabled"},origins:{},layers:null}});
  else if (message.method === "skills/list") send({ id: message.id, result: {data:[{ cwd:message.params.cwds[0],errors:[],skills:[] }]}});
  else if (message.method === "model/list") send({ id: message.id, result: { data: [{
    id: "gpt-test", model: "gpt-test", upgrade: null, upgradeInfo: null, availabilityNux: null,
    displayName: "GPT Test", description: "test", modelSpecialty: null, hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }, { reasoningEffort: "high", description: "High" }],
    defaultReasoningEffort: "medium", inputModalities: ["text"], supportsPersonality: false,
    multiAgentVersion: "disabled", additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, isDefault: true
  }], nextCursor: null } });
  else if (message.method === "mcpServerStatus/list") send({ id: message.id, result: {data:[],nextCursor:null}});
  else if (message.method === "thread/turns/list") send({ id: message.id, result: {
    data: [{ id: "turn-1", items: [], itemsView: message.params.itemsView, status: "completed", error: null,
      startedAt: null, completedAt: null, durationMs: null }], nextCursor: null, backwardsCursor: null
  } });
  else if (message.method === "thread/start") {
    if (message.params.sandbox !== "read-only" || message.params.approvalPolicy !== "never" || message.params.config.web_search !== "disabled")
      throw new Error("unexpected privileges");
    send({ id: message.id, result: { thread: { id: "thread-1", ephemeral: message.params.ephemeral },
      cwd: message.params.cwd, approvalPolicy:"never", instructionSources:[], sandbox:{type:"readOnly",networkAccess:false} } });
  }
  else if (message.method === "turn/start") {
    if (message.params.sandboxPolicy?.networkAccess === true) {
      send({ id: message.id, result: { turn: { id: "turn-online" } } });
      return;
    }
    if (message.params.sandboxPolicy?.networkAccess !== false) {
      send({ id: message.id, error: { code: -32000, message: "network should be disabled" } });
      return;
    }
    if (message.params.model !== "gpt-test" || message.params.effort !== "high") {
      send({ id: message.id, error: { code: -32000, message: "model or effort was not forwarded" } });
      return;
    }
    send({ id: message.id, result: { turn: { id: "turn-1" } } });
    send({ method: "item/commandExecution/requestApproval", id: "approval-1", params: {
      kind: "command", threadId: "thread-1", turnId: "turn-1", itemId: "item-1",
      startedAtMs: Date.now(), environmentId: null, command: "echo ok", cwd: message.params.cwd
    } });
  } else if (message.id === "approval-1" && message.result?.decision === "decline") {
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: {
      id: "turn-1", items: [], itemsView: "full", status: "completed", error: null,
      startedAt: null, completedAt: null, durationMs: null
    } } });
  }
});
`;

test("Codex stop releases the helper process without a residual deadline", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-stop-exit-"));
  const binary = path.join(directory, "fake.mjs");
  const runner = path.join(directory, "runner.mjs");
  await writeFile(binary, FAKE_SERVER, { mode: 0o700 });
  await writeFile(runner, `
import {CodexAppServerClient} from ${JSON.stringify(new URL("../../src/adapters/codex/client.ts", import.meta.url).href)};
import {createLogger} from ${JSON.stringify(new URL("../../src/utils/logger.ts", import.meta.url).href)};
import {testConfig} from ${JSON.stringify(new URL("../helpers.ts", import.meta.url).href)};
const config = testConfig(${JSON.stringify(directory)}, ${JSON.stringify(path.join(directory, "state"))});
const binary = ${JSON.stringify(binary)};
config.codex.requestTimeoutMs = 10_000;
const client = new CodexAppServerClient(config, createLogger("silent"), { resolveCli: async () => ({ executable: binary, pathEntries: [] }) });
await client.start(); await client.stop(); await client.stop();
await client.start(); await client.stop();
console.log("stopped-and-restarted " + Date.now());
`, { mode: 0o600 });
  try {
    // Loader/mock startup is unrelated to a leaked stop timer. Measure the
    // interval after the final stop completes, including the process exiting.
    const result = await promisify(execFile)(process.execPath, ["--import", "tsx", runner], { timeout: 20_000 });
    assert.match(result.stdout, /stopped-and-restarted/);
    const stoppedAt = Number(/stopped-and-restarted (\d+)/u.exec(result.stdout)?.[1]);
    assert.ok(Number.isFinite(stoppedAt) && Date.now() - stoppedAt < 2_000, "helper must exit without the old 5.5-second deadline");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const stubborn of [false, true]) {
  test(`Codex stop retains ${stubborn ? "forced" : "delayed graceful"} termination`, async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-stop-bound-"));
    const binary = path.join(directory, "fake.mjs");
    await writeFile(binary, FAKE_SERVER + `
setInterval(() => {}, 1000);
process.on("SIGTERM", () => { ${stubborn ? "" : "setTimeout(() => process.exit(0), 150);"} });
`, { mode: 0o700 });
    const config = testConfig(directory, path.join(directory, "state"));
    const client = new CodexAppServerClient(config, createLogger("silent"), { resolveCli: async () => ({ executable: binary, pathEntries: [] }) });
    try {
      await client.start();
      const exit = once(client, "exit");
      const started = Date.now();
      await client.stop();
      const [code, signal] = await exit;
      assert.equal(signal, stubborn ? "SIGKILL" : null);
      if (!stubborn) assert.equal(code, 0);
      assert.ok(Date.now() - started >= (stubborn ? 4_900 : 100));
      assert.ok(Date.now() - started < 8_000);
      await client.stop();
    } finally { await client.stop(); await rm(directory, { recursive: true, force: true }); }
  });
}

async function nextNotification(client: CodexAppServerClient, method: ServerNotification["method"]): Promise<ServerNotification> {
  while (true) {
    const [notification] = await once(client, "notification") as [ServerNotification];
    if (notification.method === method) return notification;
  }
}

test("Codex JSONL verifies login, model, quotas, denial and observed turn against a read-only thread", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-client-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = testConfig(directory, path.join(directory, "state"));
  const binary = path.join(directory, "fake-codex.mjs");
  await writeFile(binary, FAKE_SERVER, { mode: 0o700 });
  const options = { cwd: directory, mode: "analyze" as const, model: "gpt-test", reasoningEffort: "high", networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, ephemeral: true };
  const client = new CodexAppServerClient(config, createLogger("silent"), { resolveCli: async () => ({ executable: binary, pathEntries: [] }),
    memberTools: { cwd: directory, servers: [], plugins: [], skillPaths: [], skills: [], tools: [] } });
  try {
    await client.start();
    assert.equal(await client.hasLocalLogin(), true);
    assert.deepEqual((await client.readAccountRateLimits()).rateLimits.primary,
      { usedPercent: 57, windowDurationMins: 10_080, resetsAt: 1_797_010_303 });
    assert.deepEqual((await client.listModels()).map(model => model.model), ["gpt-test"]);
    const threadId = await client.startThread(options);
    assert.equal(threadId, "thread-1");
    const requestPromise = once(client, "serverRequest") as Promise<[ServerRequest]>;
    const params = { ...options, threadId, inputs: [], writableRoots: [] };
    assert.equal((await client.startTurn(params)).turnId, "turn-1");
    const [request] = await requestPromise;
    assert.equal(request.method, "item/commandExecution/requestApproval");
    const completed = nextNotification(client, "turn/completed");
    await client.respond(request.id, { decision: "decline" });
    assert.equal((await completed).method, "turn/completed");
    assert.equal((await client.readTurn(threadId, "turn-1", "summary"))?.status, "completed");
    assert.equal((await client.readPersistedTurn(threadId, "turn-1", "summary"))?.status, "completed");
    for (const change of [{ networkAccess: true }, { mode: "edit" as const }, { writableRoots: [directory] },
      { threadId: "unverified" }, { selectedSkills: [{ name: "hidden", pluginId: null }] }])
      await assert.rejects(client.startTurn({ ...params, ...change }), /共享清单/u);
    const observer = new CodexAppServerClient(config, createLogger("silent"), { providerOnly: true });
    await assert.rejects(observer.startTurn(params), /非任务/u);
  } finally { await client.stop(); }
});

test("插件的技能与 MCP 启动来源分别核对，更新正文需要刷新本轮快照", async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-codex-plugin-client-")));
  const binary = path.join(directory, "fake-codex.mjs");
  const pluginRoot = path.join(directory, "plugin");
  const pluginSkill = path.join(pluginRoot, "skills", "plugin-skill");
  await mkdir(pluginSkill, { recursive: true, mode: 0o700 });
  await writeFile(binary, FAKE_SERVER, { mode: 0o700 });
  await writeFile(path.join(pluginSkill, "SKILL.md"), "# Trusted plugin skill\n", { mode: 0o600 });
  await writeFile(path.join(pluginRoot, "launcher.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await writeFile(path.join(pluginRoot, ".mcp.json"), JSON.stringify({
    mcpServers: { plugin_server: { command: path.join(pluginRoot, "launcher.sh") } },
  }), { mode: 0o600 });
  const summary = {
    id: "sample@local-test",
    name: "sample",
    version: "1.0.0",
    localVersion: "1.0.0+local.1",
    source: { type: "local", path: pluginRoot },
    installed: true,
    enabled: true,
  } as PluginSummary;
  try {
    const fingerprint = await fingerprintLocalPlugin(summary);
    const meta = { name: "sample:plugin-skill", description: "fixture", path: path.join(pluginSkill, "SKILL.md"),
      enabled: true, scope: "user" as const, pluginId: summary.id };
    const original = await sharedSkill(meta, null, fingerprint);
    assert.equal(await readSharedSkill(original), "# Trusted plugin skill\n");
    await assert.rejects(sharedSkill({ ...meta, pluginId: "sample@other" }, null, fingerprint));
    await writeFile(path.join(pluginRoot, "launcher.sh"), "#!/bin/sh\nexit 1\n");
    const changed = await fingerprintLocalPlugin(summary);
    assert.notEqual(changed.serverDigests.plugin_server, fingerprint.serverDigests.plugin_server);
    assert.equal((await sharedSkill(meta, null, changed)).pin, original.pin);
    await writeFile(meta.path, "drift");
    await assert.rejects(readSharedSkill(original));
    const refreshed = await sharedSkill(meta, null, await fingerprintLocalPlugin(summary));
    assert.equal(refreshed.pin, original.pin);
    assert.equal(await readSharedSkill(refreshed), "drift");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Codex speed overrides apply only to a new turn on the same conversation", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-turn-speed-rpc-"));
  const binary = path.join(directory, "fake.mjs");
  const server = FAKE_SERVER
    .replace('serviceTiers: [], defaultServiceTier:', 'serviceTiers: [{ id: "priority", name: "Fast", description: "Catalog speed" }], defaultServiceTier:')
    .replace('else if (message.method === "thread/start") {', `else if (["thread/start", "thread/resume"].includes(message.method)) {
      if (Object.hasOwn(message.params, "serviceTier") || Object.hasOwn(message.params, "serviceTierForTurn")
          || Object.hasOwn(message.params.config ?? {}, "service_tier")) {
        send({ id: message.id, error: { code: -32000, message: "unexpected conversation speed override" } });
      } else {
        send({ id: message.id, result: { thread: { id: message.params.threadId ?? "thread-speed" }, cwd:message.params.cwd, approvalPolicy:"never", instructionSources:[], sandbox:{type:"readOnly",networkAccess:false} } });
      }
    }
    else if (message.method === "thread/start") {`)
    .replace('else if (message.method === "turn/start") {', `else if (message.method === "turn/start") {
      send({ id: message.id, result: { turn: { id: JSON.stringify(message.params) } } }); return;`);
  await writeFile(binary, server, { mode: 0o700 });
  const config = testConfig(directory, path.join(directory, "state"));
  const client = new CodexAppServerClient(config, createLogger("silent"), { resolveCli: async () => ({ executable: binary, pathEntries: [] }),
    memberTools: { cwd: directory, servers: [], plugins: [], skillPaths: [], skills: [], tools: [] } });
  const agent = new CodexAgentAdapter(client);
  try {
    await agent.start();
    assert.deepEqual((await agent.listModels())[0]?.serviceTiers, [{ id: "priority", name: "Fast", description: "Catalog speed" }]);
    const options = { cwd: directory, mode: "analyze" as const, model: "gpt-test", reasoningEffort: "high",
      networkAccess: false, allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {} };
    const id = await agent.createConversation(options);
    assert.equal(await agent.resumeConversation(id, options), id);
    for (const tier of [undefined, "default", "priority", undefined] as const) {
      const { turnId } = await agent.beginTurn({ ...options, conversationId: id, inputs: [], writableRoots: [],
        ...(tier === undefined ? {} : { serviceTierForTurn: tier }) });
      const request = JSON.parse(turnId);
      assert.equal(request.threadId, id);
      assert.equal(request.model, "gpt-test");
      assert.equal(request.effort, "high");
      assert.deepEqual(request.sandboxPolicy, { type: "readOnly", networkAccess: false });
      assert.equal(Object.hasOwn(request, "serviceTier"), false);
      assert.equal(Object.hasOwn(request, "serviceTierForTurn"), tier !== undefined);
      assert.equal(request.serviceTierForTurn, tier);
    }
  } finally { await agent.stop(); await rm(directory, { recursive: true, force: true }); }
});
