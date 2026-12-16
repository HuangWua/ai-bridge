import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pino } from "pino";
import { CodexAgentAdapter } from "../../src/adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../../src/adapters/codex/client.js";
import { sharedSkill } from "../../src/adapters/codex/member-skills.js";
import { sharedProfile, type MemberToolPolicy } from "../../src/adapters/codex/member-policy.js";
import type { CodexThreadOptions } from "../../src/adapters/codex/types.js";
import { AgentOperationError } from "../../src/agents/types.js";
import { ThreadBindingService } from "../../src/context/thread-binding-service.js";
import type { SessionRecord, TaskRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { captureLogger, testConfig } from "../helpers.js";

// A local JSONL mock only; it cannot start Codex or contact any external service.
const SERVER = `#!/usr/bin/env node
import readline from "node:readline";
const input = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let current, archived = false, skillRoot;
input.on("line", (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ id: message.id, result });
  const fail = (text, code = -32600) => send({ id: message.id, error: { code, message: text } });
  if (JSON.stringify(message.params ?? {}).includes("T-adapter-timing")) return fail("diagnostics leaked to RPC");
  if (message.method === "initialize") reply({ userAgent: "fake" });
  else if (message.method === "initialized") return;
  else if (message.method === "skills/extraRoots/set") {
    if (message.params.extraRoots.length !== 1 || !message.params.extraRoots[0].endsWith("/.agents/skills"))
      return fail("unexpected skill root");
    for (const feature of ["unified_exec", "shell_tool", "multi_agent_v2"]) {
      if (process.argv[process.argv.indexOf(feature) - 1] !== "--disable") return fail("expected existing feature restrictions");
    }
    if (!process.argv.includes("project_doc_max_bytes=0")) return fail("unexpected project instructions");
    skillRoot = message.params.extraRoots[0];
    reply({});
  }
  else if (message.method === "config/read") reply({ config: {
    web_search: process.argv.includes('web_search="disabled"') ? "disabled" : "live",

  }, origins: {}, layers: null });
  else if (message.method === "skills/list") {
    const cwd = message.params.cwds[0];
    if (cwd.endsWith("/S-skills")) {
      if (!skillRoot) return fail("skill root not registered");
      return reply({ data: [{ cwd, errors: [], skills: [
        { name: "fixture", description: "demo", pluginId: null, enabled: true, scope: "repo", path: skillRoot + "/fixture/SKILL.md" },
      ] }] });
    }
    if (current?.id === "member" || process.argv.includes("plugins.late@local.enabled=false")) {
      const path = "/late-private/SKILL.md";
      const enabled = !process.argv.some(arg => arg.includes('{path="' + path + '",enabled=false}'));
      return reply({ data: [{ cwd, errors: [], skills: [{ name: "late", pluginId: "late@local", enabled, path }] }] });
    }
    reply({ data: [{ cwd, errors: [], skills: [] }] });
  }
  else if (message.method === "mcpServerStatus/list") {
    const {threadId, detail, cursor, serverName, environmentId} = message.params;
    if (!current?.id.startsWith("archive-mcp-")) return reply({data: [], nextCursor: null});
    if (current.id !== threadId) return fail("wrong thread");
    const server = name => ({ name, environmentId: name === "b" ? "local" : null, pluginId: null,
      runtimeStatus: "disabled", tools: {}, toolsError: null, resources: [], resourceTemplates: [] });
    if (detail === "toolsAndAuthOnly" && !serverName) {
      return reply({data: [server(cursor ? "b" : "a")], nextCursor: cursor ? null : "next"});
    }
    if (detail !== "full" || !serverName || (serverName === "b" && environmentId !== "local")) return fail("expected scoped full lookup");
    // Neither result can arrive until both pages have been read and both lookups are in flight.
    const pending = current.pending ??= [];
    pending.push(() => {
      const item = server(serverName);
      if (serverName === "b") {
        if (threadId.endsWith("-missing")) return reply({data: [], nextCursor: null});
        if (threadId.endsWith("-ambiguous")) return reply({data: [item], nextCursor: "more"});
        if (threadId.endsWith("-wrong")) item.environmentId = "other";
        if (threadId.endsWith("-resource")) item.resources.push({});
        if (threadId.endsWith("-template")) item.resourceTemplates.push({});
        if (threadId.endsWith("-tool")) item.tools.write = {};
      }
      reply({data: [item], nextCursor: null});
    });
    if (pending.length === 2) pending.reverse().forEach(fn => fn());
  }
  else if (["thread/start", "thread/resume"].includes(message.method) && message.params.cwd.endsWith("/S-log")) {
    const { cwd, threadId, approvalPolicy, sandbox, developerInstructions: rules } = message.params;
    if (approvalPolicy !== "never" || sandbox !== "read-only" || "default_permissions" in message.params.config)
      return fail("expected approval-free reads only");
    if (rules.length > 180 || /sample-guide|status=|mysql|purchase-cooperation|nextAction|retrieve_context/.test(rules))
      return fail("unexpected orchestration");
    const live = process.argv.includes('web_search="live"');
    if (!rules.includes("企业微信私聊") || !rules.includes("原生追问") || rules.includes("检索词") !== live
        || message.params.config.web_search !== (live ? "live" : "disabled"))
      return fail("wrong chat instructions or search policy");
    reply({ thread: { id: threadId ?? "log", ephemeral: message.params.ephemeral }, cwd, approvalPolicy, instructionSources: [],
      sandbox: { type: "readOnly", networkAccess: false } });
  }
  else if (message.method === "thread/start") {
    if (!message.params.ephemeral || message.params.sandbox !== "read-only") return fail("expected temporary read-only thread");
    reply({ thread: { id: "thread-new", ephemeral: true }, cwd: message.params.cwd, approvalPolicy: "never", instructionSources: [], sandbox: { type: "readOnly", networkAccess: false } });
  }
  else if (message.method === "thread/resume") {
    if (message.params.excludeTurns !== true) return fail("resume options changed");
    const id = message.params.threadId;
    if (id.startsWith("upgraded-")) {
      const { config, cwd, approvalPolicy, sandbox, permissions } = message.params;
      const profile = process.argv.find(a => a.startsWith("default_permissions="));
      if (!profile || profile !== "default_permissions=" + JSON.stringify(config.default_permissions))
        return fail("Could not load saved permission profile from prior CLI");
      if (sandbox || permissions || config.permissions || config.web_search !== "disabled" || config.model_reasoning_effort !== "high")
        return fail("changed permission or model settings");
      current = { id };
      return reply({ thread: current, cwd, approvalPolicy, instructionSources: [],
        activePermissionProfile: { id: id === "upgraded-wrong" ? "saved-profile" : config.default_permissions },
        sandbox: { type: "readOnly", networkAccess: false } });
    }
    if (id.startsWith("archive-")) {
      if (archived) return fail("session is archived");
      current = { id, sessionId: id, cwd: message.params.cwd, originator: "wecom_codex_bridge",
        ephemeral: false, parentThreadId: null, forkedFromId: null, status: { type: id === "archive-busy" ? "active" : "idle" } };
      return reply({ thread: current, cwd: current.cwd, approvalPolicy: "never", instructionSources: [],
        sandbox: { type: "readOnly", networkAccess: false } });
    }
    if (message.params.threadId === "missing") return fail("no rollout found");
    if (id.startsWith("skill-member-")) {
      const { cwd, approvalPolicy, sandbox, config } = message.params;
      if (!cwd.endsWith("/S-skills") || approvalPolicy !== "never" || sandbox !== "read-only"
        || !process.argv.some(a => a.includes('path="' + skillRoot + '/fixture/SKILL.md",enabled=true'))
        || !process.argv.some(a => a.includes('path="/unshared/SKILL.md",enabled=false'))) return fail("skill scoping changed");
      current = { id };
      return reply({ thread: current, cwd, approvalPolicy, instructionSources: [], sandbox: { type: "readOnly", networkAccess: false } });
    }
    if (id === "member") {
      current = { id };
      return reply({ thread: current, cwd: message.params.cwd, approvalPolicy: message.params.approvalPolicy,
        instructionSources: [], sandbox: { type: "readOnly", networkAccess: false } });
    }
    reply({ thread: { id: message.params.threadId }, cwd: message.params.cwd, approvalPolicy: "never", instructionSources: [], sandbox: { type: "readOnly", networkAccess: false } });
  }
  else if (message.method === "turn/start" && current?.id.startsWith("skill-member-")) {
    const { threadId, input, sandboxPolicy, approvalPolicy } = message.params;
    if (threadId !== current.id || sandboxPolicy.type !== "readOnly" || sandboxPolicy.networkAccess || approvalPolicy !== "never")
      return fail("skill granted extra authority");
    if ("outputSchema" in message.params) return fail("unexpected schema");
    const [question, workflow] = input;
    if (question?.type !== "text" || input.length > 2) return fail("unexpected member input");
    if (question.text === "fixture automatic question") {
      if (workflow) return fail("automatic question gained extra skill input");
    } else if (question.text === "fixture native question") {
      if (workflow?.type !== "skill" || workflow.name !== "fixture" || workflow.path !== skillRoot + "/fixture/SKILL.md")
        return fail("native selection must use only a typed skill input");
    } else return fail("unexpected member question");
    reply({ turn: { id: "skill-turn" } });
  }
  else if (message.method === "thread/read") {
    if (archived && current.id.startsWith("archive-cold-")) {
      const id = current.id === "archive-cold-other-id" ? "other-thread" : current.id;
      return fail("thread not loaded: " + id, current.id === "archive-cold-other-code" ? -32603 : -32600);
    }
    if (current.id === "archive-interrupted" && !archived && (current.checks ?? 0) < 4) {
      current.checks = (current.checks ?? 0) + 1;
      return reply({ thread: { ...current, status: { type: "active" } } });
    }
    reply({ thread: current });
  }
  else if (message.method === "thread/list") {
    if (message.params.archived) {
      if (message.params.includedThreadIds?.length !== 1 || message.params.includedThreadIds[0] !== current.id)
        return fail("must filter by original id");
      const thread = current.id === "archive-cold-other-owner" ? { ...current, originator: "other" } : current;
      return reply({ data: archived ? [thread] : [], nextCursor: null });
    }
    if (!message.params.sourceKinds.includes("subAgent")) return fail("child scope");
    if (message.params.cwd != null) {
      if (message.params.cwd !== current.cwd) return fail("member child scope");
      return reply({ data: current.id === "archive-child" ? [{}] : [], nextCursor: null });
    }
    if (current.id === "archive-child") {
      if (!message.params.cursor) return reply({ data: [{ sessionId: "unrelated" }], nextCursor: "next" });
      return reply({ data: [{ sessionId: current.id, cwd: current.cwd + "/other" }], nextCursor: null });
    }
    reply({ data: [{ sessionId: "unrelated", parentThreadId: "another-thread" }], nextCursor: null });
  }
  else if (message.method === "thread/turns/list") {
    if (message.params.limit !== 1 || message.params.sortDirection !== "desc") return fail("only inspect latest");
    const status = { "archive-interrupted": "interrupted", "archive-failed": "failed",
      "archive-running": "inProgress", "archive-unknown-status": "unknown" }[current.id] ?? "completed";
    const id = archived && current.id === "archive-cold-other-turn" ? "other-turn" : "turn-1";
    reply({ data: [{ id, status }], nextCursor: null });
  }
  else if (message.method === "thread/archive") {
    if (message.params.threadId !== current.id || archived) return fail("wrong archive");
    archived = true;
    current.status.type = "notLoaded";
    reply({});
  }
  else if (message.method === "thread/unarchive") {
    if (message.params.threadId !== current.id || !archived) return fail("wrong restore");
    archived = false;
    reply({ thread: current.id === "archive-wrong" ? { ...current, id: "other" } : current });
  }
  else if (message.method === "turn/start") reply({ turn: { id: "turn-mock" } });
  else fail("unexpected RPC");
});
`;

test("普通用户枚举所有分页并并行核对同一线程的完整 MCP 清单，遗漏、错配和额外权限均中止", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-member-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  // Check parallel lookups via the mock's reply barrier, not process startup speed.
  config.codex.requestTimeoutMs = 10_000;
  await writeFile(binary, SERVER, { mode: 0o700 });
  const { logger, records } = captureLogger();
  const resolveCli = async () => ({ executable: binary, pathEntries: [] });
  const member = new CodexAppServerClient(config, logger, { resolveCli, memberTools: { cwd: dir, servers: [], skillPaths: [], plugins: [], skills: [], tools: [] } });
  const options: CodexThreadOptions = { cwd: path.join(dir, "member-contexts", "S-test"), mode: "analyze",
    model: null, reasoningEffort: null, networkAccess: false, allowedSkills: [], selectedSkills: [],
    allowedMcpServers: {}, allowedPlugins: {}, diagnosticTaskId: "T-check" };
  try {
    await member.start();
    assert.equal(await member.resumeThread("archive-mcp-ok", options), "archive-mcp-ok");
    assert.ok(records.some(r => r.phase === "member-mcp" && r.taskId === "T-check" && r.outcome === "succeeded"));
    for (const fault of ["missing", "ambiguous", "wrong", "resource", "template", "tool"]) {
      const threadId = "archive-mcp-" + fault;
      await assert.rejects(member.resumeThread(threadId, options), /MCP|共享清单|工具清单/u);
      await assert.rejects(member.startTurn({ ...options, threadId, inputs: [], writableRoots: [] }), /共享清单/u);
    }
  } finally { await member.stop(); }
});

for (const publicSearch of [true, false]) test(`私聊启动和恢复沿用简短交互说明和同一个搜索开关 ${publicSearch}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-member-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  await writeFile(binary, SERVER, { mode: 0o700 });
  const memberTools: MemberToolPolicy = { cwd: dir, servers: [], skillPaths: [], plugins: [], skills: [], tools: [], publicSearch };
  const client = new CodexAppServerClient(config, captureLogger().logger, { resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools });
  const options: CodexThreadOptions = { cwd: path.join(dir, "member-contexts", "S-log"), mode: "analyze",
    model: null, reasoningEffort: null, networkAccess: false, allowedSkills: [], selectedSkills: [],
    allowedMcpServers: {}, allowedPlugins: {} };
  try {
    await client.start();
    assert.equal(await client.startThread(options), "log");
    assert.equal(await client.resumeThread("log", options), "log");
    for (const effective of [{ web_search: publicSearch ? "disabled" : "live" }, { web_search: "cached" }, {}]) {
      const mock = t.mock.method(client, "readEffectiveConfig", async () => effective);
      await assert.rejects(client.resumeThread("log", options), /共享清单/u);
      mock.mock.restore();
    }
  } finally { await client.stop(); }
});

test("CLI 包路径改变后用当前只读配置续接原线程，拒绝返回的旧权限", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-cli-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  await writeFile(binary, SERVER, { mode: 0o700 });
  const cwd = path.join(dir, "S-existing");
  const policy: MemberToolPolicy = { cwd: dir, workspace: cwd, servers: [], skillPaths: [], plugins: [], skills: [], tools: [],
    readOnlyRoots: [path.join(dir, "work")], bundledSearchDir: path.join(dir, "new", "codex-path") };
  assert.notEqual(sharedProfile(policy).id, sharedProfile({ ...policy, bundledSearchDir: path.join(dir, "old", "codex-path") }).id);
  const client = new CodexAppServerClient(config, captureLogger().logger, { resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools: policy });
  const options: CodexThreadOptions = { cwd, mode: "analyze", model: null, reasoningEffort: "high", networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {} };
  try {
    await client.start();
    assert.equal(await client.resumeThread("upgraded-ok", options), "upgraded-ok");
    await assert.rejects(client.resumeThread("upgraded-wrong", options), /共享清单/u);
    await assert.rejects(client.startTurn({ ...options, threadId: "upgraded-wrong", inputs: [], writableRoots: [] }), /共享清单/u);
  } finally { await client.stop(); }
});

test("私聊临时归档只接受本客户端已验证的空闲原线程，恢复后仍须重新续接", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-member-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  await writeFile(binary, SERVER, { mode: 0o700 });
  const client = new CodexAppServerClient(config, captureLogger().logger, {
    resolveCli: async () => ({ executable: binary, pathEntries: [] }),
    memberTools: { cwd: dir, servers: [], skillPaths: [], plugins: [], skills: [], tools: [] },
  });
  const agent = new CodexAgentAdapter(client);
  const cwd = path.join(config.stateDir, "member-contexts", "S-member");
  const options: CodexThreadOptions = { cwd, mode: "analyze", model: null, reasoningEffort: null, networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {} };
  const change = (id: string, archive: boolean, turn = "turn-1") =>
    agent.setBridgeConversationArchived(id, cwd, turn, archive, new AbortController().signal);
  try {
    await agent.start();
    await assert.rejects(change("archive-unknown", true), /不匹配/);
    for (const id of ["archive-busy", "archive-child"]) {
      await agent.resumeConversation(id, options);
      assert.equal(await change(id, true), false);
    }
    for (const id of ["archive-running", "archive-unknown-status"]) {
      await agent.resumeConversation(id, options);
      await assert.rejects(change(id, true), /未确认完成/);
    }
    for (const id of ["archive-interrupted", "archive-failed"]) {
      await agent.resumeConversation(id, options);
      assert.equal(await change(id, true), true);
      assert.equal(await change(id, false), true);
      assert.equal(await agent.resumeConversation(id, options), id);
    }
    const id = "archive-ok";
    await agent.resumeConversation(id, options);
    await assert.rejects(change(id, true, "other"), /未确认完成/);
    assert.equal(await change(id, true), true);
    await assert.rejects(agent.resumeConversation(id, options),
      error => error instanceof AgentOperationError && error.kind === "conversation-archived");
    await assert.rejects(change(id, false, "other"), /未确认完成/);
    assert.equal(await change(id, false), true);
    assert.equal(await change(id, false), false);
    {
      await assert.rejects(client.startTurn({ ...options, threadId: id, inputs: [], writableRoots: [] }), /共享清单/u);
    }
    assert.equal(await agent.resumeConversation(id, options), id);
    await agent.resumeConversation("archive-wrong", options);
    assert.equal(await change("archive-wrong", true), true);
    await assert.rejects(change("archive-wrong", false), /不同的 Bridge 线程/);
  } finally { await agent.stop(); }
});

const coldArchiveLookup = ["thread/read:failed", "thread/read:failed", "thread/list:completed"];
const coldArchiveLatestTurn = [...coldArchiveLookup, "thread/turns/list:completed"];

for (const [scenario, expected] of [
  ["verified", [...coldArchiveLatestTurn, "thread/unarchive:completed", "thread/resume:completed"]],
  ["other-owner", coldArchiveLookup],
  ["other-turn", coldArchiveLatestTurn],
  ["other-id", ["thread/read:failed"]],
  ["other-code", ["thread/read:failed"]],
] as const) test(`普通用户冷线程只在原归档证据齐全时恢复原绑定 ${scenario}`, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-member-cold-"));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  const { logger, records } = captureLogger();
  const client = new CodexAppServerClient(config, logger, {
    resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools: { cwd: dir, servers: [], skillPaths: [], plugins: [], skills: [], tools: [] },
  });
  const agent = new CodexAgentAdapter(client);
  const database = new BridgeDatabase(path.join(dir, "fixture.sqlite"));
  const threadId = `archive-cold-${scenario}`;
  const cwd = path.join(config.stateDir, "member-contexts", "S-cold");
  const options: CodexThreadOptions = { cwd, mode: "analyze", model: null, reasoningEffort: null, networkAccess: false,
    allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {} };
  const at = "2026-12-07T00:00:00.000Z";
  const session: SessionRecord = {
    id: "S-cold", sessionKey: "cold-fixture", installationId: config.installationId, botId: "bot", senderId: "member",
    channelKey: "member", projectAlias: "test", sessionAlias: "member-default", codexThreadId: threadId,
    selectedSkill: null, selectedSkillPluginId: null, selectedModel: null, selectedReasoningEffort: null,
    createdAt: at, updatedAt: at,
  };
  function task(id: string): TaskRecord {
    return { id, sessionId: session.id, senderId: session.senderId, projectAlias: session.projectAlias, prompt: "offline fixture",
      mode: "analyze", status: "QUEUED", phase: "queued", codexThreadId: null, codexTurnId: null, model: null,
      reasoningEffort: null, configRevision: 1, policyDigest: "fixture", worktreePath: null, worktreeBaseCommit: null,
      resultText: null, errorText: null, deliveryStatus: "NOT_STARTED", createdAt: at, updatedAt: at, startedAt: null, finishedAt: null };
  }
  const start = async (): Promise<never> => assert.fail("must not create a replacement thread");
  const change = (id: string, archived: boolean) => agent.setBridgeConversationArchived(id, cwd, "turn-1", archived, new AbortController().signal);
  try {
    await writeFile(binary, SERVER, { mode: 0o700 });
    database.initialize();
    database.createSession(session);
    await agent.start();
    const bindings = new ThreadBindingService(database, agent, logger);
    const previous = task("T-cold-first");
    database.createTask(previous);
    const first = await bindings.acquire(previous, session, cwd, previous.policyDigest, {
      start, resume: id => agent.resumeConversation(id, options),
    });
    assert.equal(await change(threadId, true), true);
    if (scenario === "verified") await assert.rejects(agent.readConversationStatus(threadId),
      error => error instanceof AgentOperationError && error.kind === "conversation-not-loaded");

    const next = task("T-cold-followup");
    database.createTask(next);
    const offset = records.length;
    const resumed = bindings.acquire(next, database.getSession(session.id)!, cwd, next.policyDigest, {
      start,
      resume: async id => {
        assert.equal(id, threadId);
        assert.equal(await change(id, false), true);
        return agent.resumeConversation(id, options);
      },
    });
    if (scenario === "verified") {
      const result = await resumed;
      assert.equal(result.resolution, "RESUMED");
      assert.equal(result.conversationId, threadId);
      assert.equal(result.binding.id, first.binding.id);
    } else if (scenario === "other-id" || scenario === "other-code") {
      await assert.rejects(resumed, error => error instanceof AgentOperationError && error.kind === "other");
    } else {
      await assert.rejects(resumed);
    }
    const rpc = records.slice(offset).filter(entry => typeof entry.rpcMethod === "string" && entry.rpcMethod.startsWith("thread/")
      && (entry.event === "codex.rpc.completed" || entry.event === "codex.rpc.failed"))
      .map(entry => `${entry.rpcMethod}:${String(entry.event).split(".").at(-1)}`);
    assert.deepEqual(rpc, expected);
    assert.equal(database.currentAgentConversationBinding(session.id)?.id, first.binding.id);
  } finally { await agent.stop(); database.close(); await rm(dir, { recursive: true, force: true }); }
});

test("迟到的技能仅在进程重建后补禁，日志不含路径", async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-member-resume-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const config = testConfig(dir, path.join(dir, "state"));
    const binary = path.join(dir, "mock.mjs");
    await writeFile(binary, SERVER, { mode: 0o700 });
    const { logger, records } = captureLogger();
    const memberTools: MemberToolPolicy = { cwd: dir, servers: [], skillPaths: ["/existing/SKILL.md"],
      plugins: [], skills: [], tools: [] };
    const client = new CodexAppServerClient(config, logger, { resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools });
    const agent = new CodexAgentAdapter(client);
    const options: CodexThreadOptions = { cwd: dir, mode: "analyze", model: null, reasoningEffort: null, networkAccess: false,
      allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, diagnosticTaskId: "T-member" };
    try {
      await agent.start();
      await assert.rejects(agent.resumeConversation("member", options),
        e => e instanceof AgentOperationError && e.kind === "member-skills-changed");
      await assert.rejects(client.startTurn({ ...options, threadId: "member", inputs: [], writableRoots: [] }), /共享清单/u);
      assert.deepEqual(memberTools.skillPaths, ["/existing/SKILL.md", "/late-private/SKILL.md"]);
      await agent.stop();
      await agent.start();
      assert.equal(await agent.resumeConversation("member", options), "member");
      assert.equal(records.filter(r => r.event === "member.policy.verified").length, 1);
      assert.doesNotMatch(JSON.stringify(records), /late-private/);
    } finally { await agent.stop(); }
  });

test("自动问答保留原文，显式技能只使用原生类型，不注入摘录或输出协议", async t => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bridge-member-skills-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = testConfig(dir, path.join(dir, "state"));
  const binary = path.join(dir, "mock.mjs");
  await writeFile(binary, SERVER, { mode: 0o700 });
  const root = path.join(dir, "project", ".agents", "skills", "fixture");
  await mkdir(root, { recursive: true });
  const file = path.join(root, "SKILL.md");
  await writeFile(file, "demo");
  const skill = await sharedSkill({ name: "fixture", description: "demo", scope: "repo",
    enabled: true, pluginId: null, path: file }, path.join(dir, "project"));
  const memberTools: MemberToolPolicy = {
    cwd: dir, servers: [], skillPaths: ["/unshared/SKILL.md"], tools: [], plugins: [], skills: [skill],
  };
  const client = new CodexAppServerClient(config, captureLogger().logger, { resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools });
  const options: CodexThreadOptions = {
    cwd: path.join(config.stateDir, "member-contexts", "S-skills"), mode: "analyze", model: null, reasoningEffort: null,
    networkAccess: false, allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {},
  };
  const prompt = (kind: string) => ({ type: "text" as const, text: `fixture ${kind} question`, text_elements: [] });
  const turn = { ...options, threadId: "skill-member-auto", writableRoots: [] };
  const selected = { ...turn, selectedSkills: [{ name: skill.name, pluginId: skill.pluginId }] };
  const input = { type: "skill" as const, name: skill.name, path: skill.path };
  try {
    await client.start();
    assert.equal(await client.resumeThread(turn.threadId, options), turn.threadId);
    assert.equal((await client.startTurn({ ...turn, inputs: [prompt("automatic")] })).turnId, "skill-turn");
    await assert.rejects(client.startTurn({ ...selected, inputs: [prompt("native"), { ...input, path: "/unshared/SKILL.md" }] }), /共享清单/u);
    assert.equal((await client.startTurn({ ...selected, inputs: [prompt("native"), input] })).turnId, "skill-turn");
    await writeFile(file, "changed");
    await assert.rejects(client.startTurn({ ...selected, inputs: [prompt("native"), input] }), /更新/u);
    await writeFile(file, "demo");
    await client.restart();
    assert.equal(await client.resumeThread(turn.threadId, options), turn.threadId);
    assert.equal((await client.startTurn({ ...turn, inputs: [prompt("automatic")] })).turnId, "skill-turn");
  } finally {
    await client.stop();
  }
});

test("Codex session logs correlate verified MCP and thread RPC without sending diagnostics to Codex", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-session-timing-"));
  const binary = path.join(directory, "mock.mjs");
  await writeFile(binary, SERVER, { mode: 0o700 });
  const config = testConfig(directory, path.join(directory, "state"));
    config.codex.requestTimeoutMs = 10_000;
  const events: Record<string, unknown>[] = [];
  const client = new CodexAppServerClient(config, pino({ level: "info", base: null }, {
    write(line: string) { events.push(JSON.parse(line)); },
  }), { resolveCli: async () => ({ executable: binary, pathEntries: [] }), memberTools: { cwd: directory, servers: [], skillPaths: [], plugins: [], skills: [], tools: [] } });
  const options: CodexThreadOptions = {
    cwd: directory, mode: "analyze", model: null, reasoningEffort: null, networkAccess: false,
    allowedSkills: [], selectedSkills: [],
    allowedMcpServers: {}, allowedPlugins: {}, diagnosticTaskId: "T-adapter-timing", ephemeral: true,
  };
  try {
    await client.start();
    assert.equal(await client.startThread(options), "thread-new");
    assert.equal(await client.resumeThread("thread-new", options), "thread-new");
    await assert.rejects(client.resumeThread("missing", options), /no rollout found/);
    await client.restart();
    assert.equal(await client.resumeThread("thread-new", options), "thread-new");
    assert.deepEqual(await client.startTurn({ ...options, threadId: "thread-new", inputs: [], writableRoots: [] }), { turnId: "turn-mock" });
    const stages = events.filter((entry) => String(entry.event).startsWith("codex.session.stage."));
    assert.ok(stages.every((entry) => entry.taskId === "T-adapter-timing"));
    const ended = stages.filter((entry) => entry.outcome !== "started");
    assert.equal(stages.length, ended.length * 2);
    for (const entry of ended) {
      assert.ok(Number(entry.durationMs) >= 0);
      assert.ok(stages.some((started) => started.stageId === entry.stageId && started.outcome === "started"));
    }
    assert.equal(ended.filter(entry => entry.phase === "member-mcp" && entry.outcome === "succeeded").length, 3);
    assert.equal(ended.some(entry => entry.phase === "local-extension-overlay"), false);
    assert.ok(ended.some((entry) => entry.phase === "thread/start" && entry.sessionOperation === "start"));
    assert.equal(ended.filter((entry) => entry.phase === "thread/resume" && entry.sessionOperation === "resume").length, 3);
    assert.equal(ended.filter((entry) => entry.phase === "thread/resume" && entry.outcome === "succeeded").length, 2);
    assert.equal(ended.filter((entry) => entry.outcome === "failed").length, 1);
    assert.doesNotMatch(JSON.stringify(stages), /no rollout found|SKILL\.md/);
    assert.equal(events.filter((entry) => entry.event === "codex.thread.local_reused").length, 0);
  } finally {
    await client.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
