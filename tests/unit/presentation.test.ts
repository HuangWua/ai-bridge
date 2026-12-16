import assert from "node:assert/strict";
import test from "node:test";
import { buildWeComTaskCard } from "../legacy/testing/card-fixtures.js";
import { messageDesignDefaults } from "../../src/storage/task-snapshot.js";
import { assistantScope } from "../../src/domain/assistant.js";
import type { TaskRecord } from "../../src/domain/types.js";
import { compactCatalogDescription, shouldDeliverResultFile, summarizeResult, taskDisplaySummary, taskDisplayTitle } from "../legacy/presentation/content.js";
import { publicErrorMessage } from "../legacy/presentation/errors.js";
import { renderFinalDelivery, renderFinalMessage, renderProgressMessage, renderStreamingAnswer, renderTaskSnapshot, taskProgress } from "../legacy/presentation/markdown.js";
import { planDelivery } from "../legacy/presentation/message-policy.js";
import { resolveTaskMessageSnapshot } from "../legacy/presentation/message-routing.js";
import { renderProgress } from "../legacy/progress/reporter.js";
import { renderActionReceiptCard, renderTaskCard, renderTaskEntryCard, renderTaskStatusCard } from "../legacy/presentation/task-card.js";
import { taskStatusTone, themeToken } from "../legacy/presentation/theme.js";
import { testConfig } from "../legacy/config.js";

function hasCollapsingLineBreak(value: string): boolean {
  const lines = value.split("\n");
  return lines.some((line, index) => line !== "" && lines[index + 1] !== "" && index < lines.length - 1 && !line.endsWith("  "));
}

test("task presentation combines a lifecycle card with Markdown progress", () => {
  const progress = {
    taskId: "T-CARD-1",
    projectAlias: "bridge",
    status: "QUEUED" as const,
    phase: "等待单智能体执行",
    mode: "edit" as const,
    model: "gpt-test",
    reasoningEffort: "high",
  };
  const card = renderTaskCard(progress);
  const wecomCard = buildWeComTaskCard(card);
  assert.equal(wecomCard.card_type, "text_notice");
  assert.equal(wecomCard.task_id, "T-CARD-1");
  assert.equal(wecomCard.main_title?.title, "⏳ 任务已受理");
  assert.equal(wecomCard.main_title?.desc, "bridge · 隔离修改");
  assert.equal(wecomCard.source?.desc_color, 1);
  assert.equal(wecomCard.source?.desc, "AI Bridge · 任务进度");
  assert.deepEqual(wecomCard.card_action, { type: 1, url: "https://work.weixin.qq.com/?from=openApi" });
  assert.equal(wecomCard.horizontal_content_list?.length, 2);
  assert.equal(wecomCard.horizontal_content_list?.find((field) => field.keyname === "配置")?.value, "gpt-test · 深入");
  const markdown = renderProgress(progress);
  assert.match(markdown, /\*\*⏳ 任务已受理\*\*/);
  assert.match(markdown, /等待单智能体执行/);
  assert.match(markdown, /隔离修改/);
  assert.match(markdown, /gpt-test/);
  assert.match(markdown, /推理 深入/);
  assert.equal(hasCollapsingLineBreak(markdown), false);
});

test("private receipts stay static while the live message shows queue details", () => {
  const progress = {
    taskId: "T-RECEIPT", projectAlias: assistantScope(testConfig("/tmp/presentation", "/tmp/presentation-state")),
    status: "QUEUED" as const, phase: "排队中", detail: "已排队，正在等待执行名额", mode: "analyze" as const,
  };
  assert.match(renderProgressMessage(progress, true, messageDesignDefaults.stream), /已排队，正在等待执行名额/u);
  for (const density of ["compact", "comfortable"] as const) {
    const profile = { ...messageDesignDefaults.cards, density, showProject: false, showExecution: false };
    const receipt = buildWeComTaskCard(renderTaskCard(progress, { profile }));
    assert.equal(receipt.source?.desc, "AI Bridge · 任务进度");
    assert.equal(receipt.main_title?.title, "⏳ 任务已受理");
    assert.equal(receipt.main_title?.desc, "AI Bridge 任务");
    assert.equal(receipt.sub_title_text, density === "compact" ? "受理回执，不自动刷新。" : "此卡仅确认受理。后续进度和结果请查看对话。");
    assert.doesNotMatch(JSON.stringify(receipt), /Codex|assistant-|正在执行|排队中|正在等待/iu);
    assert.equal(receipt.button_list, undefined);
  }
  const active = renderTaskCard({ ...progress, status: "RUNNING", phase: "正在分析", detail: "正在处理附件" });
  assert.equal(active.title, "⏳ 正在执行");
  assert.equal(active.description, "正在处理附件");
});

test("empty task labels and action receipts use the service brand", () => {
  assert.equal(taskDisplayTitle(null), "AI Bridge 任务");
  assert.equal(taskDisplaySummary("  "), "AI Bridge 任务");
  const receipt = renderActionReceiptCard({
    cardId: "C-RECEIPT", title: "操作已收到", status: "已受理", description: "请查看对话", tone: "neutral",
  });
  assert.equal(receipt.subtitle, "AI Bridge");
  assert.equal(buildWeComTaskCard(receipt).source?.desc, "AI Bridge · 企微助手");
});

test("任务标题和卡片在截短前隐藏凭据、本机路径及链接目标，保留原始问题", () => {
  const prompt = "核对 token=EXAMPLE [报表](file:///tmp/private.csv) /Users/example/report";
  const progress = { taskId: "T-CHAT", projectAlias: "assistant-test", prompt, status: "RUNNING" as const, phase: "正在分析" };
  for (const text of [
    renderProgressMessage(progress, true, messageDesignDefaults.stream),
    renderFinalMessage(progress, "已核对", true, messageDesignDefaults.stream),
    renderTaskCard(progress, { profile: messageDesignDefaults.cards }).description,
  ]) {
    assert.match(text, /核对.*报表/u);
    assert.doesNotMatch(text, /EXAMPLE|file:|\/tmp\/|\/Users\/|\]\(/u);
  }
  assert.equal(progress.prompt, prompt);
});

test("旧版内联回复和文件摘要都移除本地链接及不安全嵌入，保留公开链接", () => {
  const text = "[公开说明](https://example.org/doc)\n[本地文件](file:///tmp/private.md)\n<script>PRIVATE</script>";
  for (const resultAsFile of [false, true]) {
    const chat = renderFinalDelivery("T-CHAT", text, [], { resultAsFile, byteBudget: 4096, routingMode: "historical" });
    assert.match(chat, /\[公开说明\]\(https:\/\/example\.org\/doc\)/u);
    assert.doesNotMatch(chat, /file:|\/tmp\/|script|PRIVATE/u);
  }
});

test("private chat messages and cards hide the policy namespace without changing task identity", () => {
  const config = testConfig("/tmp/presentation", "/tmp/presentation-state");
  const scope = assistantScope(config);
  const timestamp = "2026-12-12T00:00:00.000Z";
  const task: TaskRecord = {
    id: "T-CHAT", sessionId: "S-CHAT", senderId: "user", projectAlias: scope, prompt: "生成报告", mode: "analyze",
    status: "SUCCEEDED", phase: "执行完成", codexThreadId: null, codexTurnId: null, model: null, reasoningEffort: null,
    configRevision: 1, policyDigest: "test-policy", worktreePath: null, worktreeBaseCommit: null,
    resultText: "完成", errorText: null, deliveryStatus: "DELIVERED",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
  };
  const progress = taskProgress(task);
  const snapshot = resolveTaskMessageSnapshot(config);
  for (const profile of [undefined, snapshot.profile]) {
    const options = { cardId: "C-CHAT", profile: profile?.cards };
    const card = renderTaskCard(progress, options);
    const entry = renderTaskEntryCard(progress, { ...options, actions: [] });
    const status = renderTaskStatusCard(profile ? { ...task, messageSnapshot: snapshot } : task, options);
    for (const text of [
      renderProgressMessage(progress, true, profile?.stream),
      renderStreamingAnswer(progress, "处理中", false, true, profile?.stream),
      renderFinalMessage(progress, "已完成", true, profile?.stream),
      renderTaskSnapshot(task),
      ...[card, entry, status].map(item => JSON.stringify(buildWeComTaskCard(item))),
    ]) {
      assert.doesNotMatch(text, /assistant-|项目/u);
      assert.match(text, /企微私聊/u);
    }
  }
  assert.equal(progress.projectAlias, scope);
  assert.equal(task.projectAlias, scope);
});

test("designer cards can move long task summaries into bounded descriptions", () => {
  const prompt = "请梳理当前项目中所有消息发送路径并形成一份详细、清晰且可以直接执行的检查清单";
  const progress = {
    taskId: "T-COPY-1", projectAlias: "bridge", prompt, status: "RUNNING" as const,
    phase: "正在分析消息与卡片路径", mode: "analyze" as const, model: "gpt-test", reasoningEffort: "high",
  };
  const descriptionProfile = {
    ...messageDesignDefaults.cards,
    promptPlacement: "description" as const,
    descriptionMaxChars: 72,
  };
  const descriptionCard = renderTaskEntryCard(progress, {
    cardId: "C-COPY-1",
    actions: [{ key: "K_REFRESH", text: "刷新状态" }],
    profile: descriptionProfile,
  });
  assert.equal(descriptionCard.title, "任务入口");
  assert.match(descriptionCard.description, /^任务：请梳理/u);
  assert.ok([...descriptionCard.description].length <= 72);

  const titleCard = renderTaskEntryCard(progress, {
    cardId: "C-COPY-2",
    actions: [{ key: "K_REFRESH", text: "刷新状态" }],
    profile: {
      ...descriptionProfile,
      promptPlacement: "title",
      titleMaxChars: 16,
      promptOverflow: "move-to-description",
    },
  });
  assert.match(titleCard.title, /…$/u);
  assert.match(titleCard.description, /^任务：请梳理/u);
  assert.ok([...titleCard.title].length <= 16);
});

test("task snapshots use mobile paragraphs and localized delivery status", () => {
  const timestamp = "2026-09-11T06:10:41.917Z";
  const task: TaskRecord = {
    id: "T-MOBILE", sessionId: "S-MOBILE", senderId: "user", projectAlias: "bridge", prompt: "test", mode: "analyze",
    status: "SUCCEEDED", phase: "执行完成", codexThreadId: null, codexTurnId: null, model: "gpt-test", reasoningEffort: "high",
    configRevision: 1, policyDigest: "test-policy",
    worktreePath: null, worktreeBaseCommit: null, resultText: "核心结论", errorText: null, deliveryStatus: "DELIVERED",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
  };
  const markdown = renderTaskSnapshot(task);
  assert.match(markdown, /\*\*✅ 本轮回复已完成\*\*/);
  assert.match(markdown, /\*\*结果摘要\*\*  \n核心结论/);
  assert.match(markdown, /已送达/);
  assert.doesNotMatch(markdown, /DELIVERED/);
  assert.ok(markdown.indexOf("核心结论") < markdown.indexOf("任务信息"));
  assert.equal(hasCollapsingLineBreak(markdown), false);
  const card = buildWeComTaskCard(renderTaskStatusCard({ ...task, resultText: "很长的结果👩‍💻".repeat(100) }, { cardId: "C-MOBILE" }));
  assert.equal(card.emphasis_content, undefined);
  assert.match(card.main_title?.desc ?? "", /快照/);
  assert.match(card.sub_title_text ?? "", /获取完整成果：\/artifacts T-MOBILE$/);
  const queued = renderTaskStatusCard({
    ...task,
    status: "QUEUED",
    phase: "等待单智能体执行",
    resultText: null,
    finishedAt: null,
    messageSnapshot: resolveTaskMessageSnapshot(testConfig("/tmp/topic-1-1-status-project", "/tmp/topic-1-1-status-state")),
  }, {
    cardId: "C-QUEUED",
    scheduling: "队列第 1 位 · 前方 1 项 · 前方活动：等待审批/回答",
  });
  assert.equal(queued.fields.length, 3);
  assert.equal(queued.fields[0]?.key, "调度");
  assert.equal(queued.fields.find((field) => field.key === "调度")?.value, "队列第 1 位 · 前方 1 项 · 前方活动：等待审批/回答");
  assert.match(renderTaskSnapshot({ ...task, status: "QUEUED", phase: "等待单智能体执行", resultText: null }, { scheduling: "队列第 1 位" }), /调度 队列第 1 位/);
});

test("task snapshots explain the frozen single message limit without format routing", () => {
  const timestamp = "2026-09-27T06:10:41.917Z";
  const messageSnapshot = resolveTaskMessageSnapshot(testConfig("/tmp/topic-1-1-project", "/tmp/topic-1-1-state"));
  const resultText = [
    "检查完成。",
    "",
    "| A | B | C | D | E |",
    "| --- | --- | --- | --- | --- |",
    "| 1 | 2 | 3 | 4 | 5 |",
  ].join("\n");
  const task: TaskRecord = {
    id: "T-OUTPUT-PLAN", sessionId: "S-OUTPUT-PLAN", senderId: "user", projectAlias: "bridge", prompt: "检查输出策略", mode: "analyze",
    status: "SUCCEEDED", phase: "执行完成", codexThreadId: null, codexTurnId: null, model: "gpt-test", reasoningEffort: "high",
    configRevision: 7, policyDigest: "test-policy", messageSnapshot,
    worktreePath: null, worktreeBaseCommit: null, resultText, errorText: null, deliveryStatus: "DELIVERED",
    createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp, finishedAt: timestamp,
  };

  const markdown = renderTaskSnapshot(task);
  assert.match(markdown, /\*\*结果交付\*\*/u);
  assert.match(markdown, /载体 统一长度规则/u);
  assert.match(markdown, /单条消息上限 20,480 B/u);
  assert.match(markdown, /\| A \| B \| C \| D \| E \|/u);
  assert.doesNotMatch(markdown, /原因 |完整结构化内容已整理到/u);

  const shortMarkdown = renderTaskSnapshot({ ...task, id: "T-OUTPUT-INLINE", resultText: "简短结果" });
  assert.match(shortMarkdown, /载体 统一长度规则/u);
  assert.doesNotMatch(shortMarkdown, /原因 /u);
});

test("structured and long results become a mobile summary plus a result file", () => {
  const result = [
    "只读分析完成，未修改任何文件。",
    "",
    "| 目录 | 文件数 | 说明 |",
    "| --- | ---: | --- |",
    "| src | 747 | 应用实现 |",
    "| tests | 17 | 自动化测试 |",
    "",
    "```ts",
    "const wide = true;",
    "```",
  ].join("\n");
  assert.equal(shouldDeliverResultFile(result), true);
  const summary = summarizeResult(result);
  assert.match(summary, /只读分析完成/);
  assert.match(summary, /result\.md/);
  assert.doesNotMatch(summary, /\| 目录/);
  assert.doesNotMatch(summary, /const wide/);

  const delivery = renderFinalDelivery("T-RESULT", result, ["result.md"], { resultAsFile: true, byteBudget: 18_000 });
  assert.equal((delivery.match(/result\.md/gu) ?? []).length, 1);
  assert.doesNotMatch(delivery, /\| src/);

  const longPlain = Array.from({ length: 30 }, (_, index) => `第 ${index + 1} 项检查结论`).join("\n");
  assert.equal(shouldDeliverResultFile(longPlain), true);
  assert.match(summarizeResult(longPlain), /完整结果已整理到 `result\.md`/);
});

test("catalog descriptions prefer compact metadata and use a quiet bounded ellipsis", () => {
  const compact = compactCatalogDescription([
    "创建、编辑和检查 Word 文档。",
    "这是一段不会被采用的完整说明。",
  ]);
  assert.equal(compact, "创建、编辑和检查 Word 文档。");

  const long = compactCatalogDescription([null, null, "用于项目检查。后续是很长的触发条件和实现说明。".repeat(30)]);
  assert.equal(long, "用于项目检查。后续是很长的触发条件和实现说明。");
  assert.doesNotMatch(long, /内容过长/u);

  const unbroken = compactCatalogDescription(["A".repeat(500)]);
  assert.match(unbroken, /…$/u);
  assert.ok(Buffer.byteLength(unbroken, "utf8") <= 360);
});

test("public errors are localized and do not expose internal paths", () => {
  const attachment = publicErrorMessage(new Error("Attachment host resolves to a private or reserved address"), "attachment");
  assert.match(attachment, /安全校验/);
  assert.doesNotMatch(attachment, /private or reserved/);

  const internal = publicErrorMessage(new Error("读取 /Users/example/private/token.txt failed"));
  assert.doesNotMatch(internal, /\/Users\/example/);
  assert.match(internal, /操作未完成/);

  const invalidTimeoutSetting = publicErrorMessage(new Error(
    "failed to load configuration: invalid type: string, expected f64 in mcp_servers.mysql.tool_timeout_sec",
  ));
  assert.doesNotMatch(invalidTimeoutSetting, /超时/);
  assert.match(invalidTimeoutSetting, /Codex 配置无效/);

  assert.match(publicErrorMessage(new Error("Request timed out")), /超时/);
  assert.match(publicErrorMessage(Object.assign(new Error("request failed"), { code: "ETIMEDOUT" })), /超时/);
});

test("professional theme maps every task state to a text symbol and a supported WeCom color", () => {
  const statuses = ["RECEIVED", "QUEUED", "PREPARING", "RUNNING", "WAITING_APPROVAL", "SUCCEEDED", "FAILED", "CANCEL_REQUESTED", "CANCELLED", "NEEDS_RECONCILIATION"] as const;
  for (const status of statuses) {
    const token = themeToken(taskStatusTone(status));
    assert.ok(token.symbol.length > 0);
    assert.match(token.sourceLabel, /^AI Bridge · /u);
    assert.ok([0, 1, 2, 3].includes(token.sourceColor));
  }
  assert.equal(themeToken("success").sourceColor, 3);
  assert.equal(themeToken("danger").sourceColor, 2);
  assert.equal(themeToken("success").sourceLabel, "AI Bridge · 已完成");
});

test("deterministic delivery policy does not enable unsupported channels", () => {
  const plan = planDelivery(
    { kind: "approval-required", tone: "approval", interactive: true, hasFiles: true },
    { cards: true, interactiveCards: false, files: false, stream: true },
  );
  assert.deepEqual(plan, {
    markdown: true,
    card: true,
    interactive: false,
    files: false,
    stream: true,
    priority: "urgent",
  });
});
