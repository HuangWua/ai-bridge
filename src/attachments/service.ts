import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import { lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import type { ChannelAdapter, ChannelIdentity } from "../channels/types.js";
import type { BridgeConfig } from "../config/schema.js";
import { diagnosticError } from "../diagnostics/error.js";
import type { AttachmentInputSnapshot, AttachmentReceipt, AttachmentRecord, InboundAttachment, SessionRecord } from "../domain/types.js";
import { assertExistingPathInside, assertLexicalPathInside, safeFilename } from "../security/paths.js";
import type { BridgeDatabase } from "../storage/database.js";
import { attachmentId, opaqueId, sha256 } from "../utils/ids.js";
import { truncateUtf8 } from "../utils/text.js";
import { assertSafeImage, classifyFile } from "./classify.js";
import { attachmentHostCategory, type AttachmentDownloader } from "./download.js";

export interface AttachmentListPage {
  page: number;
  pages: number;
  total: number;
  ready: number;
  receiving: number;
  failed: number;
  at: string;
  items: Array<{
    id: string;
    name: string;
    status: "NEW" | "SELECTED" | "USED" | "RECEIVING" | "VALIDATING" | "REJECTED" | "EXPIRED";
    sizeBytes?: number;
    expiresAt?: string;
  }>;
}

export interface AttachmentClearPreview {
  token: string;
  names: string[];
  items: Array<{ id: string; name: string }>;
  expiresAt: string;
  remaining: number;
}

export interface PreparedAttachmentRegistration {
  readonly receipt: AttachmentReceipt;
}

export interface AttachmentRegistrationSettled {
  readonly batchId: string;
  readonly receiptId: string;
}

export interface AttachmentRegistrationStartOptions {
  readonly clarificationTaskId?: string;
  readonly batchId?: string;
  readonly onSettled?: (event: AttachmentRegistrationSettled) => void | Promise<void>;
}

interface PreparedAttachmentDetails {
  readonly senderId: string;
  readonly session: SessionRecord;
  readonly input: InboundAttachment;
  readonly overLimit: boolean;
}

export class AttachmentService {
  private readonly downloader: AttachmentDownloader | undefined;
  private readonly mediaFetcher: Pick<ChannelAdapter, "kind" | "fetchMedia"> | undefined;
  private readonly ingestionTails = new Map<string, Promise<void>>();
  private readonly receiving = new Map<string, Promise<AttachmentRecord>>();
  private readonly prepared = new WeakMap<PreparedAttachmentRegistration, PreparedAttachmentDetails>();
  private readonly preparedReservations = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly config: BridgeConfig,
    private readonly database: BridgeDatabase,
    downloader?: AttachmentDownloader,
    private readonly logger?: Logger,
    mediaFetcher?: Pick<ChannelAdapter, "kind" | "fetchMedia">,
    private readonly admissionGate?: MaintenanceAdmissionGate,
  ) {
    this.downloader = downloader;
    this.mediaFetcher = mediaFetcher;
  }

  async ingest(senderId: string, session: SessionRecord, input: InboundAttachment): Promise<AttachmentRecord> {
    return this.register(senderId, session, input).completion;
  }

  register(senderId: string, session: SessionRecord, input: InboundAttachment, options?: AttachmentRegistrationStartOptions): { receipt: AttachmentReceipt; completion: Promise<AttachmentRecord> } {
    const prepared = this.prepareRegistration(senderId, session, input);
    try {
      this.database.createAttachmentReceipt(prepared.receipt);
    } catch (error) {
      this.discardRegistration(prepared);
      throw error;
    }
    return this.startRegistration(prepared, options);
  }

  prepareRegistration(
    senderId: string,
    session: SessionRecord,
    input: InboundAttachment,
  ): PreparedAttachmentRegistration {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    if (senderId !== session.senderId || session.installationId !== this.config.installationId) throw new Error("附件与当前会话身份不匹配");
    const active = this.database.pendingAttachmentReceipts(senderId, session.id)
      .filter((item) => ["RECEIVING", "VALIDATING"].includes(item.status)).length
      + (this.preparedReservations.get(session.id) ?? 0);
    const now = new Date();
    const receipt: AttachmentReceipt = {
      id: attachmentId(), senderId, sessionId: session.id,
      originalName: safeFilename(input.originalName || (input.type === "image" ? "图片" : "文件"), "附件"),
      status: "RECEIVING", attachmentId: null, createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.retention.attachmentDays * 86_400_000).toISOString(),
    };
    const prepared: PreparedAttachmentRegistration = { receipt };
    this.prepared.set(prepared, {
      senderId,
      session,
      input,
      overLimit: active >= this.config.limits.maxAttachmentsPerTask,
    });
    this.preparedReservations.set(session.id, (this.preparedReservations.get(session.id) ?? 0) + 1);
    return prepared;
  }

  discardRegistration(prepared: PreparedAttachmentRegistration): void {
    const details = this.prepared.get(prepared);
    if (!details) return;
    this.prepared.delete(prepared);
    this.releasePreparedReservation(details.session.id);
  }

  startRegistration(
    prepared: PreparedAttachmentRegistration,
    options: AttachmentRegistrationStartOptions = {},
  ): { receipt: AttachmentReceipt; completion: Promise<AttachmentRecord> } {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    const details = this.prepared.get(prepared);
    if (!details) throw new Error("Attachment registration is unknown, discarded, or already started");
    this.prepared.delete(prepared);
    this.releasePreparedReservation(details.session.id);
    const persisted = this.database.getAttachmentReceipt(prepared.receipt.id);
    if (!persisted
      || persisted.senderId !== prepared.receipt.senderId
      || persisted.sessionId !== prepared.receipt.sessionId
      || persisted.status !== "RECEIVING") {
      throw new Error("Attachment receipt must be committed before its download starts");
    }

    const startedAt = performance.now();
    this.logger?.info({
      event: "attachment.ingest.started",
      outcome: "started",
      receiptId: prepared.receipt.id,
      sessionId: details.session.id,
      attachmentType: details.input.type,
    }, "Attachment receipt committed; ingestion started");
    const ingest = () => this.enqueue(details.session.id, async () => {
      if (details.overLimit) throw new Error("同时接收的附件数量已达到上限，请稍后重发。");
      return this.ingestOne(
        details.senderId,
        details.session,
        details.input,
        prepared.receipt.id,
        startedAt, options.clarificationTaskId,
      );
    }).then(async (record) => {
      await this.notifySettled(options, prepared.receipt.id);
      return record;
    }).catch((error: unknown) => {
      if (!this.stopped) this.database.transitionAttachmentReceipt(prepared.receipt.id, "REJECTED");
      this.logger?.warn({
        event: "attachment.ingest.failed", outcome: this.stopped ? "cancelled" : "failed",
        receiptId: prepared.receipt.id, sessionId: details.session.id, attachmentType: details.input.type,
        durationMs: Math.round(performance.now() - startedAt),
        hostCategory: details.input.mediaRef ? "opaque-media" : attachmentHostCategory(details.input.url ?? "", this.config.wecom.trustedAttachmentHostSuffixes),
        error: diagnosticError(error),
      }, "Attachment ingestion did not complete");
      return this.notifySettled(options, prepared.receipt.id).then(() => { throw error; });
    });
    const completion = this.admissionGate ? this.admissionGate.run(ingest) : ingest();
    this.receiving.set(prepared.receipt.id, completion);
    void completion.then(
      () => this.receiving.delete(prepared.receipt.id),
      () => this.receiving.delete(prepared.receipt.id),
    );
    return { receipt: prepared.receipt, completion };
  }

  async awaitSnapshot(snapshot: AttachmentInputSnapshot, timeoutMs = Math.min(this.config.limits.downloadTimeoutMs, 60_000)): Promise<AttachmentRecord[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Wait only for receipts captured at submission, never the growing tail.
      const pending = snapshot.receiptIds.flatMap((id) => this.receiving.get(id) ?? []);
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("本条任务未提交：附件仍在接收，等待已结束。文件不会丢弃；请用 /attachments 查看就绪状态后重新提交。")), timeoutMs); }),
      ]);
      this.admissionGate?.assertOpen();
    this.assertRunning();
      return this.database.snapshotAttachments(snapshot.id, snapshot.senderId, snapshot.sessionId);
    } catch (error) {
      if (!this.stopped) this.database.abortAttachmentInput(snapshot.id);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  list(session: SessionRecord, requestedPage = 1): AttachmentListPage {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    const receipts = this.database.pendingAttachmentReceipts(session.senderId, session.id)
      .filter((item) => ["RECEIVING", "VALIDATING", "REJECTED", "EXPIRED"].includes(item.status));
    const files = this.database.pendingAttachments(session.senderId, session.id);
    const selected = new Set(this.database.selectedAttachments(session.id).map((item) => item.id));
    const entries = [
      ...files.map((item) => ({
        id: item.id,
        name: item.originalName,
        status: selected.has(item.id)
          ? "SELECTED" as const
          : this.database.attachmentReferenceCount(item.id) === 0 ? "NEW" as const : "USED" as const,
        sizeBytes: item.sizeBytes,
        expiresAt: item.expiresAt,
        at: item.createdAt,
      })),
      ...receipts.map((item) => ({ id: item.id, name: item.originalName, status: item.status as AttachmentListPage["items"][number]["status"], at: item.createdAt })),
    ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    const pages = Math.max(1, Math.ceil(entries.length / 3));
    const page = Math.min(pages, Math.max(1, Number.isSafeInteger(requestedPage) ? requestedPage : 1));
    return {
      page, pages, total: entries.length, ready: files.length,
      receiving: receipts.filter((item) => ["RECEIVING", "VALIDATING"].includes(item.status)).length,
      failed: receipts.filter((item) => ["REJECTED", "EXPIRED"].includes(item.status)).length,
      at: new Date().toISOString(), items: entries.slice((page - 1) * 3, page * 3),
    };
  }

  useForNextTask(session: SessionRecord, attachmentId: string): AttachmentRecord {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    const attachment = this.database.selectAttachmentForNextTask(
      session.senderId,
      session.id,
      attachmentId,
      "EXPLICIT",
    );
    this.logger?.info({
      event: "attachment.selected_for_next_task",
      outcome: "succeeded",
      sessionId: session.id,
      attachmentId: attachment.id,
    }, "Existing session attachment selected for the next task");
    return attachment;
  }

  previewClear(session: SessionRecord, failedOnly = false, limit: 3 | 5 = 5): AttachmentClearPreview {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    const receipts = this.database.pendingAttachmentReceipts(session.senderId, session.id)
      .filter((item) => !failedOnly || ["REJECTED", "EXPIRED"].includes(item.status));
    const files = failedOnly ? [] : this.database.pendingAttachments(session.senderId, session.id);
    const represented = new Set(receipts.flatMap((item) => item.attachmentId ? [item.attachmentId] : []));
    // Bound the preview itself, not merely the rendered text: never delete an
    // invisible tail if the transport truncates a long list of rejected files.
    const candidates = [
      ...receipts.map((item) => ({ id: item.id, name: item.originalName, receipt: true })),
      ...files.filter((item) => !represented.has(item.id)).map((item) => ({ id: item.id, name: item.originalName, receipt: false })),
    ];
    const selected = candidates.slice(0, limit);
    const names = selected.map((item) => `${truncateUtf8(item.name, 60, "…")} · ${item.id}`);
    const token = opaqueId();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    this.database.createAttachmentClearConfirmation(sha256(token), session, selected.filter((item) => !item.receipt).map((item) => item.id), selected.filter((item) => item.receipt).map((item) => item.id), expiresAt);
    this.logger?.info({ event: "attachment.clear.previewed", sessionId: session.id, itemCount: selected.length, remainingCount: candidates.length - selected.length }, "Attachment clear preview created; nothing removed");
    return { token, names, items: selected.map(({ id, name }) => ({ id, name })), expiresAt, remaining: candidates.length - selected.length };
  }

  async confirmClear(session: SessionRecord, token: string): Promise<{ files: number; receipts: number; removalFailures: number }> {
    return this.confirmClearHash(session, sha256(token));
  }

  async confirmClearHash(session: SessionRecord, tokenHash: string): Promise<{ files: number; receipts: number; removalFailures: number }> {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    // Win the conditional DB transition before touching disk; not queued
    // behind downloads, so a revoked receiving receipt cannot become ready.
    const claimed = this.database.claimAttachmentClear(tokenHash, session.senderId, session.id);
    let removalFailures = 0;
    for (const record of claimed.files) {
      try { await this.removeFile(record); } catch {
        removalFailures += 1;
        this.logger?.warn({ event: "attachment.clear.file_retained", attachmentId: record.id }, "Attachment was withdrawn; local file awaits retention cleanup");
      }
    }
    this.logger?.info({
      event: "attachment.clear.completed", outcome: "succeeded", sessionId: session.id,
      fileCount: claimed.files.length, receiptCount: claimed.receipts, removalFailures,
    }, "Attachment clear confirmed; local removal failures are reported separately");
    return { files: claimed.files.length, receipts: claimed.receipts, removalFailures };
  }

  stop(): void {
    this.stopped = true;
    this.preparedReservations.clear();
  }

  private assertRunning(): void {
    if (this.stopped) throw new Error("服务正在停止，附件接收未完成；请重启后重新发送。");
  }

  async awaitIdle(sessionId: string): Promise<void> {
    await (this.ingestionTails.get(sessionId) ?? Promise.resolve());
  }

  private enqueue<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.ingestionTails.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.ingestionTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.ingestionTails.get(sessionId) === tail) this.ingestionTails.delete(sessionId);
    });
    return result;
  }

  private releasePreparedReservation(sessionId: string): void {
    const next = (this.preparedReservations.get(sessionId) ?? 1) - 1;
    if (next <= 0) this.preparedReservations.delete(sessionId);
    else this.preparedReservations.set(sessionId, next);
  }

  private async notifySettled(options: AttachmentRegistrationStartOptions, receiptId: string): Promise<void> {
    if (!options.batchId || !options.onSettled) return;
    try {
      await options.onSettled({ batchId: options.batchId, receiptId });
    } catch (error) {
      this.logger?.error({
        event: "attachment.ingest.callback_failed",
        receiptId,
        error: diagnosticError(error),
      }, "Attachment ingestion settled, but its Input Batch wake-up callback failed");
    }
  }

  private async removeFile(record: AttachmentRecord): Promise<void> {
    const root = path.join(this.config.stateDir, "attachments");
    const lexical = assertLexicalPathInside(root, record.safePath);
    const info = await lstat(lexical).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Refusing to remove a non-regular attachment path");
    await unlink(await assertExistingPathInside(root, lexical));
  }

  private async ingestOne(senderId: string, session: SessionRecord, input: InboundAttachment, receiptId: string, startedAt: number, clarificationTaskId?: string): Promise<AttachmentRecord> {
    this.admissionGate?.assertOpen();
    this.assertRunning();
    if (this.database.getAttachmentReceipt(receiptId)?.status !== "RECEIVING") throw new Error("附件接收已撤销或过期。");
    const mediaRef = input.mediaRef;
    const downloaded = mediaRef
      ? await (async () => {
        if (!this.mediaFetcher) throw new Error("Channel media fetcher is unavailable");
        const identity: ChannelIdentity = {
          installationId: session.installationId,
          channelKind: this.mediaFetcher.kind,
          channelAccountId: session.botId,
          conversation: { kind: "direct", id: session.channelKey },
          senderIdentityId: session.senderId,
        };
        const fetched = await this.mediaFetcher.fetchMedia(mediaRef, identity);
        return { buffer: Buffer.from(fetched.bytes), filename: fetched.suggestedName, contentType: fetched.contentType };
      })()
      : await (async () => {
        if (!input.url || !input.aesKey || !this.downloader) throw new Error("Attachment transport context is incomplete");
        return this.downloader.download(input.url, input.aesKey,
          input.urlExpiresAt ? { urlExpiresAt: input.urlExpiresAt } : {});
      })();
    this.admissionGate?.assertOpen();
    this.assertRunning();
    if (!this.database.transitionAttachmentReceipt(receiptId, "VALIDATING")) throw new Error("附件接收已撤销或过期。");
    this.logger?.info({ event: "attachment.ingest.validating", receiptId, sessionId: session.id, sizeBytes: downloaded.buffer.byteLength }, "Attachment download completed; validating content");
    const ready = (record: AttachmentRecord, deduplicated: boolean): AttachmentRecord => {
      this.logger?.info({
        event: "attachment.ingest.ready", outcome: "succeeded", receiptId, sessionId: session.id,
        attachmentId: record.id, attachmentType: record.kind, sizeBytes: record.sizeBytes, deduplicated,
        durationMs: Math.round(performance.now() - startedAt),
      }, "Attachment receipt ready for task input");
      return record;
    };
    // Callback placeholders are not filenames and must not hide a real
    // Content-Disposition name (notably CSV/XLSX classification).
    const callbackName = input.originalName?.trim();
    const requestedName = callbackName && !/^(?:quoted-)?(?:file|image)$/iu.test(callbackName)
      ? callbackName
      : downloaded.filename?.trim() || (input.type === "image" ? "image" : "file");
    const classified = await classifyFile(downloaded.buffer, requestedName, downloaded.contentType);
    this.admissionGate?.assertOpen();
    this.assertRunning();
    if (classified.kind === "unsupported") throw new Error(`不支持的附件类型：${classified.mimeType}`);
    if (classified.kind === "image") assertSafeImage(downloaded.buffer, this.config.limits.maxImagePixels);
    const digest = sha256(downloaded.buffer);
    const duplicate = this.database.findPendingAttachmentByHash(senderId, session.id, digest);
    if (duplicate) {
      this.database.completeAttachmentReceipt(receiptId, duplicate, false, clarificationTaskId);
      return ready(duplicate, true);
    }
    const pending = this.database.pendingAttachments(senderId, session.id);
    if (pending.length >= this.config.limits.maxAttachmentsPerTask) throw new Error("暂存附件数量已达到上限");
    const currentTotal = pending.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (currentTotal + downloaded.buffer.byteLength > this.config.limits.maxTotalAttachmentBytes) throw new Error("暂存附件总大小已达到上限");
    const id = receiptId;
    const originalName = safeFilename(requestedName, `${id}${classified.extension}`);
    const filename = `${id}${classified.extension || path.extname(originalName)}`;
    const directory = path.join(this.config.stateDir, "attachments", session.id);
    const safePath = assertLexicalPathInside(path.join(this.config.stateDir, "attachments"), path.join(directory, filename));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(safePath, downloaded.buffer, { mode: 0o600, flag: "wx" });
    const now = new Date();
    const record: AttachmentRecord = {
      id,
      senderId,
      sessionId: session.id,
      taskId: null,
      originalName,
      safePath,
      sha256: digest,
      sizeBytes: downloaded.buffer.byteLength,
      mimeType: classified.mimeType,
      kind: classified.kind,
      status: "PENDING",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.retention.attachmentDays * 86_400_000).toISOString(),
    };
    try {
      this.admissionGate?.assertOpen();
    this.assertRunning();
      this.database.completeAttachmentReceipt(receiptId, record, true, clarificationTaskId);
    } catch (error) {
      await unlink(safePath).catch(() => undefined);
      throw error;
    }
    return ready(record, false);
  }
}
