import { HistoricalCodex } from "../legacy/agent.js";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWeComTaskCard } from "../legacy/testing/card-fixtures.js";
import { DeliveryFailure, type TaskCard } from "../legacy/channel.js";
import { AttachmentExtractor } from "../../src/attachments/extract.js";
import { AttachmentService } from "../../src/attachments/service.js";
import { BridgeController } from "../legacy/bridge/controller.js";
import { ProjectRegistry } from "../legacy/domain/projects.js";
import { SessionService } from "../legacy/domain/sessions.js";
import type { InboundCardAction, InboundEnvelope } from "../../src/domain/types.js";
import { InteractionService } from "../legacy/interactions/service.js";
import { attachmentClearPreviewView, attachmentListView } from "../legacy/presentation/attachments.js";
import { HistoricalDatabase as BridgeDatabase } from "../legacy/storage/database.js";
import { ArtifactService } from "../legacy/tasks/artifacts.js";
import { TaskOrchestrator } from "../legacy/tasks/orchestrator.js";
import { sha256 } from "../../src/utils/ids.js";
import { createLogger } from "../../src/utils/logger.js";
import { WorktreeManager } from "../legacy/worktree/manager.js";
import { FakeCodex, FakeWeCom, waitFor } from "../helpers.js";
import { testConfig } from "../legacy/config.js";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-card-"));
  const config = testConfig(directory, path.join(directory, "state"));
  config.wecom.controlCards = true;
  config.wecom.proactiveSend = false;
  config.projects.test!.allowWrite = false;
  config.limits.maxAttachmentsPerTask = 10;
  const db = new BridgeDatabase(path.join(config.stateDir, "test.sqlite"));
  db.initialize();
  const projects = await ProjectRegistry.create(config);
  const sessions = new SessionService(config, db, projects);
  const wecom = new FakeWeCom();
  const codex = new HistoricalCodex();
  const attachments = new AttachmentService(config, db, { async download(url) {
    return { buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" };
  } });
  const interactions = new InteractionService(config, db);
  const tasks = new TaskOrchestrator(config, db, projects, codex, wecom, new AttachmentExtractor(config), new WorktreeManager(config), new ArtifactService(config, db), createLogger("silent"));
  const controller = new BridgeController(config, "bot", db, projects, sessions, attachments, tasks, wecom, createLogger("silent"), interactions);
  let count = 0;
  const message = (text: string): InboundEnvelope => ({ installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1", chatType: "single",
    messageId: `message-${++count}`, requestId: `request-${count}`, text, attachments: [], rawReplyContext: {} });
  const session = sessions.current(message("/attachments"));
  controller.start(); // No drain, live WeCom, external download or Codex startup.
  async function request(text = "/attachments") {
    const envelope = message(text);
    wecom.emit("inbound", envelope);
    await waitFor(() => db.db.prepare("SELECT status FROM inbound_messages WHERE message_id=?").get(envelope.messageId)?.status === "PROCESSED");
    return envelope;
  }
  const event = (card: TaskCard, button: string): InboundCardAction => ({ installationId: config.installationId, botId: "bot", senderId: "user-1", channelKey: "user-1", chatType: "single",
    eventId: `event-${++count}`, requestId: `callback-${count}`, cardInstanceId: card.cardId!, actionKey: card.actions!.find((item) => item.text === button)!.key, rawReplyContext: {} });
  async function dispatch(action: InboundCardAction) {
    wecom.emit("interaction", action);
    await waitFor(() => {
      const status = db.db.prepare("SELECT status FROM inbound_messages WHERE message_id=?").get(action.eventId)?.status;
      return Boolean(status && status !== "RECEIVED");
    });
  }
  async function click(card: TaskCard, button: string) {
    const action = event(card, button);
    await dispatch(action);
    return wecom.cardUpdates.find((item) => item.action.eventId === action.eventId)!.card;
  }
  const entry = () => interactions.attachmentManagement(session, attachmentListView(attachments.list(session)));
  const add = (name: string) => attachments.ingest(session.senderId, session, { type: "file", url: `https://fixture.invalid/${name}`, aesKey: "fixture", originalName: `${name}.txt` });
  const failed = (id: string, status: "REJECTED" | "EXPIRED" | "RECEIVING" = "REJECTED") => db.createAttachmentReceipt({ id, sessionId: session.id, senderId: session.senderId, originalName: `${id}.txt`, status, attachmentId: null,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const preview = async (failedOnly = false) => click(await click(entry(), "设置"), failedOnly ? "失败" : "全部");
  const pending = () => db.pendingAttachments(session.senderId, session.id);
  return { directory, config, db, wecom, codex, attachments, interactions, sessions, session, message, request, event, dispatch, click, entry, add, failed, preview, pending,
    async close() { await attachments.awaitIdle(session.id); controller.stop(); db.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("fresh attachment query uses one native button card without proactive permission; text route remains independent", async () => {
  const f = await fixture();
  try {
    await f.request();
    assert.equal(f.wecom.channels.length, 1);
    assert.equal(f.wecom.channels[0]!.cards.length, 1);
    assert.deepEqual(f.wecom.channels[0]!.updates, []);
    const card = f.wecom.channels[0]!.cards[0]!;
    assert.deepEqual(card.actions?.map((item) => item.text), ["刷新"]);
    assert.equal(buildWeComTaskCard(card).card_type, "button_interaction");
    assert.match(card.subtitle, /快照/u);
    const text = await f.request("/attachments list");
    assert.match(f.wecom.replies.find((item) => item.envelope.messageId === text.messageId)!.content, /当前会话没有待使用附件/u);
    assert.equal(f.wecom.channels.length, 1);
    f.config.wecom.controlCards = false;
    await f.request();
    assert.equal(f.wecom.channels.length, 1);
    assert.equal(f.wecom.proactive.length, 0);
    assert.equal(f.codex.turnOptions.length, 0);
  } finally { await f.close(); }
});

test("pages contain at most three fields, count ready/receiving/failed, retain IDs in bounded text", async () => {
  const f = await fixture();
  try {
    const names = ["一", "二", "三", "四"].map((name) => name + "👨‍👩‍👧‍👦非常长的名字".repeat(25));
    const files = [];
    for (const name of names) files.push(await f.add(name));
    f.failed("F-FAIL"); f.failed("F-EXPIRED", "EXPIRED"); f.failed("F-RECEIVING", "RECEIVING");
    const page = f.attachments.list(f.session);
    assert.deepEqual([page.ready, page.receiving, page.failed, page.total, page.pages], [4, 1, 2, 7, 3]);
    const first = f.entry();
    const second = await f.click(first, "下页");
    assert.equal(second.cardId, first.cardId);
    assert.match(second.title, /2\/3/u);
    const third = await f.click(second, "下页");
    assert.match(third.title, /3\/3/u);
    assert.match((await f.click(third, "首页")).title, /1\/3/u);
    for (const card of [first, second, third]) {
      const payload = buildWeComTaskCard(card);
      assert.ok(card.fields.length <= 3 && card.actions!.length <= 2);
      assert.deepEqual(payload.horizontal_content_list?.map((item) => item.value), card.fields.map((item) => item.value));
      assert.equal(payload.sub_title_text, card.description);
    }
    f.config.messageDesign.stream.contentBudgetBytes = 4096;
    let allText = "";
    for (let p = 1; p <= 3; p++) {
      const envelope = await f.request(`/attachments list ${p}`);
      const text = f.wecom.replies.find((item) => item.envelope.messageId === envelope.messageId)!.content;
      assert.ok(Buffer.byteLength(text) <= 4096);
      assert.doesNotMatch(text, /内容过长/u);
      allText += text;
    }
    for (const file of files) assert.ok(allText.includes(file.id));
    assert.equal(f.attachments.list(f.session, 99999).page, 3);
  } finally { await f.close(); }
});

test("native preview binds three fully visible IDs; confirmation cleans only them, preserving late input and replay safety", async () => {
  const f = await fixture();
  try {
    const files = [];
    for (let n = 0; n < 5; n++) files.push(await f.add(`file-${n}`));
    const card = await f.preview();
    const ids = card.fields.map((item) => item.value);
    assert.deepEqual(ids, files.slice(0, 3).map((item) => item.id));
    assert.deepEqual(buildWeComTaskCard(card).horizontal_content_list?.map((item) => item.value), ids);
    assert.match(card.description, /另 2 项未纳入/u);
    assert.equal(buildWeComTaskCard(card).sub_title_text, card.description);
    const token = card.description.match(/\/attachments clear ([a-f0-9-]{36})/u)![1]!;
    const action = f.event(card, "清理");
    assert.equal(f.db.getCardAction(card.cardId!, action.actionKey)?.targetId, sha256(token));
    assert.equal(f.pending().length, 5, "preview does not delete");
    const late = await f.add("late");
    await f.dispatch(action);
    const result = f.wecom.cardUpdates.at(-1)!.card;
    assert.equal(result.title, "附件清理结果");
    assert.deepEqual(result.actions?.map((item) => item.text), ["文件"]);
    assert.deepEqual(f.pending().map((item) => item.id), [...files.slice(3).map((item) => item.id), late.id]);
    for (const file of files.slice(0, 3)) await assert.rejects(access(file.safePath));
    await f.dispatch({ ...action, eventId: "replay-clear" });
    await assert.rejects(f.attachments.confirmClear(f.session, token), /已过期、已使用/u);
    assert.equal(f.pending().length, 3);
    assert.match((await f.click(result, "文件")).title, /附件清单/u);
    assert.equal(f.codex.turnOptions.length, 0);
  } finally { await f.close(); }
});

test("failed-only preview and cancel do not discard ready files; text/card confirmation shares a one-use token", async () => {
  const f = await fixture();
  try {
    const file = await f.add("keep"); f.failed("F-BAD");
    let card = await f.preview(true);
    assert.deepEqual(card.fields.map((item) => item.value), ["F-BAD"]);
    const cancelledToken = card.description.match(/clear ([a-f0-9-]{36})/u)![1]!;
    const old = f.event(card, "清理");
    await f.click(card, "返回");
    await assert.rejects(f.attachments.confirmClear(f.session, cancelledToken), /已过期/u);
    await f.dispatch(old);
    assert.equal(f.db.getAttachmentReceipt("F-BAD")?.status, "REJECTED");
    card = await f.preview(true);
    const token = card.description.match(/clear ([a-f0-9-]{36})/u)![1]!;
    const confirmed = await f.request(`/attachments clear ${token}`);
    assert.match(f.wecom.replies.find((item) => item.envelope.messageId === confirmed.messageId)!.content, /撤销 1/u);
    await f.dispatch(f.event(card, "清理"));
    assert.equal(f.db.getAttachmentReceipt("F-BAD")?.status, "CLEARED");
    assert.deepEqual(f.pending().map((item) => item.id), [file.id]);
    await access(file.safePath);
  } finally { await f.close(); }
});

for (const mismatch of ["sender", "bot", "channel", "installation", "key", "group", "session", "config", "rollback"] as const) {
  test(`attachment confirmation rejects ${mismatch} mismatch without claiming or clearing`, async () => {
    const f = await fixture();
    try {
      await f.add("keep");
      const card = await f.preview();
      const action = f.event(card, "清理");
      const originalKey = action.actionKey;
      if (mismatch === "sender") { action.senderId = "intruder"; f.config.wecom.allowedUserIds.push("intruder"); }
      if (mismatch === "bot") action.botId = "other-bot";
      if (mismatch === "channel") action.channelKey = "other-channel";
      if (mismatch === "installation") action.installationId = "other-installation";
      if (mismatch === "key") action.actionKey = "K_UNKNOWN";
      if (mismatch === "group") action.chatType = "group";
      if (mismatch === "session") f.sessions.newSession(f.message("/new"));
      if (mismatch === "config") f.config.wecom.controlCards = false;
      if (mismatch === "rollback") f.db.db.prepare(
        "UPDATE user_preferences SET project_alias=?, updated_at=? WHERE sender_id=?",
      ).run("old-version-selection", "2099-01-01T00:00:00.000Z", f.session.senderId);
      await f.dispatch(action);
      assert.equal(f.pending().length, 1);
      assert.equal(f.db.getCardAction(card.cardId!, originalKey)?.status, "PENDING");
      assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM attachment_clear_confirmations WHERE status='USED'").get()?.n, 0);
    } finally { await f.close(); }
  });
}

test("expired card or confirmation token cannot clear, even when the other capability is still valid", async () => {
  const f = await fixture();
  try {
    await f.add("keep");
    let card = await f.preview();
    const old = new Date(Date.now() - 1).toISOString();
    f.db.db.prepare("UPDATE card_instances SET expires_at=? WHERE id=?").run(old, card.cardId!);
    await f.dispatch(f.event(card, "清理"));
    assert.equal(f.pending().length, 1);
    card = await f.preview();
    f.db.db.prepare("UPDATE attachment_clear_confirmations SET expires_at=?").run(old);
    await f.dispatch(f.event(card, "清理"));
    assert.equal(f.pending().length, 1);
  } finally { await f.close(); }
});

for (const failure of ["uncertain", "rejected"] as const) {
  test(`clear with ${failure} native ACK records its local outcome without replaying deletion`, async () => {
    const f = await fixture();
    try {
      await f.add("clear-once");
      const card = await f.preview();
      const action = f.event(card, "清理");
      action.responseUrl = "https://example.invalid/receipt";
      action.responseUrlExpiresAt = new Date(Date.now() + 60_000).toISOString();
      f.wecom.cardUpdateFailuresRemaining = 1;
      f.wecom.cardUpdateError = new DeliveryFailure("fixture", failure);
      await f.dispatch(action);
      assert.equal(f.pending().length, 0);
      assert.equal(f.db.getCardAction(card.cardId!, action.actionKey)?.status, "SUCCEEDED");
      assert.equal(f.wecom.responseUrlReplies.length, failure === "uncertain" ? 0 : 1);
      if (failure === "rejected") assert.match(f.wecom.responseUrlReplies[0]!.content, /\/attachments/u);
      const late = await f.add("new-file");
      await f.dispatch({ ...action, eventId: "retry-after-ack-failure" });
      assert.deepEqual(f.pending().map((item) => item.id), [late.id]);
      assert.equal(f.db.pendingOutbox().length, 0);
      assert.equal(f.wecom.proactive.length, 0);
    } finally { await f.close(); }
  });
}

test("pending callback update prevents a concurrent new-key callback from consuming or overwriting its view", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const card = f.entry();
    const first = f.event(card, "刷新");
    const update = f.wecom.updateCard.bind(f.wecom);
    f.wecom.updateCard = async (action, next) => { await update(action, next); if (action.eventId === first.eventId) await gate; };
    const processing = f.dispatch(first);
    await waitFor(() => f.wecom.cardUpdates.length === 1);
    const next = f.wecom.cardUpdates[0]!.card;
    const second = f.event(next, "刷新");
    await f.dispatch(second);
    assert.equal(f.db.getCardAction(next.cardId!, second.actionKey)?.status, "PENDING");
    assert.equal(f.wecom.cardUpdates.length, 1);
    release(); await processing;
    await f.dispatch({ ...second, eventId: "retry-after-busy" });
    assert.equal(f.wecom.cardUpdates.length, 2);
  } finally { release?.(); await f.close(); }
});

test("initial native definite failure gets one text fallback; uncertain failure has no duplicate", async () => {
  for (const kind of ["rejected", "uncertain"] as const) {
    const f = await fixture();
    try {
      f.wecom.cardSendError = new DeliveryFailure("fixture", kind);
      await f.request();
      assert.equal(f.wecom.channels[0]!.updates.length, kind === "rejected" ? 1 : 0);
      if (kind === "rejected") assert.equal(f.wecom.channels[0]!.updates[0]!.finish, true);
      assert.equal(f.wecom.replies.length, 0);
      assert.equal(f.wecom.proactive.length, 0);
    } finally { await f.close(); }
  }
});

test("unrenderable preview IDs cannot create a destructive button; rotation needs a claimed card", async () => {
  const f = await fixture();
  try {
    f.failed("F-" + "A".repeat(30));
    const preview = f.attachments.previewClear(f.session, false, 3);
    assert.throws(() => attachmentClearPreviewView(preview), /完整展示/u);
    const card = f.entry();
    assert.throws(() => f.interactions.attachmentManagement(f.session, attachmentListView(f.attachments.list(f.session)), f.db.getCardInstance(card.cardId!)!), /未领取/u);
    assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM attachment_clear_confirmations WHERE status='USED'").get()?.n, 0);
  } finally { await f.close(); }
});
