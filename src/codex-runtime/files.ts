import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readlink, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { ZodType } from "zod";

export const opaqueRuntimeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;

export function requireRuntimeId(id: string): string {
  if (!opaqueRuntimeId.test(id)) throw new Error("运行操作编号无效");
  return id;
}

export function canonicalLocalPath(value: string): string {
  const absolute = path.resolve(value);
  return process.platform === "darwin" ? absolute.replace(/^\/var(?=\/)/u, "/private/var").replace(/^\/tmp(?=\/)/u, "/private/tmp") : absolute;
}

export function within(root: string, target: string): boolean {
  const relative = path.relative(canonicalLocalPath(root), canonicalLocalPath(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export async function privateDirectory(directory: string): Promise<void> {
  // Validate the existing ancestry BEFORE recursive mkdir can traverse a link.
  let ancestor=canonicalLocalPath(directory);
  for (;;) {
    const existing=await lstat(ancestor).catch((e:NodeJS.ErrnoException)=>{if(e.code==="ENOENT")return null;throw e;});
    if(existing) {
      if(!existing.isDirectory()||existing.isSymbolicLink()||await realpath(ancestor)!==ancestor) throw new Error("运行管理路径不能经过符号链接或特殊文件");
      break;
    }
    const parent=path.dirname(ancestor);if(parent===ancestor)throw new Error("无法确认运行管理目录父路径");ancestor=parent;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
    throw new Error("运行管理目录必须是当前用户所有的 0700 普通目录");
  }
  const absolute = path.resolve(directory);
  const systemCanonical = process.platform === "darwin"
    ? absolute.replace(/^\/var(?=\/)/u, "/private/var").replace(/^\/tmp(?=\/)/u, "/private/tmp") : absolute;
  if (await realpath(directory) !== systemCanonical) throw new Error("运行管理路径不能经过符号链接");
}

export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function writePrivateJson(file: string, value: unknown): Promise<void> {
  await writePrivateText(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Release migrations must preserve the exact source document for old builds.
export async function writePrivateText(file: string, content: string): Promise<void> {
  await privateDirectory(path.dirname(file));
  const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink() || (existing.mode & 0o077) !== 0)) {
    throw new Error("运行管理文件不是可信私有文件");
  }
  if (existing && typeof process.getuid === "function" && existing.uid !== process.getuid()) throw new Error("运行管理文件所有者无效");
  const temporary = path.join(path.dirname(file), `.write-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function readPrivateJson<T>(file: string, schema: ZodType<T>): Promise<T> {
  return schema.parse(JSON.parse(await readPrivateText(file)));
}

export async function readPrivateText(file: string): Promise<string> {
  if (await realpath(path.dirname(file)) !== canonicalLocalPath(path.dirname(file))) throw new Error("运行管理文件父目录不能经过链接");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024 * 1024
      || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
      throw new Error("运行管理文件身份、权限或大小无效");
    }
    const buffer = Buffer.alloc(1024 * 1024 + 1); let length = 0;
    while (length < buffer.length) { const read = await handle.read(buffer,length,buffer.length-length,null); if(read.bytesRead===0) break; length += read.bytesRead; }
    if (length > 1024 * 1024) throw new Error("运行管理文件超过读取上限");
    return buffer.subarray(0,length).toString("utf8");
  } finally { await handle.close(); }
}

async function hashFile(file: string, digest: ReturnType<typeof createHash>, expectedSize?: number): Promise<number> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 2 * 1024 ** 3 || (expectedSize !== undefined && before.size !== expectedSize)) throw new Error("运行文件身份或大小无效");
    let bytes = 0;
    if (before.size) for await (const chunk of handle.createReadStream({autoClose:false,start:0,end:before.size-1})) {
      digest.update(chunk as Buffer); bytes += (chunk as Buffer).length;
    }
    const after = await handle.stat(); const current = await lstat(file);
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || current.ino !== before.ino || current.dev !== before.dev || current.isSymbolicLink()) throw new Error("运行文件在核查期间变化");
    return bytes;
  } finally { await handle.close(); }
}
export async function fileDigest(file: string): Promise<string> {
  const digest = createHash("sha256"); await hashFile(file,digest); return digest.digest("hex");
}

export interface TreeIdentity { digest: string; bytes: number; files: number }

/** Only inspect an explicitly registered code bundle, never a user profile. */
export async function treeIdentity(root: string, options: { packageRoot?: boolean } = {}): Promise<TreeIdentity> {
  const resolved = await realpath(root);
  if ((await lstat(root)).isSymbolicLink()) throw new Error("运行包根不能是符号链接");
  const digest = createHash("sha256");
  let bytes = 0;
  let files = 0;
  async function visit(relative: string): Promise<void> {
    const absolute = path.join(resolved, relative);
    const info = await lstat(absolute);
    if (typeof process.getuid === "function" && info.uid !== process.getuid() && info.uid !== 0) {
      throw new Error("运行包含不可信所有者");
    }
    if (info.isSymbolicLink()) {
      const link = await readlink(absolute);
      if (path.isAbsolute(link) || !within(resolved, await realpath(absolute))) throw new Error("运行包链接超出包边界");
      digest.update(JSON.stringify([relative, "link", link]));
    } else if (info.isDirectory()) {
      // The managed container is owner-only; its manifest is outside the public
      // payload identity. All nested files, modes and links remain authenticated.
      digest.update(JSON.stringify([relative, "directory", relative === "" && options.packageRoot ? 0 : info.mode & 0o111]));
      for (const name of (await readdir(absolute)).sort()) {
        if (relative === "" && options.packageRoot && name === "manifest.json") continue;
        await visit(path.join(relative, name));
      }
    } else if (info.isFile()) {
      if (bytes + info.size > 2 * 1024 ** 3) throw new Error("运行代码树超过 2 GiB 有界核查预算");
      digest.update(JSON.stringify([relative, "file", info.size, info.mode & 0o111]));
      bytes += await hashFile(absolute,digest,info.size);
      files += 1;
    } else throw new Error("运行包含特殊文件");
  }
  await visit("");
  return { digest: digest.digest("hex"), bytes, files };
}
