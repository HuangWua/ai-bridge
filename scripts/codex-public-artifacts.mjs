// Fixed public downloads only. No credentials, shell, redirects to other protocols or auto-update.
import { execFileSync } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileDigest } from "../dist/codex-runtime/files.js";
import { PROTOCOL_RELEASE } from "./codex-protocol-source.mjs";

export const releaseUrl = `https://github.com/openai/codex/releases/download/rust-v${PROTOCOL_RELEASE.version}/`;
export const download = process.argv[2] === "--download";
if (process.argv.length !== (download ? 3 : 2) || process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Expected macOS arm64 and an optional --download");
}

export async function buildDirectory(directory) {
  const base = path.dirname(directory);
  await mkdir(base, { recursive: true });
  if (await realpath(base) !== base) throw new Error("Build root must not traverse links");
  await mkdir(directory, { recursive: true });
  if (await realpath(directory) !== directory) throw new Error("Artifact directory must not traverse links");
}

export async function pinnedArtifact(target, url, digest) {
  const existing = await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (!existing) {
    if (!download) throw new Error("Missing public artifact. Run this command with --download to prepare it.");
    const stage = await mkdtemp(path.join(path.dirname(target), "fetch-"));
    try {
      const file = path.join(stage, "download");
      execFileSync("/usr/bin/curl", ["-qfsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "240",
        "--max-filesize", "400000000", "-o", file, url], { timeout: 245_000, env: { PATH: "/usr/bin:/bin" } });
      if (await fileDigest(file) !== digest) throw new Error("Public archive checksum mismatch");
      await link(file, target); // Never replace an existing entry, even during concurrent preparation.
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  if (await fileDigest(target) !== digest) throw new Error("Cached public artifact checksum mismatch");
}
