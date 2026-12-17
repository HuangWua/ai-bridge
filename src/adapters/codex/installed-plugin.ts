import { homedir } from "node:os";
import path from "node:path";
import { canonicalDigest } from "../../config/canonical.js";
import { fingerprintLocalPlugin, PluginSourceError } from "../../config/plugin-trust.js";
import type { CodexAppServerClient, InstalledPluginEntry } from "./client.js";
import { memberPluginId } from "./member-policy.js";

export function installedPluginRoot(id: string, version: string) {
  if (!memberPluginId.test(id) || !/^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$/u.test(version))
    throw new PluginSourceError("插件标识或已安装版本无效");
  const [plugin, market] = id.split("@");
  const home = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  return path.join(home, "plugins/cache", market!, plugin!, version);
}

// Only resolve the exact installed package reported by Codex. Never use an
// advertised version, walk alternative caches or fetch an upstream repository.
function materializedPlugin({ summary, marketplacePath }: InstalledPluginEntry) {
  const { source, localVersion, remotePluginId, id } = summary;
  // Codex places unversioned local skills in the literal "local" directory.
  // Only the reported source directory is trusted, and plugin/read must agree.
  if (source.type === "local") return { ...summary, localVersion: localVersion ?? summary.version ?? "local" };
  if (!localVersion) throw new PluginSourceError("Codex 未提供本机安装版本，请在 Codex 中检查插件安装");
  const upstream = source.type === "git" && source.url ? [source.url, source.path]
    : source.type === "npm" && source.package ? [source.package, source.registry]
    : source.type === "remote" ? remotePluginId : null;
  if (!upstream) throw new PluginSourceError("Codex 未提供可核对的插件来源");
  return { ...summary, packageOrigin: canonicalDigest([id, marketplacePath, source.type, upstream]),
    source: { type: "local" as const, path: installedPluginRoot(id, localVersion) } };
}

export async function fingerprintInstalledPlugin(entry: InstalledPluginEntry,
  client: Partial<Pick<CodexAppServerClient, "readInstalledPlugin">>) {
  const { summary, marketplaceName, marketplacePath } = entry;
  if (!memberPluginId.test(summary.id) || summary.id !== summary.name + "@" + marketplaceName
    || !summary.installed || !summary.enabled) throw new PluginSourceError("Codex 插件标识或安装状态不一致");
  const pin = await fingerprintLocalPlugin(materializedPlugin(entry));
  if (!pin.packageOrigin && !pin.customManifest && summary.localVersion) return pin;
  const detail = await client.readInstalledPlugin?.(entry).catch(() => null);
  if (!detail || detail.marketplaceName !== marketplaceName || detail.marketplacePath !== marketplacePath
    || !detail.summary.enabled || !detail.summary.installed || detail.summary.id !== summary.id
    || detail.summary.name !== summary.name || detail.summary.localVersion !== summary.localVersion
    || detail.summary.remotePluginId !== summary.remotePluginId
    || canonicalDigest(detail.summary.source) !== canonicalDigest(summary.source))
    throw new PluginSourceError("Codex 插件详情与安装记录不一致，请在 Codex 中检查后刷新");
  const declared = new Set(detail.mcpServers);
  return { ...pin, serverDigests: Object.fromEntries(Object.entries(pin.serverDigests).filter(([name]) => declared.has(name))) };
}
