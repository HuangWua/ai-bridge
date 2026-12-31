import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BridgeRuntime } from "../../src/runtime/app.js";
import { readStartupFailure } from "../../src/runtime/startup-failure.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { fileDigest, writePrivateJson } from "../../src/codex-runtime/files.js";
import { seedCli } from "../fakes/cli.js";
import { testConfig } from "../helpers.js";

for (const version of [0, 18, 19, 21]) for (const missing of ["selection", "package"]) {
  test(`unavailable CLI ${missing} preserves ${version || "absent"} SQLite before recovery and never launches a config path`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bridge-preflight-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const state = path.join(dir, "state");
    const file = path.join(state, "bridge.sqlite"), configPath = path.join(dir, "config.json");
    const config = testConfig(dir, state);
    config.wecom.enabled = true;
    // A saved, disconnected drive must not fail service startup before the
    // separate, deliberately failing CLI gate. This fixture cannot connect.
    if (missing === "selection") {
      config.members.sharing.readOnlyRoots = [path.join(dir, "disconnected")];
      config.members.sharing.skillRoot = path.join(dir, "disconnected");
    }
    // A retired path (or baseline) cannot supply an executable.
    await writeFile(configPath, JSON.stringify({ ...config, codex: { ...config.codex, binary: process.execPath } }), { mode: 0o600 });
    await writePrivateJson(path.join(state, "codex-runtimes/baseline.json"), { ignored: true });
    if (missing === "package") await seedCli(config);
    if (version) {
      const db = new BridgeDatabase(file);
      db.initialize();
      db.audit("preserve-existing", null, null, { fixture: true });
      db.db.prepare("delete from schema_migrations where version>?").run(version);
      db.close();
    }
    const before = version ? await fileDigest(file) : null;
    const since = new Date().toISOString();
    const error = missing === "selection" ? /CLI 选择/ : /CLI 包缺失/;
    await assert.rejects(BridgeRuntime.start(configPath), error);
    assert.match((await readStartupFailure(state, configPath, since))!, error);
    assert.equal(existsSync(file) ? await fileDigest(file) : null, before);
    assert.equal(existsSync(file + "-wal") || existsSync(file + "-shm"), false);
    assert.equal(existsSync(path.join(state, ".runtime/bridge.lock")), false);
  });
}
