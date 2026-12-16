import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRecordedProtocol, protocolTree } from "./protocol-artifacts.mjs";
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [mode, source] = process.argv.slice(2);
if (process.argv.length > 4 || (mode !== undefined && mode !== "--live") || (source !== undefined && source !== "--release")) {
  throw new Error("Unknown protocol check argument");
}
const { lock, ts, schema } = await checkRecordedProtocol(repository);
if (mode) {
  const { openProtocolSource } = await import("./codex-protocol-source.mjs");
  const { runner, cliVersion, packageDigest, executableDigest, verifySource } = await openProtocolSource();
  try {
    assert.equal(cliVersion, lock.cliVersion);
    if (lock.packageDigest !== null) assert.equal(packageDigest, lock.packageDigest);
    if (lock.executableDigest !== null) assert.equal(executableDigest, lock.executableDigest);
    for (const [kind, expected] of [["ts", ts], ["json-schema", schema]]) {
      const output = path.join(runner.workspace, kind);
      await runner.run(["app-server", `generate-${kind}`, "--out", output]);
      assert.deepEqual(await protocolTree(output), expected);
    }
    await verifySource();
    process.stdout.write(`LIVE isolated protocol generation verified: ${lock.cliVersion}\n`);
  } finally { await runner.close(); }
} else {
  process.stdout.write(`OFFLINE recorded protocol verified: ${lock.cliVersion}, TS=${ts.files}, JSON Schema=${schema.files}; live CLI/isolation remains a separate gate\n`);
}
