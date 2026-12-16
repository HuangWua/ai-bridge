import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";

const MAX_LAUNCH_AGENT_BYTES = 128 * 1024;
const RUN_AT_LOAD_PATTERN = /(<key>\s*RunAtLoad\s*<\/key>\s*)<(true|false)\s*\/>/u;
const KEEP_ALIVE_PATTERN = /(<key>\s*KeepAlive\s*<\/key>\s*)(<(?:true|false)\s*\/>|<dict>\s*<key>\s*SuccessfulExit\s*<\/key>\s*<false\s*\/>\s*<\/dict>)/u;

function uniqueMatch(document: string, pattern: RegExp, key: string): RegExpMatchArray {
  const matches = [...document.matchAll(new RegExp(pattern.source, "gu"))];
  if (matches.length !== 1) {
    throw new Error(`LaunchAgent 中 ${key} 配置缺失、重复或格式不受支持，请重新安装服务后再设置`);
  }
  return matches[0]!;
}

async function readOwnedRegularFile(filePath: string): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error("LaunchAgent 启动项不能是符号链接");
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("LaunchAgent 启动项必须是常规文件");
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error("LaunchAgent 启动项不属于当前用户");
    }
    if (info.size > MAX_LAUNCH_AGENT_BYTES) throw new Error("LaunchAgent 启动项超过 128 KiB 安全上限");
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

export function parseLaunchAgentAutoStart(document: string): boolean {
  const runAtLoad = uniqueMatch(document, RUN_AT_LOAD_PATTERN, "RunAtLoad")[2] === "true";
  const keepAliveValue = uniqueMatch(document, KEEP_ALIVE_PATTERN, "KeepAlive")[2]!;
  const keepAlive = /^<true\s*\/>$/u.test(keepAliveValue) || /<key>\s*SuccessfulExit\s*<\/key>/u.test(keepAliveValue);
  return runAtLoad || keepAlive;
}

export function updateLaunchAgentAutoStart(document: string, enabled: boolean): string {
  uniqueMatch(document, RUN_AT_LOAD_PATTERN, "RunAtLoad");
  uniqueMatch(document, KEEP_ALIVE_PATTERN, "KeepAlive");
  const runAtLoad = enabled ? "<true/>" : "<false/>";
  const keepAlive = enabled
    ? "<dict><key>SuccessfulExit</key><false/></dict>"
    : "<false/>";
  return document
    .replace(RUN_AT_LOAD_PATTERN, (_match, prefix: string) => `${prefix}${runAtLoad}`)
    .replace(KEEP_ALIVE_PATTERN, (_match, prefix: string) => `${prefix}${keepAlive}`);
}

export async function readLaunchAgentAutoStart(filePath: string): Promise<boolean> {
  return parseLaunchAgentAutoStart(await readOwnedRegularFile(filePath));
}

export async function writeLaunchAgentAutoStart(filePath: string, enabled: boolean): Promise<void> {
  const current = await readOwnedRegularFile(filePath);
  const updated = updateLaunchAgentAutoStart(current, enabled);
  if (updated === current) return;

  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    await handle.writeFile(updated, { encoding: "utf8" });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, filePath);
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}
