import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { addMemberDisplayNames, recentSharedCalls, codexQuotaSnapshot, memberMetrics, privateChatSummary, privateChatOwners } from "../control-app/ConsoleRead.mjs";

test("最近会话只用于同一机器人的唯一单聊 UserID，保留统计归属和无命中回退", async () => {
  const users = ["exact", "same-name", "ambiguous", "group-only", "CASE", "blank"].map(senderId => ({ senderId, totalTokens: 42 }));
  const stats = { completed: 6, usage: { users } };
  const calls = [];
  const read = async args => {
    calls.push(args.join(" "));
    if (args[0] === "auth") return "Status: Authorized\nBot ID: bot-fixture\n";
    return JSON.stringify({ sessions: [
      { chat_type: "group", chat_id: "exact", chat_name: "同标识群聊" },
      { chat_type: "single", chat_id: "exact", chat_name: " 验收同名 " },
      { chat_type: "single", chat_id: "same-name", chat_name: "验收同名" },
      { chat_type: "single", chat_id: "ambiguous", chat_name: "甲" },
      { chat_type: "single", chat_id: "ambiguous", chat_name: "乙" },
      { chat_type: "group", chat_id: "group-only", chat_name: "仅有群聊" },
      { chat_type: "single", chat_id: "case", chat_name: "大小写不符" },
      { chat_type: "single", chat_id: "blank", chat_name: " " },
    ] });
  };
  const result = await addMemberDisplayNames(stats, "bot-fixture", read);
  assert.deepEqual(calls, ["auth show", "message aibot sessions list", "auth show"]);
  assert.deepEqual(result.usage.users, [
    { ...users[0], displayName: "验收同名" }, { ...users[1], displayName: "验收同名" }, ...users.slice(2),
  ]);
  assert.equal(users[0].displayName, undefined);
});

test("无用量、机器人不匹配、授权变化或接口失败时保留原统计", async () => {
  const stats = { usage: { users: [{ senderId: "member-a", totalTokens: 42 }] } };
  const empty = { usage: { users: [] } };
  const unreachable = () => assert.fail("不应查询企微");
  assert.equal(await addMemberDisplayNames(empty, "bot-fixture", unreachable), empty);
  assert.equal(await addMemberDisplayNames(stats, null, unreachable), stats);

  const readCases = [
    ["Status: Authorized\nBot ID: wrong-bot", 1],
    ["Status: Unauthorized\nBot ID: bot-fixture", 1],
    ["Status: Authorized\nBot ID: bot-fixture", 3],
  ];
  for (const [firstReply, count] of readCases) {
    let calls = 0;
    const read = async () => {
      calls++;
      if (calls === 1) return firstReply;
      if (calls === 2) return JSON.stringify({ sessions: [{ chat_type: "single", chat_id: "member-a", chat_name: "验收甲" }] });
      if (calls === 3) return "Status: Authorized\nBot ID: wrong-bot";
      assert.fail("不得再次查询");
    };
    assert.equal(await addMemberDisplayNames(stats, "bot-fixture", read), stats);
    assert.equal(calls, count);
  }
  assert.equal(await addMemberDisplayNames(stats, "bot-fixture", async args => {
    if (args[0] === "auth") return "Status: Authorized\nBot ID: bot-fixture";
    throw Error("网络不可用");
  }), stats);
});

test("仅展示当前安装、当前共享范围与已核实定义匹配的最近调用，不暴露工具数据", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id, installation_id, project_alias, sender_id, channel_key, session_alias, lifecycle_state, active_workspace_id);
    CREATE TABLE tasks(id, session_id, project_alias, mode, sender_id);
    CREATE TABLE audit_events(id INTEGER PRIMARY KEY, event_type, task_id, created_at, detail_json);
    INSERT INTO sessions VALUES (1,'here','allowed','a','a','member-one','ACTIVE',NULL),
      (2,'other','allowed','a','a','member-one','ACTIVE',NULL), (3,'here','old','a','a','member-one','ACTIVE',NULL),
      (4,'here','allowed','a','group','member-one','ACTIVE',NULL);
    INSERT INTO tasks VALUES (1,1,'allowed','analyze','a'),(2,2,'allowed','analyze','a'),(3,3,'old','analyze','a'),
      (4,1,'allowed','edit','a'),(5,1,'allowed','analyze','other'),(6,4,'allowed','analyze','a');`);
  const insert = db.prepare("INSERT INTO audit_events(event_type,task_id,created_at,detail_json) VALUES ('member.tool.called',?,?,?)");
  for (const id of [1, 2, 3, 4, 5, 6]) {
    for (const pin of ["current", "retired"]) for (const key of ["book/find", "book/unshared"]) {
      for (const completed of [false, true]) insert.run(id, "record-" + id + "-" + pin,
        JSON.stringify({ key, pin, completed, private: "must not leave" }));
    }
  }
  insert.run(1, "corrupt", "broken");
  assert.deepEqual(recentSharedCalls(db, "here", "allowed", { "book/find": "current" }),
    [{ key: "book/find", at: "record-1-current", completed: true }]);
  assert.deepEqual(recentSharedCalls(db, "here", "allowed", {}), []);
});

test("只统计当前安装的私聊任务，超时计入失败，未执行、取消和排队不计入平均耗时", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id, installation_id, session_alias, sender_id);
    CREATE TABLE tasks(session_id, sender_id, status, phase, started_at, finished_at);
    INSERT INTO sessions VALUES ('a','here','member-default','a'),('b','here','member-more','b'),
      ('owner','here','default','owner'),('else','other','member-default','else');`);
  const add = db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?)");
  const start = "2026-12-04T00:00:00.000Z";
  const finish = "2026-12-04T00:00:10.000Z";
  add.run("a","a","SUCCEEDED","已完成",start,finish);
  add.run("b","b","FAILED","回复超时",start,"2026-12-04T00:00:20.000Z");
  add.run("a","a","FAILED","准备失败",null,finish);
  add.run("b","b","CANCELLED","已取消",start,finish);
  add.run("a","a","QUEUED","排队中",null,null);
  for (const [session,sender] of [["owner","owner"],["else","else"],["a","b"]]) {
    add.run(session,sender,"FAILED","任务超时",start,finish);
  }
  db.exec("PRAGMA query_only=ON");
  assert.deepEqual(memberMetrics(db, "here"), {completed:3, failed:2, timedOut:1, averageSeconds:15, usage:null});
  assert.deepEqual(memberMetrics(db, "empty"), {completed:0, failed:0, timedOut:0, averageSeconds:null, usage:null});
});

test("按人汇总各回合已观测的用量，失败和取消的实际消耗也计入", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id, installation_id, session_alias, sender_id);
    CREATE TABLE tasks(id, session_id, sender_id, status, phase, started_at, finished_at, created_at);
    CREATE TABLE member_turn_usage(task_id, input_tokens, cached_input_tokens, output_tokens, total_tokens,
      has_measured_usage, is_partial, observed_at);
    INSERT INTO sessions VALUES ('a','here','member-default','a'),('b','here','member-default','b'),
      ('c','here','member-default','c'),
      ('owner','here','default','owner'),('else','other','member-default','else');
    INSERT INTO tasks VALUES
      ('a1','a','a','CANCELLED','已取消',NULL,NULL,'2026-12-06T01:00:00.000Z'),
      ('a2','a','a','FAILED','失败',NULL,NULL,'2026-12-06T02:00:00.000Z'),
      ('b1','b','b','SUCCEEDED','完成',NULL,NULL,'2026-12-06T00:00:00.000Z'),
      ('c1','c','c','SUCCEEDED','完成',NULL,NULL,'2026-12-06T00:00:00.000Z'),
      ('owner1','owner','owner','SUCCEEDED','完成',NULL,NULL,'2026-11-01T00:00:00.000Z'),
      ('else1','else','else','SUCCEEDED','完成',NULL,NULL,'2026-11-01T00:00:00.000Z'),
      ('wrong','b','a','SUCCEEDED','完成',NULL,NULL,'2026-11-01T00:00:00.000Z');
    INSERT INTO member_turn_usage VALUES
      ('a1',10,0,2,12,1,0,'2026-12-06T01:00:10.000Z'),
      ('a1',20,15,5,25,1,0,'2026-12-06T01:00:20.000Z'),
      ('a2',30,27,4,34,1,1,'2026-12-06T02:00:10.000Z'),
      ('b1',18,0,2,20,1,0,'2026-12-06T00:00:10.000Z'),
      ('c1',0,0,0,0,0,1,'2026-12-06T00:00:00.000Z'),
      ('owner1',100,80,25,125,1,0,'2026-11-01T00:00:00.000Z'),
      ('else1',100,80,25,125,1,0,'2026-11-01T00:00:00.000Z'),
      ('wrong',100,80,25,125,1,0,'2026-11-01T00:00:00.000Z');
    PRAGMA query_only=ON;`);
  assert.deepEqual(memberMetrics(db, "here").usage, {
    recordedSince: "2026-12-06T00:00:10.000Z", incompleteTurnCount: 2,
    users: [
      { senderId: "a", taskCount: 2, turnCount: 3, incompleteTurnCount: 1, inputTokens: 60, cachedInputTokens: 42, outputTokens: 11, totalTokens: 71 },
      { senderId: "b", taskCount: 1, turnCount: 1, incompleteTurnCount: 0, inputTokens: 18, cachedInputTokens: 0, outputTokens: 2, totalTokens: 20 },
    ],
  });
  assert.deepEqual(memberMetrics(db, "empty").usage, { users: [], recordedSince: null, incompleteTurnCount: 0 });
});

test("额度只展示返回的窗口，兼容多个额度池和未知重置时间", () => {
  const now = new Date("2026-12-07T05:44:22.000Z");
  const weekly = { usedPercent: 57, windowDurationMins: 10_080, resetsAt: 1_797_010_303 };
  const secondary = { usedPercent: 0, windowDurationMins: null, resetsAt: null };
  const snapshot = codexQuotaSnapshot({
    accountId: "ignored",
    rateLimits: { limitId: "codex", primary: weekly },
    rateLimitsByLimitId: {
      special: { limitName: "独立模型", primary: { usedPercent: 103.2, windowDurationMins: 300, resetsAt: null } },
      codex: { limitId: "codex", primary: weekly, secondary, credits: { balance: "ignored" } },
      unknown: { primary: { usedPercent: undefined } },
    },
  }, now);
  assert.deepEqual(snapshot, { fetchedAt: now.toISOString(), windows: [
    { limitId: "codex", limitName: null, window: "primary", ...weekly },
    { limitId: "codex", limitName: null, window: "secondary", ...secondary },
    { limitId: "special", limitName: "独立模型", window: "primary", usedPercent: 103.2, windowDurationMins: 300, resetsAt: null },
  ] });
  assert.deepEqual(codexQuotaSnapshot({ rateLimits: { primary: null } }, now).windows, []);
  assert.equal(codexQuotaSnapshot({ rateLimits: { primary: weekly } }, now).windows[0].limitId, "codex");
});

const chatOptions = { installationId: "this-install", projectAlias: "assistant-native-" + "a".repeat(24), enabled: true, artifactDays: 7 };
const before = "2026-12-05T12:00:00.000Z";
const at = "2026-12-12T12:00:00.000Z";
const after = "2026-12-13T12:00:00.000Z";
const emptyFiles = { count: 0, bytes: 0, expired: 0, nextExpiryAt: null };
const emptyTasks = { total: 0, active: 0, queued: 0, waiting: 0, failed: 0, succeeded: 0, cancelled: 0, needsAttention: 0, averageSeconds: null };

// Sensitive columns are deliberately absent. A query that attempts to read
// messages, names, paths, results or attachment content must fail this fixture.
function summaryFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id PRIMARY KEY, installation_id, bot_id, sender_id, channel_key, project_alias,
      session_alias, lifecycle_state, active_workspace_id, created_at, updated_at);
    CREATE TABLE tasks(id PRIMARY KEY, session_id, sender_id, project_alias, mode, status,
      created_at, updated_at, started_at, finished_at, phase, delivery_status);
    CREATE TABLE attachments(session_id, sender_id, task_id, size_bytes, expires_at);
    CREATE TABLE artifacts(task_id, size_bytes, created_at);`);
  const session = (id, sender, {
    bot = "bot-fixture", channel = sender, scope = chatOptions.projectAlias, alias = "member-default",
    installation = chatOptions.installationId, state = "ACTIVE", workspace = null, touched = before,
  } = {}) => db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, installation, bot, sender, channel, scope, alias, state, workspace, touched, touched);
  const job = (id, sid, sender, status, { scope = chatOptions.projectAlias, mode = "analyze",
    touched = before, started = null, finished = null, phase = null, delivery = null } = {}) => db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(id, sid, sender, scope, mode, status, touched, touched, started, finished, phase, delivery);
  const read = (query = {}, options = chatOptions) => {
    db.exec("PRAGMA query_only=ON");
    return privateChatSummary(db, options, query, new Date(at));
  };
  return { db, session, job, read };
}

test("私聊名称按同一机器人、当前范围与单聊标识精确匹配，仅输出短引用及名称", async t => {
  const { db, session, read } = summaryFixture(t);
  session("s1", "sender-a");
  session("s2", "sender-a");
  session("s3", "sender-b");
  session("s4", "sender-c");
  session("s5", "sender-d");
  session("s6", "sender-e");
  session("s7", "sender-f");
  session("s8", "sender-g");
  session("s9", "sender-archived", { state: "ARCHIVED" });
  session("s10", "sender-unshared", { scope: "assistant-native-" + "b".repeat(24) });
  const page = read();
  const counts = new Map();
  for (const row of page.sessions) counts.set(row.ownerRef, (counts.get(row.ownerRef) ?? 0) + 1);
  const lookup = async args => {
    if (args[0] === "auth") return "Status: Authorized\nBot ID: bot-fixture";
    assert.deepEqual(args, ["message", "aibot", "sessions", "list"]);
    return JSON.stringify({ sessions: [
      ["sender-a", " 林晓 "], ["sender-b", "林晓"], ["sender-c", "陈晨"], ["sender-c", "冲突"],
      ["sender-d", "群聊", "group"], ["sender-e", "sender-e"], ["sender-f", "首行\n二行"],
      ["sender-G", "大小写不符"], ["sender-archived", "归档"], ["sender-unshared", "越界"],
    ].map(([chat_id, chat_name, chat_type = "single"]) => ({ chat_id, chat_name, chat_type })) });
  };
  const names = await privateChatOwners(db, chatOptions, lookup);
  assert.deepEqual(Object.values(names), ["林晓", "林晓"]);
  assert.deepEqual(Object.keys(names).map(key => counts.get(key)).sort(), [1, 2]);
  assert(!JSON.stringify(names).includes("sender-"));
  assert.equal(JSON.stringify(page).includes("林晓"), false);
  assert.equal(db.isTransaction, false);
});

test("私聊归属没有可用的同机器人单聊名称时只保留本地统计", async t => {
  const { db, session } = summaryFixture(t);
  let calls = 0;
  const offline = async () => { calls++; throw Error("offline"); };
  assert.deepEqual(await privateChatOwners(db, chatOptions, offline), {});
  session("s1", "sender-a");
  assert.deepEqual(await privateChatOwners(db, chatOptions, offline), {});
  assert.deepEqual(await privateChatOwners(db, chatOptions, async () => "Status: Authorized\nBot ID: wrong"), {});
  let auth = 0;
  assert.deepEqual(await privateChatOwners(db, chatOptions, async args => args[0] === "auth"
    ? "Status: Authorized\nBot ID: " + (++auth === 1 ? "bot-fixture" : "other")
    : JSON.stringify({ sessions: [{ chat_type: "single", chat_id: "sender-a", chat_name: "甲" }] })), {});
  session("s2", "sender-b", { bot: "other" });
  assert.deepEqual(await privateChatOwners(db, chatOptions, offline), {});
  assert.equal(calls, 1);
});

test("私聊汇总只统计本安装、唯一机器人及当前权限范围的本人只读任务与文件", t => {
  const { db, session, job, read } = summaryFixture(t);
  session("current","sender-fixture");
  job("good","current","sender-fixture","SUCCEEDED", { touched: at, started: before, finished: "2026-12-05T12:00:09.000Z" });
  job("err","current","sender-fixture","FAILED", { touched: at, started: before, finished: "2026-12-05T12:00:03.000Z" });
  job("cancel","current","sender-fixture","CANCELLED", { started: before, finished: at });
  job("bad-sender","current","other","FAILED");
  job("bad-scope","current","sender-fixture","FAILED", { scope: "SRM" });
  job("bad-mode","current","sender-fixture","FAILED", { mode: "edit" });
  for (const [id, fields] of [
    ["history", { scope: "SRM" }], ["previous-grant", { scope: "assistant-native-" + "b".repeat(24) }],
    ["other-install", { installation: "elsewhere", bot: "bot-other" }], ["owner", { alias: "default" }],
    ["group", { channel: "group" }], ["workspace", { workspace: "other" }], ["archived", { state: "ARCHIVED" }],
  ]) {
    session(id,"other",fields);
    job(id,id,"other","RUNNING");
    db.prepare("INSERT INTO attachments VALUES(?,?,NULL,999,?)").run(id,"other",at);
    db.prepare("INSERT INTO artifacts VALUES(?,999,?)").run(id,before);
  }
  db.exec(`INSERT INTO attachments VALUES
      ('current','sender-fixture',NULL,100,'${at}'),('current','sender-fixture','good',40,'${after}'),
      ('current','sender-fixture','bad-sender',999,'${at}'),('current','other',NULL,999,'${at}'),
      ('current','sender-fixture','history',999,'${at}');
    INSERT INTO artifacts VALUES ('good',10,'${before}'), ('good',30,'2026-12-06T12:00:00.000Z'),
      ('bad-sender',999,'${at}'), ('bad-mode',999,'${at}'), ('bad-scope',999,'${at}');`);
  const result = read();
  assert.equal(result.fetchedAt, at);
  assert.equal(result.enabled, true);
  assert.equal(result.totalSessions, 1);
  assert.equal(result.totalUsers, 1);
  assert.deepEqual(result.tasks, { ...emptyTasks, total: 3, failed: 1, cancelled: 1, succeeded: 1, averageSeconds: 6 });
  assert.deepEqual(result.attachments, { count: 2, bytes: 140, expired: 1, nextExpiryAt: after });
  assert.deepEqual(result.artifacts, { count: 2, bytes: 40, expired: 1, nextExpiryAt: after });
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].lastActivityAt, at);
  assert.equal(result.sessions[0].latestStatus, "FAILED");
  for (const key of ["tasks", "attachments", "artifacts"]) assert.deepEqual(result.sessions[0][key], result[key]);
  assert.doesNotMatch(JSON.stringify(result), /sender-fixture|bot-fixture|this-install|assistant-|current|good|member-default/);
  assert.equal(db.prepare("PRAGMA query_only").get().query_only, 1);
});

test("会话以任务状态和独立交付状态为准，隐藏任意阶段正文", t => {
  const { session, job, read } = summaryFixture(t);
  for (const key of ["active", "queued", "blocked", "confirm", "done"]) session(key, key);
  job("waiting", "active", "active", "RUNNING");
  job("later", "active", "active", "QUEUED", { touched: at });
  job("queued-job", "queued", "queued", "QUEUED");
  job("previous", "queued", "queued", "SUCCEEDED", { touched: at });
  job("blocked-job", "blocked", "blocked", "SUCCEEDED", { phase: "流程受阻", delivery: "FAILED" });
  job("confirm-job", "confirm", "confirm", "SUCCEEDED", { phase: "流程等待确认", delivery: "UNCERTAIN" });
  job("other", "done", "done", "SUCCEEDED", { phase: "sensitive-phase-text" });
  const result = read();
  assert.deepEqual(result.sessions.map(s => s.latestStatus),
    ["RUNNING", "QUEUED", "SUCCEEDED", "SUCCEEDED", "SUCCEEDED"]);
  assert.equal(result.tasks.needsAttention, 2);
  assert.equal(result.tasks.succeeded, 4);
  assert.equal(result.tasks.queued, 2);
  assert.doesNotMatch(JSON.stringify(result), /sensitive-phase-text|流程受阻|流程等待确认/);
});

test("分页优先显示活动和排队，其余按时间稳定排序，汇总始终覆盖整个范围", t => {
  const { db, session, job, read } = summaryFixture(t);
  session("active","first");
  session("queued","second");
  session("done","first", { touched: at });
  session("blocked","third", { touched: at });
  job("first-task","active","first","RUNNING");
  job("second-task","queued","second","QUEUED");
  job("done-task","done","first","SUCCEEDED");
  job("review-task","blocked","third","NEEDS_RECONCILIATION");
  db.prepare("INSERT INTO artifacts VALUES('done-task',80,?)").run(before);
  const a = read({ pageSize: 2 });
  const b = read({ page: 2, pageSize: 2 });
  assert.equal(a.totalSessions, 4);
  assert.equal(a.totalUsers, 3);
  assert.deepEqual(a.tasks, { ...emptyTasks, total: 4, active: 1, queued: 1, succeeded: 1, needsAttention: 1 });
  assert.deepEqual(a.tasks, b.tasks);
  assert.deepEqual(a.artifacts, b.artifacts);
  assert.deepEqual(a.sessions.map(s => s.latestStatus), ["RUNNING", "QUEUED"]);
  assert.deepEqual(b.sessions.map(s => s.latestStatus), ["NEEDS_RECONCILIATION", "SUCCEEDED"]);
  assert.equal(a.sessions[0].ownerRef, b.sessions[1].ownerRef);
  assert.notEqual(a.sessions[0].ownerRef, a.sessions[1].ownerRef);
  assert.equal(new Set([...a.sessions, ...b.sessions].map(s => s.id)).size, 4);
  assert.deepEqual(a.sessions[0].artifacts, emptyFiles);
  assert.equal(b.sessions[1].artifacts.bytes, 80);
  assert.deepEqual(read({ page: 3, pageSize: 2 }), { ...b, page: 3, sessions: [] });
  assert.deepEqual(read({ pageSize: 2 }), a);
});

test("区分空数据、未知状态、异常大小或期限与关闭接收，禁止透传自由文本", t => {
  const { db, session, job, read } = summaryFixture(t);
  const other = { ...chatOptions, installationId: "absent" };
  session("with-unknowns","person", { touched: "not-a-date" });
  job("unknown","with-unknowns","person","unsafe-value", { touched: "unsafe-value" });
  db.exec("INSERT INTO attachments VALUES ('with-unknowns','person',NULL,-1,'unsafe-value');");
  assert.deepEqual(read({}, other), { enabled: true, page: 1, pageSize: 20, fetchedAt: at, totalSessions: 0,
    totalUsers: 0, tasks: emptyTasks, sessions: [], attachments: emptyFiles, artifacts: emptyFiles });
  const result = read({}, { ...chatOptions, enabled: false });
  assert.equal(result.enabled, false);
  assert.deepEqual(result.attachments, { count: 1, bytes: null, expired: null, nextExpiryAt: null });
  assert.equal(result.sessions[0].latestStatus, null);
  assert.equal(result.sessions[0].lastActivityAt, null);
  assert.doesNotMatch(JSON.stringify(result), /unsafe-value|not-a-date/);
});

test("同安装多机器人、旧表不兼容及越界参数不回退到全库或伪装为零", t => {
  const { db, session, read } = summaryFixture(t);
  session("active", "first");
  session("other", "second", { bot: "another-bot", scope: "SRM" });
  assert.throws(() => read(), /无法唯一确认/);
  for (const query of [{ page: 0 }, { page: 1.5 }, { page: "1" }, { pageSize: -1 }, { pageSize: 51 }]) {
    assert.throws(() => read(query), /无效的私聊汇总参数/);
  }
  assert.throws(() => read({}, { ...chatOptions, projectAlias: "SRM" }), /无效的私聊汇总参数/);
  assert.equal(db.isTransaction, false);
  const old = new DatabaseSync(":memory:");
  t.after(() => old.close());
  assert.throws(() => privateChatSummary(old, chatOptions), /no such table/);
});

test("追问释放名额，只显示本人当前版本的回执、校验状态与耗时，不泄露原文或路径", t => {
  const { db, session, job, read } = summaryFixture(t);
  session("session-sensitive", "owner-sensitive");
  job("pending-sensitive", "session-sensitive", "owner-sensitive", "WAITING_INPUT");
  job("done-sensitive", "session-sensitive", "owner-sensitive", "SUCCEEDED", { finished: at });
  job("other-sensitive", "session-sensitive", "other-owner", "SUCCEEDED", { finished: at });
  db.exec(`ALTER TABLE tasks ADD COLUMN input_revision INTEGER DEFAULT 1;
    UPDATE tasks SET delivery_status='UNCERTAIN' WHERE status='SUCCEEDED';
    ALTER TABLE artifacts ADD COLUMN input_revision INTEGER DEFAULT 1;
    ALTER TABLE artifacts ADD COLUMN id TEXT;
    ALTER TABLE artifacts ADD COLUMN mime_type TEXT;
    ALTER TABLE artifacts ADD COLUMN delivery_status TEXT;
    ALTER TABLE artifacts ADD COLUMN verified_bytes INTEGER;
    CREATE TABLE member_replies(task_id,revision,received_ms,expires_ms,cli_version);
    CREATE TABLE delivery_attempts(id,task_id,input_revision,artifact_id,outcome,duration_ms,channel_kind,intent_id);
    CREATE TABLE file_transfer_events(attempt_id,stage,wait_ms,elapsed_ms,outcome);
    INSERT INTO member_replies VALUES ('pending-sensitive',1,1000,2000,'0.177.3'),('done-sensitive',1,2300,NULL,'private-path');
    INSERT INTO artifacts VALUES ('done-sensitive',200,'${at}',0,'old','text/plain','FAILED',0),
      ('done-sensitive',240,'${at}',1,'new','application/pdf','UNCERTAIN',1),
      ('other-sensitive',880,'${at}',1,'other','text/plain','DELIVERED',1);
    INSERT INTO delivery_attempts VALUES ('a','done-sensitive',1,NULL,'ACKED',500,'reply-final','done-sensitive:reply:1:final'),
      ('b','done-sensitive',1,'new','UNCERTAIN',33100,'reply-file','file-sensitive'),
      ('c','done-sensitive',1,NULL,'REJECTED',700,'file-notice','done-sensitive:reply:1:final:file-notice');
    INSERT INTO file_transfer_events VALUES ('b','finish',30000,250,'confirmed'),('b','message',30000,30001,'failed');`);
  const result = read();
  assert.equal(result.tasks.active, 0);
  assert.equal(result.tasks.waiting, 1);
  const [waiting, finished] = result.sessions[0].recent;
  assert.equal(waiting.cliVersion, "0.177.3");
  assert.equal(waiting.expiresMs, 2000);
  assert.equal(finished.cliVersion, null);
  assert.equal(finished.files.length, 1);
  assert.ok(!('contextBytes' in finished));
  assert.equal(finished.textReceipt, "ACKED");
  assert.deepEqual(finished.files[0], { id: finished.files[0].id, kind: "PDF", bytes: 240, status: "UNCERTAIN",
    receipt: "UNCERTAIN", attempts: 1, stage: "message", durationMs: 33100, elapsedMs: 30001, waitMs: 30000, reviewed: true, canCollect: true });
  assert.doesNotMatch(JSON.stringify(result), /sensitive|private-path|other-owner/);
});
