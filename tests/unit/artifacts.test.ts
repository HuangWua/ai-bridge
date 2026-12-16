import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TaskRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { ArtifactService } from "../../src/tasks/artifacts.js";
import { testConfig } from "../helpers.js";

test("result creation never follows or overwrites a pre-existing path", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-artifact-safety-"));
  const state = path.join(directory, "state");
  const database = new BridgeDatabase(":memory:");
  database.initialize();
  const service = new ArtifactService(testConfig(process.cwd(), state), database);
  const output = service.outputDirectory("T-SAFETY");
  const protectedFile = path.join(directory, "protected.txt");
  await mkdir(output, { recursive: true, mode: 0o700 });
  await writeFile(protectedFile, "unchanged\n", { mode: 0o600 });
  await symlink(protectedFile, path.join(output, "result.md"));
  const timestamp = new Date().toISOString();
  const task: TaskRecord = {
    id: "T-SAFETY", sessionId: "S-SAFETY", senderId: "user", projectAlias: "test", prompt: "test",
    mode: "edit", status: "SUCCEEDED", phase: "done", codexThreadId: null, codexTurnId: null,
    model: null, reasoningEffort: null, configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
    resultText: "done", errorText: null, deliveryStatus: "PENDING",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
  };
  try {
    await assert.rejects(service.writeResult(task, "replacement"), /EEXIST/);
    assert.equal(await readFile(protectedFile, "utf8"), "unchanged\n");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
