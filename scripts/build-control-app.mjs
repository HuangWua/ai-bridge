#!/usr/bin/env node
import { execFile } from "node:child_process";
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bundledReader, conversationSamples, controlApp, controlBundleId, controlInfo, controlName,
  previewApp, previewBundleId, previewName, releaseVersion } from "./control-app-bundle.mjs";
import { productionRuntimeDigest, runtimeLayout } from "./runtime-bundle.mjs";

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirectory = path.join(projectRoot, "control-app");
const args = process.argv.slice(2);
const demo = args.includes("--demo");
if (demo && args.length !== 1) throw new Error("--demo 只能单独使用");
const iconSource = path.join(sourceDirectory, "Assets", "AppIcon.png");
const buildDirectory = path.join(projectRoot, ".build", "control-app");
const applicationName = demo ? previewApp : controlApp;
const displayName = demo ? previewName : controlName;
const outputPath = path.join(buildDirectory, applicationName);
const bundleIdentifier = demo ? previewBundleId : controlBundleId;
const applicationVersion = await releaseVersion(projectRoot);

function parseArguments(argv) {
  let configPath = path.join(os.homedir(), "Library", "Application Support", "wecom-codex-bridge", "config.json");
  let reviewedPath;
  let helperPath = path.join(projectRoot, "dist", "control", "cli.js");
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    const value = argv[++index];
    if (!value) throw new Error(`${option} 需要文件路径`);
    if (option === "--config") configPath = value;
    else if (option === "--reviewed-config" && path.isAbsolute(value) && !reviewedPath) reviewedPath = value;
    else if (option === "--helper") helperPath = value;
    else throw new Error(`未知参数：${option}`);
  }
  return { configPath: path.resolve(configPath), reviewedPath, helperPath: path.resolve(helperPath) };
}

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function infoPlist(runtime) {
  const settings = runtime ? `
  <key>BridgeNodePath</key><string>${xml(process.execPath)}</string>
  <key>BridgeControlHelperPath</key><string>${xml(runtime.helperPath)}</string>
  <key>BridgeRuntimeDigest</key><string>${runtime.digest}</string>
  <key>BridgeConfigPath</key><string>${xml(runtime.configPath)}</string>
  <key>BridgeStateDir</key><string>${xml(runtime.stateDir)}</string>
  <key>BridgeDiagnosticMaxFileMiB</key><integer>${runtime.maxFileMiB}</integer>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>${displayName}</string>
  <key>CFBundleExecutable</key><string>BridgeControlApp</string>
  <key>CFBundleIdentifier</key><string>${bundleIdentifier}</string>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${displayName}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(applicationVersion)}</string>
  <key>CFBundleVersion</key><string>${xml(applicationVersion.replaceAll(".", ""))}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>${settings}
</dict>
</plist>
`;
}

async function runtimeSettings() {
  const { configPath, reviewedPath, helperPath } = parseArguments(args);
  const candidateHelper = path.join(projectRoot, "dist/control/cli.js");
  await access(candidateHelper);
  let stateDir = path.dirname(configPath);
  let maxFileMiB = 8;
  try {
    const config = reviewedPath ? await (await import("../dist/config/load.js")).loadConfig(reviewedPath, { validatePaths: false })
      : JSON.parse(await readFile(configPath, "utf8"));
    if (typeof config.stateDir === "string" && config.stateDir.length > 0) {
      const expanded = config.stateDir === "~" ? os.homedir() : config.stateDir.startsWith("~/") ? path.join(os.homedir(), config.stateDir.slice(2)) : config.stateDir;
      stateDir = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(path.dirname(configPath), expanded);
    }
    if (Number.isInteger(config.logging?.maxFileMiB) && config.logging.maxFileMiB >= 1 && config.logging.maxFileMiB <= 128) {
      maxFileMiB = config.logging.maxFileMiB;
    }
  } catch (error) {
    if (reviewedPath || error?.code !== "ENOENT") throw error;
  }
  if (helperPath !== candidateHelper && helperPath !== runtimeLayout(stateDir).controlHelperPath) {
    throw new Error("控制助手应为当前开发构建或安装目录中的固定入口");
  }
  return { configPath, helperPath, stateDir, maxFileMiB, digest: (await productionRuntimeDigest(projectRoot)).sha256 };
}

if (process.platform !== "darwin") throw new Error("原生控制台仅支持 macOS");
const runtime = demo ? null : await runtimeSettings();
await access(iconSource);
const sourceFiles = (await readdir(sourceDirectory))
  .filter((name) => name.endsWith(".swift"))
  .sort()
  .map((name) => path.join(sourceDirectory, name));
if (sourceFiles.length === 0) throw new Error("没有找到控制台 Swift 源文件");

await mkdir(buildDirectory, { recursive: true, mode: 0o700 });
const stagingRoot = await mkdtemp(path.join(buildDirectory, ".staging-"));
const stagingApp = path.join(stagingRoot, applicationName);
const contents = path.join(stagingApp, "Contents");
const macOSDirectory = path.join(contents, "MacOS");
const resourcesDirectory = path.join(contents, "Resources");
const executablePath = path.join(macOSDirectory, "BridgeControlApp");
let keepStaging = false;
try {
  await mkdir(macOSDirectory, { recursive: true, mode: 0o755 });
  await mkdir(resourcesDirectory, { recursive: true, mode: 0o755 });
  await writeFile(path.join(resourcesDirectory, "ConversationSamples.json"), await conversationSamples(projectRoot));
  if (runtime) {
    // Resolve the same installed modules as the configured helper, even after a Bridge upgrade.
    const reader = await readFile(path.join(sourceDirectory, "ConsoleRead.mjs"), "utf8");
    await writeFile(path.join(resourcesDirectory, "ConsoleRead.mjs"), bundledReader(reader, runtime.helperPath));
  } else {
    await copyFile(path.join(projectRoot, "config.example.json"), path.join(resourcesDirectory, "config.example.json"));
  }
  const iconsetDirectory = path.join(stagingRoot, "AppIcon.iconset");
  await mkdir(iconsetDirectory, { mode: 0o700 });
  for (const [name, pixels] of [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ]) {
    await execFileAsync("/usr/bin/sips", [
      "-z", String(pixels), String(pixels), iconSource,
      "--out", path.join(iconsetDirectory, name),
    ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  }
  await execFileAsync("/usr/bin/iconutil", [
    "-c", "icns", iconsetDirectory,
    "-o", path.join(resourcesDirectory, "AppIcon.icns"),
  ], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  // Optimized SwiftUI builds can take several minutes on a busy Mac.
  await execFileAsync("/usr/bin/xcrun", [
    "swiftc",
    "-parse-as-library",
    ...(demo ? ["-D", "BRIDGE_PREVIEW", "-Onone"] : ["-O"]),
    "-framework", "SwiftUI",
    "-framework", "AppKit",
    ...sourceFiles,
    "-o", executablePath,
  ], { timeout: 600_000, maxBuffer: 4 * 1024 * 1024 });
  await chmod(executablePath, 0o755);
  await writeFile(path.join(contents, "Info.plist"), infoPlist(runtime), { mode: 0o600, flag: "wx" });
  await execFileAsync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", stagingApp], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  const previous = await lstat(outputPath).catch(error => {
    if (error?.code !== "ENOENT") throw error;
    return null;
  });
  const backup = path.join(stagingRoot, "previous");
  if (previous) {
    await controlInfo(outputPath, applicationName);
    await rename(outputPath, backup);
  }
  try { await rename(stagingApp, outputPath); }
  catch (error) {
    if (previous) {
      keepStaging = true;
      await rename(backup, outputPath);
      keepStaging = false;
    }
    throw error;
  }
} finally {
  if (!keepStaging) await rm(stagingRoot, { recursive: true, force: true });
}

process.stdout.write(`${outputPath}\n`);
