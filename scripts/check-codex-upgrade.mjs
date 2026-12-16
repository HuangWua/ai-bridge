// Test the real selected binaries under a disposable profile. No account,
// message delivery, business RPC, model turn or write to a service directory.
import { resolve } from "node:path";
import { loadConfig } from "../dist/config/load.js";
import { createLogger } from "../dist/utils/logger.js";
import { CodexAppServerClient } from "../dist/adapters/codex/client.js";
import { verifyCliProtocol } from "../dist/codex-runtime/cli-contract.js";
import { cliDirectory } from "../dist/codex-runtime/cli-release.js";
import { readCliSelection } from "../dist/codex-runtime/cli-selection.js";

if (process.argv.length !== 4 || process.argv[2] !== "--config") throw new Error("需要 --config <配置文件>");
const config = await loadConfig(resolve(process.argv[3]), { validatePaths: false });
config.logging.wecomCliCapture = false;
const { current, previous } = await readCliSelection(config);
const signal = AbortSignal.timeout(480_000);
for (const build of previous ? [current, previous] : [current]) {
  await verifyCliProtocol(cliDirectory(config.stateDir, build), build, signal);
  console.log("已核对签名、回合协议和握手", build.version);
}
const checks = previous ? [[current, previous], [previous, current], [current, current]] : [[current, current]];
for (const [from, to] of checks) {
  await CodexAppServerClient.verifyContinuation(config, createLogger("silent"), from, to, signal);
  console.log("临时会话原线程和只读权限已核对", [from.version, to.version, from.version].join(" → "));
}
