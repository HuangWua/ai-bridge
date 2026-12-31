import { verifySharedAccess } from "./member-agent.js";
import { cliExecution, readCliSelection } from "../codex-runtime/cli-selection.js";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Logger } from "pino";
import { CodexAppServerClient } from "../adapters/codex/client.js";
import { loadConfig, readWeComCredentials } from "../config/load.js";
import { checkReadOnlyRoots } from "../config/shared-directories.js";
import { safeError } from "../security/redaction.js";
import { BridgeDatabase } from "../storage/database.js";
import { createLogger } from "../utils/logger.js";
import { readInputBatchDiagnostics } from "../input-batches/diagnostics.js";

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

async function commandVersion(command: string, args: string[]): Promise<string> {
  const { stdout, stderr } = await execFileAsync(command, args, { encoding: "utf8", timeout: 15_000, maxBuffer: 1_024 * 1_024 });
  return (stdout || stderr).trim();
}

async function checkCodex(logger: Logger, configPath: string): Promise<DoctorCheck> {
  let client: CodexAppServerClient | null = null;
  try {
    const config = await loadConfig(configPath, { retainedRoots: true });
    if (!config.members.enabled) {
      client = new CodexAppServerClient(config, logger, { providerOnly: true });
      await client.start();
      return { name: "Codex App Server", ok: true, detail: "握手成功，私聊已关闭", required: true };
    }
    const { tools, skills, unavailable } = await verifySharedAccess(config, logger);
    return {
      name: "Codex App Server", ok: !unavailable.length,
      detail: unavailable.length ? "以下共享能力未通过检查 " + unavailable.join("、")
        : `普通私聊可见 ${skills.length} 个共享技能、${tools.length} 个共享工具。未提交模型回合或执行业务查询。`,
      required: true,
    };
  } catch (error) {
    return { name: "Codex App Server", ok: false, detail: safeError(error), required: true };
  } finally {
    await client?.stop().catch(() => undefined);
  }
}

async function checkStateDirectory(stateDir: string): Promise<DoctorCheck> {
  let candidate = stateDir;
  let existing = true;
  for (;;) {
    try {
      const info = await lstat(candidate);
      if (existing && info.isSymbolicLink()) return { name: "状态目录", ok: false, detail: "状态目录不能是符号链接", required: true };
      if (!info.isDirectory()) return { name: "状态目录", ok: false, detail: `${candidate} 不是目录`, required: true };
      if (existing && (info.mode & 0o077) !== 0) return { name: "状态目录", ok: false, detail: "状态目录必须为 0700", required: true };
      if (existing && typeof process.getuid === "function" && info.uid !== process.getuid()) {
        return { name: "状态目录", ok: false, detail: "状态目录必须属于当前用户", required: true };
      }
      await access(candidate, constants.W_OK | constants.X_OK);
      return {
        name: "状态目录",
        ok: true,
        detail: existing ? `${stateDir} 可写` : `${stateDir} 尚未创建；父目录 ${candidate} 可写`,
        required: true,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { name: "状态目录", ok: false, detail: safeError(error), required: true };
      }
      existing = false;
      const parent = path.dirname(candidate);
      if (parent === candidate) return { name: "状态目录", ok: false, detail: "找不到可创建状态目录的父目录", required: true };
      candidate = parent;
    }
  }
}

export async function runDoctor(configPath: string, options: { offline?: boolean } = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let config;
  try {
    config = await loadConfig(configPath, { retainedRoots: true });
    const roots = config.members.sharing.readOnlyRoots;
    const { issues } = await checkReadOnlyRoots(roots);
    checks.push({ name: "配置文件", ok: true, detail: configPath, required: true });
    if (issues.length) checks.push({
      name: "共享只读目录", ok: false, required: true,
      detail: issues.map(item => "目录 " + (item.index + 1) + " " + item.reason).join("、")
        + "。已暂停相应读取。请在「共享范围 → 通用能力」刷新，重新连接原目录或移除授权。",
    });
  } catch (error) {
    return [{ name: "配置文件", ok: false, detail: safeError(error), required: true }];
  }
  const logger = createLogger("silent");
  const nodeVersion = process.versions.node;
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  checks.push({ name: "Node.js", ok: major > 22 || (major === 22 && minor >= 13), detail: `v${nodeVersion}`, required: true });
  try {
    const { current } = await readCliSelection(config);
    await cliExecution(config, current);
    checks.push({ name: "Codex CLI", ok: true, detail: "codex-cli " + current.version, required: true });
  } catch (error) {
    checks.push({ name: "Codex CLI", ok: false, detail: safeError(error), required: true });
  }
  if (!options.offline) {
  try {
    checks.push({ name: "wecom-cli", ok: true, detail: await commandVersion("wecom-cli", ["--version"]), required: false });
  } catch (error) {
    checks.push({ name: "wecom-cli", ok: false, detail: `可选工具不可用：${safeError(error)}`, required: false });
  }
  try {
    const statusText = await commandVersion("wecom-cli", ["auth", "show", "--status"]);
    checks.push({ name: "wecom-cli 授权", ok: /authorized|已授权/i.test(statusText), detail: statusText || "未返回状态", required: false });
  } catch (error) {
    checks.push({ name: "wecom-cli 授权", ok: false, detail: `可选检查失败：${safeError(error)}`, required: false });
  }
  }
  if (options.offline) {
    checks.push({name:"上线前身份检查",ok:true,detail:"未运行共享资料 App Server、授权或模型探针；这些属于独立验收范围",required:false});
  } else if (!config.wecom.enabled) {
    checks.push({ name: "企微机器人凭据", ok: true, detail: "企微已禁用", required: false });
  } else {
    try {
      await readWeComCredentials(config);
      checks.push({
        name: "企微机器人凭据",
        ok: true,
        detail: config.wecom.credentialsFile ? "独立凭据文件已通过所有者与权限检查" : "环境变量已设置",
        required: true,
      });
    } catch (error) {
      checks.push({ name: "企微机器人凭据", ok: false, detail: safeError(error), required: true });
    }
  }
  checks.push({
    name: "私聊助手",
    ok: true,
    detail: config.members?.enabled ? "已启用，使用范围由企微后台控制" : "已关闭",
    required: true,
  });
  checks.push({
    name: "消息交付配置", ok: true,
    detail: `单条流式回复，文件回执等待 ${config.wecom.fileAckTimeoutMs / 1000} 秒。`
      + (config.wecom.proactiveSend ? "允许完成后另发结果。" : "回复窗口结束后由本人领取。"),
    required: false,
  });
  checks.push({
    name: "输入合并配置",
    ok: true,
    detail: config.inputBatch.enabled
      ? `已开启：静默 ${config.inputBatch.quietWindowMs / 1_000}s，硬截止 ${config.inputBatch.hardWindowMs / 1_000}s，媒体等待 ${config.inputBatch.mediaWaitMs / 1_000}s，最多 ${config.inputBatch.maxItems} 条`
      : "已关闭；新输入保持即时提交路径",
    required: false,
  });
  checks.push({
    name: "对话输出策略",
    ok: true,
    detail: [
      "超长正文随文件交付",
      `回复流 ${config.wecom.streamMaxLifetimeMs / 1_000}s`,
      `长正文阈值 ${config.wecom.inlineMaxBytes} B`,
    ].join("，"),
    required: false,
  });
  try {
    const inputBatches = await readInputBatchDiagnostics(config, { limit: 0 });
    const counts = inputBatches.issueCounts;
    checks.push({
      name: "输入批次一致性",
      ok: inputBatches.healthy,
      detail: inputBatches.healthy
        ? `无超时或关联异常；待补充 ${inputBatches.summary.open}，待媒体 ${inputBatches.summary.waitingMedia}`
        : [
            `OPEN 超时 ${counts.OPEN_OVERDUE}`,
            `媒体等待超时 ${counts.MEDIA_OVERDUE}`,
            `SEALED 停留 ${counts.SEALED_STALE}`,
            `Task 关联缺失 ${counts.TASK_LINK_MISSING}`,
            `Task 重复关联 ${counts.TASK_LINK_DUPLICATE}`,
            `状态与 Task 不一致 ${counts.TASK_STATUS_MISMATCH}`,
            `inbound 跨批次 ${counts.INBOUND_MULTI_BATCH}`,
          ].join("，"),
      required: false,
    });
  } catch (error) {
    checks.push({ name: "输入批次一致性", ok: false, detail: safeError(error), required: false });
  }
  try {
    const info = await lstat(configPath);
    const safe = info.isFile() && !info.isSymbolicLink() && (info.mode & 0o077) === 0
      && (typeof process.getuid !== "function" || info.uid === process.getuid());
    checks.push({ name: "配置文件权限", ok: safe, detail: safe ? "当前用户所有的 0600 普通文件" : "必须是当前用户所有、不可为符号链接，且权限为 0600", required: true });
  } catch (error) {
    checks.push({ name: "配置文件权限", ok: false, detail: safeError(error), required: true });
  }
  checks.push(await checkStateDirectory(config.stateDir));
  try {
    const db = new BridgeDatabase(":memory:");
    db.initialize();
    db.close();
    checks.push({ name: "SQLite", ok: true, detail: "STRICT schema 初始化成功", required: true });
  } catch (error) {
    checks.push({ name: "SQLite", ok: false, detail: safeError(error), required: true });
  }
  if (!options.offline && checks.some((check)=>check.name==="Codex CLI"&&check.ok)) checks.push(await checkCodex(logger, configPath));
  return checks;
}
