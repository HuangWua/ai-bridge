import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentSkill, AgentToolProviderStatus } from "../../src/agents/types.js";
import type { ProjectRecord, SessionRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { preflightToolProviders, workflowSource } from "../legacy/tasks/preflight.js";
import { MAX_DRAFT_BYTES, parseWorkflowResult, resolveTaskSkill } from "../legacy/tasks/workflow.js";
import { taskStatusHeadline, taskStatusTone } from "../legacy/presentation/theme.js";
import { parseCommand } from "../legacy/domain/commands.js";
import { FakeAgent } from "../fakes/agent.js";
import { testConfig } from "../helpers.js";

function project(root = "/project"): ProjectRecord {
  return { alias: "test", displayName: "Test", root, enabled: true, allowWrite: true, requireWorktreeForWrite: true,
    networkAccess: false, skills: [], plugins: {}, mcpServers: {} };
}
const session = { selectedSkill: null, selectedSkillPluginId: null } as SessionRecord;
const skill: AgentSkill = { name: "data-repair", description: "workflow", path: "/project/.agents/skills/data-repair/SKILL.md", pluginId: null, enabled: true };

test("explicit workflow selection respects exact identity and project disable, excluding URLs and filesystem paths", () => {
  const p = project();
  for (const input of ["使用/data-repair 处理", "请使用 /data-repair 处理", "$data-repair 处理"]) assert.equal(resolveTaskSkill(input, session, p, [skill]), skill);
  for (const input of ["https://example.invalid/data-repair test", "/data-repair/notes", "解释 data-repair", "/data-repair-evil 处理"]) assert.equal(resolveTaskSkill(input, session, p, [skill]), null);
  p.skills = [{ name: skill.name, pluginId: null, enabled: false }];
  assert.throws(() => resolveTaskSkill("使用 /data-repair 处理", session, p, [skill]), /未获当前项目启用/);
  p.skills = [];
  assert.throws(() => resolveTaskSkill("使用 /data-repair 处理", session, p, [skill, { ...skill, pluginId: "other" }]), /重名/);
});

test("workflow result rejects duplicate, reserved, traversal, byte-oversize and missing recovery actions", () => {
  const good = { status: "needs_confirmation", summary: "草稿已准备", nextAction: "请核对后确认提交", artifacts: [{ filename: "action.sql", content: "SELECT 1;" }] };
  assert.equal(parseWorkflowResult(JSON.stringify(good)).status, "needs_confirmation");
  for (const filename of ["../action.sql", "result.md", "sub/action.sql", "file.sh", "a..b.sql", ".env", "a.sql\u0000"]) {
    assert.throws(() => parseWorkflowResult(JSON.stringify({ ...good, artifacts: [{ filename, content: "x" }] })));
  }
  assert.throws(() => parseWorkflowResult(JSON.stringify({ ...good, artifacts: [good.artifacts[0], { filename: "ACTION.sql", content: "x" }] })));
  assert.throws(() => parseWorkflowResult(JSON.stringify({ ...good, artifacts: [{ filename: "large.md", content: "中".repeat(Math.floor(MAX_DRAFT_BYTES / 2)) }] })));
  assert.throws(() => parseWorkflowResult(JSON.stringify({ ...good, status: "blocked", nextAction: " " })));
  assert.throws(() => parseWorkflowResult("模型说已经做完了"));
  assert.equal(taskStatusHeadline("SUCCEEDED", "流程受阻"), "流程受阻");
  assert.equal(taskStatusTone("SUCCEEDED", "流程受阻"), "warning");
  assert.equal(taskStatusTone("SUCCEEDED", "流程等待确认"), "approval");
});

test("tool preflight waits for required provider, ignores auth introspection, and leaves optional failures nonblocking", async () => {
  const p = project();
  p.mcpServers.required = { enabled: true, pluginId: null, required: true, approvalMode: "inherit", toolMode: "inherit", tools: {} };
  let calls = 0;
  const statuses = (status: AgentToolProviderStatus["status"]): AgentToolProviderStatus[] => [{ name: "required", pluginId: null, status, toolNames: ["read"], catalogFailed: false }];
  const agent = new FakeAgent() as FakeAgent & { listToolProviders(): Promise<AgentToolProviderStatus[]> };
  agent.listToolProviders = async () => statuses(++calls === 1 ? "starting" : "connected");
  assert.equal((await preflightToolProviders(agent, "thread", p, { pollMs: 1, waitMs: 100 }))[0]?.status, "connected");
  assert.equal(calls, 2);
  for (const state of ["authenticationRequired", "disabled", "failed", "unknown"] as const) {
    agent.listToolProviders = async () => statuses(state);
    await assert.rejects(preflightToolProviders(agent, "thread", p, { waitMs: 0 }), /必需工具尚未就绪/);
  }
  agent.listToolProviders = async () => { throw new Error("private upstream detail"); };
  await assert.rejects(preflightToolProviders(agent, "thread", p), /必需工具连接状态未能确认/);
  p.mcpServers.required.required = false;
  assert.deepEqual(await preflightToolProviders(agent, "thread", p), []);
});

test("workflow version uses current source without overwriting worktree, and detects changed project rules", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "workflow-source-"));
  const root = await realpath(temp);
  const source = path.join(root, "project"), cwd = path.join(root, "worktree");
  const relative = ".agents/skills/data-repair/SKILL.md";
  try {
    for (const dir of [source, cwd]) { await mkdir(path.dirname(path.join(dir, relative)), { recursive: true }); await writeFile(path.join(dir, "AGENTS.md"), "same rules"); }
    await writeFile(path.join(source, relative), "current skill");
    await writeFile(path.join(cwd, relative), "old skill");
    const result = await workflowSource(project(source), cwd, { ...skill, path: path.join(source, relative) });
    assert.equal(result.skillChanged, true);
    assert.match(result.note, /current project workflow/);
    assert.equal(await readFile(path.join(cwd, relative), "utf8"), "old skill");
    await writeFile(path.join(cwd, "AGENTS.md"), "modified rules");
    await assert.rejects(workflowSource(project(source), cwd, null), /AGENTS.md 不一致/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test("member drafts roll back the entire batch on a later collision or registry failure", async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "member-draft-batch-"));
  const db = new BridgeDatabase(path.join(temp, "state", "bridge.sqlite"));
  t.after(async () => { db.close(); await rm(temp, { recursive: true, force: true }); });
  db.initialize();
  const service = new ArtifactService(testConfig(temp, path.join(temp, "state")), db);
  const task = "T-BATCH";
  const output = service.outputDirectory(task);
  const one = { filename: "first.txt", content: "first" };
  const two = { filename: "second.txt", content: "second" };
  const signal = new AbortController().signal;
  db.db.exec("CREATE TEMP TABLE registry(name TEXT UNIQUE)");
  db.createArtifact = () => { db.db.prepare("INSERT INTO registry VALUES (?)").run("unique"); };
  await assert.rejects(service.writeMemberDrafts(task, [one, two], signal), /UNIQUE/);
  assert.deepEqual(await readdir(output), []);
  assert.deepEqual(db.db.prepare("SELECT * FROM registry").all(), []);
  await writeFile(path.join(output, two.filename), "existing");
  await assert.rejects(service.writeMemberDrafts(task, [one, two], signal), /EEXIST/);
  assert.deepEqual(await readdir(output), [two.filename]);
  assert.equal(await readFile(path.join(output, two.filename), "utf8"), "existing");
  assert.deepEqual(db.db.prepare("SELECT * FROM registry").all(), []);
});

test("artifact writer creates owner-only text drafts and rejects parent links, final links and overwrites", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "workflow-artifacts-"));
  const db = new BridgeDatabase(path.join(temp, "state", "bridge.sqlite"));
  db.initialize();
  const service = new ArtifactService(testConfig(temp, path.join(temp, "state")), db);
  // Artifact table has a task foreign key; intercept only registry insertion for this file-boundary unit test.
  const records: unknown[] = [];
  db.createArtifact = (record) => { records.push(record); };
  try {
    const file = await service.writeDraft("T-TEST", "draft.sql", "SELECT 1;");
    assert.equal(await readFile(file.safePath, "utf8"), "SELECT 1;");
    assert.equal(records.length, 1);
    await assert.rejects(service.writeDraft("T-TEST", "draft.sql", "replace"), /EEXIST/);
    await assert.rejects(service.writeDraft("T-TEST", "../../escape.sql", "x"));
    await mkdir(path.join(temp, "outside"));
    await symlink(path.join(temp, "outside"), path.join(temp, "state", "tasks", "T-LINK"));
    await assert.rejects(service.writeDraft("T-LINK", "draft.sql", "x"), /symlinks/);
    await symlink(file.safePath, path.join(path.dirname(file.safePath), "linked.sql"));
    await assert.rejects(service.registerFile("T-TEST", path.join(path.dirname(file.safePath), "linked.sql"), "text/plain"));
  } finally { db.close(); await rm(temp, { recursive: true, force: true }); }
});

test("retry command is explicit and bounded", () => {
  assert.deepEqual(parseCommand("/retry T-ABC new"), { type: "retry", taskId: "T-ABC", freshConversation: true });
  for (const text of ["/retry", "/retry ../../x", "/retry T-ABC force", "/retry T-ABC new x"]) assert.equal(parseCommand(text).type, "invalid");
});
