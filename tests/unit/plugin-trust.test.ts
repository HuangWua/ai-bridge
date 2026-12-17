import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginSummary } from "../../src/generated/codex/v2/PluginSummary.js";
import { assertTrustedPlugin, fingerprintLocalPlugin } from "../../src/config/plugin-trust.js";

function pluginSummary(root: string): PluginSummary {
  return {
    id: "sample@local-test",
    name: "sample",
    version: "1.0.0",
    localVersion: "1.0.0+local.1",
    source: { type: "local", path: root },
    enabled: true,
  } as PluginSummary;
}

test("local plugin trust pins package content and the resolved MCP runtime", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-plugin-trust-"));
  const pluginRoot = path.join(directory, "plugin");
  const launcher = path.join(directory, "launcher.sh");
  await mkdir(path.join(pluginRoot, ".codex-plugin"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(pluginRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "sample", version: "1.0.0" }), { mode: 0o600 });
  await writeFile(path.join(pluginRoot, "SKILL.md"), "trusted instructions\n", { mode: 0o600 });
  await writeFile(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await writeFile(path.join(pluginRoot, ".mcp.json"), JSON.stringify({
    mcpServers: {
      sample: {
        command: launcher,
        args: ["--stdio"],
        enabled: false,
        enabled_tools: ["ignored-by-bridge"],
      },
    },
  }), { mode: 0o600 });

  try {
    const first = await fingerprintLocalPlugin(pluginSummary(pluginRoot));
    assert.deepEqual(first.mcpServers.sample, { command: launcher, args: ["--stdio"], enabled: false,
      enabled_tools: ["ignored-by-bridge"] });
    assertTrustedPlugin({
      enabled: true,
      sourceType: first.sourceType,
      version: first.version,
      sourcePathDigest: first.sourcePathDigest,
      packageDigest: first.packageDigest,
      runtimeDigest: first.runtimeDigest,
    }, first);

    await writeFile(launcher, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const runtimeChanged = await fingerprintLocalPlugin(pluginSummary(pluginRoot));
    assert.equal(runtimeChanged.packageDigest, first.packageDigest);
    assert.notEqual(runtimeChanged.runtimeDigest, first.runtimeDigest);
    assert.throws(() => assertTrustedPlugin({
      enabled: true,
      sourceType: first.sourceType,
      version: first.version,
      sourcePathDigest: first.sourcePathDigest,
      packageDigest: first.packageDigest,
      runtimeDigest: first.runtimeDigest,
    }, runtimeChanged), /runtimeDigest/);

    await writeFile(path.join(pluginRoot, "SKILL.md"), "changed instructions\n", { mode: 0o600 });
    const packageChanged = await fingerprintLocalPlugin(pluginSummary(pluginRoot));
    assert.notEqual(packageChanged.packageDigest, first.packageDigest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local plugin trust rejects writable packages and package symlinks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-plugin-boundary-"));
  const pluginRoot = path.join(directory, "plugin");
  await mkdir(pluginRoot, { mode: 0o700 });
  const manifest = path.join(pluginRoot, ".mcp.json");
  await writeFile(manifest, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  try {
    await chmod(manifest, 0o666);
    await assert.rejects(fingerprintLocalPlugin(pluginSummary(pluginRoot)), /允许其他用户写入/);
    await chmod(manifest, 0o600);
    await symlink(path.join(directory, "outside"), path.join(pluginRoot, "linked-skill"));
    await assert.rejects(fingerprintLocalPlugin(pluginSummary(pluginRoot)), /符号链接/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("插件启动脚本按相对路径和工作目录逐来源复核，文档更新无须重新授权", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-plugin-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: {
    first: { command: "node", args: ["./bin/first.mjs"] },
    second: { command: "node", args: ["second file.mjs"], cwd: "./bin" },
    direct: { command: "./run", cwd: "./bin" },
  } }));
  const update = async (file: string, content: string) => {
    await writeFile(path.join(root, file), content, { mode: 0o600 });
    return (await fingerprintLocalPlugin(pluginSummary(root))).serverDigests;
  };
  await update("bin/run", "initial");
  await update("bin/first.mjs", "initial");
  const initial = await update("bin/second file.mjs", "initial");
  assert.deepEqual(await update("README.md", "updated"), initial);
  const first = await update("bin/first.mjs", "changed");
  assert.notEqual(first.first, initial.first);
  assert.equal(first.second, initial.second);
  const second = await update("bin/second file.mjs", "changed");
  assert.notEqual(second.second, first.second);
  assert.equal(second.first, first.first);
  const direct = await update("bin/run", "changed");
  assert.notEqual(direct.direct, initial.direct);
  assert.equal(direct.second, second.second);
});
