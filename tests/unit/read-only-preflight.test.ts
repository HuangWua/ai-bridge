import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readInputBatchDiagnostics } from "../../src/input-batches/diagnostics.js";
import { readSessionContextSnapshot } from "../../src/context/snapshot.js";
import { readBridgeStatus } from "../../src/runtime/status.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { testConfig } from "../helpers.js";

test("doctor diagnostics and status do not migrate a V15 database before cutover", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-read-only-preflight-"));
  const stateDir = path.join(directory, "state");
  const projectRoot = path.join(directory, "project");
  const configPath = path.join(directory, "config.json");
  const databasePath = path.join(stateDir, "bridge.sqlite");
  try {
    await mkdir(projectRoot);
    const config = testConfig(projectRoot, stateDir);
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    const database = new BridgeDatabase(databasePath);
    try {
      database.initialize();
      database.db.exec("DROP TABLE channel_preferences; ALTER TABLE outbox DROP COLUMN channel_target_json; DELETE FROM schema_migrations WHERE version>=16;");
      assert.equal(database.db.prepare("SELECT max(version) AS version FROM schema_migrations").get()!.version, 15);
    } finally {
      database.close();
    }

    const diagnostics = await readInputBatchDiagnostics(config, { limit: 0 });
    assert.equal(diagnostics.healthy, true);
    const context = await readSessionContextSnapshot(config);
    assert.deepEqual(context.sessions, []);
    const status = await readBridgeStatus(configPath);
    assert.equal(status.running, false);

    const readOnly = new BridgeDatabase(databasePath, { readOnly: true });
    try {
      assert.equal(readOnly.db.prepare("SELECT max(version) AS version FROM schema_migrations").get()!.version, 15);
      assert.equal(readOnly.db.prepare("SELECT count(*) AS count FROM pragma_table_info('outbox') WHERE name='channel_target_json'").get()!.count, 0);
      assert.throws(() => readOnly.initialize());
    } finally {
      readOnly.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
