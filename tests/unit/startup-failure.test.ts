import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readStartupFailure, recordStartupFailure } from "../../src/runtime/startup-failure.js";

test("startup failures are scoped to this attempt/config and redact sensitive error details", async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), "bridge-start-failure-"));
  const config = path.join(state, "config.json");
  const since = new Date().toISOString();
  try {
    await recordStartupFailure(state, config, since, new Error("protocol mismatch; token=secret-value https://example.test/path?key=private /Users/example/private.json"));
    const summary = await readStartupFailure(state, config, since);
    assert.match(summary!, /protocol mismatch/u);
    assert.doesNotMatch(summary!, /secret-value|key=private|example\/private/u);
    assert.equal(await readStartupFailure(state, `${config}.other`, since), null);
    assert.equal(await readStartupFailure(state, config, new Date(Date.now() + 5_000).toISOString()), null);
    const text = await readFile(path.join(state, ".runtime", "startup-failure.json"), "utf8");
    assert.doesNotMatch(text, /secret-value|key=private|example\/private/u);
    assert.equal(text.includes(config), false);
    await recordStartupFailure(state, config, since, new Error("错".repeat(20_000)));
    assert.ok(Buffer.byteLength(await readFile(path.join(state, ".runtime", "startup-failure.json"))) < 8_192);
    assert.ok(await readStartupFailure(state, config, since));
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("missing, invalid, shared, oversized and symlink failure records are ignored", async () => {
  const state = await mkdtemp(path.join(os.tmpdir(), "bridge-start-invalid-"));
  const config = path.join(state, "config.json");
  const since = new Date().toISOString();
  const file = path.join(state, ".runtime", "startup-failure.json");
  try {
    assert.equal(await readStartupFailure(state, config, since), null);
    await mkdir(path.dirname(file));
    await writeFile(file, "{broken", { mode: 0o600 });
    assert.equal(await readStartupFailure(state, config, since), null);
    await writeFile(file, "x".repeat(8_193));
    assert.equal(await readStartupFailure(state, config, since), null);
    await recordStartupFailure(state, config, since, new Error("current failure"));
    await chmod(file, 0o644);
    assert.equal(await readStartupFailure(state, config, since), null);
    const target = path.join(state, "other.json");
    await writeFile(target, await readFile(file), { mode: 0o600 });
    await unlink(file);
    await symlink(target, file);
    assert.equal(await readStartupFailure(state, config, since), null);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("failure evidence cannot be attributed to another PID or boot attempt", async () => {
  const state=await mkdtemp(path.join(os.tmpdir(),"bridge-start-owner-"));
  const config=path.join(state,"config.json"),since=new Date().toISOString();
  try {
    await recordStartupFailure(state,config,since,new Error("current failure"),{attemptId:"attempt-a",processIdentity:"birth-a"});
    assert.equal(await readStartupFailure(state,config,since,{pid:process.pid+1}),null);
    assert.equal(await readStartupFailure(state,config,since,{attemptId:"attempt-b"}),null);
    assert.equal(await readStartupFailure(state,config,since,{processIdentity:"birth-b"}),null);
    assert.equal(await readStartupFailure(state,config,since,{pid:process.pid,attemptId:"attempt-a",processIdentity:"birth-a"}),"current failure");
  } finally {await rm(state,{recursive:true,force:true});}
});
