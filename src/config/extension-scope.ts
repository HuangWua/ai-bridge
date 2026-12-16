// Codex can materialize first-party packages as source.type=local. Package
// location alone therefore does not make them personal Bridge extensions.
const CODEX_MARKETPLACES = new Set([
  "openai-bundled", "openai-primary-runtime", "openai-curated-remote",
]);
const CODEX_VIRTUAL_SERVERS = new Set(["codex_apps", "node_repl"]);

export function isCodexManagedPlugin(id: string, marketplaceName?: string): boolean {
  return CODEX_MARKETPLACES.has(id.slice(id.lastIndexOf("@") + 1))
    || (marketplaceName !== undefined && CODEX_MARKETPLACES.has(marketplaceName));
}

export function isCodexManagedMcp(name: string, pluginId: string | null = null): boolean {
  return pluginId === null ? CODEX_VIRTUAL_SERVERS.has(name) : isCodexManagedPlugin(pluginId);
}
