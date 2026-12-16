import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { productionRuntimeDigest, runtimeBundleDigest, runtimeLayout } from "./runtime-bundle.mjs";

const run = promisify(execFile);
export const controlName = "AI Bridge";
export const controlApp = controlName + ".app";
export const legacyApp = "企微 Codex Bridge 控制台.app";
export const controlBundleId = "com.openai.wecomcodexbridge.control";
export const previewName = "AI Bridge Preview";
export const previewApp = previewName + ".app";
export const previewBundleId = controlBundleId + ".preview";

const json = async file => JSON.parse(await readFile(file, "utf8"));

export async function conversationSamples(root) {
  const { stdout } = await run(process.execPath, ["--import", import.meta.resolve("tsx"), "scripts/conversation-samples.ts"], { cwd: root, timeout: 30_000 });
  return stdout;
}

export async function releaseVersion(root) {
  const manifest = await json(path.join(root, "package.json"));
  const lock = await json(path.join(root, "package-lock.json"));
  const source = await readFile(path.join(root, "src/version.ts"), "utf8");
  const version = /export const BRIDGE_VERSION = "([\d.]+)"/u.exec(source)?.[1];
  if (!version || manifest.name !== "wecom-codex-bridge" || manifest.version !== version
    || lock.name !== manifest.name || lock.packages[""].name !== manifest.name
    || lock.version !== version || lock.packages[""].version !== version) throw new Error("服务版本、包信息与锁文件不一致");
  return version;
}

export function bundledReader(source, helper) {
  const marker = "/* DIST_URL */ null";
  if (!source.includes(marker)) throw new Error("控制台只读助手缺少运行包定位标记");
  const dist = path.dirname(path.dirname(helper)) + path.sep;
  return source.replace(marker, () => JSON.stringify(pathToFileURL(dist).href));
}

// Examine metadata only. Never run a candidate or an existing app to identify it.
export async function controlInfo(application, name) {
  const contents = path.join(application, "Contents");
  const plist = path.join(contents, "Info.plist");
  for (const directory of [application, contents, path.join(contents, "MacOS")]) {
    if (!(await lstat(directory)).isDirectory()) throw new Error("控制台目录不可信");
  }
  for (const file of [plist, path.join(contents, "MacOS/BridgeControlApp")]) {
    if (!(await lstat(file)).isFile()) throw new Error("控制台文件不可信");
  }
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { timeout: 10_000 });
  const info = JSON.parse(stdout);
  const preview = name === previewApp;
  if (info.CFBundleIdentifier !== (preview ? previewBundleId : controlBundleId)
    || info.CFBundleExecutable !== "BridgeControlApp" || info.CFBundlePackageType !== "APPL"
    || info.CFBundleName + ".app" !== name || info.CFBundleDisplayName + ".app" !== name
    || (!preview && (!path.isAbsolute(info.BridgeControlHelperPath) || !path.isAbsolute(info.BridgeConfigPath)))) {
    throw new Error("无法确认控制台身份");
  }
  return info;
}

export async function verifySignature(application) {
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", application], { timeout: 30_000 });
}

export async function verifyBuild(root, application, demo = false) {
  const info = await controlInfo(application, demo ? previewApp : controlApp);
  const version = await releaseVersion(root);
  if (info.CFBundleShortVersionString !== version || info.CFBundleVersion !== version.replaceAll(".", "")) {
    throw new Error("控制台与服务版本不一致");
  }
  const resources = path.join(application, "Contents/Resources");
  if (!(await lstat(resources)).isDirectory() || !(await lstat(path.join(resources, "AppIcon.icns"))).isFile()) {
    throw new Error("控制台缺少应用图标");
  }
  const examples = path.join(resources, "ConversationSamples.json");
  if (!(await lstat(examples)).isFile() || await readFile(examples, "utf8") !== await conversationSamples(root)) {
    throw new Error("控制台对话样例与当前回复渲染结果不一致");
  }
  if (demo) {
    const entries = (await readdir(resources)).sort();
    const sample = path.join(resources, "config.example.json");
    if (Object.keys(info).some(key => key.startsWith("Bridge")) || entries.join(",") !== "AppIcon.icns,ConversationSamples.json,config.example.json"
      || !(await lstat(sample)).isFile() || !(await readFile(sample)).equals(await readFile(path.join(root, "config.example.json")))) {
      throw new Error("预览仅包含示例配置、合成对话与应用图标");
    }
  } else {
    const expected = bundledReader(await readFile(path.join(root, "control-app/ConsoleRead.mjs"), "utf8"), info.BridgeControlHelperPath);
    const serviceVersion = await readFile(path.join(root, "dist/version.js"), "utf8");
    const helper = path.join(root, "dist/control/cli.js");
    if (!(await lstat(helper)).isFile() || !(await lstat(path.join(resources, "ConsoleRead.mjs"))).isFile()
      || ![helper, runtimeLayout(info.BridgeStateDir).controlHelperPath].includes(info.BridgeControlHelperPath)
      || !serviceVersion.includes('export const BRIDGE_VERSION = "' + version + '"')
      || await readFile(path.join(resources, "ConsoleRead.mjs"), "utf8") !== expected
      || info.BridgeRuntimeDigest !== (await productionRuntimeDigest(root)).sha256) throw new Error("控制台与候选运行包不匹配");
  }
  return info;
}

export async function verifyInstalledHelper(info, configPath, config, deployment) {
  const layout = runtimeLayout(config.stateDir);
  if (info.BridgeControlHelperPath !== layout.controlHelperPath || info.BridgeConfigPath !== configPath
    || info.BridgeStateDir !== config.stateDir || info.BridgeNodePath !== process.execPath
    || !(await lstat(layout.current)).isDirectory() || !(await lstat(layout.controlHelperPath)).isFile()) {
    throw new Error("控制台必须连接本次安装的控制助手和配置");
  }
  const metadata = await json(path.join(layout.current, ".runtime-bundle.json"));
  const actual = await runtimeBundleDigest(layout.current);
  if (metadata.name !== "wecom-codex-bridge" || metadata.version !== info.CFBundleShortVersionString
    || actual.sha256 !== info.BridgeRuntimeDigest || actual.sha256 !== metadata.digest || actual.files !== metadata.files) {
    throw new Error("控制助手与控制台构建不一致");
  }
  if (deployment) {
    if (!/^deployment-\d+-\d+$/u.test(deployment)) throw new Error("部署编号无效");
    const record = await json(path.join(config.stateDir, "deployment-backups", deployment, "manifest.json"));
    if (record.deploymentId !== deployment || record.status !== "service-ready" || record.configRevision !== config.revision
      || record.components?.service?.version !== metadata.version || record.components.service.digest !== metadata.digest) {
      throw new Error("本批次服务尚未确认就绪或版本不匹配");
    }
  }
}
