import { sharingSummary } from "../domain/assistant.js";
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { strToU8, zipSync } from "fflate";
import type { BridgeConfig } from "../config/schema.js";
import { assertLexicalPathInside } from "../security/paths.js";
import { redactObject, redactText } from "../security/redaction.js";
import { BRIDGE_VERSION } from "../version.js";
import {
  DIAGNOSTIC_SCHEMA,
  type DiagnosticAnalysis,
  type DiagnosticBundleResult,
  type DiagnosticEvent,
  type DiagnosticFinding,
  type DiagnosticHealth,
  type DiagnosticLevel,
  type DiagnosticSource,
  type DiagnosticSourceHealth,
} from "./types.js";

const MAX_ANALYSIS_BYTES = 32 * 1024 * 1024;
const MAX_FILE_TAIL_BYTES = 4 * 1024 * 1024;
const MAX_TIMELINE_EVENTS = 2_000;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_SCREENSHOT_AGE_MS = 5 * 60_000;
const ENHANCED_MINUTES = new Set([10, 30]);
const DIAGNOSTIC_OUTCOMES = new Set(["started", "succeeded", "failed", "cancelled", "timed_out", "discarded"]);
const RESULT_REASON_CODES = new Set([
  "DOCUMENT_ALREADY_PLANNED", "LEGACY_BYTE_LIMIT", "LEGACY_LINE_LIMIT", "LEGACY_STRUCTURED_CONTENT",
  "INLINE_BYTE_LIMIT", "INLINE_LINE_LIMIT", "FRAME_BUDGET", "UNCLOSED_CODE_FENCE", "CODE_BLOCK_DISABLED",
  "CODE_BLOCK_BYTE_LIMIT", "CODE_BLOCK_LINE_LIMIT", "TABLE_DISABLED", "TABLE_COLUMN_LIMIT", "TABLE_ROW_LIMIT",
  "UNBROKEN_LINE_LIMIT", "UNSUPPORTED_HTML", "LOCAL_RESOURCE_REFERENCE",
]);
const PENDING_SCREENSHOT = "pending-control-app-screenshot.png";

interface LogFile {
  filePath: string;
  relativePath: string;
  source: DiagnosticSource;
  size: number;
  mtimeMs: number;
}

interface ReadEventsResult {
  events: DiagnosticEvent[];
  malformedLines: number;
  files: LogFile[];
  warnings: string[];
}

interface SelectedLogFile {
  file: LogFile;
  readBytes: number;
}

interface SqlRow {
  [key: string]: SQLInputValue;
}

function sourceFor(relativePath: string): DiagnosticSource {
  const normalized = relativePath.split(path.sep).join("/");
  if (normalized.includes("/control-app/") || normalized.startsWith("control-app/")) return "control-app";
  if (normalized.includes("/wecom-cli/") || normalized.startsWith("wecom-cli/") || path.basename(normalized).startsWith("ww.log")) return "wecom-cli";
  if (normalized.endsWith(".jsonl") && path.basename(normalized).startsWith("bridge.")) return "bridge";
  return "bootstrap";
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function levelOf(value: unknown): DiagnosticLevel {
  const text = typeof value === "string" ? value.toLowerCase() : "info";
  if (text === "warning") return "warn";
  if (["trace", "debug", "info", "warn", "error", "fatal"].includes(text)) return text as DiagnosticLevel;
  return "info";
}

function validTimestamp(value: unknown, fallback: string): string {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  return fallback;
}

function eventName(value: unknown, fallback: string): string {
  const source = typeof value === "string" ? value.toLowerCase() : fallback;
  const normalized = source.replace(/[^a-z0-9_.-]+/gu, ".").replace(/^\.+|\.+$/gu, "").slice(0, 120);
  return /^[a-z]/u.test(normalized) ? normalized : fallback;
}

function optionalFields(raw: Record<string, unknown>): Partial<DiagnosticEvent> {
  const fields: Partial<DiagnosticEvent> = {};
  for (const key of ["operationId", "traceId", "taskId", "project", "build", "stageId", "phase", "sessionOperation", "pluginId",
    "messageType", "inboundStatus", "sessionId", "snapshotId", "receiptId", "attachmentId", "attachmentType",
    "hostCategory", "outboxId", "artifactId", "attemptId", "channelKind", "deliveryStatus", "deliveryOutcome", "failureKind", "nextAttemptAt",
    "policyVersion", "routingMode", "carrier", "route"] as const) {
    const value = asString(raw[key]);
    if (value) (fields as Record<string, unknown>)[key] = value.slice(0, 160);
  }
  // Topic 2 correlation references are scoped HMAC digests. Do not export
  // arbitrary provider IDs under these field names from imported log lines.
  for (const key of ["operationRef", "messageRef", "eventRef", "channelAccountRef", "batchRef", "scopeRef", "taskRef", "receiptRef"] as const) {
    const value = asString(raw[key]);
    if (value && /^[a-f0-9]{24}$/u.test(value)) (fields as Record<string, unknown>)[key] = value;
  }
  for (const key of ["configRevision", "overlayAttempt", "attachmentCount", "sizeBytes", "itemCount", "remainingCount", "fileCount", "receiptCount", "removalFailures", "attempts",
    "streamAgeMs", "frameBytes", "frameBudgetBytes", "maxLifetimeMs", "revision", "resultBytes", "resultLines", "summaryBytes"] as const) {
    const value = asFiniteNumber(raw[key]);
    if (value !== null && Number.isSafeInteger(value) && value >= 0) fields[key] = value;
  }
  for (const key of ["deduplicated", "retryable", "documentPlanned", "proactiveSend"] as const) {
    if (typeof raw[key] === "boolean") fields[key] = raw[key];
  }
  // Other components may put free-form exception text in reason. Only export
  // the fixed local delivery reason codes introduced by this increment.
  if (raw.reason === "invalid-payload" || raw.reason === "dependency-unconfirmed" || raw.reason === "invalid-target") {
    fields.reason = raw.reason;
  }
  if (Array.isArray(raw.reasons)) {
    fields.reasons = raw.reasons.filter((value): value is string => typeof value === "string" && RESULT_REASON_CODES.has(value));
  }
  const outcome = asString(raw.outcome);
  if (outcome && DIAGNOSTIC_OUTCOMES.has(outcome)) {
    fields.outcome = outcome as NonNullable<DiagnosticEvent["outcome"]>;
  }
  const duration = asFiniteNumber(raw.durationMs);
  if (duration !== null && duration >= 0) fields.durationMs = duration;
  if (raw.error && typeof raw.error === "object" && !Array.isArray(raw.error)) {
    const safe = redactObject(raw.error) as Record<string, unknown>;
    const message = asString(safe.message);
    const fingerprint = asString(safe.fingerprint);
    if (message && fingerprint?.startsWith("sha256:")) {
      fields.error = {
        name: asString(safe.name)?.slice(0, 120) ?? "Error",
        ...(asString(safe.code) ? { code: asString(safe.code)!.slice(0, 120) } : {}),
        message: message.slice(0, 4_000),
        fingerprint: fingerprint.slice(0, 71),
      };
    }
  }
  return fields;
}

function normalizeJsonEvent(rawValue: unknown, source: DiagnosticSource, fallbackTime: string): DiagnosticEvent | null {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return null;
  const raw = redactObject(rawValue) as Record<string, unknown>;
  const nested = raw.fields && typeof raw.fields === "object" && !Array.isArray(raw.fields)
    ? raw.fields as Record<string, unknown>
    : {};
  const ownSchema = raw.schema === DIAGNOSTIC_SCHEMA;
  const timestamp = validTimestamp(raw.timestamp ?? raw.time ?? nested.timestamp, fallbackTime);
  const level = levelOf(raw.level ?? nested.level);
  const component = (asString(raw.component) ?? asString(raw.target) ?? source).slice(0, 120);
  const fallbackEvent = source === "wecom-cli" ? "wecom-cli.event" : `${source}.event`;
  const event = eventName(raw.event ?? nested.event ?? raw.target, fallbackEvent);
  const eventRecord: DiagnosticEvent = {
    schema: DIAGNOSTIC_SCHEMA,
    timestamp,
    level,
    service: (asString(raw.service) ?? (source === "wecom-cli" ? "wecom-cli" : "wecom-codex-bridge")).slice(0, 80),
    component,
    event,
    ...(ownSchema ? optionalFields(raw) : {}),
    source,
  };
  if (!ownSchema && (level === "error" || level === "fatal")) {
    const message = asString(nested.message) ?? asString(raw.message) ?? "wecom-cli error event";
    const safeMessage = redactText(message).slice(0, 1_000);
    eventRecord.error = {
      name: "ExternalLogError",
      message: safeMessage,
      fingerprint: `sha256:${createHash("sha256").update(`${component}:${safeMessage}`).digest("hex")}`,
    };
  }
  return eventRecord;
}

async function listFiles(root: string): Promise<LogFile[]> {
  const absoluteRoot = path.resolve(root);
  const rootInfo = await lstat(absoluteRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!rootInfo) return [];
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Diagnostic log root is not a regular directory");
  const files: LogFile[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const candidate = assertLexicalPathInside(absoluteRoot, path.join(directory, entry.name));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(candidate, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(candidate);
      const relativePath = path.relative(absoluteRoot, candidate);
      files.push({ filePath: candidate, relativePath, source: sourceFor(relativePath), size: info.size, mtimeMs: info.mtimeMs });
    }
  };
  await walk(absoluteRoot, 0);
  return files.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function readTail(file: LogFile, maxBytes: number): Promise<string> {
  const handle = await open(file.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Diagnostic source is not a regular file");
    const bytes = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(bytes);
    if (bytes > 0) await handle.read(buffer, 0, bytes, info.size - bytes);
    let text = buffer.toString("utf8");
    if (bytes < info.size) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return text;
  } finally {
    await handle.close();
  }
}

function databaseEvents(config: BridgeConfig, since: string, taskId: string | null): DiagnosticEvent[] {
  const filePath = path.join(config.stateDir, "bridge.sqlite");
  if (!existsSync(filePath)) return [];
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(filePath, { readOnly: true });
    const taskRows = database.prepare(`
      SELECT task_events.task_id, task_events.status, task_events.phase, task_events.created_at, tasks.project_alias
      FROM task_events JOIN tasks ON tasks.id=task_events.task_id
      WHERE task_events.created_at>=? AND (? IS NULL OR task_events.task_id=?)
      ORDER BY task_events.created_at DESC LIMIT 2000
    `).all(since, taskId, taskId) as SqlRow[];
    const auditColumns = database.prepare("PRAGMA table_info(audit_events)").all() as SqlRow[];
    const auditDetailColumn = auditColumns.some((row) => String(row.name) === "detail_json")
      ? "detail_json"
      : "NULL AS detail_json";
    const auditRows = database.prepare(`
      SELECT event_type, task_id, ${auditDetailColumn}, created_at
      FROM audit_events
      WHERE created_at>=? AND (? IS NULL OR task_id=?)
      ORDER BY created_at DESC LIMIT 2000
    `).all(since, taskId, taskId) as SqlRow[];
    // Read only: pre-V8 databases have no attempt ledger. Never initialize or
    // migrate a database just to export diagnostics, nor select payload/detail.
    const hasDeliveryAttempts = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_attempts'").get();
    const deliveryRows = hasDeliveryAttempts ? database.prepare(`
      SELECT id, task_id, artifact_id, channel_kind, outcome, started_at, finished_at, duration_ms
      FROM delivery_attempts
      WHERE COALESCE(finished_at, started_at)>=? AND (? IS NULL OR task_id=?)
      ORDER BY COALESCE(finished_at, started_at) DESC LIMIT 2000
    `).all(since, taskId, taskId) as SqlRow[] : [];
    return [
      ...taskRows.map((row): DiagnosticEvent => ({
        schema: DIAGNOSTIC_SCHEMA,
        timestamp: String(row.created_at),
        level: String(row.status) === "FAILED" ? "error" : "info",
        service: "wecom-codex-bridge",
        component: "task-state",
        event: "task.state.changed",
        taskId: String(row.task_id),
        project: String(row.project_alias),
        status: String(row.status),
        phase: redactText(String(row.phase)).slice(0, 160),
        source: "bridge",
      })),
      ...auditRows.map((row): DiagnosticEvent => {
        const event = eventName(row.event_type, "audit.event");
        let safeDetail: Partial<DiagnosticEvent> = {};
        if ((event.startsWith("task.stream.") || event.startsWith("task.result.")) && typeof row.detail_json === "string") {
          try {
            const parsed = JSON.parse(row.detail_json) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              safeDetail = optionalFields(parsed as Record<string, unknown>);
            }
          } catch {
            safeDetail = {};
          }
        }
        return {
          schema: DIAGNOSTIC_SCHEMA,
          timestamp: String(row.created_at),
          level: safeDetail.deliveryOutcome === "UNCERTAIN" ? "warn" : "info",
          service: "wecom-codex-bridge",
          component: "audit",
          event,
          ...(row.task_id === null ? {} : { taskId: String(row.task_id) }),
          ...safeDetail,
          source: "bridge",
        };
      }),
      ...deliveryRows.map((row): DiagnosticEvent => {
        const status = String(row.outcome);
        const deliveryOutcome = ["SENDING", "ACKED", "NOT_SENT", "REJECTED", "UNCERTAIN"].includes(status) ? status : "UNKNOWN";
        const durationMs = asFiniteNumber(row.duration_ms);
        return {
          schema: DIAGNOSTIC_SCHEMA, timestamp: String(row.finished_at ?? row.started_at),
          level: deliveryOutcome === "ACKED" || deliveryOutcome === "SENDING" ? "info" : "warn",
          service: "wecom-codex-bridge", component: "delivery", event: "delivery.attempt", source: "bridge",
          attemptId: redactText(String(row.id)).slice(0, 160),
          ...(row.task_id === null ? {} : { taskId: redactText(String(row.task_id)).slice(0, 160) }),
          ...(row.artifact_id === null ? {} : { artifactId: redactText(String(row.artifact_id)).slice(0, 160) }),
          channelKind: /^[a-z][a-z0-9-]{0,63}$/u.test(String(row.channel_kind)) ? String(row.channel_kind) : "unknown",
          deliveryOutcome,
          ...(deliveryOutcome === "ACKED" ? { outcome: "succeeded" as const } : deliveryOutcome === "SENDING" ? { outcome: "started" as const }
            : deliveryOutcome === "NOT_SENT" ? { outcome: "discarded" as const } : deliveryOutcome === "REJECTED" ? { outcome: "failed" as const } : {}),
          ...(durationMs !== null && durationMs >= 0 ? { durationMs } : {}),
        };
      }),
    ];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "SQLITE_CANTOPEN") return [];
    throw error;
  } finally {
    database?.close();
  }
}

function finding(
  id: string,
  severity: DiagnosticFinding["severity"],
  title: string,
  evidence: string,
  recommendation: string,
  events: DiagnosticEvent[],
): DiagnosticFinding {
  const ordered = [...events].sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  return {
    id,
    severity,
    title,
    evidence,
    recommendation,
    count: events.length,
    firstAt: ordered[0]?.timestamp ?? null,
    lastAt: ordered.at(-1)?.timestamp ?? null,
  };
}

function markdown(analysis: DiagnosticAnalysis): string {
  const lines = [
    "# 本地诊断摘要",
    "",
    `- 生成时间：${analysis.generatedAt}`,
    `- 时间范围：最近 ${analysis.windowMinutes} 分钟`,
    `- 任务筛选：${analysis.taskId ?? "全部"}`,
    `- 读取事件：${analysis.eventsRead}`,
    `- 错误 / 警告：${analysis.errors} / ${analysis.warnings}`,
    `- 无法解析行：${analysis.malformedLines}`,
    "",
    `结论：${analysis.summary}`,
    "",
    "## 发现",
    "",
  ];
  for (const item of analysis.findings) {
    lines.push(`### [${item.severity.toUpperCase()}] ${item.title}`, "", item.evidence, "", `建议：${item.recommendation}`, "");
  }
  return `${lines.join("\n")}\n`;
}

export class LocalDiagnosticsService {
  private readonly logRoot: string;
  private readonly bundleRoot: string;
  private readonly enhancedFile: string;

  constructor(private readonly config: BridgeConfig) {
    this.logRoot = path.join(config.stateDir, "logs");
    this.bundleRoot = path.join(config.stateDir, "diagnostics");
    this.enhancedFile = path.join(this.bundleRoot, "enhanced.json");
  }

  async status(): Promise<DiagnosticHealth> {
    const files = await listFiles(this.logRoot);
    const sourceMap = new Map<DiagnosticSource, DiagnosticSourceHealth>();
    for (const source of ["bridge", "control-app", "wecom-cli", "bootstrap"] as const) {
      sourceMap.set(source, { source, files: 0, bytes: 0, lastEventAt: null, malformedLines: 0 });
    }
    for (const file of files) {
      const health = sourceMap.get(file.source)!;
      health.files += 1;
      health.bytes += file.size;
      const candidate = new Date(file.mtimeMs).toISOString();
      if (health.lastEventAt === null || candidate > health.lastEventAt) health.lastEventAt = candidate;
    }
    const warnings: string[] = [];
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > this.config.logging.maxTotalMiB * 1024 * 1024) warnings.push("日志总量已超过配置上限，将在下一次保留清理时压缩到上限内");
    if ((sourceMap.get("bridge")?.files ?? 0) === 0) warnings.push("尚未发现 Bridge 结构化日志；新版本服务可能还未启动");
    const enhancedUntil = await this.readEnhancedUntil();
    return {
      capturedAt: new Date().toISOString(),
      state: files.length === 0 ? "empty" : warnings.length > 0 ? "degraded" : "healthy",
      logRoot: this.logRoot,
      totalBytes,
      retentionDays: this.config.retention.redactedLogDays,
      maxFileMiB: this.config.logging.maxFileMiB,
      maxTotalMiB: this.config.logging.maxTotalMiB,
      enhancedUntil,
      sources: [...sourceMap.values()],
      warnings,
    };
  }

  async analyze(windowMinutes: number, taskId: string | null = null): Promise<DiagnosticAnalysis> {
    const result = await this.readEvents(windowMinutes, taskId);
    const events = result.events;
    const errors = events.filter((event) => event.level === "error" || event.level === "fatal");
    const warnings = events.filter((event) => event.level === "warn");
    const findings: DiagnosticFinding[] = [];

    const resultPlans = events.filter((event) => event.event === "task.result.delivery_planned");
    const documentPlans = events.filter((event) => event.event === "task.result.document_planned"
      || event.event === "task.stream.document_planned");
    const handoffs = events.filter((event) => event.event === "task.stream.handoff_completed");
    const uncertainDeliveries = events.filter((event) => event.event === "delivery.attempt" && event.deliveryOutcome === "UNCERTAIN");
    if (resultPlans.length > 0 || documentPlans.length > 0 || handoffs.length > 0) {
      const fileRoutes = resultPlans.filter((event) => event.carrier === "summary-file").length;
      findings.push(finding(
        "task-output-routing",
        "info",
        "任务输出交付轨迹",
        `分类 ${resultPlans.length} 次，其中摘要 + result.md ${fileRoutes} 次；流中预判文档 ${documentPlans.length} 次，回复流续接完成 ${handoffs.length} 次。`,
        "若用户质疑载体选择，按同一 taskId 查看 task.result.delivery_planned 的 carrier、resultBytes、resultLines 和 reasons；无需读取结果正文。",
        [...resultPlans, ...documentPlans, ...handoffs],
      ));
    }
    if (uncertainDeliveries.length > 0) findings.push(finding(
      "uncertain-output-delivery",
      "high",
      "存在无法确认 ACK 的结果交付",
      `时间范围内共有 ${uncertainDeliveries.length} 次 UNCERTAIN；系统已按安全规则阻止跨通道盲目重发。`,
      "结合 channelKind 和同一 taskId 的交付状态确认客户端是否收到；未确认前不要手工触发相同终态。",
      uncertainDeliveries,
    ));

    const discarded = events.filter((event) => event.event.startsWith("control.") && (event.outcome === "discarded" || event.event.includes("discarded")));
    if (discarded.length > 0) findings.push(finding(
      "discarded-result",
      "high",
      "发现操作结果被丢弃",
      `共有 ${discarded.length} 条事件标记为 discarded，常见原因是刷新、扫描或应用期间基线修订发生变化。`,
      "先核对同一 operationId 前后的配置修订与草稿状态，再复现一次；不要直接重复应用旧预览。",
      discarded,
    ));

    const starts = new Map<string, DiagnosticEvent>();
    for (const event of [...events].sort((left, right) => left.timestamp.localeCompare(right.timestamp))) {
      if (!event.operationId) continue;
      if (event.outcome === "started") starts.set(event.operationId, event);
      if (["succeeded", "failed", "cancelled", "timed_out", "discarded"].includes(event.outcome ?? "")) starts.delete(event.operationId);
    }
    const unfinished = [...starts.values()].filter((event) => Date.now() - Date.parse(event.timestamp) > 60_000);
    if (unfinished.length > 0) findings.push(finding(
      "unfinished-operation",
      "medium",
      "存在没有终态的操作",
      `发现 ${unfinished.length} 个已开始但没有成功、失败、取消或超时终态的 operationId。`,
      "检查对应时间是否发生进程退出、控制助手被终止或 App 关闭；结合 bootstrap 日志确认。",
      unfinished,
    ));

    if (errors.length > 0) {
      const groups = new Map<string, DiagnosticEvent[]>();
      for (const event of errors) {
        const key = event.error?.fingerprint ?? `${event.component}:${event.event}`;
        groups.set(key, [...(groups.get(key) ?? []), event]);
      }
      const repeated = [...groups.values()].sort((left, right) => right.length - left.length)[0] ?? [];
      findings.push(finding(
        "error-events",
        repeated.length >= 3 ? "high" : "medium",
        repeated.length >= 3 ? "同类错误重复出现" : "时间范围内存在错误事件",
        `共 ${errors.length} 条错误；最高频同类错误 ${repeated.length} 次，组件为 ${repeated[0]?.component ?? "未知"}。`,
        "按 finding 的首末时间和组件筛选 timeline.jsonl；优先处理重复错误的最早一条。",
        errors,
      ));
    }

    if (result.malformedLines > 0) findings.push({
      id: "malformed-log-lines",
      severity: "low",
      title: "部分日志行无法解析",
      evidence: `${result.malformedLines} 行不是有效的 JSON 诊断事件，通常来自旧版 stdout 或进程启动器文本。`,
      recommendation: "若数量持续增长，检查运行服务是否仍指向旧版 runtime；结构化日志本身不应产生残缺行。",
      count: result.malformedLines,
      firstAt: null,
      lastAt: null,
    });

    if (findings.length === 0) findings.push({
      id: "no-actionable-findings",
      severity: "info",
      title: "未发现明确异常模式",
      evidence: `读取 ${events.length} 条事件，没有错误、结果丢弃或超时操作。`,
      recommendation: "若问题仍可复现，可开启 10 分钟增强诊断后立即重现并导出诊断包。",
      count: 0,
      firstAt: null,
      lastAt: null,
    });

    return {
      generatedAt: new Date().toISOString(),
      windowMinutes,
      taskId,
      eventsRead: events.length,
      malformedLines: result.malformedLines,
      errors: errors.length,
      warnings: warnings.length,
      findings,
      summary: findings.some((item) => item.severity === "high")
        ? "发现需要优先处理的高置信异常。"
        : findings.some((item) => item.severity === "medium")
          ? "发现可用于定位问题的异常线索。"
          : "当前时间范围内没有明确的阻断性异常。",
    };
  }

  async exportBundle(
    windowMinutes: number,
    taskId: string | null = null,
    includeScreenshot = false,
  ): Promise<DiagnosticBundleResult> {
    await this.ensureBundleRoot();
    const pendingScreenshotPath = assertLexicalPathInside(this.bundleRoot, path.join(this.bundleRoot, PENDING_SCREENSHOT));
    try {
      const [analysis, data, health, screenshot] = await Promise.all([
        this.analyze(windowMinutes, taskId),
        this.readEvents(windowMinutes, taskId),
        this.status(),
        includeScreenshot ? this.readPendingScreenshot(pendingScreenshotPath) : Promise.resolve(null),
      ]);
      if (includeScreenshot && screenshot === null) {
        throw new Error("未找到可用的控制台截图，本次诊断包未生成");
      }
      const createdAt = new Date().toISOString();
      const bundleId = `D-${createdAt.replace(/[-:.TZ]/gu, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
      const manifest = {
        schema: "local-diagnostic-bundle/v1",
        bundleId,
        createdAt,
        bridgeVersion: BRIDGE_VERSION,
        windowMinutes,
        taskId,
        eventCount: data.events.length,
        malformedLines: data.malformedLines,
        screenshotIncluded: screenshot !== null,
        sourceFiles: data.files.map((file) => ({ path: file.relativePath, source: file.source, bytes: file.size, modifiedAt: new Date(file.mtimeMs).toISOString() })),
        warnings: [...health.warnings, ...data.warnings],
        privacy: screenshot === null
          ? "Raw prompts, message bodies, result text, tool arguments, credentials and attachment URLs are excluded."
          : "Structured data excludes raw prompts, message bodies, result text, tool arguments, credentials and attachment URLs. The user explicitly included a control-app screenshot, which may contain visible UI content.",
      };
      const configSummary = {
        schemaVersion: this.config.schemaVersion,
        revision: this.config.revision,
        sharing: sharingSummary(this.config),
        logging: this.config.logging,
        messageOutput: {
          fileAckTimeoutMs: this.config.wecom.fileAckTimeoutMs,
          followUpTtlMs: this.config.limits.followUpTtlMs,
          streamMaxLifetimeMs: this.config.wecom.streamMaxLifetimeMs,
          inlineMaxBytes: this.config.wecom.inlineMaxBytes,
        },
        retention: { redactedLogDays: this.config.retention.redactedLogDays },
      };
      const timeline = data.events
        .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
        .slice(-MAX_TIMELINE_EVENTS)
        .map((event) => JSON.stringify(redactObject(event)))
        .join("\n");
      const bundleHealth = { ...health, logRoot: "logs" };
      const contents: Record<string, Uint8Array> = {
        "manifest.json": strToU8(`${JSON.stringify(manifest, null, 2)}\n`),
        "summary.md": strToU8(markdown(analysis)),
        "timeline.jsonl": strToU8(timeline.length > 0 ? `${timeline}\n` : ""),
        "config-summary.json": strToU8(`${JSON.stringify(configSummary, null, 2)}\n`),
        "health.json": strToU8(`${JSON.stringify(bundleHealth, null, 2)}\n`),
      };
      if (screenshot !== null) contents["control-app-screenshot.png"] = screenshot;
      const archive = zipSync(contents, { level: 6 });
      const filePath = assertLexicalPathInside(this.bundleRoot, path.join(this.bundleRoot, `${bundleId}.zip`));
      await writeFile(filePath, archive, { flag: "wx", mode: 0o600 });
      const sha256 = createHash("sha256").update(archive).digest("hex");
      return {
        bundleId,
        createdAt,
        filePath,
        sizeBytes: archive.byteLength,
        sha256,
        screenshotIncluded: screenshot !== null,
        analysis,
      };
    } finally {
      if (includeScreenshot) await unlink(pendingScreenshotPath).catch(() => undefined);
    }
  }

  async setEnhanced(minutes: number | null): Promise<string | null> {
    await this.ensureBundleRoot();
    if (minutes === null) {
      await unlink(this.enhancedFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      return null;
    }
    if (!ENHANCED_MINUTES.has(minutes)) throw new Error("Enhanced diagnostics may run for 10 or 30 minutes");
    const until = new Date(Date.now() + minutes * 60_000).toISOString();
    const temporary = `${this.enhancedFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schema: "enhanced-diagnostics/v1", until })}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, this.enhancedFile);
    return until;
  }

  async cleanBundles(): Promise<number> {
    await this.ensureBundleRoot();
    const entries = await readdir(this.bundleRoot, { withFileTypes: true });
    const threshold = Date.now() - this.config.logging.diagnosticBundleDays * 86_400_000;
    const bundles: Array<{ filePath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^D-[A-Za-z0-9-]+\.zip$/u.test(entry.name)) continue;
      const filePath = assertLexicalPathInside(this.bundleRoot, path.join(this.bundleRoot, entry.name));
      bundles.push({ filePath, mtimeMs: (await stat(filePath)).mtimeMs });
    }
    bundles.sort((left, right) => right.mtimeMs - left.mtimeMs);
    let removed = 0;
    for (const [index, bundle] of bundles.entries()) {
      if (index >= 10 || bundle.mtimeMs < threshold) {
        await unlink(bundle.filePath);
        removed += 1;
      }
    }
    return removed;
  }

  private async readEvents(windowMinutes: number, taskId: string | null): Promise<ReadEventsResult> {
    if (![10, 60, 1_440].includes(windowMinutes)) throw new Error("Diagnostic window must be 10, 60 or 1440 minutes");
    if (taskId !== null && !/^[A-Za-z0-9._-]{1,160}$/u.test(taskId)) throw new Error("Invalid task ID filter");
    const sinceDate = new Date(Date.now() - windowMinutes * 60_000);
    const since = sinceDate.toISOString();
    const files = await listFiles(this.logRoot);
    const selected: SelectedLogFile[] = [];
    let budget = MAX_ANALYSIS_BYTES;
    for (const file of files) {
      if (file.mtimeMs < sinceDate.getTime() || budget <= 0) continue;
      const readBytes = Math.min(file.size, MAX_FILE_TAIL_BYTES, budget);
      selected.push({ file, readBytes });
      budget -= readBytes;
    }
    const events: DiagnosticEvent[] = [];
    let malformedLines = 0;
    const warnings: string[] = [];
    for (const selection of selected) {
      const { file, readBytes } = selection;
      if (file.source === "bootstrap") continue;
      const text = await readTail(file, readBytes).catch((error) => {
        warnings.push(`无法读取 ${file.relativePath}：${redactText(String(error)).slice(0, 200)}`);
        return "";
      });
      const fallbackTime = new Date(file.mtimeMs).toISOString();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = normalizeJsonEvent(JSON.parse(line) as unknown, file.source, fallbackTime);
          if (!event) {
            malformedLines += 1;
            continue;
          }
          if (event.timestamp < since) continue;
          if (taskId !== null && event.taskId !== taskId) continue;
          events.push(event);
        } catch {
          malformedLines += 1;
        }
      }
    }
    try {
      events.push(...databaseEvents(this.config, since, taskId));
    } catch (error) {
      warnings.push(`无法读取任务与审计事件：${redactText(String(error)).slice(0, 200)}`);
    }
    const deduplicated = new Map<string, DiagnosticEvent>();
    for (const event of events) {
      const key = JSON.stringify([
        event.timestamp, event.component, event.event, event.operationId, event.taskId, event.stageId,
        event.messageRef, event.receiptId, event.attachmentId, event.outboxId, event.attemptId, event.attempts,
      ]);
      deduplicated.set(key, event);
    }
    return { events: [...deduplicated.values()], malformedLines, files: selected.map(({ file }) => file), warnings };
  }

  private async readPendingScreenshot(filePath: string): Promise<Uint8Array | null> {
    const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("诊断截图不是安全的普通文件");
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("诊断截图不属于当前用户");
    if (info.size <= 0 || info.size > MAX_SCREENSHOT_BYTES) throw new Error("诊断截图大小不符合要求");
    if (Date.now() - info.mtimeMs > MAX_SCREENSHOT_AGE_MS) throw new Error("诊断截图已过期，请重新导出");
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const verified = await handle.stat();
      if (!verified.isFile() || verified.size !== info.size) throw new Error("诊断截图在读取期间已变化");
      const buffer = Buffer.alloc(verified.size);
      await handle.read(buffer, 0, verified.size, 0);
      if (!buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        throw new Error("诊断截图不是有效的 PNG 文件");
      }
      return buffer;
    } finally {
      await handle.close();
    }
  }

  private async ensureBundleRoot(): Promise<void> {
    await mkdir(this.bundleRoot, { recursive: true, mode: 0o700 });
    const info = await lstat(this.bundleRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Diagnostic bundle path is not a regular directory");
  }

  private async readEnhancedUntil(): Promise<string | null> {
    const content = await readFile(this.enhancedFile, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (content === null) return null;
    try {
      const raw = JSON.parse(content) as { until?: unknown };
      if (typeof raw.until !== "string" || !Number.isFinite(Date.parse(raw.until))) return null;
      if (Date.parse(raw.until) <= Date.now()) {
        await unlink(this.enhancedFile).catch(() => undefined);
        return null;
      }
      return new Date(raw.until).toISOString();
    } catch {
      return null;
    }
  }
}
