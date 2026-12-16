import { lstat } from "node:fs/promises";
import path from "node:path";
import { CodexRuntimeManager } from "./manager.js";
import { loadConfig } from "../config/load.js";
import { requireRuntimeId } from "./files.js";

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--config" || args[2] !== "--operation" || !args[1] || !args[3]) throw new Error("WORKER_ARGUMENTS_INVALID");
const configPath = path.resolve(args[1]); const operationId = requireRuntimeId(args[3]);
const config = await loadConfig(configPath, { validatePaths: false });
// Parent writes QUEUED while holding the same lock. Wait for that short hand-off, never bypass the lock.
for (let attempt = 0; attempt < 100; attempt++) {
  const lock = await lstat(path.join(config.stateDir, ".runtime/admin-operation.lock")).catch(() => null);
  if (!lock) break;
  if (attempt === 99) throw new Error("WORKER_LOCK_HANDOFF_TIMEOUT");
  await new Promise((resolve) => setTimeout(resolve, 100));
}
await new CodexRuntimeManager(configPath).execute(operationId);
