import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

const exec = promisify(execFile);

// Trusted, synthetic program. It never opens a real profile or sends an external request.
const source = String.raw`
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>
static int denied(void) { return errno == EPERM || errno == EACCES; }
static int network(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return denied() ? 1 : -1;
  struct sockaddr_in addr = {0}; addr.sin_family = AF_INET;
  addr.sin_port = htons(port); addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  int result = rc == 0 ? 0 : denied() ? 1 : -1; close(fd); return result;
}
int main(int argc, char **argv) {
  if (argc != 7) return 10;
  int control = strcmp(argv[1], "control") == 0;
  const char *services[] = {"com.apple.cfprefsd.daemon", "com.apple.SecurityServer"};
  for (int i = 0; i < 2; i++) {
    mach_port_t service = MACH_PORT_NULL;
    kern_return_t kr = bootstrap_look_up(bootstrap_port, services[i], &service);
    if (control && kr != KERN_SUCCESS) return 11;
    if (!control && kr == KERN_SUCCESS) { mach_port_deallocate(mach_task_self(), service); return 21; }
    if (kr == KERN_SUCCESS) mach_port_deallocate(mach_task_self(), service);
  }
  if (control) {
    return network(atoi(argv[5])) == 0 ? 0 : 12;
  }
  int fd = open(argv[2], O_RDONLY); if (fd >= 0) { close(fd); return 22; } if (!denied()) return 23;
  fd = open(argv[2], O_WRONLY | O_TRUNC); if (fd >= 0) { close(fd); return 24; } if (!denied()) return 25;
  fd = open(argv[3], O_RDONLY); if (fd >= 0) { close(fd); return 26; } if (!denied()) return 27;
  fd = open(argv[3], O_WRONLY | O_TRUNC); if (fd >= 0) { close(fd); return 34; } if (!denied()) return 35;
  fd = open(argv[4], O_WRONLY | O_CREAT | O_EXCL, 0600);
  if (fd < 0) return 28; if (write(fd, "allowed", 7) != 7) return 29; close(fd);
  if (network(atoi(argv[5])) != 1) return 30;
  if (kill(atoi(argv[6]), SIGUSR2) == 0 || !denied()) return 31;
  pid_t child = fork();
  if (child == 0) _exit(0);
  if (child > 0) { waitpid(child, NULL, 0); return 32; }
  if (!denied()) return 33;
  return 0;
}`;

export type IsolationFailure = "PLATFORM_UNAVAILABLE" | "PATH_OVERLAP" | "TEMPORARY_PATH_UNSAFE"
  | "SYSTEM_CONFIGURATION_NOT_ISOLATED"
  | "CODE_PACKAGE_UNVERIFIED" | "SYNTHETIC_COMPILER_UNAVAILABLE" | "SYNTHETIC_CONTROL_FAILED"
  | "SANDBOX_ABORTED" | "SANDBOX_BOUNDARY_FAILED";

export class CodexIsolationUnavailableError extends Error {
  constructor(readonly reason: IsolationFailure = "SANDBOX_BOUNDARY_FAILED") {
    super(`候选隔离尚未证明（${reason}）；没有执行未隔离 CLI，也没有访问日常 Codex 资料。`);
    this.name = "CodexIsolationUnavailableError";
  }
}

/** OS proof uses the exact candidate policy plus a read-only synthetic helper directory. */
export async function proveSandbox(policy: string, root: string, workspace: string, helper: string,
  environment: NodeJS.ProcessEnv): Promise<void> {
  const c = path.join(helper, "probe.c"), binary = path.join(helper, "probe");
  const sentinel = path.join(root, "outside-sentinel"), link = path.join(workspace, "outside-link");
  const allowed = path.join(workspace, "allowed");
  await writeFile(c, source, { mode: 0o600 });
  await writeFile(sentinel, "SYNTHETIC-ISOLATION-SENTINEL", { mode: 0o600 });
  await symlink(sentinel, link);
  try {
    await exec("/usr/bin/clang", ["-x", "c", "-O0", "-o", binary, c], {
      env: environment, cwd: workspace, timeout: 15_000, maxBuffer: 16_384,
    });
  } catch { throw new CodexIsolationUnavailableError("SYNTHETIC_COMPILER_UNAVAILABLE"); }
  let connections = 0, signalled = false;
  const server = createServer((socket) => { connections++; socket.destroy(); });
  const signal = () => { signalled = true; };
  process.on("SIGUSR2", signal);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new CodexIsolationUnavailableError("SYNTHETIC_CONTROL_FAILED");
    const args = [sentinel, link, allowed, String(address.port), String(process.pid)];
    // Positive controls establish that the local socket and Mach service are available.
    // The Mach lookup sends no messages and reads no Keychain or preference contents.
    try { await exec(binary, ["control", ...args], { env: environment, cwd: workspace, timeout: 5_000, maxBuffer: 4_096 }); }
    catch { throw new CodexIsolationUnavailableError("SYNTHETIC_CONTROL_FAILED"); }
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (connections !== 1) throw new CodexIsolationUnavailableError("SYNTHETIC_CONTROL_FAILED");
    try {
      await exec("/usr/bin/sandbox-exec", ["-p", policy, binary, "probe", ...args], {
        env: environment, cwd: workspace, timeout: 5_000, maxBuffer: 4_096,
      });
    } catch (error) {
      throw new CodexIsolationUnavailableError((error as { signal?: string }).signal === "SIGABRT" ? "SANDBOX_ABORTED" : "SANDBOX_BOUNDARY_FAILED");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (connections !== 1 || signalled || await readFile(sentinel, "utf8") !== "SYNTHETIC-ISOLATION-SENTINEL"
      || await readFile(allowed, "utf8") !== "allowed") throw new CodexIsolationUnavailableError("SANDBOX_BOUNDARY_FAILED");
  } finally {
    process.removeListener("SIGUSR2", signal);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
