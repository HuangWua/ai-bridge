import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fingerprint } from "./message-release-check.mjs";

test("candidate fingerprint is stable and detects same-size source changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-release-hash-"));
  try {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "a.ts"), "one");
    await writeFile(path.join(root, "package.json"), "{}");
    const before = await fingerprint(root, ["src", "package.json"]);
    assert.deepEqual(await fingerprint(root, ["package.json", "src"]), before);
    assert.equal(before.files, 2);
    await writeFile(path.join(root, "src", "a.ts"), "two");
    assert.notEqual((await fingerprint(root, ["src", "package.json"])).sha256, before.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("candidate fingerprint includes newly added and renamed source files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-release-new-"));
  try {
    await mkdir(path.join(root, "src"));
    const before = await fingerprint(root, ["src"]);
    await writeFile(path.join(root, "src", "new.ts"), "");
    assert.notEqual((await fingerprint(root, ["src"])).sha256, before.sha256);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("candidate fingerprint rejects source links without following their targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-release-link-"));
  try {
    await mkdir(path.join(root, "src"));
    await symlink(path.join(root, "does-not-exist"), path.join(root, "src", "link.ts"));
    await assert.rejects(fingerprint(root, ["src"]), /Refusing source symlink/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
