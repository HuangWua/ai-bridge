// Explicit first install only. An existing selection is never overwritten.
import path from "node:path";
import { lstat } from "node:fs/promises";
import { loadConfig } from "../dist/config/load.js";
import { AdminOperationCoordinator } from "../dist/runtime/admin-operation.js";
import { readLock } from "../dist/runtime/single-instance.js";
import { assertInstallSettled } from "../dist/runtime/install-fence.js";
import { verifyCliProtocol } from "../dist/codex-runtime/cli-contract.js";
import { cliDirectory, latestRelease, stageRelease } from "../dist/codex-runtime/cli-release.js";
import { selectionFile } from "../dist/codex-runtime/cli-selection.js";
import { writePrivateJson } from "../dist/codex-runtime/files.js";
import { CodexAppServerClient } from "../dist/adapters/codex/client.js";
import { createLogger } from "../dist/utils/logger.js";

if (process.argv.length !== 4 || process.argv[2] !== "--config") throw new Error("需要 --config <配置文件>");
const config = await loadConfig(path.resolve(process.argv[3]), { createStateDir: true });
await new AdminOperationCoordinator(config.stateDir).run(async () => {
  await assertInstallSettled(config.stateDir);
  const file = selectionFile(config);
  const exists = () => lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; return null; });
  if (await exists() || await readLock(config.stateDir)) throw new Error("已有 CLI 或正在运行的服务，请通过控制台更新。");
  const signal = AbortSignal.timeout(480_000);
  const current = await stageRelease(config.stateDir, await latestRelease(signal), signal, async phase => console.log(phase));
  await verifyCliProtocol(cliDirectory(config.stateDir, current), current, signal);
  await CodexAppServerClient.verifyContinuation(config, createLogger("silent"), current, current, signal);
  if (await exists() || await readLock(config.stateDir)) throw new Error("安装状态已变化，未切换。");
  await writePrivateJson(file, { current, previous: null });
  console.log("已准备 Codex CLI", current.version);
});
