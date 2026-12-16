import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentService } from "../../src/attachments/service.js";
import type { SessionRecord } from "../../src/domain/types.js";
import { BridgeDatabase } from "../../src/storage/database.js";
import { captureLogger, testConfig } from "../helpers.js";

function session(id: string): SessionRecord {
  const timestamp = new Date().toISOString();
  return {
    id,
    sessionKey: `key-${id}`,
    installationId: "test-installation",
    botId: "bot",
    senderId: "user-1",
    channelKey: "user-1",
    projectAlias: "test",
    sessionAlias: id,
    codexThreadId: null,
    selectedSkill: null,
    selectedSkillPluginId: null,
    selectedModel: null,
    selectedReasoningEffort: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

test("attachment ingestion deduplicates identical pending content in one session", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-service-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const current = session("S-DEDUPE");
  database.createSession(current);
  const downloader = {
    async download() {
      return { buffer: Buffer.from("same attachment"), filename: "notes.txt", contentType: "text/plain" };
    },
  };
  const { logger, records } = captureLogger();
  const service = new AttachmentService(config, database, downloader, logger);
  try {
    const first = await service.ingest("user-1", current, { type: "file", url: "https://first.invalid", aesKey: "key" });
    const duplicate = await service.ingest("user-1", current, { type: "file", url: "https://second.invalid", aesKey: "key" });
    assert.equal(duplicate.id, first.id);
    assert.equal(database.pendingAttachments("user-1", current.id).length, 1);
    const ready = records.filter((entry) => entry.event === "attachment.ingest.ready");
    assert.equal(ready.length, 2);
    assert.deepEqual(ready.map((entry) => entry.deduplicated), [false, true]);
    assert.ok(ready.every((entry) => entry.attachmentId === first.id && entry.sessionId === current.id && entry.sizeBytes === first.sizeBytes && Number(entry.durationMs) >= 0));
    assert.equal(new Set(ready.map((entry) => entry.receiptId)).size, 2);
    assert.equal(records.filter((entry) => entry.event === "attachment.ingest.validating").length, 2);
    const preview = service.previewClear(current);
    assert.equal(records.filter((entry) => entry.event === "attachment.clear.completed").length, 0);
    await assert.rejects(service.confirmClear(current, "invalid-token"));
    assert.equal(records.filter((entry) => entry.event === "attachment.clear.completed").length, 0);
    const cleared = await service.confirmClear(current, preview.token);
    const completed = records.filter((entry) => entry.event === "attachment.clear.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.fileCount, cleared.files);
    assert.equal(completed[0]!.receiptCount, cleared.receipts);
    assert.equal(completed[0]!.removalFailures, 0);
    const serialized = JSON.stringify(records);
    assert.ok(!serialized.includes(preview.token));
    assert.doesNotMatch(serialized, /same attachment|notes\.txt|https:|first\.invalid|second\.invalid|aesKey|sha256/u);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("attachment queues serialize per session without blocking another session", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-queues-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const slowSession = session("S-SLOW");
  const fastSession = session("S-FAST");
  database.createSession(slowSession);
  database.createSession(fastSession);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const downloader = {
    async download(url: string) {
      if (url.endsWith("/slow")) {
        entered();
        await gate;
      }
      return { buffer: Buffer.from(url), filename: "notes.txt", contentType: "text/plain" };
    },
  };
  const service = new AttachmentService(config, database, downloader);
  try {
    const slow = service.ingest("user-1", slowSession, { type: "file", url: "https://files.invalid/slow", aesKey: "key" });
    await started;
    const fast = await service.ingest("user-1", fastSession, { type: "file", url: "https://files.invalid/fast", aesKey: "key" });
    assert.equal(fast.sessionId, fastSession.id);
    release();
    assert.equal((await slow).sessionId, slowSession.id);
    await Promise.all([service.awaitIdle(slowSession.id), service.awaitIdle(fastSession.id)]);
  } finally {
    release();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("placeholder callback names do not hide the download filename; stored paths stay opaque", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-name-priority-"));
  const config = testConfig(directory, path.join(directory, "state"));
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  try {
    for (const [index, originalName] of [undefined, "file", "quoted-file", "image", " ", "my-report.csv"].entries()) {
      const current = session(`S-NAME-${index}`);
      database.createSession(current);
      const service = new AttachmentService(config, database, { async download() {
        return { buffer: Buffer.from("name,value\nexample,1\n"), filename: "download.csv", contentType: "text/csv" };
      } });
      const attachment = await service.ingest("user-1", current, { type: "file", url: "https://files.invalid", aesKey: "key", ...(originalName !== undefined ? { originalName } : {}) });
      assert.equal(attachment.originalName, originalName === "my-report.csv" ? originalName : "download.csv");
      assert.equal(path.basename(attachment.safePath).startsWith(attachment.id), true);
      assert.notEqual(path.basename(attachment.safePath), attachment.originalName);
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("attachment failures log a safe host category without URL signatures or AES keys", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-attachment-diagnostics-"));
  const state = path.join(directory, "state");
  const config = testConfig(directory, state);
  const database = new BridgeDatabase(path.join(state, "bridge.sqlite"));
  database.initialize();
  const current = session("S-DIAGNOSTICS");
  database.createSession(current);
  const { logger, records } = captureLogger();
  const downloader = {
    async download() {
      throw new Error("download failed https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com/object?sign=url-secret aeskey=aes-secret");
    },
  };
  const service = new AttachmentService(config, database, downloader, logger);
  try {
    await assert.rejects(
      service.ingest("user-1", current, {
        type: "file",
        url: "https://ww-aibot-img-1258476243.cos.ap-guangzhou.myqcloud.com/object?sign=url-secret",
        aesKey: "aes-secret",
      }),
      /download failed/u,
    );
    const failures = records.filter((entry) => entry.event === "attachment.ingest.failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.sessionId, current.id);
    assert.equal(failures[0]!.receiptId, records[0]!.receiptId);
    assert.equal(records.filter((entry) => entry.event === "attachment.ingest.ready").length, 0);
    const serialized = JSON.stringify(records);
    assert.match(serialized, /attachment\.ingest\.failed/u);
    assert.match(serialized, /wecom-aibot-cos/u);
    assert.doesNotMatch(serialized, /url-secret|aes-secret|\?sign=/u);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("post-download validation failures have one correlated terminal log and never a ready event", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-validation-log-"));
  const config = testConfig(directory, path.join(directory, "state"));
  const database = new BridgeDatabase(path.join(config.stateDir, "bridge.sqlite"));
  database.initialize();
  const current = session("S-VALIDATION");
  database.createSession(current);
  const { logger, records } = captureLogger();
  const service = new AttachmentService(config, database, { async download() {
    return { buffer: Buffer.alloc(64), filename: "private-file.bin", contentType: "application/octet-stream" };
  } }, logger);
  try {
    await assert.rejects(service.ingest("user-1", current, { type: "file", url: "https://files.invalid/private-path", aesKey: "aes-canary" }), /不支持的附件类型/u);
    const failures = records.filter((entry) => entry.event === "attachment.ingest.failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.receiptId, records[0]!.receiptId);
    assert.ok(records.some((entry) => entry.event === "attachment.ingest.validating"));
    assert.ok(!records.some((entry) => entry.event === "attachment.ingest.ready"));
    assert.doesNotMatch(JSON.stringify(records), /private-file|private-path|aes-canary/u);
  } finally { database.close(); await rm(directory, { recursive: true, force: true }); }
});
