import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir, release } from "node:os";
import path from "node:path";
import { assertAbsentSystemConfiguration, assertIsolatedWorkspace, isolatedEnvironment, sandboxPolicy } from "../dist/codex-runtime/isolation.js";
import { proveSandbox } from "../dist/codex-runtime/isolation-proof.js";

if (process.argv.length !== 2 || process.platform !== "darwin") throw new Error("macOS synthetic isolation gate takes no arguments");
const base = await realpath(tmpdir());
await assertAbsentSystemConfiguration();
assertIsolatedWorkspace(base, [homedir(), process.env.CODEX_HOME ?? path.join(homedir(), ".codex")]);
const root = await realpath(await mkdtemp(path.join(base, "bridge-synthetic-isolation-")));
try {
  const workspace = path.join(root, "workspace"), helper = path.join(root, "proof");
  for (const relative of ["workspace", "proof", "workspace/home", "workspace/home/.codex", "workspace/tmp"]) {
    await mkdir(path.join(root, relative), { mode: 0o700 });
  }
  await proveSandbox(sandboxPolicy([helper], workspace), root, workspace, helper, isolatedEnvironment(workspace));
  console.log(JSON.stringify({ schemaVersion: 1, gate: "SYNTHETIC_OS_ISOLATION", outcome: "PASSED", platform: process.platform,
    platformVersion: release(), arch: process.arch, boundaries: ["outside-file-read", "outside-file-write", "symlink-escape", "workspace-write", "loopback-network", "process-signal", "process-fork", "mach-lookup"],
    realCliExecuted: false, modelTurns: 0, externalSends: 0, dailyProfileOpened: false }));
} finally { await rm(root, { recursive: true, force: true }); }
