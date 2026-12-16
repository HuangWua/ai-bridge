import { cp, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { controlApp, controlInfo, legacyApp } from "./control-app-bundle.mjs";
import { DEPLOYMENT_STORAGE_POLICY, pruneTimestampedBackups } from "./deployment-storage.mjs";

async function stat(file) {
  try { return await lstat(file); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function location(home, name) {
  if (![controlApp, legacyApp].includes(name)) throw new Error("控制台名称无效");
  return { name, app: path.join(home, "Applications", name), link: path.join(home, "Desktop", name) };
}

// An unrelated file, symlink or app with the same name must never become our backup.
export async function existingControlApp(home) {
  const directory = await stat(path.join(home, "Applications"));
  if (directory && !directory.isDirectory()) throw new Error("应用目录不可信");
  let previous = null;
  for (const name of [controlApp, legacyApp]) {
    const entry = location(home, name);
    if (!await stat(entry.app)) continue;
    let info;
    try { info = await controlInfo(entry.app, name); }
    catch (cause) { throw new Error("发现同名项目，无法确认是本控制台，已保留原文件", { cause }); }
    if (previous) throw new Error("同时发现新旧控制台，未自动替换任何应用");
    previous = { ...entry, info };
  }
  return previous;
}

async function ownedLink({ app, link }) {
  return (await stat(link))?.isSymbolicLink() && path.resolve(path.dirname(link), await readlink(link)) === app;
}

async function moveAside(app, kind) {
  const target = app + "." + kind + "-" + Date.now();
  if (await stat(target)) throw new Error("控制台备份名称冲突，未覆盖原有备份");
  await rename(app, target);
  return target;
}

// The registration and signature operations are supplied by the macOS installer.
// Tests exercise the same file transaction without registering anything with LaunchServices.
export async function replaceControlApp({ home, source, name = controlApp, verify, register, requireMissing = false, checkPrevious }) {
  const destination = location(home, name);
  const directory = path.dirname(destination.app);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await stat(directory))?.isDirectory()) throw new Error("应用目录不可信");
  const staging = await mkdtemp(path.join(directory, ".wecom-codex-control-"));
  const staged = path.join(staging, name);
  let previous, backup = null, installed = null, createdLink = false;
  try {
    if (!(await lstat(source)).isDirectory()) throw new Error("控制台构建目录不可信");
    await cp(source, staged, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    await controlInfo(staged, name);
    await verify(staged);
    previous = await existingControlApp(home);
    if (previous && requireMissing) throw new Error("已有控制台，未覆盖原应用");
    if (checkPrevious) await checkPrevious(previous);
    if (previous) backup = await moveAside(previous.app, "backup");
    if (await stat(destination.app)) throw new Error("应用目录已变化，未覆盖同名项目");
    const identity = await lstat(staged);
    await rename(staged, destination.app);
    installed = identity;
    // A denied Desktop shortcut must not remove a verified, newly installed
    // app. The DMG opens its absolute URL via NSWorkspace on user request.
    let desktop, shortcutResult = "桌面目录不可用，未创建快捷入口";
    try {
      desktop = await stat(path.dirname(destination.link));
      if (desktop?.isDirectory()) {
        if (!await stat(destination.link)) {
          await symlink(destination.app, destination.link);
          createdLink = true;
        }
        shortcutResult = await ownedLink(destination) ? "桌面入口：" + destination.link : "保留桌面已有同名项目，未创建新入口";
      }
    } catch (error) {
      if (!["EPERM", "EACCES", "EROFS", "EEXIST"].includes(error.code)) throw error;
    }
    const result = { ...destination, backup, shortcutResult, previousDigest: previous?.info.BridgeRuntimeDigest, previousVersion: previous?.info.CFBundleShortVersionString ?? null };
    if (register) await register(destination.app, result);
    if (previous && previous.name !== name && desktop?.isDirectory() && await ownedLink(previous)) await unlink(previous.link);
    return result;
  } catch (error) {
    if (installed) {
      const current = await stat(destination.app);
      if (current?.ino !== installed.ino || current.dev !== installed.dev) {
        throw new Error("安装期间应用目录发生变化，已保留现场，请核对备份", { cause: error });
      }
    }
    if (createdLink && await ownedLink(destination)) await unlink(destination.link);
    if (installed) await rename(destination.app, staged);
    if (backup) {
      if (await stat(previous.app)) throw new Error("控制台恢复路径被占用，原备份保留在 " + backup, { cause: error });
      await rename(backup, previous.app);
    }
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function disableControlApp(home) {
  const current = await existingControlApp(home);
  if (!current) return null;
  const disabled = await moveAside(current.app, "disabled");
  try {
    if ((await stat(path.dirname(current.link)))?.isDirectory() && await ownedLink(current)) await unlink(current.link);
  } catch (error) {
    if (!await stat(current.app)) await rename(disabled, current.app);
    throw error;
  }
  return disabled;
}

export async function pruneControlBackups(home, preserve) {
  const directory = path.join(home, "Applications");
  const pattern = /^(?:AI Bridge|企微 Codex Bridge 控制台)\.app\.backup-(\d+)$/u;
  for (const name of await readdir(directory)) {
    if (pattern.test(name)) await controlInfo(path.join(directory, name), name.startsWith(legacyApp) ? legacyApp : controlApp);
  }
  return pruneTimestampedBackups({ directory, pattern, kind: "directory", keep: DEPLOYMENT_STORAGE_POLICY.backups, preserve });
}
