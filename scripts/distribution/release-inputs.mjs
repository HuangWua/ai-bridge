import {execFileSync as exec} from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {newerVersion} from "../../dist/codex-runtime/cli-release.js";
import {verifySignature} from "../control-app-bundle.mjs";

// The compiler leaves obsolete output in dist when a source file disappears.
// A release still needs a clean checkout. Refuse stray files and links before staging.
export function assertReleaseOutput(src) {
  const dist = path.join(src, "dist");
  assert(fs.lstatSync(dist).isDirectory(), "请在干净的构建目录编译服务");
  for (const entry of fs.readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.relative(dist, path.join(entry.parentPath, entry.name));
    assert(entry.isFile(), "构建目录含非普通文件 " + file);
    if (file === "adapters/wecom/file-sdk.cjs" || file === "compute/file-tools.py") continue;
    const source = file.replace(/\.(?:js(?:\.map)?|d\.ts)$/u, ".ts");
    assert(source !== file && fs.lstatSync(path.join(src, "src", source), { throwIfNoEntry: false })?.isFile(),
      "构建产物没有对应源码，请在干净目录重新构建 " + file);
  }
}

export function previousControllers(target) {
  return [
    ["4.2.6", "51d2c73c5f07c4e52b88467d2e309b213c50cb234d98f119ae5964aa096210ba"],
    ["4.2.8", "66b220bf9724f7039661a230ae499dca6aea157e19b8bb4f199067df3e269076"],
    ["4.2.9", "f6e6fd2b90e9bfd46d2ed5fdc12b77bf6513fddb679038035865e7c0564a4ad7"],
    // Both 4.2.10 installers deployed the same service. Use the original release for repair.
    ["4.2.10", "3b8e89c6bd38fa9e740d8eb4d71be1a7e447790ad0419be6cd8004c8dae02b06"],
    ["4.2.12", "7bc5454850b07266ab31543ca9a5af2cbc931b2ffff8dbf53b27c9d4c68832e5"],
  ].filter(([version]) => newerVersion(target, version));
}

// Extract only the matching controller from each verified DMG. Never launch an
// old installer or include its service, credentials or configuration.
export async function includeController({ previous, expected, priorReleases, out, node, candidate }) {
  const media=path.join(priorReleases, `AI-Bridge-${previous}-macOS-arm64.dmg`);
  assert.equal(createHash("sha256").update(fs.readFileSync(media)).digest("hex"),expected);
  const mount=fs.mkdtempSync(path.join(out,"prior-"));
  exec("/usr/bin/hdiutil",["attach","-readonly","-nobrowse","-noautoopen","-mountpoint",mount,media]);
  try {
    const installer=path.join(mount,"安装 AI Bridge.app");
    await verifySignature(installer);
    exec("/usr/bin/cmp",["-s",node,path.join(installer,"Contents/Helpers/node")]);
    const destination=path.join(candidate,"controllers",previous);
    fs.mkdirSync(destination,{recursive:true});
    exec("/usr/bin/tar",["-xzf",path.join(installer,"Contents/Resources/Bridge.tar.gz"),"-C",destination,
      "./AI Bridge.app","./controller.json","./ConsoleRead.mjs","./digest"]);
    const prior=JSON.parse(fs.readFileSync(path.join(destination,"controller.json"),"utf8"));
    assert.equal(prior.CFBundleShortVersionString,previous);
    assert.match(fs.readFileSync(path.join(destination,"digest"),"utf8"),/^[0-9a-f]{64}$/u);
    // tar stores identical read-only resources once. Never link executables or
    // Info.plist files: every controller is signed separately on the user's Mac.
    for (const file of ["ConsoleRead.mjs", "AI Bridge.app/Contents/Resources/AppIcon.icns",
      "AI Bridge.app/Contents/Resources/ConversationSamples.json"]) {
      const original=path.join(candidate,file), duplicate=path.join(destination,file);
      if (fs.readFileSync(original).equals(fs.readFileSync(duplicate))) {
        fs.unlinkSync(duplicate);
        fs.linkSync(original,duplicate);
      }
    }
  } finally {
    exec("/usr/bin/hdiutil",["detach",mount]);
    fs.rmdirSync(mount);
  }
}
