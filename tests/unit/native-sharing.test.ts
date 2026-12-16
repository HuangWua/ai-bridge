import assert from "node:assert/strict";
import { test } from "node:test";
import { toolContract } from "../../src/adapters/codex/tool-contract.js";
import { memberStartupArgs, originDigest, verifyTools, type MemberToolPolicy } from "../../src/adapters/codex/member-policy.js";
import { server, handbook } from "../fakes/shared-tools.js";

test("所有已选业务工具由各自的原生来源提供，不在本地任务工具中注册", () => {
  const tools = Array.from({ length: 93 }, (_, index) => {
    const server = index < 23 ? "alpha" : index < 38 ? "beta" : index < 39 ? "gamma" : "delta";
    const name = "read_" + index;
    return { key: server + "/" + name, server, name, definition: toolContract(handbook(name)),
      pluginId: server === "delta" ? "demo@local" : null, serviceRead: index < 18,
      registration: "fixture", origin: "fixture", environmentId: null };
  });
  const servers = [...new Map(tools.map(({ server, pluginId }) => [server, { name: server, pluginId }])).values()];
  const args = memberStartupArgs({ cwd: "/demo", skills: [], skillPaths: [], tools, servers, publicSearch: true,
    readOnlyRoots: ["/fixture"], plugins: ["demo@local"] });
  assert.equal(servers.length, 4);
  for (const { name, pluginId } of servers) {
    const prefix = (pluginId ? "plugins." + pluginId + "." : "") + "mcp_servers." + name + ".enabled_tools=";
    const selected = tools.filter(t => t.server === name).map(t => t.name);
    assert.ok(args.includes(prefix + JSON.stringify(selected)), name);
  }
  assert.equal(args.filter(s => s.includes(".approval_mode=")).length, 18);
  assert.ok(!args.some(s => s.includes("bridge_task")));
});

test("Codex 获得原工具名和原生 Schema，变更定义、额外写工具未被授权", () => {
  const source = "sample-pangu-mcp";
  const pluginId = "sample-ops@sample-plugins-local";
  const tool = handbook("archery_query");
  tool.inputSchema = { type: "object", properties: { sql: { type: "string" }, instance: { type: "string" } }, required: ["sql"] };
  const live = { ...server(source, tool), pluginId };
  const key = source + "/" + tool.name;
  const policy: MemberToolPolicy = { cwd: "/demo", skills: [], skillPaths: [], servers: [{ name: source, pluginId }],
    plugins: [pluginId], tools: [{ name: tool.name, server: source, key, pluginId,
      registration: "fixture", definition: toolContract(tool),
      environmentId: "local", origin: originDigest(live) }] };
  assert.ok(memberStartupArgs(policy).includes('plugins.' + pluginId + '.mcp_servers.' + source + '.enabled_tools=["archery_query"]'));
  assert.deepEqual(verifyTools([live], policy), { disabledServers: 0, unavailable: [] });
  assert.throws(() => verifyTools([{ ...live, tools: { ...live.tools, change: handbook("change") } }], policy));
  assert.throws(() => verifyTools([{ ...live, tools: { archery_query: { ...tool, inputSchema: { type: "object" } } } }], policy));
});
