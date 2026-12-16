import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FIXED_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "core.attributesFile=/dev/null",
  "-c", "core.pager=/bin/cat",
] as const;

function gitEnvironment(): NodeJS.ProcessEnv {
  const allowed = ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];
  const env: NodeJS.ProcessEnv = {
    NO_COLOR: "1",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/usr/bin/false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_PAGER: "/bin/cat",
  };
  for (const name of allowed) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

interface SafeGitOptions {
  signal?: AbortSignal;
  maxBuffer?: number;
  timeout?: number;
  gitDir?: string;
  workTree?: string;
}

function repositoryContext(options: SafeGitOptions): string[] {
  return [
    ...(options.gitDir ? [`--git-dir=${options.gitDir}`] : []),
    ...(options.workTree ? [`--work-tree=${options.workTree}`] : []),
  ];
}

async function filterOverrides(cwd: string, options: SafeGitOptions): Promise<string[]> {
  let stdout = "";
  try {
    const result = await execFileAsync("/usr/bin/git", [
      ...FIXED_CONFIG,
      "-C", cwd,
      ...repositoryContext(options),
      "config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$",
    ], {
      encoding: "utf8",
      env: gitEnvironment(),
      signal: options.signal,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (error) {
    const failure = error as Error & { code?: number | string; stdout?: string };
    if (failure.code !== 1) throw error;
    stdout = failure.stdout ?? "";
  }
  const drivers = new Set<string>();
  for (const key of stdout.split("\0").filter(Boolean)) {
    const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (match?.[1]) drivers.add(match[1]);
  }
  if (drivers.size > 128) throw new Error("Repository config defines too many Git content filters");
  return [...drivers].flatMap((driver) => [
    "-c", `filter.${driver}.process=`,
    "-c", `filter.${driver}.clean=/bin/cat`,
    "-c", `filter.${driver}.smudge=/bin/cat`,
    "-c", `filter.${driver}.required=false`,
  ]);
}

export async function runSafeGit(
  cwd: string,
  args: string[],
  options: SafeGitOptions = {},
): Promise<string> {
  const filters = await filterOverrides(cwd, options);
  const { stdout } = await execFileAsync("/usr/bin/git", [
    ...FIXED_CONFIG,
    ...filters,
    "-C", cwd,
    ...repositoryContext(options),
    ...args,
  ], {
    encoding: "utf8",
    env: gitEnvironment(),
    signal: options.signal,
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    timeout: options.timeout ?? 120_000,
  });
  return stdout.trimEnd();
}
