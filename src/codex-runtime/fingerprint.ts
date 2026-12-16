import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { treeIdentity, fileDigest } from "./files.js";
import { canonicalDigest } from "../config/canonical.js";

export async function artifactTree(root: string): Promise<{ digest: string; files: number }> {
  const hash = createHash("sha256"); let files = 0;
  async function visit(relative: string): Promise<void> {
    const absolute = path.join(root, relative); const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new Error("构建/协议树包含链接，已拒绝");
    if (info.isDirectory()) { for (const name of (await readdir(absolute)).sort()) await visit(path.join(relative, name)); return; }
    if (!info.isFile()) throw new Error("构建/协议树包含特殊文件");
    const contents = await readFile(absolute); hash.update(JSON.stringify([relative, contents.length])); hash.update(contents); files += 1;
  }
  for (const name of (await readdir(root)).sort()) await visit(name);
  return { digest: hash.digest("hex"), files };
}
let buildFingerprint: Promise<string> | null = null;
/** Explicit public Bridge code only; callers must select a registered runtime root. */
export async function bridgeBuildDigestAt(repository: string): Promise<string> {
  const [code, dependencies, manifest, lock] = await Promise.all([artifactTree(path.join(repository,"dist")), treeIdentity(path.join(repository,"node_modules")),
    fileDigest(path.join(repository,"package.json")),fileDigest(path.join(repository,"package-lock.json"))]);
  return canonicalDigest({ code:code.digest, dependencies:dependencies.digest, manifest, lock });
}
export function bridgeBuildDigest(): Promise<string> {
  // This process loads one Bridge build. A fresh helper/bootstrap computes its own full fingerprint.
  buildFingerprint ??= (async () => {
    const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const repository = path.dirname(codeRoot);
    if (!codeRoot.endsWith(`${path.sep}dist`)) {
      const [code, dependencies, manifest, lock] = await Promise.all([artifactTree(codeRoot), treeIdentity(path.join(repository,"node_modules")),
        fileDigest(path.join(repository,"package.json")),fileDigest(path.join(repository,"package-lock.json"))]);
      return canonicalDigest({ code:code.digest, dependencies:dependencies.digest, manifest, lock });
    }
    return bridgeBuildDigestAt(repository);
  })();
  return buildFingerprint;
}
