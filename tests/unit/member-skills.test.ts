import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readSharedSkill, sharedSkill, skillReader } from "../../src/adapters/codex/member-skills.js";
import type { SessionRecord } from "../../src/domain/types.js";
import { resolveTaskSkills } from "../../src/tasks/workflow.js";
import type { SkillMetadata } from "../../src/generated/codex/v2/SkillMetadata.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "skill-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, ".agents/skills/inspect");
  await mkdir(path.join(folder, "agents"), { recursive: true });
  const meta: SkillMetadata = { name: "inspect", enabled: true, scope: "repo", description: "仅演示",
    path: path.join(folder, "SKILL.md"), pluginId: null };
  const body = "---\nname: inspect\n---\n\n# 说明\n\n原样内容\n\n## 新标题\n\n不能截取。\n";
  await writeFile(meta.path, body);
  const policy = path.join(folder, "agents/openai.yaml");
  const grant = () => sharedSkill(meta, root);
  return { root, meta, body, policy, grant };
}

test("按已授权名称读取完整文档，拒绝调用方路径、重名、额外参数及未选技能", async t => {
  const { grant, body, meta } = await fixture(t);
  const item = await grant();
  const tool = skillReader([item]);
  const signal = new AbortController().signal;
  assert.equal(await tool.call({ name: "inspect" }, signal), body);
  for (const input of [{ name: "other" }, { name: meta.path }, { name: "inspect", path: meta.path }])
    await assert.rejects(tool.call(input, signal));
  await assert.rejects(skillReader([item, item]).call({ name: "inspect" }, signal));
  await writeFile(meta.path, "new");
  await assert.rejects(tool.call({ name: "inspect" }, signal), /更新/u);
});

test("调用设置与正文同时登记，保留本机仅点名约束，变更后必须重核", async t => {
  const { grant, meta, policy } = await fixture(t);
  const first = await grant();
  assert.equal(first.explicitOnly, false);
  await writeFile(policy, "policy:\n  allow_implicit_invocation: false\n");
  await assert.rejects(readSharedSkill(first));
  const second = await grant();
  assert.equal(second.explicitOnly, true);
  assert.notEqual(first.pin, second.pin);
  await writeFile(policy, "policy:\n  allow_implicit_invocation: true\n");
  assert.equal((await grant()).explicitOnly, false);
  await writeFile(meta.path, "---\ndisable-model-invocation: true\n---\ncontent\n");
  assert.equal((await grant()).explicitOnly, true);
});

test("错误来源、链接、多重链接、过大文件和非法编码都拒绝读取", async t => {
  const { grant, root, meta, policy } = await fixture(t);
  const other = path.join(root, "other");
  await writeFile(other, "sample");
  await assert.rejects(sharedSkill(meta, null));
  await assert.rejects(sharedSkill({ ...meta, path: other }, root));
  await assert.rejects(sharedSkill({ ...meta, enabled: false }, root));
  await assert.rejects(sharedSkill({ ...meta, name: "../inspect" }, root));
  await symlink(other, policy);
  await assert.rejects(grant());
  await rm(policy);
  for (const contents of ["".padEnd(65537), "", Buffer.from([0xfe])]) {
    await writeFile(meta.path, contents);
    await assert.rejects(grant());
  }
  for (const fn of [link, symlink]) {
    await rm(meta.path);
    await fn(other, meta.path);
    await assert.rejects(grant());
  }
});

test("只有明确点名才附带技能，来源与技能名必须完整匹配，未共享项不能落到同名前缀", async t => {
  const { grant } = await fixture(t);
  const skill = await grant();
  const dotted = { ...skill, name: "team.book" };
  const session = { selectedSkill: null, selectedSkillPluginId: null } as SessionRecord;
  const resolve = (text: string) => resolveTaskSkills(text, session, [skill, dotted]);
  assert.deepEqual(resolve("请分析 inspect 的结果"), []);
  assert.deepEqual(resolve("请访问 https://example.invalid/inspect 查看资料"), []);
  assert.deepEqual(resolve("请使用 $team.book 汇总"), [dotted]);
  assert.deepEqual(resolve("/run $inspect 核对"), [skill]);
  assert.throws(() => resolve("请使用 $inspect:other 处理"), /不可用/u);
  assert.deepEqual(resolve("$inspect 和 $team.book 两份 $inspect"), [skill, dotted]);
});

test("原版 sample-guide 直接读取正文和原始 Markdown 参考，引用与授权绑定，绝不开放相邻脚本", async t => {
  const { root, meta, body } = await fixture(t);
  const folder = path.join(root, ".agents/skills/sample-guide");
  const name = "sample-guide", reference = "references/tool-providers.md";
  const file = path.join(folder, reference);
  await mkdir(path.dirname(file), { recursive: true });
  const source = { ...meta, name, path: path.join(folder, "SKILL.md") };
  const original = body.replace("inspect", name);
  await writeFile(source.path, original);
  const first = await sharedSkill(source, root);
  await writeFile(file, "示例只读来源，先纠参。");
  await writeFile(path.join(folder, "references/run.sh"), "invalid");
  const approved = await sharedSkill(source, root);
  assert.notEqual(approved.pin, first.pin);
  assert.deepEqual(Object.keys(approved.references!), [reference]);
  const signal = new AbortController().signal;
  const tool = skillReader([approved]);
  assert.equal(await tool.call({ name }, signal), original);
  assert.equal(await tool.call({ name, reference }, signal), "示例只读来源，先纠参。");
  for (const key of ["references/run.sh", "references/../SKILL.md", file, "../other.md", "__proto__"])
    await assert.rejects(tool.call({ name, reference: key }, signal));
  await assert.rejects(skillReader([first]).call({ name, reference }, signal));
  await writeFile(file, "新版");
  await assert.rejects(readSharedSkill(approved), /更新/);
  await assert.rejects(tool.call({ name, reference }, signal), /变化/);
  await rm(file);
  await symlink(source.path, file);
  await assert.rejects(sharedSkill(source, root));
});

test("已共享目录中的技能按需读取最新文档，校验入口与策略，目录外仍按原文核对", async t => {
  const { root, meta, body, policy, grant } = await fixture(t);
  const reference = "references/order.md", file = path.join(path.dirname(meta.path), reference);
  await mkdir(path.dirname(file));
  await writeFile(file, "v1");
  const outside = await grant();
  const current = () => sharedSkill(meta, root, undefined, [root]);
  const inside = await current();
  const tool = skillReader([inside]);
  const read = (ref = reference) => tool.call({ name: meta.name, reference: ref }, new AbortController().signal);
  assert.notEqual(inside.pin, outside.pin);
  assert.equal((await sharedSkill(meta, root, undefined, [root + "-other"])).pin, outside.pin);
  await writeFile(file, "v2");
  assert.equal((await current()).pin, inside.pin);
  assert.equal(await readSharedSkill(inside), body);
  assert.equal(await read(), "v2");
  assert.equal((await grant()).pin, outside.pin);
  await assert.rejects(readSharedSkill(outside));
  for (const value of ["../order.md", "references/../SKILL.md", "agents/openai.yaml", file])
    await assert.rejects(read(value));
  await rm(file);
  await symlink(meta.path, file);
  await assert.rejects(read());
  assert.equal(await readSharedSkill(inside), body);
  await rm(file);
  await writeFile(file, "v3");
  await writeFile(policy, "policy:\n  allow_implicit_invocation: false\n");
  assert.notEqual((await current()).pin, inside.pin);
  await assert.rejects(read());
  await rm(policy);
  await writeFile(meta.path, body + "changed");
  await assert.rejects(readSharedSkill(inside));
  await assert.rejects(read());
});

test("原版技能按正文引用核对随附知识和规则，不授权整个目录或文档中给出的任意路径", async t => {
  const { meta, body, grant } = await fixture(t);
  const folder = path.dirname(meta.path);
  const docs = ["knowledge/environment/log-routing.md", "knowledge/architecture/standard-customization.md",
    "rules/diagnostic-rules.yaml"];
  const ignored = ["knowledge/environment/other.md", "rules/unlisted.yaml"];
  const invalid = ["rules/run.sh", "rules/registry.json", "knowledge/.hidden/private.md", "scripts/notes.md"];
  for (const name of [...docs, ...ignored, ...invalid]) {
    const file = path.join(folder, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "原始资料 " + name);
  }
  const before = await grant();
  assert.equal(before.references, undefined);
  const named = [...docs, ...invalid, "rules/../agents/openai.yaml", "/outside.md", "../knowledge/environment/other.md"];
  await writeFile(meta.path, body + named.map(name => "`" + name + "`").join("、"));
  const approved = await grant();
  assert.deepEqual(Object.keys(approved.references ?? {}).sort(), [...docs].sort());
  const signal = new AbortController().signal;
  const read = (reference: string) => skillReader([approved]).call({ name: meta.name, reference }, signal);
  for (const name of docs) assert.equal(await read(name), "原始资料 " + name);
  for (const name of [...ignored, ...invalid, "../SKILL.md"]) await assert.rejects(read(name), /共享范围/u);
  await writeFile(path.join(folder, ignored[0]!), "未引用的变化");
  assert.equal((await grant()).pin, approved.pin);
  const rule = path.join(folder, docs[2]!);
  await writeFile(rule, "规则更新");
  assert.equal((await grant()).pin, approved.pin);
  await assert.rejects(readSharedSkill(approved), /更新/u);
  await assert.rejects(read(docs[2]!), /变化/u);
  await rm(rule);
  await symlink(meta.path, rule);
  await assert.rejects(grant());
  await rm(rule);
  await link(meta.path, rule);
  await assert.rejects(grant());
  await rm(rule);
  const topic = path.join(folder, "knowledge/environment");
  await rm(topic, { recursive: true });
  await symlink(path.join(folder, "knowledge/architecture"), topic, "dir");
  await assert.rejects(grant(), /实体目录/u);
});

test("原版知识源管理保留显式调用，不把管理脚本连带开放", async t => {
  const { root, meta } = await fixture(t);
  const plugin = { id: "sample-ops@local", name: "sample-ops", version: "1", sourceType: "local" as const,
    sourceRoot: root, sourcePathDigest: "fixture", packageDigest: "fixture", runtimeDigest: "fixture", serverDigests: {}, mcpServers: {} };
  const folder = path.join(root, "skills/knowledge-source-manager");
  await mkdir(path.join(folder, "agents"), { recursive: true });
  await writeFile(path.join(folder, "SKILL.md"), "知识源管理原文");
  await writeFile(path.join(folder, "agents/openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
  const skill = await sharedSkill({ ...meta, name: "sample-ops:knowledge-source-manager",
    pluginId: plugin.id, path: path.join(folder, "SKILL.md") }, null, plugin);
  assert.ok(skill.explicitOnly);
  assert.equal(await readSharedSkill(skill), "知识源管理原文");
  assert.deepEqual(skill.requires, []);
});
