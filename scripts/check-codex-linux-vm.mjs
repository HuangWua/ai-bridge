// Independent, supplemental check. It cannot issue macOS evidence or invoke Bridge lifecycle operations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { buildDirectory, pinnedArtifact, releaseUrl } from "./codex-public-artifacts.mjs";
import { PROTOCOL_RELEASE } from "./codex-protocol-source.mjs";
import { assertIsolatedWorkspace, isolatedEnvironment } from "../dist/codex-runtime/isolation.js";
import CODEX_PROTOCOL_LOCK from "../src/adapters/codex/protocol.lock.json" with { type: "json" };

const expected = "codex-cli " + PROTOCOL_RELEASE.version;
assert.equal(expected, CODEX_PROTOCOL_LOCK.cliVersion);
const cache = fileURLToPath(new URL("../.build/codex-linux-probe", import.meta.url));
const base = await realpath(tmpdir());
assertIsolatedWorkspace(base, [homedir(), process.env.CODEX_HOME ?? path.join(homedir(), ".codex")]);
await buildDirectory(cache);
const root = await mkdtemp(path.join(base, "bridge-linux-probe-"));
try {
  const env = isolatedEnvironment(root);
  const guest = path.join(root, "guest");
  const entries = ["dev", "proc", "sys", "work", "tmp", "home", "bin"];
  for (const dir of [env.HOME, env.TMPDIR, ...entries.map(name => path.join(guest, name))]) {
    await mkdir(dir, { recursive: true, mode: 0o755 });
  }
  const run = (program, args, options = {}) => execFileSync(program, args, {
    cwd: root, timeout: 60000, maxBuffer: 65536, env, encoding: "utf8", ...options,
  });
  // Only verified kernel bytes and two public Linux executables enter the guest.
  const kernel = path.join(cache, "vmlinuz-virt");
  await pinnedArtifact(kernel, "https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/aarch64/netboot/vmlinuz-virt",
    "ebf299aa6829b15166008db24b076ac0a8b3e778c72ed66be488742aaf05d741");
  const zboot = await readFile(kernel);
  assert.equal(zboot.toString("ascii", 4, 8), "zimg");
  assert.equal(zboot.toString("ascii", 24, 28), "gzip");
  const offset = zboot.readUInt32LE(8);
  const image = gunzipSync(zboot.subarray(offset, offset + zboot.readUInt32LE(12)), { maxOutputLength: 64 * 1024 ** 2 });
  assert.equal(image.readUInt32LE(56), 0x644d5241);
  await writeFile(path.join(root, "kernel"), image);
  for (const [tool, digest] of [
    ["codex", "191243322a421a9d6004051abae7258438566b726ac748d91a10c6aaf01bfeff"],
    ["bwrap", "e7ff6d4a2f1b8487e50945ff5db6092a553110694c5af5888e3a4ae2db4fe28b"],
  ]) {
    const member = tool + "-aarch64-unknown-linux-musl";
    const archive = path.join(cache, `${tool}-${PROTOCOL_RELEASE.version}.tar.gz`);
    await pinnedArtifact(archive, releaseUrl + member + ".tar.gz", digest);
    assert.equal(run("/usr/bin/tar", ["-tzf", archive]).trim(), member);
    const binary = path.join(guest, "bin", tool);
    const file = await open(binary, "wx", 0o755);
    try { run("/usr/bin/tar", ["-xzOf", archive, member], { stdio: ["ignore", file.fd, "pipe"] }); }
    finally { await file.close(); }
    await chmod(binary, 0o755);
  }
  await copyFile(new URL("./codex-vm/init.go", import.meta.url), path.join(root, "init.go"));
  run("go", ["build", "-trimpath", "-o", "guest/init", "init.go"], { env: {
    ...env, PATH: "/opt/homebrew/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin", GOENV: "off", GOTOOLCHAIN: "local",
    GOPROXY: "off", GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0",
  } });
  const ramdisk = await open(path.join(root, "initrd"), "wx", 0o600);
  try {
    run("/usr/bin/cpio", ["-o", "-H", "newc"], { cwd: guest, stdio: ["pipe", ramdisk.fd, "pipe"],
      input: [...entries, "bin/codex", "bin/bwrap", "init", ""].join("\n") });
  } finally { await ramdisk.close(); }
  await writeFile(path.join(root, "vm.plist"),
    '<plist version="1.0"><dict><key>com.apple.security.virtualization</key><true/></dict></plist>');
  run("/usr/bin/swiftc", [fileURLToPath(new URL("./codex-vm/Probe.swift", import.meta.url)), "-o", "vm"]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", "vm.plist", "vm"]);
  const output = run(path.join(root, "vm"), [path.join(root, "kernel"), path.join(root, "initrd")]);
  const rows = output.split(/\r?\n/).filter(row => row.startsWith("BRIDGE_"));
  const count = Number(/^BRIDGE_CATALOG_OK ([1-9]\d*)$/.exec(rows[3] ?? "")?.[1]);
  assert.ok(count > 0 && count <= 100, "Linux catalog probe did not complete");
  assert.deepEqual(rows, ["BRIDGE_INIT", "BRIDGE_VERSION " + expected, "BRIDGE_HANDSHAKE_OK",
    "BRIDGE_CATALOG_OK " + count, "BRIDGE_THREAD_OK"]);
  console.log(JSON.stringify({ gate: "LINUX_ARM64_SUPPLEMENTAL_ONLY", cliVersion: expected, catalogEntries: count,
    handshake: true, ephemeralThread: true, modelTurns: 0, externalSends: 0, macOSQualification: false }));
} finally { await rm(root, { recursive: true, force: true }); }
