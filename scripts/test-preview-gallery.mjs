import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { previewApp } from "./control-app-bundle.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, ".build", "preview-gallery");
const stage = await mkdtemp(path.join(os.tmpdir(), "ai-bridge-gallery-"));
const contents = path.join(stage, "PreviewTests.app", "Contents");
const preview = path.join(root, ".build", "control-app", previewApp, "Contents");
const binary = path.join(contents, "MacOS", "BridgeControlApp");
const run = promisify(execFile);
try {
  await mkdir(output, { recursive: true });
  await mkdir(path.dirname(binary), { recursive: true });
  for (const item of ["Info.plist", "Resources"]) {
    await cp(path.join(preview, item), path.join(contents, item), { recursive: true });
  }
  const sources = (await readdir(path.join(root, "control-app")))
    .filter(file => file.endsWith(".swift") && file !== "BridgeControlApp.swift")
    .map(file => path.join(root, "control-app", file));
  await run("/usr/bin/xcrun", ["swiftc", "-parse-as-library", "-D", "BRIDGE_PREVIEW",
    "-Onone", "-j", "3", "-framework", "AppKit", "-framework", "SwiftUI", ...sources,
    path.join(root, "scripts/distribution/Setup.swift"),
    path.join(root, "control-app-tests", "PreviewGallery.swift"), "-o", binary], { timeout: 180_000 });
  const result = await run(binary, [output], { timeout: 180_000 });
  await cp(path.join(root, "control-app-tests/PreviewGallery.html"), path.join(output, "index.html"));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
} finally {
  await rm(stage, { recursive: true, force: true });
}
