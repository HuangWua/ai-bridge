import { sharingSummary } from "../domain/assistant.js";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config/load.js";
import { cliPlanDigest, readCliSelection } from "../codex-runtime/cli-selection.js";
import { BridgeDatabase } from "../storage/database.js";
import { readLock } from "./single-instance.js";
import { processIdentity } from "./admin-operation.js";
import {
  emptyInputBatchStatusSummary,
  inspectInputBatches,
  type InputBatchStatusSummary,
} from "../input-batches/diagnostics.js";
import type { BridgeConfig } from "../config/schema.js";

export interface RuntimeTaskSummary {
  totalTasks: number;
  queuedTasks: number;
  activeTasks: number;
  pendingOutbox: number;
  waitingInput: number;
}

export interface RuntimeInputBatchSummary extends InputBatchStatusSummary {
  enabled: boolean;
  quietWindowMs: number;
  hardWindowMs: number;
  mediaWaitMs: number;
  maxItems: number;
}

export interface RuntimeMessageOutputSummary {
  fileAckTimeoutMs: number;
  activeFileAckTimeoutMs: number | null;
  activeFileAckAdapter: string | null;
  followUpTtlMs: number;
  streamMaxLifetimeMs: number;
  inlineMaxBytes: number;
  activeStreamMaxLifetimeMs: number | null;
  activeInlineMaxBytes: number | null;
}

export interface BridgeStatusSnapshot {
  members?: ReturnType<BridgeDatabase["memberSummary"]> & { enabled: boolean; maxConcurrentUsers?: number };
  ownership?: "verified" | "absent" | "unverified";
  running: boolean;
  ready: boolean;
  pid: number | null;
  startedAt: string | null;
  readyAt: string | null;
  runtimeVersion: string | null;
  codexRuntime?: { actualCliVersion: string | null; previousVersion?: string; rollbackDigest?: string };
  configRevision: number;
  sharing: ReturnType<typeof sharingSummary>;
  defaultModel: string | null;
  defaultReasoningEffort: string | null;
  wecomEnabled: boolean;
  proactiveSend: boolean;
  tasks: RuntimeTaskSummary;
  inputBatches: RuntimeInputBatchSummary;
  messageOutput: RuntimeMessageOutputSummary;
}

const emptyTaskSummary: RuntimeTaskSummary = {
  totalTasks: 0,
  queuedTasks: 0,
  activeTasks: 0,
  pendingOutbox: 0,
  waitingInput: 0,
};

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readRuntimeState(config: BridgeConfig, now: Date): Promise<{
  tasks: RuntimeTaskSummary;
  members: ReturnType<BridgeDatabase["memberSummary"]>;
  inputBatches: InputBatchStatusSummary;
}> {
  const databasePath = path.join(config.stateDir, "bridge.sqlite");
  try {
    await access(databasePath, constants.R_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        tasks: { ...emptyTaskSummary },
        members: { users: 0, total: 0, active: 0, queued: 0 },
        inputBatches: emptyInputBatchStatusSummary(),
      };
    }
    throw error;
  }

  const database = new BridgeDatabase(databasePath, { readOnly: true });
  try {
    return {
      tasks: {
        ...database.runtimeSummary(),
        waitingInput: Number(database.db.prepare(`SELECT count(*) n FROM tasks t JOIN sessions s ON s.id=t.session_id
          WHERE s.installation_id=? AND s.session_alias GLOB 'member-*' AND t.status='WAITING_INPUT'`).get(config.installationId)?.n ?? 0),
      },
      members: database.memberSummary(config.installationId),
      inputBatches: inspectInputBatches(database, config.installationId, { now, limit: 0 }).summary,
    };
  } finally {
    database.close();
  }
}

export async function readBridgeStatus(configPath: string): Promise<BridgeStatusSnapshot> {
  const config = await loadConfig(configPath, { validatePaths: false });
  const now = new Date();
  const runtimeState = await readRuntimeState(config, now);
  const lock = await readLock(config.stateDir);
  const alive = lock !== null && isProcessAlive(lock.pid);
  const identity = alive ? await processIdentity(lock!.pid).catch(() => null) : null;
  const running = Boolean(lock && identity && lock.processIdentity === identity && path.resolve(lock.configPath) === path.resolve(configPath));
  const selected = running && lock?.readyAt ? await readCliSelection(config).catch(() => null) : null;
  return {
    ownership: running ? "verified" : alive ? "unverified" : "absent",
    running,
    ready: running && Boolean(lock?.readyAt),
    pid: running ? lock!.pid : null,
    startedAt: running ? lock!.startedAt : null,
    readyAt: running ? lock!.readyAt ?? null : null,
    runtimeVersion: running ? lock!.version : null,
    codexRuntime: { actualCliVersion: selected?.current.version ?? null,
      ...(selected?.previous && lock?.configDigest ? { previousVersion: selected.previous.version,
        rollbackDigest: cliPlanDigest("CLI_ROLLBACK", lock.configDigest, lock.token, selected, selected.previous) } : {}) },
    configRevision: config.revision,
    sharing: sharingSummary(config),
    defaultModel: config.members?.model ?? null,
    defaultReasoningEffort: config.members?.reasoningEffort ?? null,
    wecomEnabled: config.wecom.enabled,
    proactiveSend: config.wecom.proactiveSend,
    tasks: runtimeState.tasks,
    members: { enabled: config.members.enabled, ...runtimeState.members,
      ...(running && lock?.readyAt && lock.maxConcurrentUsers ? { maxConcurrentUsers: lock.maxConcurrentUsers } : {}) },
    inputBatches: {
      enabled: config.inputBatch.enabled,
      quietWindowMs: config.inputBatch.quietWindowMs,
      hardWindowMs: config.inputBatch.hardWindowMs,
      mediaWaitMs: config.inputBatch.mediaWaitMs,
      maxItems: config.inputBatch.maxItems,
      ...runtimeState.inputBatches,
    },
    messageOutput: {
      fileAckTimeoutMs: config.wecom.fileAckTimeoutMs,
      activeFileAckTimeoutMs: running && lock?.readyAt ? lock.fileAckTimeoutMs ?? null : null,
      activeFileAckAdapter: running && lock?.readyAt ? lock.fileAckAdapter ?? null : null,
      followUpTtlMs: config.limits.followUpTtlMs,
      streamMaxLifetimeMs: config.wecom.streamMaxLifetimeMs,
      inlineMaxBytes: config.wecom.inlineMaxBytes,
      activeStreamMaxLifetimeMs: running && lock?.readyAt ? lock.streamMaxLifetimeMs ?? null : null,
      activeInlineMaxBytes: running && lock?.readyAt ? lock.inlineMaxBytes ?? null : null,
    },
  };
}

export function formatBridgeStatus(status: BridgeStatusSnapshot): string {
  return [
    `状态：${status.running ? "运行中" : "未运行"}`,
    `就绪：${status.ready ? "是" : "否"}`,
    ...(status.pid !== null ? [`PID：${status.pid}`, `启动时间：${status.startedAt ?? "未知"}`] : []),
    `配置修订：${status.configRevision}`,
    ...(status.codexRuntime ? [`实际 CLI：${status.codexRuntime.actualCliVersion ?? "未运行或无法核对"}`] : []),
    `已选择共享 ${status.sharing.skills} 个技能、${status.sharing.tools} 个工具、${status.sharing.readOnlyRoots} 个只读目录`,
    `默认模型：${status.defaultModel ?? "继承 Codex"}`,
    `默认推理强度：${status.defaultReasoningEffort ?? "继承模型默认"}`,
    `独立消息发送：${status.proactiveSend ? "开启" : "关闭"}`,
    `回复流：${status.messageOutput.streamMaxLifetimeMs / 1_000}s · 长正文阈值 ${status.messageOutput.inlineMaxBytes} B`,
    ...(status.members?.enabled ? [`私聊助手：${status.members.users} 人，累计 ${status.members.total} 项，运行 ${status.members.active}${status.members.maxConcurrentUsers ? "/" + status.members.maxConcurrentUsers : ""} 人，排队 ${status.members.queued} 项`] : ["私聊助手：关闭，暂停接收所有人的消息"]),
    `对话总数：${status.tasks.totalTasks}`,
    `排队：${status.tasks.queuedTasks}`,
    `活动：${status.tasks.activeTasks}`,
    `待重试交付：${status.tasks.pendingOutbox}`,
    `等待补充　${status.tasks.waitingInput} 项`,
    `文件回执等待　设置 ${status.messageOutput.fileAckTimeoutMs / 1000} 秒，生效 ${status.messageOutput.activeFileAckTimeoutMs === null ? "待确认" : status.messageOutput.activeFileAckTimeoutMs / 1000 + " 秒"}`,
    `输入合并：${status.inputBatches.enabled ? `开启（静默 ${status.inputBatches.quietWindowMs / 1_000}s / 最长 ${status.inputBatches.hardWindowMs / 1_000}s）` : "关闭"}`,
    `待补充：${status.inputBatches.open}`,
    `待媒体：${status.inputBatches.waitingMedia}`,
    `24 小时失败/中断：${status.inputBatches.failedLast24Hours}/${status.inputBatches.interruptedLast24Hours}`,
    `输入批次健康异常：${status.inputBatches.healthIssues}`,
  ].join("\n");
}
