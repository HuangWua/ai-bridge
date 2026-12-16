import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { z } from "zod";
import { openTaskTools, taskRegistration } from "../../src/adapters/codex/task-mcp.js";
import { taskTool } from "../../src/agents/task-tools.js";

test("本地 MCP 只公开本任务选项，连续读取，撤销后丢弃迟到结果并释放套接字", { timeout: 6000 }, async t => {
  let current = true;
  let requests = 0;
  let budget = 256;
  const input = z.strictObject({ n: z.int() });
  const tools = [taskTool("next", "下一个整数", input, ({ n }) => {
    requests++;
    if (n === 3) current = false;
    if (n === 8) throw new Error("timed out: private fixture detail");
    if (n === 9) throw new Error("private fixture detail");
    return n + 1;
  })];
  const signal = new AbortController().signal;
  await assert.rejects(openTaskTools([...tools, ...tools], signal, () => current), /重名/);
  const endpoint = await openTaskTools(tools, signal, () => current, n => (budget -= n + 1) >= 0);
  t.after(() => endpoint.close());
  assert.equal((await stat(path.dirname(endpoint.socket))).mode & 0o077, 0);
  assert.deepEqual(taskRegistration(endpoint).enabled_tools, ["next"]);
  const client = createConnection(endpoint.socket);
  const reader = createInterface({ input: client })[Symbol.asyncIterator]();
  await once(client, "connect");
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    client.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const response = JSON.parse((await reader.next()).value!);
    assert.equal(response.id, id);
    return response.result;
  };
  const call = (args: object, name = "next") => rpc("tools/call", { name, arguments: args });
  assert.deepEqual((await rpc("tools/list")).tools.map((t: { name: string }) => t.name), ["next"]);
  assert.equal((await call({ n: 0 })).content[0].text, "1");
  assert.equal((await call({ n: 1 })).content[0].text, "2");
  assert.match((await call({ n: 2, path: "/fixture" })).content[0].text, /参数/);
  assert.match((await call({ n: 2 }, "extra")).content[0].text, /未共享/);
  assert.equal(requests, 2);
  for (const [n, reason] of [[8, /超时/], [9, /调用失败/]] as const) {
    const result = await call({ n });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
    assert.doesNotMatch(JSON.stringify(result), /private fixture detail/);
  }
  budget = 0;
  assert.equal((await call({ n: 2 })).isError, true);
  assert.equal(requests, 4);
  budget = 32;
  assert.equal((await call({ n: 3 })).isError, true);
  assert.equal((await call({ n: 4 })).isError, true);
  assert.equal(requests, 5);
  await Promise.all([endpoint.close(), endpoint.close()]);
  await assert.rejects(stat(endpoint.socket), { code: "ENOENT" });
});
