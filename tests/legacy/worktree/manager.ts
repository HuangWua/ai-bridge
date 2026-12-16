import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BridgeConfig } from "../config.js";
import type { ProjectRecord } from "../../../src/domain/types.js";
import { runSafeGit } from "./git.js";
import { assertLexicalPathInside, isPathInside } from "../../../src/security/paths.js";

async function git(cwd: string, args: string[], maxBuffer = 10 * 1024 * 1024): Promise<string> {
  return runSafeGit(cwd, args, { maxBuffer, timeout: 120_000 });
}

export interface WorktreeResult {
  path: string;
  baseCommit: string;
  sourceDirty: boolean;
  commonGitDir: string;
  gitDir: string;
}

export interface WorktreeCreationPlan {
  path: string;
  baseCommit: string;
  sourceDirty: boolean;
  commonGitDir: string;
}

export interface RetainedWorktree {
  path: string;
  baseCommit: string;
}

function reportedPath(cwd: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(cwd, value);
}

async function linkedGitDir(worktreePath: string): Promise<string> {
  const marker = path.join(worktreePath, ".git");
  const handle = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error("Isolated worktree .git marker must not be a symbolic link");
    throw error;
  });
  let content: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 4_096) throw new Error("Isolated worktree .git marker is not a safe regular file");
    content = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(content, "utf8") > 4_096) throw new Error("Isolated worktree .git marker is too large");
  } finally {
    await handle.close();
  }
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(content);
  if (!match?.[1]) throw new Error("Isolated worktree .git marker is malformed");
  return realpath(reportedPath(worktreePath, match[1]));
}

export class WorktreeManager {
  constructor(private readonly config: BridgeConfig) {}

  async planCreate(project: ProjectRecord, taskId: string): Promise<WorktreeCreationPlan> {
    const topLevel = await git(project.root, ["rev-parse", "--show-toplevel"]);
    const [canonicalTopLevel, canonicalProjectRoot] = await Promise.all([realpath(topLevel), realpath(project.root)]);
    if (canonicalTopLevel !== canonicalProjectRoot) {
      throw new Error("可写项目必须配置为 Git 仓库根目录");
    }
    const baseCommit = await git(project.root, ["rev-parse", "HEAD"]);
    const commonGitDir = await realpath(reportedPath(project.root, await git(project.root, ["rev-parse", "--git-common-dir"])));
    const sourceDirty = (await git(project.root, ["status", "--porcelain=v1"])).length > 0;
    const worktreeRoot = path.join(this.config.stateDir, "worktrees");
    await mkdir(worktreeRoot, { recursive: true, mode: 0o700 });
    const canonicalWorktreeRoot = await realpath(worktreeRoot);
    const target = assertLexicalPathInside(canonicalWorktreeRoot, path.join(canonicalWorktreeRoot, taskId));
    return { path: target, baseCommit, sourceDirty, commonGitDir };
  }

  async createFromPlan(project: ProjectRecord, plan: WorktreeCreationPlan): Promise<WorktreeResult> {
    await runSafeGit(project.root, ["worktree", "add", "--detach", plan.path, plan.baseCommit], {
      maxBuffer: 2 * 1024 * 1024, timeout: 120_000,
    });
    const worktreePath = await realpath(plan.path);
    if (worktreePath !== plan.path) throw new Error("Created worktree path changed during creation");
    const gitDir = await linkedGitDir(worktreePath);
    if (!isPathInside(path.join(plan.commonGitDir, "worktrees"), gitDir)) {
      throw new Error("Isolated worktree metadata is outside the source repository");
    }
    return {
      path: worktreePath,
      baseCommit: plan.baseCommit,
      sourceDirty: plan.sourceDirty,
      commonGitDir: plan.commonGitDir,
      gitDir,
    };
  }

  async create(project: ProjectRecord, taskId: string): Promise<WorktreeResult> {
    return this.createFromPlan(project, await this.planCreate(project, taskId));
  }

  async inspect(project: ProjectRecord, retained: RetainedWorktree): Promise<WorktreeResult> {
    const worktreeRoot = path.resolve(this.config.stateDir, "worktrees");
    const canonicalRoot = await realpath(worktreeRoot);
    const target = assertLexicalPathInside(canonicalRoot, retained.path);
    if (target === canonicalRoot) throw new Error("Refusing to use the worktree storage root as a session workspace");
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("会话编辑工作区已丢失或不是安全目录。");
    }
    const [canonicalTarget, canonicalProject] = await Promise.all([realpath(target), realpath(project.root)]);
    if (!isPathInside(canonicalRoot, canonicalTarget) || canonicalTarget === canonicalRoot) {
      throw new Error("会话编辑工作区超出 Bridge 托管范围。");
    }
    const topLevel = await realpath(await git(canonicalTarget, ["rev-parse", "--show-toplevel"]));
    if (topLevel !== canonicalTarget) throw new Error("会话编辑工作区不是完整的 Git Worktree。");
    const head = await git(canonicalTarget, ["rev-parse", "HEAD"]);
    if (head !== retained.baseCommit) throw new Error("会话编辑工作区 HEAD 已被改变，需要人工检查。");
    const [projectCommonGitDir, worktreeCommonGitDir, gitDir] = await Promise.all([
      realpath(reportedPath(canonicalProject, await git(canonicalProject, ["rev-parse", "--git-common-dir"]))),
      realpath(reportedPath(canonicalTarget, await git(canonicalTarget, ["rev-parse", "--git-common-dir"]))),
      linkedGitDir(canonicalTarget),
    ]);
    if (projectCommonGitDir !== worktreeCommonGitDir || !isPathInside(path.join(projectCommonGitDir, "worktrees"), gitDir)) {
      throw new Error("会话编辑工作区与当前项目的 Git 关系不匹配。");
    }
    const sourceDirty = (await git(canonicalProject, ["status", "--porcelain=v1"])).length > 0;
    return {
      path: canonicalTarget,
      baseCommit: retained.baseCommit,
      sourceDirty,
      commonGitDir: projectCommonGitDir,
      gitDir,
    };
  }

  async createDiffArtifact(worktree: WorktreeResult, outputDir: string): Promise<{ path: string; changedFiles: string[] } | null> {
    const [currentGitDir, currentCommonGitDir] = await Promise.all([
      linkedGitDir(worktree.path),
      realpath(worktree.commonGitDir),
    ]);
    if (currentGitDir !== worktree.gitDir || currentCommonGitDir !== worktree.commonGitDir) {
      throw new Error("Isolated worktree Git metadata changed during task execution");
    }
    const safeGit = (args: string[], maxBuffer = 10 * 1024 * 1024) => runSafeGit(worktree.path, args, {
      gitDir: worktree.gitDir,
      workTree: worktree.path,
      maxBuffer,
      timeout: 120_000,
    });
    const status = await safeGit(["status", "--short"]);
    const changedFiles = status.split("\n").map((line) => line.trim()).filter(Boolean);
    if (changedFiles.length === 0) return null;
    // Intent-to-add only updates this isolated worktree's index. It lets `git diff`
    // include new files without staging their contents or touching the source checkout.
    await safeGit(["add", "--intent-to-add", "--", "."]);
    const patch = await safeGit(["diff", worktree.baseCommit, "--binary", "--no-ext-diff", "--no-textconv"], 50 * 1024 * 1024);
    const artifactPath = assertLexicalPathInside(outputDir, path.join(outputDir, "changes.patch"));
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    await writeFile(artifactPath, `${patch}\n`, { mode: 0o600, flag: "wx" });
    return { path: artifactPath, changedFiles };
  }

  async remove(
    project: ProjectRecord,
    worktree: RetainedWorktree,
    expectedPatchPath: string | null,
  ): Promise<"removed" | "already-missing"> {
    const worktreeRoot = path.resolve(this.config.stateDir, "worktrees");
    const canonicalRoot = await realpath(worktreeRoot);
    const target = assertLexicalPathInside(canonicalRoot, worktree.path);
    if (target === canonicalRoot) throw new Error("Refusing to remove the worktree storage root");
    const targetInfo = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!targetInfo) {
      await git(project.root, ["worktree", "prune"]);
      return "already-missing";
    }
    if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) {
      throw new Error("Retained worktree path must be a real directory");
    }

    const [canonicalTarget, canonicalProject] = await Promise.all([
      realpath(target),
      realpath(project.root),
    ]);
    if (!isPathInside(canonicalRoot, canonicalTarget) || canonicalTarget === canonicalRoot) {
      throw new Error("Retained worktree escaped its managed storage root");
    }
    const topLevel = await realpath(await git(canonicalTarget, ["rev-parse", "--show-toplevel"]));
    if (topLevel !== canonicalTarget) throw new Error("Retained path is not a linked worktree root");
    const head = await git(canonicalTarget, ["rev-parse", "HEAD"]);
    if (head !== worktree.baseCommit) {
      throw new Error("Worktree HEAD changed after task completion; manual review is required");
    }
    const [projectCommonGitDir, worktreeCommonGitDir, gitDir] = await Promise.all([
      realpath(reportedPath(canonicalProject, await git(canonicalProject, ["rev-parse", "--git-common-dir"]))),
      realpath(reportedPath(canonicalTarget, await git(canonicalTarget, ["rev-parse", "--git-common-dir"]))),
      linkedGitDir(canonicalTarget),
    ]);
    if (projectCommonGitDir !== worktreeCommonGitDir || !isPathInside(path.join(projectCommonGitDir, "worktrees"), gitDir)) {
      throw new Error("Retained worktree is not linked to the configured project");
    }

    const status = await git(canonicalTarget, ["status", "--porcelain=v1", "--untracked-files=all"]);
    if (status.split("\n").some((line) => line.startsWith("??"))) {
      throw new Error("Worktree contains files created after the delivered patch; manual review is required");
    }
    if (expectedPatchPath === null) {
      if (status.length > 0) throw new Error("Worktree has changes but no delivered patch; manual review is required");
    } else {
      const [expectedPatch, currentPatch] = await Promise.all([
        readFile(expectedPatchPath, "utf8"),
        git(canonicalTarget, ["diff", worktree.baseCommit, "--binary", "--no-ext-diff", "--no-textconv"], 50 * 1024 * 1024),
      ]);
      if (expectedPatch.trimEnd() !== currentPatch.trimEnd()) {
        throw new Error("Worktree content no longer matches the delivered patch; manual review is required");
      }
    }

    await runSafeGit(canonicalProject, ["worktree", "remove", "--force", canonicalTarget], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 120_000,
    });
    const remaining = await lstat(canonicalTarget).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (remaining) throw new Error("Git reported success but the worktree directory still exists");
    await git(canonicalProject, ["worktree", "prune"]);
    return "removed";
  }
}
