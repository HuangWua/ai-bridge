import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { testConfig } from "../legacy/config.js";

const execFileAsync = promisify(execFile);

test("edit worktree captures modified and new files", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-worktree-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  try {
    await execFileAsync("git", ["init", "-q", project]);
    await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
    await execFileAsync("git", ["-C", project, "config", "user.name", "Bridge Test"]);
    await writeFile(path.join(project, "existing.txt"), "before\n");
    await execFileAsync("git", ["-C", project, "add", "existing.txt"]);
    await execFileAsync("git", ["-C", project, "commit", "-qm", "initial"]);
    const config = testConfig(project, state);
    const manager = new WorktreeManager(config);
    const created = await manager.create({
      alias: "test", displayName: "test", root: project, enabled: true,
      allowWrite: true, requireWorktreeForWrite: true, networkAccess: false,
      skills: [], mcpServers: {}, plugins: {},
    }, "T-TEST");
    await writeFile(path.join(created.path, "existing.txt"), "after\n");
    await writeFile(path.join(created.path, "new.txt"), "new\n");
    await execFileAsync("git", ["-C", created.path, "add", "existing.txt", "new.txt"]);
    const output = path.join(state, "tasks", "T-TEST", "output");
    const artifact = await manager.createDiffArtifact(created, output);
    assert.ok(artifact);
    const patch = await readFile(artifact.path, "utf8");
    assert.match(patch, /existing\.txt/);
    assert.match(patch, /new\.txt/);
    assert.match(patch, /\+new/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("patch generation rejects a changed linked-worktree Git pointer", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-worktree-integrity-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  try {
    await execFileAsync("git", ["init", "-q", project]);
    await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
    await execFileAsync("git", ["-C", project, "config", "user.name", "Bridge Test"]);
    await writeFile(path.join(project, "tracked.txt"), "original\n");
    await execFileAsync("git", ["-C", project, "add", "tracked.txt"]);
    await execFileAsync("git", ["-C", project, "commit", "-qm", "initial"]);
    const manager = new WorktreeManager(testConfig(project, state));
    const created = await manager.create({
      alias: "test", displayName: "test", root: project, enabled: true,
      allowWrite: true, requireWorktreeForWrite: true, networkAccess: false,
      skills: [], mcpServers: {}, plugins: {},
    }, "T-INTEGRITY");
    await writeFile(path.join(created.path, ".git"), "gitdir: /tmp\n");
    await assert.rejects(
      manager.createDiffArtifact(created, path.join(state, "tasks", "T-INTEGRITY", "output")),
      /metadata changed/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("worktree setup disables repository hooks and content-filter commands", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-worktree-policy-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  try {
    await execFileAsync("git", ["init", "-q", project]);
    await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
    await execFileAsync("git", ["-C", project, "config", "user.name", "Bridge Test"]);
    await writeFile(path.join(project, ".gitattributes"), "*.txt filter=bridge-test\n");
    await writeFile(path.join(project, "tracked.txt"), "original\n");
    await execFileAsync("git", ["-C", project, "add", ".gitattributes", "tracked.txt"]);
    await execFileAsync("git", ["-C", project, "commit", "-qm", "initial"]);

    const filter = path.join(project, ".git", "bridge-test-filter.sh");
    await writeFile(filter, "#!/bin/sh\n/usr/bin/touch \"$PWD/FILTER_RAN\"\n/bin/cat\n", { mode: 0o700 });
    await chmod(filter, 0o700);
    await execFileAsync("git", ["-C", project, "config", "filter.bridge-test.smudge", filter]);
    await execFileAsync("git", ["-C", project, "config", "filter.bridge-test.required", "true"]);
    const hook = path.join(project, ".git", "hooks", "post-checkout");
    await writeFile(hook, "#!/bin/sh\n/usr/bin/touch \"$PWD/HOOK_RAN\"\n", { mode: 0o700 });
    await chmod(hook, 0o700);

    const manager = new WorktreeManager(testConfig(project, state));
    const created = await manager.create({
      alias: "test", displayName: "test", root: project, enabled: true,
      allowWrite: true, requireWorktreeForWrite: true, networkAccess: false,
      skills: [], mcpServers: {}, plugins: {},
    }, "T-POLICY");
    assert.equal(await readFile(path.join(created.path, "tracked.txt"), "utf8"), "original\n");
    await assert.rejects(readFile(path.join(created.path, "HOOK_RAN")));
    await assert.rejects(readFile(path.join(created.path, "FILTER_RAN")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup preserves a delivered worktree when its content changed afterward", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-worktree-preserve-"));
  const project = path.join(directory, "project");
  const state = path.join(directory, "state");
  await mkdir(project);
  try {
    await execFileAsync("git", ["init", "-q", project]);
    await execFileAsync("git", ["-C", project, "config", "user.email", "test@example.invalid"]);
    await execFileAsync("git", ["-C", project, "config", "user.name", "Bridge Test"]);
    await writeFile(path.join(project, "tracked.txt"), "original\n");
    await execFileAsync("git", ["-C", project, "add", "tracked.txt"]);
    await execFileAsync("git", ["-C", project, "commit", "-qm", "initial"]);
    const manager = new WorktreeManager(testConfig(project, state));
    const projectRecord = {
      alias: "test", displayName: "test", root: project, enabled: true,
      allowWrite: true, requireWorktreeForWrite: true, networkAccess: false,
      skills: [], mcpServers: {}, plugins: {},
    };
    const created = await manager.create(projectRecord, "T-PRESERVE");
    await writeFile(path.join(created.path, "tracked.txt"), "task result\n");
    const artifact = await manager.createDiffArtifact(created, path.join(state, "tasks", "T-PRESERVE", "output"));
    assert.ok(artifact);
    await writeFile(path.join(created.path, "after-delivery.txt"), "manual follow-up\n");
    await assert.rejects(
      manager.remove(projectRecord, { path: created.path, baseCommit: created.baseCommit }, artifact.path),
      /manual review is required/,
    );
    await access(created.path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
