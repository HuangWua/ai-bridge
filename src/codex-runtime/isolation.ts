import readline from "node:readline";
import { once } from "node:events";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cp, lstat, mkdtemp, mkdir, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { treeIdentity, within } from "./files.js";
import { inspectCli, type CliBuild } from "./cli-release.js";
import { CodexIsolationUnavailableError, proveSandbox } from "./isolation-proof.js";
export { CodexIsolationUnavailableError } from "./isolation-proof.js";

function literal(value: string): string { return JSON.stringify(value); }

/** Deny by default includes network, signals and Mach services (including login/keychain). */
export function sandboxPolicy(readRoots: string[], writeRoot: string): string {
  // realpath/readlink needs ancestor directory entries. Literal grants never
  // include their children; notably no /System/Volumes/Data or daily HOME tree.
  const ancestors = new Set<string>();
  for (const root of [...readRoots, writeRoot]) {
    let parent = path.dirname(root);
    for (;;) { ancestors.add(parent); const next = path.dirname(parent); if (next === parent) break; parent = next; }
  }
  return `(version 1)
(deny default)
(allow process-exec)
(allow sysctl-read)
(allow file-read-metadata (literal "/var") (literal "/etc") (literal "/tmp")
  (literal "/System/Volumes/Data") (literal "/System/Cryptexes/OS"))
(allow file-read* (literal "/private/etc") (literal "/private/etc/codex")
  (literal "/private/etc/codex/config.toml") (literal "/private/etc/codex/requirements.toml") (literal "/private/etc/codex/managed_config.toml"))
(allow file-read* ${[...ancestors].sort().map((value) => `(literal ${literal(value)})`).join(" ")})
(allow file-read* (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/bin") (subpath "/usr/bin")
  (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random")
  ${readRoots.map((root) => `(subpath ${literal(root)})`).join(" ")})
(allow file-read* file-write* (subpath ${literal(writeRoot)}))
(allow file-write-data (literal "/dev/null"))`;
}

export async function assertAbsentSystemConfiguration(): Promise<void> {
  // Official 0.160.0 probes these optional system files during startup. SBPL
  // otherwise changes missing-file ENOENT into EPERM. Never grant an existing
  // system config: require the whole root-controlled directory to be absent.
  // Candidate/current-user processes cannot create it. Recheck before each spawn.
  const parent = await lstat("/private/etc");
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 || (parent.mode & 0o022) !== 0) {
    throw new CodexIsolationUnavailableError("SYSTEM_CONFIGURATION_NOT_ISOLATED");
  }
  const present = await lstat("/private/etc/codex").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null; throw error;
  });
  if (present) throw new CodexIsolationUnavailableError("SYSTEM_CONFIGURATION_NOT_ISOLATED");
}

export interface IsolatedCommandResult { stdout: string; stderr: string }
export interface IsolatedRunner {
  readonly isolation: "macos-sandbox-verified";
  readonly home: string;
  readonly workspace: string;
  run(args: readonly string[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<IsolatedCommandResult>;
  probe(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

/** Does not inherit secrets, proxies, user PATH, plugins or Codex settings. */
export function isolatedEnvironment(root: string): NodeJS.ProcessEnv {
  return { HOME: path.join(root, "home"), CODEX_HOME: path.join(root, "home/.codex"), TMPDIR: path.join(root, "tmp"),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C", NO_COLOR: "1" };
}

export function assertIsolatedWorkspace(workspace: string, dailyRoots: readonly string[]): void {
  if (dailyRoots.some((daily) => within(daily, workspace) || within(workspace, daily))) {
    throw new CodexIsolationUnavailableError("PATH_OVERLAP");
  }
}

async function canonicalPath(value: string): Promise<string> {
  try { return await realpath(value); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(path.resolve(value));
    if (parent === path.resolve(value)) throw error;
    return path.join(await canonicalPath(parent), path.basename(value));
  }
}

export async function createUpdateRunner(packageRoot: string, build: CliBuild): Promise<IsolatedRunner> {
  if (process.platform !== "darwin") throw new CodexIsolationUnavailableError("PLATFORM_UNAVAILABLE");
  const dailyRoots = await Promise.all([homedir(), process.env.HOME ?? homedir(), process.env.CODEX_HOME ?? path.join(homedir(), ".codex")].map(canonicalPath));
  const base = await realpath(tmpdir());
  // Reject before creating anything if TMPDIR resolves into a daily profile.
  if (dailyRoots.some((daily) => within(daily, base))) throw new CodexIsolationUnavailableError("PATH_OVERLAP");
  const temporary = await mkdtemp(path.join(base, "bridge-codex-isolation-"));
  const root = await realpath(temporary);
  const workspace = path.join(root, "workspace");
  const canonicalPackage = path.join(root, "codex-cli");
  const canonicalExecutable = path.join(canonicalPackage, "bin/codex");
  const helper = path.join(root, "proof");
  let environment: NodeJS.ProcessEnv, policy: string;
  try {
    assertIsolatedWorkspace(root, dailyRoots);
    await assertAbsentSystemConfiguration();
    const sourcePackage = await realpath(packageRoot);
    const before = await treeIdentity(sourcePackage);
    if (before.digest !== build.packageDigest) throw new CodexIsolationUnavailableError("CODE_PACKAGE_UNVERIFIED");
    const free = await statfs(root);
    if (Number(free.bavail) * Number(free.bsize) < before.bytes * 2 + 512 * 1024 ** 2) throw new CodexIsolationUnavailableError("TEMPORARY_PATH_UNSAFE");
    await cp(sourcePackage, canonicalPackage, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    await inspectCli(canonicalPackage, build, build);
    await mkdir(workspace, { mode: 0o700 }); await mkdir(helper, { mode: 0o700 });
    await mkdir(path.join(workspace, "home/.codex"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(workspace, "tmp"), { mode: 0o700 });
    environment = isolatedEnvironment(workspace);
    environment.PATH = `${path.join(canonicalPackage, "bin")}:${path.join(canonicalPackage, "codex-path")}:${environment.PATH}`;
    policy = sandboxPolicy([canonicalPackage, helper], workspace);
    await proveSandbox(policy, root, workspace, helper, environment);
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    if (error instanceof CodexIsolationUnavailableError) throw error;
    throw new CodexIsolationUnavailableError("CODE_PACKAGE_UNVERIFIED");
  }
  let closed = false;
  const children = new Set<ChildProcess>();
  return {
    isolation: "macos-sandbox-verified", home: environment.HOME!, workspace,
    async run(args, options = {}) {
      await assertAbsentSystemConfiguration();
      if (closed) throw new Error("隔离候选已关闭");
      if (options.signal?.aborted) throw new Error("候选验证已取消");
      return new Promise<IsolatedCommandResult>((resolve, reject) => {
        const child = execFile("/usr/bin/sandbox-exec", ["-p", policy, canonicalExecutable, ...args], {
          encoding: "utf8", timeout: options.timeoutMs ?? 30_000, maxBuffer: 4 * 1024 * 1024,
          cwd: workspace, env: environment, ...(options.signal ? { signal: options.signal } : {}),
        }, (error, stdout, stderr) => {
          children.delete(child);
          if (error) reject(new Error("隔离 CLI 执行失败或超时；没有转为未隔离执行"));
          else resolve({ stdout, stderr });
        });
        children.add(child);
      });
    },
    async probe(signal) {
      await assertAbsentSystemConfiguration();
      if (closed || signal?.aborted) throw new Error("隔离探针已取消");
      const child = spawn("/usr/bin/sandbox-exec", ["-p", policy, canonicalExecutable, "app-server", "--stdio"], {
        shell: false, stdio: ["pipe", "pipe", "pipe"], cwd: workspace, env: environment,
      });
      children.add(child);
      child.stderr.on("data", () => {}); // Drain without retaining raw CLI diagnostics.
      const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      let count = 0; let size = 0;
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            error ? reject(error) : resolve();
          };
          const abort = () => finish(new Error("隔离探针已取消"));
          const timer = setTimeout(() => finish(new Error("隔离握手超时")), 10_000);
          signal?.addEventListener("abort", abort, { once: true });
          child.once("error", () => finish(new Error("隔离握手无法启动")));
          child.once("exit", () => finish(new Error("隔离握手提前结束")));
          child.stdin.on("error", () => finish(new Error("隔离探针管道已关闭")));
          const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
          lines.on("line", (line) => {
            if (settled) return;
            size += Buffer.byteLength(line); count += 1;
            if (size > 1_048_576 || count > 1_000) { finish(new Error("隔离 RPC 超过限制")); return; }
            try {
              const message = JSON.parse(line) as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
              if (message.method !== undefined) { if (message.id !== undefined) finish(new Error("无认证探针拒绝服务端副作用请求")); return; }
              if (message.id !== 1 || message.error !== undefined || !message.result || typeof message.result !== "object") {
                finish(new Error("CLI_PROTOCOL")); return;
              }
              send({ method: "initialized", params: {} });
              finish();
            } catch { finish(new Error("隔离 RPC 合同检查失败")); }
          });
          // Never sends turn/start, login/logout or requests involving native history.
          send({ id: 1, method: "initialize", params: { clientInfo: { name: "bridge_isolation_probe", version: "1" },
            capabilities: { experimentalApi: false } } });
        });
      } finally {
        lines.close(); child.stdin.end();
        const exited = once(child, "exit").catch(() => undefined);
        const timer = setTimeout(() => { if (children.has(child)) child.kill("SIGKILL"); }, 1_000);
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_500))]);
        clearTimeout(timer); children.delete(child);
      }
    },
    async close() {
      closed = true;
      await Promise.all([...children].map((child) => new Promise<void>((resolve) => {
        const timer = setTimeout(() => { if (children.has(child)) child.kill("SIGKILL"); resolve(); }, 1_000); timer.unref();
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGTERM");
      })));
      await rm(root, { recursive: true, force: true });
    },
  };
}
