import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { testConfig } from "../legacy/config.js";

test("writable projects require a Git repository root with HEAD", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-project-policy-"));
  try {
    const config = testConfig(directory, path.join(directory, "state"));
    await assert.rejects(ProjectRegistry.create(config), /initial commit/);
    config.projects.test!.allowWrite = false;
    assert.equal((await ProjectRegistry.create(config)).get("test").root, await realpath(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
