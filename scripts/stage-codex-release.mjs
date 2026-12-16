import path from "node:path";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { buildDirectory, pinnedArtifact, releaseUrl } from "./codex-public-artifacts.mjs";
import { inspectProtocolRelease, PROTOCOL_RELEASE, releaseSourceRoot } from "./codex-protocol-source.mjs";

const target = releaseSourceRoot();
const base = path.dirname(target);
await buildDirectory(base);
if (!await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; return null; })) {
  const stage = await mkdtemp(path.join(base, "prepare-"));
  try {
    const archive = path.join(stage, "codex.tar.gz");
    const unpacked = path.join(stage, "package");
    await pinnedArtifact(archive, releaseUrl + "codex-package-aarch64-apple-darwin.tar.gz",
      PROTOCOL_RELEASE.archiveDigest);
    await mkdir(unpacked);
    execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", unpacked], { timeout: 60000, env: { PATH: "/usr/bin:/bin" } });
    await inspectProtocolRelease(unpacked);
    await rename(unpacked, target);
  } finally { await rm(stage, { recursive: true, force: true }); }
}
const root = releaseSourceRoot();
await inspectProtocolRelease(root);
console.log(`Verified Codex ${PROTOCOL_RELEASE.version} for isolated validation only`);
