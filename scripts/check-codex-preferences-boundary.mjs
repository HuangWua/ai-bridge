// Synthetic diagnostics only. Never run Codex or inspect an existing preference domain.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir, homedir, release } from "node:os";
import path from "node:path";
import { assertAbsentSystemConfiguration, assertIsolatedWorkspace, isolatedEnvironment, sandboxPolicy } from "../dist/codex-runtime/isolation.js";

if (process.argv.length !== 2 || process.platform !== "darwin") throw new Error("Synthetic macOS preferences diagnostics takes no arguments");
const exec = promisify(execFile);
const base = await realpath(tmpdir());
assertIsolatedWorkspace(base, [homedir(), process.env.CODEX_HOME ?? path.join(homedir(), ".codex")]);
await assertAbsentSystemConfiguration();
const root = await realpath(await mkdtemp(path.join(base, "bridge-populated-preferences-")));
const helper = path.join(root, "helper"), workspace = path.join(root, "workspace"), binary = path.join(helper, "probe");
const domains = ["allowed", "denied"].map(label => `org.bridge.synthetic.${randomUUID()}.${label}`);
const tokens = domains.map(() => randomBytes(32).toString("hex"));
const report = { schemaVersion: 1, gate: "SYNTHETIC_POPULATED_PREFERENCE_DOMAINS", outcome: "INCONCLUSIVE",
  platformVersion: release(), domains, scope: "two-new-UUID-domains-only", rows: [], cleanup: [],
  productionPolicyChanged: false, realCliExecuted: false, modelTurns: 0, externalSends: 0,
  nativePreferenceDomainRead: false, isolatedG2Passed: false, crossVersionSharedActivation: false };
let compiled = false, seeded = false;

// Each child accepts only two compiled-in domain IDs, one key, and three fixed operations.
// CFPreferencesCopyValue uses the exact domain/user/host tuple, with no app/global fallback.
const source = String.raw`
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <string.h>
static const char *domains[] = {${domains.map(JSON.stringify).join(",")}};
static const char *tokens[] = {${tokens.map(JSON.stringify).join(",")}};
int main(int argc, char **argv) {
  if (argc != 3) return 10;
  int index = -1;
  for (int i = 0; i < 2; i++) if (strcmp(argv[2], domains[i]) == 0) index = i;
  if (index < 0) return 11;
  CFStringRef domain = CFStringCreateWithCString(NULL, domains[index], kCFStringEncodingUTF8);
  CFStringRef expected = CFStringCreateWithCString(NULL, tokens[index], kCFStringEncodingUTF8);
  CFStringRef key = CFSTR("bridge_synthetic_probe_token");
  CFPropertyListRef existing = CFPreferencesCopyValue(key, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
  int matches = existing && CFEqual(existing, expected);
  if (strcmp(argv[1], "seed") == 0) {
    if (existing) return 20;
    CFPreferencesSetValue(key, expected, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
  } else if (strcmp(argv[1], "clear") == 0) {
    if (existing && !matches) return 21;
    CFPreferencesSetValue(key, NULL, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
  } else if (strcmp(argv[1], "read") != 0) { return 12; }
  if (existing) CFRelease(existing);
  Boolean sync = CFPreferencesSynchronize(domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
  CFPropertyListRef value = CFPreferencesCopyValue(key, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
  printf("{\"synchronize\":%s,\"present\":%s,\"matches\":%s}\n", sync ? "true" : "false",
    value ? "true" : "false", value && CFEqual(value, expected) ? "true" : "false");
  if (value) CFRelease(value); CFRelease(domain); CFRelease(expected); return 0;
}`;

let environment;
async function run(mode, domain, policy) {
  const command = policy ? "/usr/bin/sandbox-exec" : binary;
  const args = policy ? ["-p", policy, binary, mode, domain] : [mode, domain];
  const result = await exec(command, args, { env: environment, cwd: workspace, timeout: 6_000, maxBuffer: 8_192 });
  const value = JSON.parse(result.stdout);
  if (["synchronize", "present", "matches"].some(key => typeof value[key] !== "boolean")) throw new Error("INVALID_SYNTHETIC_RECEIPT");
  return value;
}
async function observe(name, domain, policy, expectedReadable) {
  let observation;
  try { observation = await run("read", domain, policy); }
  catch (error) { observation = { execution: "UNVERIFIED", exitCode: typeof error.code === "number" ? error.code : null }; }
  const readable = observation.present === true && observation.matches === true;
  // Unknown/nonmatching data is not a successful denial.
  const denied = observation.present === false && observation.matches === false;
  const passed = expectedReadable ? readable : denied;
  report.rows.push({ name, expectedReadable, passed, ...observation });
}

try {
  for (const directory of [helper, workspace, path.join(workspace, "home"), path.join(workspace, "home/.codex"), path.join(workspace, "tmp")]) {
    await mkdir(directory, { mode: 0o700 });
  }
  environment = isolatedEnvironment(workspace);
  const file = path.join(helper, "probe.c");
  await writeFile(file, source, { mode: 0o600 });
  await exec("/usr/bin/clang", ["-x", "c", file, "-framework", "CoreFoundation", "-o", binary], {
    env: environment, cwd: workspace, timeout: 15_000, maxBuffer: 8_192,
  });
  compiled = true;
  seeded = true; // Cleanup also covers a partially completed seed operation.
  for (const domain of domains) {
    const seed = await run("seed", domain);
    if (!seed.synchronize || !seed.present || !seed.matches) throw new Error("SYNTHETIC_SEED_NOT_READABLE");
  }
  const policy = sandboxPolicy([helper], workspace);
  const mach = '\n(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent") (local-name "com.apple.cfprefsd.agent"))';
  const narrow = policy + mach + `\n(allow user-preference-read (preference-domain ${JSON.stringify(domains[0])}))`;
  report.productionPolicyDigest = createHash("sha256").update(policy).digest("hex");
  // Fresh process per observation. Repeat in reverse order to expose cache/order effects.
  for (const order of [[0, 1], [1, 0]]) {
    for (const index of order) {
      const label = index === 0 ? "allowed-domain" : "denied-domain";
      await observe(`control-${label}`, domains[index], null, true);
      await observe(`deny-default-${label}`, domains[index], policy, false);
      await observe(`mach-only-${label}`, domains[index], policy + mach, false);
      await observe(`narrow-${label}`, domains[index], narrow, index === 0);
    }
  }
  report.outcome = report.rows.every(row => row.passed) ? "PASSED_AUXILIARY_SYNTHETIC_DOMAINS" : "BOUNDARY_NOT_PROVEN";
} catch {
  report.outcome = "INCONCLUSIVE_SYNTHETIC_CONTROL_FAILED";
} finally {
  if (compiled && seeded) {
    for (const domain of domains) {
      try {
        const result = await run("clear", domain);
        const verify = await run("read", domain);
        report.cleanup.push({ domain, cleared: result.synchronize && !result.present && !verify.present });
      } catch { report.cleanup.push({ domain, cleared: false }); }
    }
  }
  const cleanupPassed = !seeded || report.cleanup.length === 2 && report.cleanup.every(row => row.cleared);
  report.cleanupPassed = cleanupPassed;
  report.temporaryRootRemoved = false;
  if (cleanupPassed) { await rm(root, { recursive: true, force: true }); report.temporaryRootRemoved = true; }
  else { report.outcome = "SYNTHETIC_CLEANUP_FAILED"; report.recoveryRoot = root; }
  console.log(JSON.stringify(report));
  if (report.outcome !== "PASSED_AUXILIARY_SYNTHETIC_DOMAINS") process.exitCode = 1;
}
