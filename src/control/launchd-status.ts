import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { processIdentity } from "../runtime/admin-operation.js";

const exec = promisify(execFile);
export interface LaunchdStatus {
  loaded: boolean;
  state: string;
  pid: number | null;
  owned: boolean;
  lastExitCode: number | null;
}

/** Extract top-level public facts only; never return launchd's environment dump. */
export function parseLaunchdStatus(output: string): LaunchdStatus {
  const field = (name: string) => new RegExp(`^\\t${name} = (.+)$`, "mu").exec(output)?.[1]?.trim();
  const integer = (value: string | undefined) => value && /^\d+$/u.test(value) ? Number(value) : null;
  return { loaded: true, state: field("state") === "running" ? "running" : "inactive",
    pid: integer(field("pid")), owned: false, lastExitCode: integer(field("last exit code")) };
}

export async function readLaunchdStatus(target: string, cliPath: string, configPath: string, nodeExecutable: string): Promise<LaunchdStatus> {
  let value: LaunchdStatus;
  try {
    const { stdout } = await exec("/bin/launchctl", ["print", target], { timeout: 3_000, maxBuffer: 1024 * 1024 });
    value = parseLaunchdStatus(stdout);
  } catch (error) {
    const e = error as {code?: unknown; stderr?: string};
    const absent = e.code === 113 || (e.code === 3 && /Could not find service/u.test(e.stderr ?? ""));
    return { loaded: false, state: absent ? "absent" : "unknown", pid: null, owned: false, lastExitCode: null };
  }
  if (value.pid === null) return value;
  try {
    const before = await processIdentity(value.pid);
    const { stdout } = await exec("/bin/ps", ["-p", String(value.pid), "-o", "command="], {
      timeout: 3_000, maxBuffer: 8_192, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    const command = stdout.trim();
    value.owned = Boolean(before && before === await processIdentity(value.pid)
      && command.startsWith(`${nodeExecutable} `) && command.endsWith(` ${cliPath} start --config ${configPath}`));
  } catch { value.owned = false; }
  return value;
}
