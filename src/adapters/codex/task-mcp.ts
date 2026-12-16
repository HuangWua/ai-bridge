import { once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolInputError, ToolPreview, type TaskTool } from "../../agents/task-tools.js";
import { definitionDigest } from "./tool-contract.js";
import type { Tool } from "../../generated/codex/Tool.js";
export const taskServer = "bridge_task";
export interface TaskConnection {
  socket: string;
  definitions: ReadonlyMap<string, string>;
  close(): Promise<void>;
}

// The standard stdio transport only pipes frames. Tool state, input ownership
// and revocation stay in the parent, one private Unix socket per running task.
const relay = 'const s=require("node:net").connect(process.argv[1]);process.stdin.pipe(s).pipe(process.stdout);'
  + 's.on("error",()=>process.exit(1));s.on("close",()=>process.exit())';

export function taskRegistration(connection: TaskConnection) {
  return { command: process.execPath, args: ["-e", relay, connection.socket],
    enabled_tools: [...connection.definitions.keys()], startup_timeout_sec: 12,
    required: true, startup_readiness: "connection" };
}

const request = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string().max(128), z.int()]).optional(),
  method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const maxBytes = 2 * 1024 * 1024;

// Do not echo argument values, RPC payloads, paths or raw server exceptions.
function toolError(error: unknown) {
  if (error instanceof ToolInputError) return error.message;
  if (error instanceof z.ZodError) return "参数不符合工具定义，请核对必填字段和类型。";
  if (error instanceof Error && /(?:timed out|ETIMEDOUT|超时)/iu.test(error.message)) return "来源请求超时。";
  return "工具调用失败，未取得结果。";
}

export async function openTaskTools(tools: readonly TaskTool[], signal: AbortSignal,
  current: () => boolean, charge?: (bytes: number) => boolean): Promise<TaskConnection> {
  signal.throwIfAborted();
  const entries = new Map(tools.map(t => [t.name, t]));
  if (!entries.size || entries.size !== tools.length || tools.some(t => !/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/u.test(t.name)))
    throw new Error("任务工具标识无效或重名");
  const list = tools.map(t => ({ name: t.name, description: t.description,
    inputSchema: t.inputSchema as Tool["inputSchema"],
    annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false } }));
  const directory = await mkdtemp(path.join(tmpdir().length < 68 ? tmpdir() : "/tmp", "ab-"));
  const socket = path.join(directory, "mcp");
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  // Only local file and skill helpers use this connection.
  let pending = Promise.resolve();
  let queued = 0;
  let client: Socket | undefined;
  async function handle(msg: z.infer<typeof request>, stream: Socket) {
    if (stream.destroyed || active.aborted) return;
    if (msg.id === undefined) return;
    const send = (response: object) => {
      if (!stream.destroyed) stream.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...response }) + "\n");
    };
    if (msg.method === "initialize") return send({ result: { protocolVersion: "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: taskServer, version: "1" } } });
    if (msg.method === "ping") return send({ result: {} });
    if (msg.method === "tools/list") return send({ result: { tools: list } });
    if (msg.method !== "tools/call") return send({ error: { code: -32601, message: "Method not found" } });
    const respond = (text: string, isError = false) => send({ result: { isError, content: [{ type: "text", text }] } });
    try {
      const name = msg.params?.name;
      const tool = typeof name === "string" && entries.get(name);
      if (!tool || !current()) throw new ToolInputError("工具未共享或本次调用已失效。");
      if (charge && !charge(0)) throw new ToolInputError("本次中间资料已达容量上限。");
      const value = await tool.call(msg.params?.arguments ?? {}, active);
      const result = typeof value === "string" ? value : JSON.stringify(value instanceof ToolPreview ? value.value : value);
      const images = value instanceof ToolPreview ? value.images.map(url => {
        const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+=*)$/u.exec(url);
        if (!m) throw new Error();
        return { type: "image", mimeType: m[1], data: m[2] };
      }) : [];
      if (!current() || active.aborted) throw new ToolInputError("本次调用已失效。");
      if (!result) throw new ToolInputError("工具没有返回内容。");
      if (Buffer.byteLength(result) > maxBytes) throw new ToolInputError("本次结果超过容量上限。");
      const size = Buffer.byteLength(result) + images.reduce((n, image) => n + image.data!.length, 0);
      if (charge && !charge(size)) throw new ToolInputError("本次结果超出剩余容量。");
      send({ result: { isError: false, content: [{ type: "text", text: result }, ...images] } });
    } catch (error) {
      respond(toolError(error), true);
    }
  }
  const server = createServer(stream => {
    if (active.aborted || client && !client.destroyed) return void stream.destroy();
    client = stream;
    let frame = "";
    stream.setEncoding("utf8").on("error", () => stream.destroy()).on("data", (chunk: string) => {
      frame += chunk;
      let newline;
      while ((newline = frame.indexOf("\n")) >= 0) {
        const line = frame.slice(0, newline);
        frame = frame.slice(newline + 1);
        if (Buffer.byteLength(line) > maxBytes) return void stream.destroy();
        if (!line.trim()) continue;
        const size = Buffer.byteLength(line);
        queued += size;
        if (queued > 2 * maxBytes) return void stream.destroy();
        try {
          const msg = request.parse(JSON.parse(line));
          pending = pending.then(() => handle(msg, stream)).catch(() => { stream.destroy(); })
            .finally(() => { queued -= size; });
        } catch { return void stream.destroy(); }
      }
      if (Buffer.byteLength(frame) > maxBytes) stream.destroy();
    });
  });
  try {
    server.listen(socket);
    await once(server, "listening");
  } catch (error) {
    server.close();
    await rmdir(directory).catch(() => {});
    throw error;
  }
  let closing: Promise<void> | undefined;
  return { socket, definitions: new Map(list.map(tool => [tool.name, definitionDigest(tool)])),
    close: () => closing ??= (async () => {
      lifetime.abort();
      client?.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await pending;
      await rmdir(directory);
    })() };
}
