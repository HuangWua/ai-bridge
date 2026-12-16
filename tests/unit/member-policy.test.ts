import assert from "node:assert/strict";
import test from "node:test";
import { assertRegistration, memberStartupArgs, MemberPolicyMismatch, originDigest, registration, verifyMemberThread,
  verifyTools, sharedProfile, type MemberToolPolicy } from "../../src/adapters/codex/member-policy.js";
import { toolContract } from "../../src/adapters/codex/tool-contract.js";
import { handbook, registration as base, server } from "../fakes/shared-tools.js";

const cwd = "/private/fixture";
const response = { cwd, approvalPolicy: "never", model: "fixture", instructionSources: [],
  sandbox: { type: "readOnly", networkAccess: false } } as const;
const raw = { web_search: "disabled", mcp_servers: { handbook: base } };
function fixture() {
  const tool = handbook();
  const live = server("handbook", tool);
  const policy: MemberToolPolicy = { cwd, servers: [{ name: live.name, pluginId: null }, { name: "off", pluginId: null }],
    plugins: ["other@demo"], skills: [], skillPaths: ["/unshared/SKILL.md"], tools: [{
      key: "handbook/find_article", server: "handbook", name: tool.name, pluginId: null, environmentId: "local",
      origin: originDigest(live), definition: toolContract(tool),
      registration: registration(raw, live.name, null, tool.name).pin,
    }] };
  return { policy, live };
}

test("每项注册与有效策略一致，拒绝改变来源、用户禁用项及错误的联网配置", () => {
  const { policy } = fixture();
  assertRegistration(raw, policy);
  for (const changed of [{ enabled: false }, { default_tools_approval_mode: "prompt" }, { enabled_tools: ["x"] },
    { disabled_tools: ["find_article"] }, { tools: { find_article: { enabled: false } } }, { command: "other" }, { args: ["other"] }]) {
    assert.throws(() => assertRegistration({ ...raw, mcp_servers: { handbook: { ...base, ...changed } } }, policy), MemberPolicyMismatch);
  }
  assert.throws(() => assertRegistration({ ...raw, web_search: "live" }, policy));
});

test("使用原生启停开关，排除私人技能、其他来源、终端、记忆和应用，不覆盖个人调用策略", () => {
  const { policy } = fixture();
  const args = memberStartupArgs(policy);
  for (const flag of ["shell_tool", "unified_exec", "memories", "apps", "plugins", "hooks", "multi_agent", "multi_agent_v2",
    'mcp_servers.handbook.enabled_tools=["find_article"]', "mcp_servers.off.enabled=false",
    "plugins.other@demo.enabled=false", 'skills.config=[{path="/unshared/SKILL.md",enabled=false}]', 'web_search="disabled"'])
    assert.ok(args.includes(flag), flag);
  assert.doesNotMatch(args.join(" "), /approval_mode|command=|env_vars|fixture/u);
  assert.deepEqual(memberStartupArgs({ ...policy, publicSearch: true }),
    args.map(arg => arg === 'web_search="disabled"' ? 'web_search="live"' : arg));
  assert.throws(() => memberStartupArgs({ ...policy, servers: [{ name: "evil.enabled", pluginId: null }] }));
  assert.ok(memberStartupArgs({ ...policy, tools: [], publicSearch: true }).includes('web_search="live"'));
});

test("只在回读的身份、源、定义和工具集合完全相同时继续，空的禁用服务不计入可见工具", () => {
  const { policy, live } = fixture();
  assert.equal(verifyTools([live, { ...live, name: "off", runtimeStatus: "disabled", tools: {} }], policy).disabledServers, 1);
  assert.equal(verifyTools([{ ...live, tools: { find_article: { ...handbook(), description: "changed" } } }], policy).disabledServers, 0);
  const changed = server("handbook", { ...handbook(), inputSchema: { type: "object", required: ["new"] } });
  assert.throws(() => verifyTools([changed], policy), { reason: "definition" });
  assert.throws(() => verifyTools([{ ...changed, httpOrigin: "other" }], policy), { reason: "registration" });
  assert.throws(() => verifyTools([{ ...changed, tools: { ...changed.tools, extra: handbook("extra") } }], policy),
    { reason: "registration" });
  assert.throws(() => verifyTools([changed, { ...changed, name: "extra", resources: [{ name: "other", uri: "local://other" }] }], policy), { reason: "tools" });
  assert.throws(() => verifyTools([], policy));
  assert.throws(() => verifyTools([live, live], policy));
  for (const extra of [{ environmentId: "other" }, { pluginId: "other@local" }, { httpOrigin: "other" },
    { toolsError: "offline" }, { runtimeStatus: "disabled" }, { tools: {} }, { resources: [{}] },
    { resourceTemplates: [{}] }, { tools: { ...live.tools, extra: handbook("extra") } },
    { tools: { find_article: { ...handbook(), annotations: { readOnlyHint: false } } } }]) {
    assert.throws(() => verifyTools([Object.assign({}, live, extra)], policy), MemberPolicyMismatch);
  }
});

test("禁止可写、联网、额外指令、未选技能和审批回退", () => {
  const { policy, live } = fixture();
  const ok: Parameters<typeof verifyMemberThread>[0] = { ...response, instructionSources: [] };
  assert.equal(verifyMemberThread(ok, cwd, [live], [], policy).tools, 1);
  for (const bad of [{ cwd: "/other" }, { sandbox: { type: "dangerFullAccess" } }, { approvalPolicy: "on-request" },
    { sandbox: { type: "readOnly", networkAccess: true } }, { instructionSources: ["/personal/AGENTS.md"] }]) {
    assert.throws(() => verifyMemberThread(Object.assign({}, ok, bad), cwd, [live], [], policy), MemberPolicyMismatch);
  }
  const skill = { name: "extra", enabled: true, path: "/extra/SKILL.md", scope: "user" as const, description: "", pluginId: null };
  assert.throws(() => verifyMemberThread(ok, cwd, [live], [skill], policy),
    e => e instanceof MemberPolicyMismatch && e.extraPaths[0] === skill.path);
});

test("共享目录整棵只读，回读匹配的原生档案，联网搜索不改变终端网络和目录权限", () => {
  const { policy, live } = fixture();
  const readOnlyRoots = ["/safe/My Project", "/safe/项目二"];
  const restricted = { ...policy, readOnlyRoots };
  const args = memberStartupArgs(restricted);
  const { id } = sharedProfile(restricted);
  for (const flag of ["shell_tool", "unified_exec", "view_image", "code_mode", "default_mode_request_user_input"])
    assert.equal(args[args.indexOf(flag) - 1], "--enable");
  for (const flag of ["shell_snapshot", "omit_skill_descriptions"]) assert.equal(args[args.indexOf(flag) - 1], "--disable");
  assert.ok(!args.includes("skill_search"));
  const isolated = memberStartupArgs({ ...policy, readOnlyRoots: [] });
  for (const flag of ["shell_tool", "unified_exec", "view_image"])
    assert.equal(isolated[isolated.indexOf(flag) - 1], "--disable");
  assert.ok(args.includes("default_permissions=" + JSON.stringify(id)));
  assert.ok(args.includes('shell_environment_policy.inherit="none"'));
  assert.ok(args.includes("allow_login_shell=false"));
  assert.ok(!args.some(s => s.startsWith("sandbox_mode=")));
  assert.throws(() => memberStartupArgs({ ...restricted, workspace: "/private" }), MemberPolicyMismatch);
  const workspace = cwd + "/session";
  const paths = sharedProfile({ ...restricted, workspace, bundledSearchDir: "/bundle/codex-path" }).settings.join(" ");
  assert.ok(paths.includes('"/private/fixture/session"="read"'));
  assert.ok(paths.includes('"/bundle/codex-path/rg"="read"'));
  assert.ok(!paths.includes('"/private/fixture"="read"'));
  const fs = args.find(s => s.startsWith("permissions." + id + ".filesystem="))!;
  for (const entry of ['":root"="deny"', '"/private/tmp"="deny"', '"/private/var/folders"="deny"'])
    assert.ok(fs.includes(entry));
  for (const root of readOnlyRoots) {
    assert.ok(fs.includes(JSON.stringify(root) + '="read"'));
    assert.ok(!fs.includes(root + "/"), "不能再按子路径或通配符屏蔽选中目录里的资料");
  }
  assert.ok(args.includes("permissions." + id + ".network.enabled=false"));
  assert.ok(!fs.includes('"/safe"="read"'));
  assert.ok(!fs.includes('="write"'));
  const ok = { ...response, instructionSources: [], activePermissionProfile: { id } };
  assert.equal(verifyMemberThread(ok, cwd, [live], [], restricted).tools, 1);
  for (const profile of [null, {}, { id: sharedProfile({ ...policy, readOnlyRoots: ["/other"] }).id }])
    assert.throws(() => verifyMemberThread({ ...ok, activePermissionProfile: profile }, cwd, [live], [], restricted), MemberPolicyMismatch);
  assert.deepEqual(memberStartupArgs({ ...restricted, publicSearch: true }),
    args.map(arg => arg === 'web_search="disabled"' ? 'web_search="live"' : arg));
});

test("只对已选、已核对且继承默认询问的猪齿鱼服务读取授权，显式询问和未选工具不变", () => {
  const { policy } = fixture();
  const name = "get_auth_status", key = "choerodon/" + name;
  const source = { default_tools_approval_mode: "prompt", command: "mock" };
  const local = { web_search: "disabled", mcp_servers: { choerodon: source } };
  const reg = registration(local, "choerodon", null, name);
  assert.equal(reg.inheritedPrompt, true);
  assert.equal(registration(local, "choerodon", "alpha@local", name).inheritedPrompt, false);
  const change = (mode: string) => ({ ...local, mcp_servers: { choerodon: { ...source, tools: { [name]: { approval_mode: mode } } } } });
  assert.equal(registration(change("prompt"), "choerodon", null, name).inheritedPrompt, false);
  const grant = { ...policy.tools[0]!, name, key, server: "choerodon", serviceRead: true,
    definition: toolContract(handbook(name)), registration: reg.pin };
  const restricted = { ...policy, servers: [{ name: "choerodon", pluginId: null }], tools: [grant] };
  assert.deepEqual(memberStartupArgs(restricted).filter(s => s.includes(".approval_mode=")),
    ['mcp_servers.choerodon.tools.get_auth_status.approval_mode="approve"']);
  assert.ok(memberStartupArgs({ ...restricted, publicSearch: true, readOnlyRoots: ["/demo"] })
    .includes('mcp_servers.choerodon.enabled_tools=["get_auth_status"]'));
  assert.throws(() => assertRegistration(local, restricted), MemberPolicyMismatch);
  assertRegistration(change("approve"), restricted);
  assert.throws(() => memberStartupArgs({ ...restricted, tools: [{ ...grant, name: "changed" }] }), MemberPolicyMismatch);
  assert.throws(() => memberStartupArgs({ ...restricted, tools: [{ ...grant, pluginId: "other@demo" }] }), MemberPolicyMismatch);
  assert.equal(source.default_tools_approval_mode, "prompt");
});

test("来源在清单刷新后掉线时，仅已确认的空失败来源可缺席，其他权限仍严格核验", () => {
  const { policy, live } = fixture();
  const failure = { ...live, runtimeStatus: "failed" as const, tools: {}, toolsError: "offline" };
  assert.ok(!memberStartupArgs(policy).includes("mcp_servers.handbook.required=true"));
  const evidence = verifyMemberThread({ ...response, instructionSources: [] }, cwd, [failure], [], policy);
  assert.equal(evidence.tools, 0);
  assert.deepEqual(evidence.unavailable, ["handbook/find_article"]);
  assert.deepEqual(policy.tools.map(tool => tool.key), ["handbook/find_article"]);
  for (const change of [{ environmentId: "other" }, { pluginId: "other@local" }, { name: "extra" },
    { tools: { find_article: handbook() } }, { runtimeStatus: "starting" }, { runtimeStatus: "connected" },
    { authStatus: "notLoggedIn" }, { resources: [{}] }, { resourceTemplates: [{}] }])
    assert.throws(() => verifyTools([Object.assign({}, failure, change)], policy), MemberPolicyMismatch);
  assert.throws(() => verifyTools([failure, failure], policy), MemberPolicyMismatch);
  assert.throws(() => verifyTools([failure, { ...failure, name: "bridge_task" }], policy), MemberPolicyMismatch);
});
