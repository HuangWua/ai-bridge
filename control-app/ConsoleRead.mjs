// Bundled with the app for read-only console commands.
// The build pins dist to the same Bridge installation as the regular control CLI.
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const dist = /* DIST_URL */ null;
const bridge = name => import(new URL(name + ".js", dist).href);
const execFileAsync = promisify(execFile);

class AmbiguousBotError extends Error {}


const activeTaskStates = "('PREPARING','RUNNING','CANCEL_REQUESTED')";

// The reader has no bot credentials. All sessions for this installation must
// agree on a single bot before attributing any activity to it.
const chatScope = `WITH chats AS (
  SELECT s.id, s.rowid AS record, s.sender_id, s.project_alias,
    min(s.rowid) OVER (PARTITION BY s.sender_id) AS owner,
    coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',s.updated_at),strftime('%Y-%m-%dT%H:%M:%fZ',s.created_at)) AS touched
  FROM sessions s
  WHERE s.installation_id=$installation AND s.project_alias=$scope
    AND s.session_alias GLOB 'member-*' AND s.sender_id=s.channel_key AND length(s.sender_id)>0
    AND s.lifecycle_state='ACTIVE' AND s.active_workspace_id IS NULL
), jobs AS (
  SELECT t.id, t.rowid AS sequence, c.record, t.status,
    t.delivery_status AS delivery,
    coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',t.updated_at),strftime('%Y-%m-%dT%H:%M:%fZ',t.created_at)) AS touched,
    CASE WHEN t.status IN ('SUCCEEDED','FAILED') AND julianday(t.finished_at)>=julianday(t.started_at)
      THEN (julianday(t.finished_at)-julianday(t.started_at))*86400 END AS seconds
  FROM tasks t JOIN chats c ON c.id=t.session_id AND t.sender_id=c.sender_id
    AND t.project_alias=c.project_alias AND t.mode='analyze'
)`;

const taskTotals = `count(j.id) AS total,
  count(*) FILTER (WHERE j.status IN ${activeTaskStates}) AS active,
  count(*) FILTER (WHERE j.status='QUEUED') AS queued,
  count(*) FILTER (WHERE j.status='WAITING_INPUT') AS waiting,
  count(*) FILTER (WHERE j.status='FAILED') AS failed,
  count(*) FILTER (WHERE j.status='SUCCEEDED') AS succeeded,
  count(*) FILTER (WHERE j.status='CANCELLED') AS cancelled,
  count(*) FILTER (WHERE j.status='NEEDS_RECONCILIATION'
    OR (j.status='SUCCEEDED' AND j.delivery IN ('FAILED','UNCERTAIN'))) AS needsAttention,
  round(avg(j.seconds),1) AS averageSeconds`;

const taskStates = new Set(["RECEIVED", "QUEUED", "PREPARING", "RUNNING", "WAITING_INPUT", "INTERRUPTED",
  "CANCEL_REQUESTED", "FAILED", "SUCCEEDED", "CANCELLED", "NEEDS_RECONCILIATION"]);

// Metadata only. Expiry is the recorded deadline for uploads and the age
// threshold for outputs. References and delivery can postpone physical cleanup.
const fileTotals = `${chatScope}, files AS (
  SELECT c.record, 'attachments' AS kind, a.size_bytes AS bytes,
    strftime('%Y-%m-%dT%H:%M:%fZ',a.expires_at) AS expiry
  FROM attachments a JOIN chats c ON c.id=a.session_id AND c.sender_id=a.sender_id
  WHERE a.task_id IS NULL OR EXISTS (SELECT 1 FROM jobs j WHERE j.id=a.task_id AND j.record=c.record)
  UNION ALL
  SELECT j.record, 'artifacts', a.size_bytes,
    strftime('%Y-%m-%dT%H:%M:%fZ',a.created_at,'+'||$days||' days')
  FROM artifacts a JOIN jobs j ON j.id=a.task_id
), selected AS (
  SELECT NULL AS record, kind, bytes, expiry FROM files
  UNION ALL
  SELECT record, kind, bytes, expiry FROM files WHERE record IN (SELECT value FROM json_each($records))
)
SELECT record, kind, count(*) AS count,
  CASE WHEN count(*)=count(*) FILTER (WHERE typeof(bytes)='integer' AND bytes>=0)
      AND total(bytes)<=9007199254740991 THEN total(bytes) END AS bytes,
  CASE WHEN count(*)=count(expiry) THEN count(*) FILTER (WHERE expiry<=$now) END AS expired,
  CASE WHEN count(*)=count(expiry) THEN min(expiry) FILTER (WHERE expiry>$now) END AS nextExpiryAt
FROM selected GROUP BY record,kind`;

const stages = new Set(["init", "chunk", "finish", "message"]);
const delivery = new Set(["DELIVERED", "PENDING", "FAILED", "UNCERTAIN", "NOT_STARTED"]);
const receipt = new Set(["SENDING", "ACKED", "UNCERTAIN", "REJECTED", "NOT_SENT"]);
const fileTypes = new Map([
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Excel"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Word"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "PPT"],
  ["text/markdown", "Markdown"], ["text/plain", "文本"], ["application/pdf", "PDF"],
  ["application/json", "JSON"], ["text/csv", "CSV"], ["image/png", "PNG"],
]);

// Scope is exactly the page already resolved above. Never project question
// text, source/attachment names, paths, delivery payloads or upstream errors.
function recentReplies(db, params, records, ref, now, days) {
  const result = new Map();
  if (!records.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='member_replies'").get()) return result;
  const rows = db.prepare(`${chatScope}, ranked AS (
    SELECT j.*, t.input_revision AS revision, t.finished_at,
      row_number() OVER (PARTITION BY j.record ORDER BY
        CASE WHEN j.status IN ${activeTaskStates} THEN 0 WHEN j.status='QUEUED' THEN 1
          WHEN j.status='WAITING_INPUT' THEN 2 WHEN j.status='NEEDS_RECONCILIATION' OR t.delivery_status='UNCERTAIN' THEN 3 ELSE 4 END,
        j.touched DESC, j.sequence DESC) AS pos
    FROM jobs j JOIN tasks t ON t.id=j.id
    WHERE j.record IN (SELECT value FROM json_each($records))
  ), visible AS (SELECT * FROM ranked WHERE pos<=5),
  latest AS (
    SELECT d.id, d.task_id, d.artifact_id, d.outcome, d.duration_ms, d.channel_kind,
      row_number() OVER (PARTITION BY d.task_id,d.artifact_id ORDER BY d.rowid DESC) AS last,
      count(*) OVER (PARTITION BY d.task_id,d.artifact_id) AS attempts
    FROM delivery_attempts d JOIN visible v ON d.task_id=v.id AND d.input_revision=v.revision
    WHERE d.artifact_id IS NOT NULL OR (d.artifact_id IS NULL AND
      (d.channel_kind='reply-question' OR (d.intent_id LIKE '%:final%' AND instr(d.intent_id,':file-notice')=0 AND instr(d.intent_id,':file:')=0)))
  )
  SELECT v.record,v.sequence,v.status,v.revision,v.delivery,v.finished_at,r.received_ms,r.expires_ms,r.cli_version,
    m.outcome AS textReceipt,a.rowid AS file,a.verified_bytes,a.mime_type,a.size_bytes,a.delivery_status,
    d.outcome AS fileReceipt,d.duration_ms,d.attempts,e.stage,e.wait_ms,e.elapsed_ms,e.outcome AS transfer
  FROM visible v
  LEFT JOIN member_replies r ON r.task_id=v.id AND r.revision=v.revision
  LEFT JOIN latest m ON m.task_id=v.id AND m.artifact_id IS NULL AND m.last=1
  LEFT JOIN artifacts a ON a.task_id=v.id AND a.input_revision=v.revision
  LEFT JOIN latest d ON d.task_id=v.id AND d.artifact_id=a.id AND d.last=1
  LEFT JOIN file_transfer_events e ON e.rowid=(SELECT rowid FROM file_transfer_events WHERE attempt_id=d.id ORDER BY rowid DESC LIMIT 1)
  ORDER BY v.record,v.pos,a.rowid`).all({ ...params, $records: JSON.stringify(records) });
  for (const row of rows) {
    const key = ref("task", row.sequence);
    const list = result.get(row.record) ?? [];
    result.set(row.record, list);
    if (list.at(-1)?.id !== key) {
      list.push({
        id: key, status: taskStates.has(row.status) ? row.status : null,
        revision: row.revision, receivedMs: row.received_ms, expiresMs: row.expires_ms,
        cliVersion: /^\d+\.\d+\.\d+$/u.test(row.cli_version) ? row.cli_version : null,
        textReceipt: receipt.has(row.textReceipt) ? row.textReceipt : null,
        delivery: delivery.has(row.delivery) ? row.delivery : null, files: [],
      });
    }
    if (row.file !== null) list.at(-1).files.push({
      id: ref("file", row.file), kind: fileTypes.get(row.mime_type) ?? "文件", bytes: row.size_bytes,
      status: delivery.has(row.delivery_status) ? row.delivery_status : null,
      receipt: receipt.has(row.fileReceipt) ? row.fileReceipt : null, attempts: row.attempts ?? 0,
      stage: stages.has(row.stage) ? row.stage : null, durationMs: row.duration_ms,
      waitMs: row.wait_ms, elapsedMs: row.elapsed_ms, reviewed: row.verified_bytes === 1,
      canCollect: row.status === "SUCCEEDED" && Date.parse(row.finished_at) + days * 86_400_000 > now
        && ["FAILED", "DELIVERED", "UNCERTAIN"].includes(row.delivery_status) && row.fileReceipt !== "SENDING",
    });
  }
  return result;
}

function chatReference(installationId, projectAlias) {
  return (kind, ordinal) => createHash("sha256")
    .update(JSON.stringify([installationId, projectAlias, kind, ordinal])).digest("hex").slice(0, 12);
}

export function privateChatSummary(db, { installationId, projectAlias, enabled, artifactDays },
  { page = 1, pageSize = 20 } = {}, now = new Date()) {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50
    || !Number.isSafeInteger((page - 1) * pageSize) || !installationId || !/^assistant-native-[a-f0-9]{24}$/.test(projectAlias)
    || !Number.isInteger(artifactDays) || artifactDays < 1 || artifactDays > 365) throw Error("无效的私聊汇总参数");
  const params = { $installation: installationId, $scope: projectAlias };
  const fetchedAt = now.toISOString();
  db.exec("BEGIN");
  try {
    const bots = db.prepare(`SELECT count(*) AS n, count(*) FILTER (WHERE bot_id IS NULL OR trim(bot_id)='') AS invalid
      FROM (SELECT DISTINCT bot_id FROM sessions WHERE installation_id=? LIMIT 2)`).get(installationId);
    if (bots.n > 1 || bots.invalid) throw new AmbiguousBotError("无法唯一确认本机安装对应的机器人，未合并私聊数据。");
    const { totalSessions, totalUsers, ...tasks } = db.prepare(`${chatScope}
      SELECT count(DISTINCT c.record) AS totalSessions, count(DISTINCT c.owner) AS totalUsers, ${taskTotals}
      FROM chats c LEFT JOIN jobs j ON j.record=c.record`).get(params);
    const rows = db.prepare(`${chatScope}, ranked AS (
      SELECT record, id, status, delivery, seconds, touched,
        row_number() OVER (PARTITION BY record ORDER BY
          CASE WHEN status IN ${activeTaskStates} THEN 0 WHEN status='QUEUED' THEN 1 WHEN status='WAITING_INPUT' THEN 2 ELSE 3 END,
          touched DESC, sequence DESC) AS position
      FROM jobs
    )
    SELECT c.record, c.owner, nullif(max(coalesce(c.touched,''),coalesce(max(j.touched),'')),'') AS lastActivityAt,
      max(CASE WHEN j.position=1 THEN j.status END) AS latestStatus, ${taskTotals}
    FROM chats c LEFT JOIN ranked j ON j.record=c.record
    GROUP BY c.record ORDER BY active DESC, queued DESC, waiting DESC, lastActivityAt DESC, c.record DESC
    LIMIT $limit OFFSET $offset`).all({ ...params, $limit: pageSize, $offset: (page - 1) * pageSize });
    const files = db.prepare(fileTotals).all({ ...params, $days: artifactDays, $now: fetchedAt,
      $records: JSON.stringify(rows.map(row => row.record)) });
    function storage(record) {
      const result = {
        attachments: { count: 0, bytes: 0, expired: 0, nextExpiryAt: null },
        artifacts: { count: 0, bytes: 0, expired: 0, nextExpiryAt: null },
      };
      for (const { record: key, kind, ...totals } of files) if (key === record) result[kind] = totals;
      return result;
    }
    // No sender, session, bot or task identifiers leave SQLite. References are
    // only for correlating the rows of this scope, never for chat commands.
    const ref = chatReference(installationId, projectAlias);
    const recent = recentReplies(db, params, rows.map(row => row.record), ref, now.getTime(), artifactDays);
    const sessions = rows.map(({ record, owner, lastActivityAt, latestStatus, ...counts }) => ({
      id: ref("session", record), recent: recent.get(record) ?? [], ownerRef: ref("owner", owner), lastActivityAt,
      latestStatus: taskStates.has(latestStatus) ? latestStatus : null, tasks: counts, ...storage(record),
    }));
    return { fetchedAt, enabled: enabled === true, page, pageSize, totalSessions, totalUsers,
      tasks, ...storage(null), sessions };
  } finally { db.exec("ROLLBACK"); }
}

export function memberMetrics(db, installationId) {
  const tasks = db.prepare(`SELECT count(*) AS completed,
    count(CASE WHEN t.status='FAILED' THEN 1 END) AS failed,
    count(CASE WHEN t.status='FAILED' AND t.phase IN ('任务超时','回复超时') THEN 1 END) AS timedOut,
    round(avg(CASE WHEN t.finished_at>=t.started_at
      THEN (julianday(t.finished_at)-julianday(t.started_at))*86400 END),1) AS averageSeconds
    FROM tasks t JOIN sessions s ON s.id=t.session_id AND s.sender_id=t.sender_id
    WHERE s.installation_id=? AND s.session_alias GLOB 'member-*'
      AND t.status IN ('SUCCEEDED','FAILED') AND t.finished_at IS NOT NULL`).get(installationId);
  const hasUsage = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'member_turn_usage'").get();
  if (!hasUsage) return { ...tasks, usage: null };

  const rows = db.prepare(`SELECT t.sender_id AS senderId,
    count(DISTINCT CASE WHEN u.has_measured_usage THEN t.id END) AS taskCount,
    count(CASE WHEN u.has_measured_usage THEN 1 END) AS turnCount,
    count(CASE WHEN u.is_partial OR NOT u.has_measured_usage THEN 1 END) AS incompleteTurnCount,
    sum(CASE WHEN u.has_measured_usage THEN u.input_tokens ELSE 0 END) AS inputTokens,
    sum(CASE WHEN u.has_measured_usage THEN u.cached_input_tokens ELSE 0 END) AS cachedInputTokens,
    sum(CASE WHEN u.has_measured_usage THEN u.output_tokens ELSE 0 END) AS outputTokens,
    sum(CASE WHEN u.has_measured_usage THEN u.total_tokens ELSE 0 END) AS totalTokens,
    min(CASE WHEN u.has_measured_usage THEN u.observed_at END) AS firstObservedAt
    FROM member_turn_usage u JOIN tasks t ON t.id = u.task_id
    JOIN sessions s ON s.id = t.session_id AND s.sender_id = t.sender_id
    WHERE s.installation_id = ? AND s.session_alias GLOB 'member-*'
    GROUP BY t.sender_id ORDER BY totalTokens DESC, senderId ASC`).all(installationId);
  const recordedSince = rows.map(row => row.firstObservedAt).filter(Boolean).sort()[0] ?? null;
  const incompleteTurnCount = rows.reduce((total, row) => total + row.incompleteTurnCount, 0);
  const users = rows.filter(row => row.turnCount > 0).map(({ firstObservedAt, ...usage }) => usage);
  return { ...tasks, usage: { users, recordedSince, incompleteTurnCount } };
}

async function readWeComCli(args) {
  // Keep the existing local CLI profile. A bearer or header override could
  // make the session request use a different identity from `auth show`.
  const allowed = ["HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME", "TMPDIR",
    "WECOM_CLI_CONFIG_DIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];
  const env = Object.fromEntries(allowed.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  env.PATH = [env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter);
  const { stdout } = await execFileAsync("wecom-cli", args, { env, timeout: 4_000, maxBuffer: 128 * 1024 });
  return stdout;
}

function authorizedBotId(output) {
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  if (!/^Status:[ \t]*authorized[ \t]*\r?$/im.test(text)) return null;
  const matches = [...text.matchAll(/^Bot ID:[ \t]*(\S+)[ \t]*\r?$/gim)];
  return matches.length === 1 ? matches[0][1] : null;
}

// Only recent 1:1 chat labels from the same bot. Never use message text,
// fuzzy matches, group titles or a different personal WeCom login.
async function singleChatNames(expectedBotId, readCli) {
  if (!expectedBotId) return null;
  try {
    if (authorizedBotId(await readCli(["auth", "show"])) !== expectedBotId) return null;
    const response = JSON.parse(await readCli(["message", "aibot", "sessions", "list"]));
    if (!Array.isArray(response?.sessions) || authorizedBotId(await readCli(["auth", "show"])) !== expectedBotId) return null;
    const names = new Map();
    for (const session of response.sessions) {
      const id = session?.chat_id;
      if (session?.chat_type !== "single" || typeof id !== "string" || !id) continue;
      const name = typeof session.chat_name === "string" ? session.chat_name.trim() : "";
      names.set(id, !names.has(id) && name && name !== id && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name) ? name : null);
    }
    return names;
  } catch {
    return null; // This optional lookup must not block local statistics.
  }
}

export async function addMemberDisplayNames(stats, expectedBotId, readCli = readWeComCli) {
  if (!stats.usage?.users.length) return stats;
  const names = await singleChatNames(expectedBotId, readCli);
  if (!names) return stats;
  const users = stats.usage.users.map(user => {
    const displayName = names.get(user.senderId);
    return displayName ? { ...user, displayName } : user;
  });
  return { ...stats, usage: { ...stats.usage, users } };
}

// Resolve independently of the local summary. The UI can render immediately
// and does not need a directory lookup on each dashboard refresh.
export async function privateChatOwners(db, { installationId, projectAlias }, readCli = readWeComCli) {
  const bots = db.prepare("SELECT DISTINCT bot_id FROM sessions WHERE installation_id=? LIMIT 2").all(installationId);
  if (bots.length !== 1 || !bots[0].bot_id) return {};
  const params = { $installation: installationId, $scope: projectAlias };
  if (!db.prepare(`${chatScope} SELECT 1 FROM chats LIMIT 1`).get(params)) return {};
  const names = await singleChatNames(bots[0].bot_id, readCli);
  if (!names?.size) return {};
  const rows = db.prepare(`${chatScope}
    SELECT DISTINCT owner, sender_id FROM chats
    WHERE sender_id IN (SELECT value FROM json_each($ids))
      AND NOT EXISTS (SELECT 1 FROM sessions WHERE installation_id=$installation AND bot_id IS NOT $bot)`)
    .all({ ...params, $ids: JSON.stringify([...names.keys()]), $bot: bots[0].bot_id });
  const ref = chatReference(installationId, projectAlias);
  return Object.fromEntries(rows.filter(row => names.get(row.sender_id))
    .map(row => [ref("owner", row.owner), names.get(row.sender_id)]));
}

export function codexQuotaSnapshot(response, fetchedAt = new Date()) {
  const primary = response.rateLimits;
  const primaryId = primary?.limitId || "codex";
  const buckets = new Map([[primaryId, primary]]);
  for (const [key, snapshot] of Object.entries(response.rateLimitsByLimitId ?? {})) {
    if (snapshot) buckets.set(snapshot.limitId || key, snapshot);
  }
  const windows = [];
  const positiveInteger = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  for (const [limitId, snapshot] of buckets) {
    for (const window of ["primary", "secondary"]) {
      const value = snapshot?.[window];
      if (!Number.isFinite(value?.usedPercent) || value.usedPercent < 0) continue;
      windows.push({
        limitId, limitName: snapshot.limitName || null, window, usedPercent: value.usedPercent,
        windowDurationMins: positiveInteger(value.windowDurationMins), resetsAt: positiveInteger(value.resetsAt),
      });
    }
  }
  return { fetchedAt: fetchedAt.toISOString(), windows };
}

// Project only the most recent verified call events for the active pins.
// Neither chat content nor tool parameters, results or actor identifiers leave SQLite.
export function recentSharedCalls(db, installationId, scope, pins) {
  const calls = new Map();
  const rows = db.prepare(`SELECT a.created_at, a.detail_json FROM audit_events a
    JOIN tasks t ON t.id = a.task_id JOIN sessions s ON s.id = t.session_id
    WHERE a.event_type='member.tool.called' AND t.project_alias=? AND s.project_alias=t.project_alias
      AND s.installation_id=? AND t.mode='analyze' AND s.sender_id=t.sender_id AND s.channel_key=s.sender_id
      AND s.session_alias GLOB 'member-*' AND s.lifecycle_state='ACTIVE' AND s.active_workspace_id IS NULL
      ORDER BY a.id DESC LIMIT 500`).all(scope, installationId);
  for (const row of rows) {
    let event;
    try { event = JSON.parse(row.detail_json); } catch { continue; }
    if (!event || typeof event.key !== "string" || !Object.hasOwn(pins, event.key) || pins[event.key] !== event.pin
      || typeof event.completed !== "boolean" || calls.has(event.key)) continue;
    calls.set(event.key, { key: event.key, at: row.created_at, completed: event.completed });
  }
  return [...calls.values()];
}

async function read(command, config, request) {
  if (command === "privateChatSummary" || command === "privateChatOwners") {
    const fields = ["command", "revision", "operationId"];
    if (command === "privateChatSummary") fields.push("page", "pageSize");
    if (Object.keys(request).some(key => !fields.includes(key))) throw Error();
    const { assistantScope } = await bridge("domain/assistant");
    const scope = { installationId: config.installationId, projectAlias: assistantScope(config) };
    const db = new DatabaseSync(path.join(config.stateDir, "bridge.sqlite"), { readOnly: true });
    try {
      if (command === "privateChatOwners") return await privateChatOwners(db, scope);
      return privateChatSummary(db, {
        ...scope, enabled: config.members?.enabled, artifactDays: config.retention.artifactDays,
      }, request);
    } finally { db.close(); }
  }
  if (command === "memberMetrics") {
    const db = new DatabaseSync(path.join(config.stateDir, "bridge.sqlite"), { readOnly: true });
    let stats;
    let botId;
    try {
      stats = memberMetrics(db, config.installationId);
      if (stats.usage?.users.length) {
        const bots = db.prepare("SELECT DISTINCT bot_id FROM sessions WHERE installation_id = ? LIMIT 2").all(config.installationId);
        if (bots.length === 1) botId = bots[0].bot_id;
      }
    } finally { db.close(); }
    return addMemberDisplayNames(stats, botId);
  }
  if (!["modelCatalog", "memberAccess", "codexQuota"].includes(command)) throw Error();
  const { CodexAppServerClient } = await bridge("adapters/codex/client");
  const { createLogger } = await bridge("utils/logger");
  if (command === "memberAccess") {
    const { verifySharedAccess } = await bridge("runtime/member-agent");
    const { assistantScope } = await bridge("domain/assistant");
    const access = await verifySharedAccess(config, createLogger("silent"));
    const db = new DatabaseSync(path.join(config.stateDir, "bridge.sqlite"), { readOnly: true });
    try {
      return { ...access, calls: recentSharedCalls(db, config.installationId, assistantScope(config), config.members.sharing.tools) };
    } finally { db.close(); }
  }
  const client = new CodexAppServerClient(config, createLogger("silent"), { providerOnly: true });
  try {
    await client.start();
    if (command === "codexQuota") return codexQuotaSnapshot(await client.readAccountRateLimits());
    if (command === "modelCatalog") {
      return (await client.listModels()).map(m => ({
        id: m.id, model: m.model, name: m.displayName, isDefault: m.isDefault,
        efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort),
        serviceTiers: m.serviceTiers?.map(({ id, name, description }) => ({ id, name, description })),
      }));
    }
  } finally { await client.stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let message = "读取控制台数据失败，请同步后重试。";
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const request = JSON.parse(input);
    const { command, revision } = request;
    if (process.argv[2] !== "--config" || !dist) throw Error();
    const { loadConfig } = await bridge("config/load");
    const config = await loadConfig(process.argv[3], { createStateDir: false, validatePaths: false });
    if (config.revision !== revision) {
      message = "正式配置已更新，请先同步控制台。";
      throw Error();
    }
    if (command === "memberAccess") message = "未能读取工具清单。请检查本机 Codex 和已启用的查询服务。";
    if (command === "privateChatSummary") message = "无法读取本机当前范围的私聊统计，请核对服务版本和数据后重试。";
    if (command === "modelCatalog") message = "模型清单暂不可用，请检查本机 Codex 状态后刷新。原设置已保留。";
    if (command === "codexQuota") message = "暂时无法读取额度。请检查本机 Codex 登录及网络后刷新。";
    process.stdout.write(JSON.stringify({ ok: true, data: await read(command, config, request) }));
  } catch (error) {
    if (error instanceof AmbiguousBotError) message = error.message;
    process.stdout.write(JSON.stringify({ ok: false, error: { code: "READ_FAILED", message } }));
    process.exitCode = 1;
  }
}
