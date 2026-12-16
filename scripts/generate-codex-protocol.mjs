import { mkdir, rename, rm, writeFile, lstat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { protocolTree } from "./protocol-artifacts.mjs";
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== "--release")) {
  throw new Error("Only --release is accepted. Arbitrary binaries, URLs and shell arguments are forbidden.");
}
const { openProtocolSource } = await import("./codex-protocol-source.mjs");
const replaced = [];
const { runner, cliVersion, packageDigest, executableDigest, verifySource } = await openProtocolSource();
try {
  if (!/^codex-cli \d+\.\d+\.\d+$/u.test(cliVersion)) throw new Error("Stable protocol generation requires a final CLI release");
  const ts = path.join(runner.workspace, "new-ts"), schema = path.join(runner.workspace, "new-schema");
  await runner.run(["app-server", "generate-ts", "--out", ts]);
  await runner.run(["app-server", "generate-json-schema", "--out", schema]);
  const [typescript, jsonSchema] = await Promise.all([protocolTree(ts), protocolTree(schema)]);
  await verifySource();
  const lockFile = path.join(runner.workspace, "protocol.lock.json");
  await writeFile(lockFile, `${JSON.stringify({ schemaVersion: 1, cliVersion, packageDigest,
    executableDigest, typescriptDigest: typescript.digest, typescriptFiles: typescript.files,
    jsonSchemaDigest: jsonSchema.digest, jsonSchemaFiles: jsonSchema.files, generationMode: "stable", contractVersion: "codex-agent/v1",
    identityStatus: "isolated-generated-artifacts" }, null, 2)}\n`, { mode: 0o600 });
  // All three artifacts are staged before replacement. Each old tree remains available until the transaction completes.
  for (const [fresh, target, backup] of [[ts, "src/generated/codex", "previous-ts"], [schema, "schemas/codex", "previous-schema"],
    [lockFile, "src/adapters/codex/protocol.lock.json", "previous-lock"]]) {
    const destination = path.join(repository, target); await mkdir(path.dirname(destination), { recursive: true });
    const previous = path.join(runner.workspace, backup); const existed = await lstat(destination).then(() => true).catch((e) => { if (e.code === "ENOENT") return false; throw e; });
    if (existed) await rename(destination, previous);
    try { await rename(fresh, destination); } catch (e) { if (existed) await rename(previous, destination); throw e; }
    replaced.push({ destination, previous, existed });
  }
  process.stdout.write(`Generated stable TS and JSON Schema using isolated ${cliVersion}; adaptation and full gates still required\n`);
} catch (e) {
  for (const entry of replaced.reverse()) { await rm(entry.destination, { recursive: true, force: true }); if (entry.existed) await rename(entry.previous, entry.destination); }
  throw e;
} finally { await runner.close(); }
