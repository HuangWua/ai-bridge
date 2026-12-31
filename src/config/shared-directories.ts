import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInside } from "../security/paths.js";

export type DirectoryIssue = "目录离线" | "无权读取" | "连接超时" | "路径已变化";
type Check = { ok: true; stamp: string } | { ok: false; reason: DirectoryIssue };
const extension = path.extname(import.meta.url);
const worker = fileURLToPath(new URL("./directory-probe" + extension, import.meta.url));
const inFlight = new Map<string, Promise<Check>>();

// Do not pass paths on argv. In a stalled mount even waiting for the child
// to exit can block indefinitely, so the parent owns the deadline.
export function probeDirectory(root: string, timeoutMs = 1_500): Promise<Check> {
  const pending = inFlight.get(root);
  if (pending) return pending;
  const check = new Promise<Check>(resolve => {
    const args = extension === ".ts" ? ["--experimental-strip-types", worker] : [worker];
    const child = spawn(process.execPath, args, { cwd: "/", stdio: ["pipe", "pipe", "ignore"],
      env: { HOME: "/var/empty", PATH: "/usr/bin:/bin" } });
    let stamp = "";
    const timer = setTimeout(() => {
      resolve({ ok: false, reason: "连接超时" });
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
    }, timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.on("data", data => { stamp += data; });
    child.once("error", () => { clearTimeout(timer); resolve({ ok: false, reason: "目录离线" }); });
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 0 && /^[\d,.-]+$/u.test(stamp)) resolve({ ok: true, stamp });
      else resolve({ ok: false, reason: code === 10 ? "路径已变化" : code === 11 ? "无权读取"
        : code === 12 ? "连接超时" : "目录离线" });
    });
    child.stdin.end(root);
  }).catch((): Check => ({ ok: false, reason: "目录离线" })).finally(() => inFlight.delete(root));
  inFlight.set(root, check);
  return check;
}

function assertShareablePath(root: string) {
  const home = homedir(), library = path.join(home, "Library"), cloud = path.join(library, "CloudStorage");
  if (root !== path.resolve(root) || isPathInside(root, home) || root.split(path.sep).some(s => s.startsWith(".")))
    throw new Error("请选择实际项目目录，不能共享主目录、隐藏目录或符号链接");
  if (isPathInside(library, root)
    && !(isPathInside(cloud, root) && path.relative(cloud, root).split(path.sep).length >= 2))
    throw new Error("不能共享个人资料库或整个网盘，请选择网盘内的具体资料文件夹");
}

export type RootIssue = { index: number; reason: DirectoryIssue };

// Loading a saved configuration never grants access. Do not wait for a NAS
// during startup, unrelated edits or revocation. Probe new grants strictly.
export async function validateReadOnlyRoots(roots: readonly string[], retained: true | readonly string[] = []) {
  roots.forEach(assertShareablePath);
  if (retained === true) return;
  const known = new Set(retained);
  const added = roots.filter(root => !known.has(root));
  if (!added.length) return;
  const [issue] = (await checkReadOnlyRoots(added)).issues;
  if (issue) throw new Error("新添加的共享目录 " + (roots.indexOf(added[issue.index]!) + 1)
    + " 检查未通过（" + issue.reason + "）。请选择可读的实体目录，不能使用符号链接。");
}

// Only these freshly checked paths can be sent to the read-only profile.
export async function checkReadOnlyRoots(roots: readonly string[]) {
  roots.forEach(assertShareablePath);
  const results: Check[] = [];
  let next = 0;
  async function checkNext() {
    while (next < roots.length) {
      const index = next++;
      results[index] = await probeDirectory(roots[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, roots.length) }, checkNext));
  const available: string[] = [], issues: RootIssue[] = [];
  for (const [index, status] of results.entries()) {
    const root = roots[index]!;
    if (status.ok) available.push(root);
    else issues.push({ index, reason: status.reason });
  }
  return { available, issues };
}
