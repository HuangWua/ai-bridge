#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await mkdtemp(path.join(os.tmpdir(), "wecom-bridge-control-tests-"));
const executable = path.join(temporary, "BridgeStoreRegressionTests");
const sources = [
  "control-app/AppDiagnostics.swift",
  "control-app/JSONValue.swift",
  "control-app/ControlModels.swift",
  "control-app/FileEnvironment.swift",
  "control-app/SharingCatalog.swift",
  "control-app/ConfigChangePresentation.swift",
  "control-app/ControlClient.swift",
  "control-app/BridgeStore.swift",
  "control-app-tests/BridgeStoreRegressionTests.swift",
].map((file) => path.join(projectRoot, file));

try {
  const readerTests = await execFileAsync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--test", path.join(projectRoot, "control-app-tests/ConsoleRead.test.mjs"),
  ]);
  process.stdout.write(readerTests.stdout);
  await execFileAsync("/usr/bin/xcrun", [
    "swiftc",
    "-parse-as-library",
    "-Onone",
    "-framework", "AppKit",
    "-framework", "Combine",
    ...sources,
    "-o", executable,
  ], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  const { stdout, stderr } = await execFileAsync(executable, [], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, BRIDGE_TEST_NODE: process.execPath },
  });
  process.stdout.write(stdout);
  process.stderr.write(stderr);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
