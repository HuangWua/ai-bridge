import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
export async function protocolTree(root) {
  const hash = createHash("sha256"); let files = 0;
  const visit = async (relative) => {
    const absolute = path.join(root, relative); const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new Error("Protocol artifact symlink rejected");
    if (info.isDirectory()) { for (const name of (await readdir(absolute)).sort()) await visit(path.join(relative, name)); return; }
    if (!info.isFile()) throw new Error("Protocol artifact special file rejected");
    const bytes = await readFile(absolute); hash.update(JSON.stringify([relative, bytes.length])); hash.update(bytes); files++;
  };
  for (const name of (await readdir(root)).sort()) await visit(name);
  return { digest: hash.digest("hex"), files };
}
export async function checkRecordedProtocol(repository) {
  const lock = JSON.parse(await readFile(path.join(repository, "src/adapters/codex/protocol.lock.json"), "utf8"));
  if (lock.schemaVersion !== 1 || lock.generationMode !== "stable" || typeof lock.cliVersion !== "string") throw new Error("Protocol metadata invalid");
  const [ts, schema] = await Promise.all([protocolTree(path.join(repository, "src/generated/codex")), protocolTree(path.join(repository, "schemas/codex"))]);
  if (ts.digest !== lock.typescriptDigest || ts.files !== lock.typescriptFiles || schema.digest !== lock.jsonSchemaDigest || schema.files !== lock.jsonSchemaFiles) {
    throw new Error("Recorded TypeScript/JSON Schema inventory or contents differ from protocol.lock.json");
  }
  return { lock, ts, schema };
}
