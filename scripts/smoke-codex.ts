// Explicit local check. Use the existing Codex login, never start the WeCom service.
import { discoverCapabilities } from "../src/config/inventory.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAgentAdapter } from "../src/adapters/codex/agent-adapter.js";
import { CodexAppServerClient } from "../src/adapters/codex/client.js";
import { cliExecution, readCliSelection } from "../src/codex-runtime/cli-selection.js";
import { loadConfig } from "../src/config/load.js";
import { bridgeConfigSchema } from "../src/config/schema.js";
import { createLogger } from "../src/utils/logger.js";

const live = process.argv[2] === "--turn";
if (process.argv.length !== (live ? 3 : 2)) throw new Error("Usage: npm run smoke:codex [-- --turn]");
const cwd = fileURLToPath(new URL("../", import.meta.url));
// Test the selected signed installation. Use an empty example policy in the build directory.
const installed = await loadConfig(path.join(homedir(), "Library/Application Support/wecom-codex-bridge/config.json"),
  { createStateDir: false, validatePaths: false });
const { current } = await readCliSelection(installed);
const resolveCli = () => cliExecution(installed, current);
const example = JSON.parse(await readFile(new URL("../config.example.json", import.meta.url), "utf8"));
const config = bridgeConfigSchema.parse(example);
config.stateDir = path.join(cwd, ".build");
config.logging.wecomCliCapture = false;
config.wecom.enabled = false;
config.wecom.credentialsFile = null;
const logger = createLogger("silent");
config.members.sharing.skills = {};
config.members.sharing.tools = {};
const probe = new CodexAppServerClient(config, logger, { resolveCli, providerOnly: true });
const policy = await (async () => {
  try {
    await probe.start();
    return (await discoverCapabilities(config, probe, false)).policy;
  } finally { await probe.stop(); }
})();
const client = new CodexAppServerClient(config, logger, { resolveCli, memberTools: policy });
const adapter = new CodexAgentAdapter(client);
const options = { cwd: policy.cwd, mode: "analyze" as const, model: null, reasoningEffort: null, networkAccess: false,
  allowedSkills: [], selectedSkills: [], allowedMcpServers: {}, allowedPlugins: {}, ephemeral: true };

async function checkReply(conversationId: string) {
  let answerTurn: string | null = null;
  let finish!: (value: string | null) => void;
  const completed = new Promise<string | null>(resolve => { finish = resolve; });
  const timer = setTimeout(() => finish(null), 60_000);
  const unsubscribe = adapter.subscribe({
    event(event) {
      if (event.type === "protocolInvalid") return finish(null);
      if (event.conversationId !== conversationId) return;
      if (event.type === "itemCompleted" && event.item.type === "agentMessage"
        && (event.item.phase === "final_answer" || event.item.phase === null)
        && event.item.text.trim() === "BRIDGE_OK") answerTurn = event.turnId;
      if (event.type === "turnCompleted") finish(event.status === "completed" && !event.error ? event.turnId : null);
    },
    request() { finish(null); },
    exit() { finish(null); },
  });
  try {
    const { turnId } = await adapter.beginTurn({ ...options, conversationId, writableRoots: [],
      inputs: [{ kind: "text", text: "Reply only with BRIDGE_OK. Do not use tools, access files, or take any other action." }] });
    if (await completed !== turnId || answerTurn !== turnId) throw new Error("Reply not verified");
  } finally { clearTimeout(timer); unsubscribe(); }
}

let stage = "核对正式包并握手";
try {
  await adapter.start();
  console.log(`✓ Codex CLI ${current.version} 握手成功`);
  stage = "读取本机登录状态";
  if (!await client.hasLocalLogin()) throw new Error("No login");
  console.log("✓ 已识别现有登录");
  stage = "读取模型目录";
  const models = await adapter.listModels();
  if (!models.length || models.some(model => !model.id)) throw new Error("Invalid catalog");
  console.log(`✓ 可见模型 ${models.length} 个`);
  stage = "创建只读临时会话";
  const id = await adapter.createConversation(options);
  if (!id) throw new Error("Missing conversation ID");
  console.log("✓ 服务端已确认临时、只读");
  if (live) {
    stage = "验证单轮模型回复";
    await checkReply(id);
    console.log("✓ 单轮回复和完成事件匹配");
  }
  stage = "释放本次临时会话";
  await adapter.releaseConversation(id);
  console.log("✓ 已释放本次会话，未连接企微");
} catch {
  console.error(`✗ ${stage}失败，未切换运行版本`);
  process.exitCode = 1;
} finally { await adapter.stop(); }
