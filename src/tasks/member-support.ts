import { TaskFiles } from "./native-files.js";
import type { MemberRun } from "../agents/member-engine.js";
import { prepareMemberEngine, type MemberEngine } from "../agents/member-engine.js";
import path from "node:path";
import { conversationResult, deliverySummary } from "../presentation/conversation.js";
import { inlineCode, sanitizeMarkdownForChat } from "../presentation/markdown-safety.js";
import { ConversationStream } from "../progress/conversation.js";
import { ConversationStore, type Choice, type ChoiceKind } from "../storage/conversation.js";
import { trackedSend } from "../delivery/tracker.js";
import { resultRequest, directSecret, explicitlyContinue, fileMatches, fileRequest, helpConversation,
  resendConsent, resolveCandidates, sensitiveQuestion, separateTopic,
  taskChoice, choicesText, taskTitle } from "./conversation-routing.js";
import { truncateUtf8 } from "../utils/text.js";
import type { AttachmentService } from "../attachments/service.js";
import { MemberInput } from "./member-input.js";
import type { Logger } from "pino";
import { AgentOperationError, isAgentAcknowledgementUncertain, type AgentAdapter, type AgentSkill } from "../agents/types.js";
import { deployedWeComEventKey, genericEventKey, projectChannelMessage } from "../channels/projection.js";
import type { ChannelRuntimePort, InboundChannelEvent, ReplyDeliveryTarget } from "../channels/types.js";
import { durableTarget } from "../channels/target.js";
import { diagnosticError } from "../diagnostics/error.js";
import { concurrentUserLimit, type BridgeConfig } from "../config/schema.js";
import { requireAccepted } from "../delivery/channel-send.js";
import { FILE_SAVE_FAILED, memberBodyReceipt, MemberDelivery } from "../delivery/member.js";
import { ownedMemberTask } from "../delivery/target.js";
import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import { attachmentCommand, parseCommand } from "../domain/commands.js";
import type { SessionService } from "../domain/sessions.js";
import type { InboundEnvelope, SessionRecord, TaskRecord } from "../domain/types.js";
import type { ArtifactRecord, BridgeDatabase } from "../storage/database.js";
import { opaqueId, sha256, taskId } from "../utils/ids.js";
import type { ArtifactService } from "./artifacts.js";
import { MemberProgress } from "./member-progress.js";
import { cancellable, ConfirmedMemberTurnFailure, runMemberWorkflow } from "./member-workflow.js";
import { namedSkills, resolveTaskSkills, TaskPreflightError } from "./workflow.js";

// Only public, fixed member messages. Never forward the owner's action or provider text.
const memberFailureHints: Record<ConfirmedMemberTurnFailure["kind"], string> = {
  interrupted: "这次回复中断了，请再发一次。",
  authentication: "助手暂时连不上服务，请联系维护者处理。",
  budget: "当前会话已达到使用上限，请新建会话后再试。",
  quota: "助手的可用额度不足，请联系维护者。",
  "rate-limit": "当前请求过于频繁，请稍后再试。",
  model: "当前模型不可用，请联系维护者。",
  capacity: "助手服务暂时繁忙，请稍后再试。",
};

interface MemberOptions {
  projectAlias: string;
  model: string | null;
  reasoningEffort: string | null;
  warmup?: MemberEngine["warmup"];
  watchSources?: MemberEngine["watchSources"];
  taskCliVersion?(): Promise<string | null>;
  listSkills(): Promise<AgentSkill[]>;
  createAgent(run: MemberRun): AgentAdapter | Promise<AgentAdapter>;
  gate?: MaintenanceAdmissionGate;
}

const now = () => new Date().toISOString();
const answerPhase = (saveFailed: boolean) => saveFailed ? "已生成答复，有文件未能保存" : "已完成";

interface Job {
  senderId: string;
  cancel: AbortController;
  done: Promise<void>;
  delivering: boolean;
  revision: number;
  cliVersion?: string | null;
  turn?: { agent: AgentAdapter; threadId: string; turnId: string; canSteer: () => boolean; catalog: AgentSkill[] };
  changing?: Promise<void>;
  repeat?: boolean;
  verify?: boolean;
  question?: string;
  attachmentFailure?: boolean;
  confirmed?: string;
}
type Notify = (text: string) => Promise<void>;
class SuspendForInput extends Error {}

export class MemberSupport {
  private readonly conversation: ConversationStore;
  private readonly reporters = new Map<string, ConversationStream>();
  private readonly targets = new Map<string, ReplyDeliveryTarget>();
  private readonly running = new Map<string, Job>();
  private readonly mediaPending = new Map<string, string>();
  private readonly settling = new Set<Promise<void>>();
  private unconfirmedStops = new Map<string, number | null>();
  private stopCheck?: NodeJS.Timeout;
  private stopped = false;
  private warming?: Promise<void>;
  private stopWatching?: () => void;
  private botId = "";
  private delivery!: MemberDelivery;
  private readonly input: MemberInput;
  constructor(private readonly config: BridgeConfig, private readonly db: BridgeDatabase,
    private readonly sessions: SessionService, private readonly channel: ChannelRuntimePort,
    private readonly artifacts: ArtifactService, private readonly logger: Logger,
    private readonly options: MemberOptions) {
    this.conversation = new ConversationStore(db);
    this.input = new MemberInput(config, db, (session, prompt) => this.buildTask(session, prompt),
      sender => this.canStart(sender), (task, reply) => {
        const detail = this.unconfirmedStops.size ? "已排队，正在核对引擎退出状态。" : "已排队，轮到后会继续。";
        this.conversation.begin(task, reply.userText, reply.observedAt);
        this.beginReply(task, reply.envelope, reply.target, detail);
        this.pump();
      }, options.gate);
  }

  start(botId: string) {
    this.botId = botId;
    this.unconfirmedStops = this.db.unconfirmedMemberStops(this.config.installationId);
    this.delivery = new MemberDelivery(this.config, this.db, this.channel, botId, this.options.projectAlias);
    this.delivery.recover();
    this.pump();
  }

  // All discovery, including background refresh, participates in maintenance.
  warmup(refresh = false) {
    const { gate, warmup, watchSources } = this.options;
    if (!warmup || this.stopped || this.warming || gate?.paused || this.unconfirmedStops.size || !this.config.members?.enabled) return;
    if (watchSources) this.stopWatching ??= watchSources(retry => this.warmup(retry));
    const run = () => warmup(refresh);
    const started = performance.now();
    this.warming = (gate ? gate.run(run, "warmup") : run()).then(() => {
      this.logger.info({ event: "member.warmup.completed", durationMs: Math.round(performance.now() - started) },
        "Member tool discovery ready");
    }).catch(error => {
      this.logger.warn({ event: "member.warmup.failed", fingerprint: diagnosticError(error).fingerprint },
        "Member tool discovery deferred to the next request");
    }).finally(() => { delete this.warming; });
  }

  async pause() { await Promise.all([this.input.pause(), this.warming]); }
  resume() { this.input.resume(); this.pump(); this.warmup(); }

  private ownTask(id: string, senderId: string) {
    return ownedMemberTask(this.config, this.db, this.botId, id, senderId, this.options.projectAlias);
  }

  private statusText(task: TaskRecord) {
    const question = this.conversation.question(task);
    if (question && task.status === "WAITING_INPUT") return question.question + (Date.now() >= question.expires
      ? "\n\n已超过自动接续时间。回复“继续”并补充条件即可重新核对。" : "");
    if (task.status === "NEEDS_RECONCILIATION") return task.phase + "。请联系维护者核对，暂时不会重复执行。";
    if (task.status === "SUCCEEDED") {
      return deliverySummary(task.phase, task.deliveryStatus, this.db.listArtifacts(task.id).map(file =>
        ({ name: path.basename(file.safePath), status: file.deliveryStatus })), memberBodyReceipt(this.db, task) === "ACKED");
    }
    const job = this.running.get(task.id);
    const confirmed = job?.revision === task.inputRevision ? job?.confirmed : undefined;
    return confirmed && task.status === "RUNNING" ? confirmed + "\n\n" + task.phase : task.phase;
  }

  private collectionUnavailable(task: TaskRecord) {
    if (!task.finishedAt || Date.parse(task.finishedAt) < Date.now() - this.config.retention.artifactDays * 86_400_000) {
      return "结果已超过文件保留期，请重新提问。";
    }
    if (task.deliveryStatus === "PENDING") return "结果正在补发，请稍后查看。";
    if (task.deliveryStatus === "NOT_STARTED" || this.db.hasSendingDelivery(task.id)) return "结果正在投递，请稍后查看。";
    return null;
  }

  private background(operation: Promise<void>) {
    this.settling.add(operation);
    void operation.catch(() => undefined).finally(() => this.settling.delete(operation));
  }

  private beginReply(task: TaskRecord, envelope: InboundEnvelope, target: ReplyDeliveryTarget,
    detail: string) {
    const old = this.reporters.get(task.id);
    if (old) this.background(old.freeze());
    this.reporters.delete(task.id);
    this.targets.set(task.id, target);
    if (!target.capability.actions.includes("stream") || !this.ownTask(task.id, envelope.senderId)) return;
    try {
      const channel = this.channel.createReplyChannel(envelope, "member");
      this.reporters.set(task.id, new ConversationStream({ task, channel, db: this.db,
        expires: Date.parse(target.capability.expiresAt), output: this.config.wecom }, detail));
    } catch { /* a short text reply can still be possible */ }
  }

  private choices(session: SessionRecord, kind: ChoiceKind, title: string, entries: Choice[], notify: Notify, input?: string) {
    const page = entries.slice(0, 20);
    this.conversation.setSelection(session, { kind, entries: page, ...(input ? { input } : {}) });
    return notify(choicesText(title, page));
  }

  private async chooseAttachments(session: SessionRecord, ids: string[], notify: Notify) {
    const { maxAttachmentsPerTask, maxAttachmentBytes, maxTotalAttachmentBytes } = this.config.limits;
    const available = this.db.pendingAttachments(session.senderId, session.id);
    const original = this.db.selectedAttachments(session.id);
    const additions = [...new Set(ids)].filter(id => !original.some(file => file.id === id));
    const incoming = available.filter(file => additions.includes(file.id));
    if (incoming.length !== additions.length) return notify("有附件已失效或不属于本会话。请用 /attachments 重新选择。");
    const all = [...original, ...incoming];
    if (all.length > maxAttachmentsPerTask || all.some(f => f.sizeBytes > maxAttachmentBytes)
      || all.reduce((n, f) => n + f.sizeBytes, 0) > maxTotalAttachmentBytes)
      return notify("超出单次附件数量或大小限制。本次没有新增选择，之前选中的文件仍然保留。");
    const selected = this.db.transaction(() => {
      for (const id of additions) this.db.selectAttachmentForNextTask(session.senderId, session.id, id);
      return this.db.selectedAttachments(session.id);
    });
    return notify("已为下个问题选中 " + selected.map(f => inlineCode(f.originalName)).join("、") + "，共 " + selected.length + " 份。");
  }

  private async collectResult(session: SessionRecord, target: ReplyDeliveryTarget, key: string, text: string,
    notify: Notify, selected?: Choice, explicitId?: string) {
    const body = resultRequest.test(text);
    const hint = explicitId ? "" : fileRequest.exec(text)?.[1]?.trim() ?? "";
    const batch = !selected && (hint === "全部" || hint === "全部文件");
    const recent = !selected && !explicitId && (batch || body);
    const latest = recent ? this.conversation.latest(session) : null;
    if (recent && !latest) return notify("这个会话还没有可领取的结果。");
    if (latest && (!this.ownTask(latest.id, session.senderId) || latest.status !== "SUCCEEDED")) {
      return notify(this.ownTask(latest.id, session.senderId) ? this.statusText(latest) : "请在原会话中领取。");
    }
    const tasks = (latest ? [latest] : this.conversation.open(session, true)).filter(t => t.status === "SUCCEEDED"
      && (!explicitId || t.id === explicitId) && (!selected || t.id === selected.taskId && t.inputRevision === selected.revision)
      && !!this.ownTask(t.id, session.senderId));
    if (!tasks.length && !explicitId && !selected) {
      const open = this.conversation.open(session);
      if (open.length === 1) return notify(this.statusText(open[0]!));
    }
    if (!tasks.length) return notify("这个会话还没有可领取的结果。");
    if (body && !selected) {
      const task = tasks[0]!;
      if (!task.resultText || this.collectionUnavailable(task)) return notify(this.collectionUnavailable(task) ?? "没有可领取的正文。");
      const full = this.db.listArtifacts(task.id).find(f => path.basename(f.safePath) === "result.md");
      if (full?.deliveryStatus === "UNCERTAIN")
        return notify("企微还没确认正文文件是否发出。若没收到，回复“没收到，重发 result.md”。");
      if (!full && task.errorText !== FILE_SAVE_FAILED && conversationResult(task.resultText, 0).resultNeedsFile)
        return notify("正文文件已不可用，请重新提问。");
      return this.delivery.send(task, target, full ? [full] : [], sha256(key), undefined, full ? "all" : "text");
    }
    const matches = tasks.flatMap(task => this.db.listArtifacts(task.id).filter(file =>
      selected ? file.id === selected.id : batch || fileMatches(file, hint)).map(file => ({ file, task })));
    if (!matches.length) {
      const task = tasks[0]!;
      if (explicitId && task.resultText && !this.collectionUnavailable(task) && !selected)
        return this.delivery.send(task, target, [], sha256(key), undefined, "text");
      return notify("这个会话没有匹配的原件，可能已经过期。请核对文件名或重新提供材料。");
    }
    if (!batch && (matches.length > 1 || !selected && /^\/artifacts$/iu.test(text))) return this.choices(session, "file",
      "要领取哪份文件？回复序号即可。", matches.map(({ file, task }) => ({ id: file.id, taskId: task.id, revision: task.inputRevision ?? 0,
        label: path.basename(file.safePath) + " · " + taskTitle(task) })), notify, text);
    const { task, file } = matches[0]!;
    if (!task.finishedAt || Date.parse(task.finishedAt) < Date.now() - this.config.retention.artifactDays * 86_400_000)
      return notify("《" + path.basename(file.safePath) + "》已超过保留期，请重新提供材料。");
    const requested = matches.map(m => m.file);
    if (requested.some(f => f.deliveryStatus === "PENDING"
      || this.db.db.prepare("SELECT 1 FROM delivery_attempts WHERE artifact_id=? AND outcome='SENDING'").get(f.id)))
      return notify("还有文件在发送中，暂时不会重复发送。");
    const uncertain = requested.find(f => f.deliveryStatus === "UNCERTAIN");
    if (uncertain && !resendConsent.test(text))
      return notify("企微还没确认《" + path.basename(uncertain.safePath) + "》是否发出。请先查看聊天记录，若没收到，回复“没收到，重发 "
        + path.basename(uncertain.safePath) + "”。");
    return this.delivery.send(task, target, requested, sha256(key), undefined, "files");
  }

  private async supplement(task: TaskRecord, session: SessionRecord, envelope: InboundEnvelope, key: string,
    text: string, target: ReplyDeliveryTarget, attachments: AttachmentService, notify: Notify, at: number,
    latest: number, explicit: boolean, filesReady = false) {
    const question = this.conversation.question(task);
    if (!this.ownTask(task.id, session.senderId) || task.sessionId !== session.id)
      return notify("请在原私聊会话继续。");
    if (!question && latest <= this.conversation.lastReceived(task))
      return notify("这条消息比上次补充更早，未替换当前要求。如仍需要，请重新发送。");
    if (question && (latest <= question.asked || !explicit && question.expires <= Date.now())) {
      return notify("这条补充和原追问的时间不匹配，请明确说“继续”并补充条件。");
    }
    if (question && !this.canStart(session.senderId) && this.db.queuedCount("member", session) >= this.config.limits.maxQueuedTasks)
      return notify("队列已满，原问题仍然保留，稍后再回复即可。");
    if (this.mediaPending.has(task.id)) return notify("正在核对刚才的附件，请等核对后再补充。");
    if (task.model !== this.options.model || task.reasoningEffort !== this.options.reasoningEffort || task.policyDigest !== this.policyDigest(task.prompt))
      return notify("当前能力或模型已变化，请重新提交问题，原记录会保留。");
    if (directSecret.test(text)) return notify("请去掉凭据和验证码后再补充。");
    // Keep the answer verbatim. Options already travel with the question
    // and cannot grant access by becoming part of the sender’s own words.
    const previous = this.conversation.effective(task);
    if (text.length + previous.prompt.length + (question?.question.length ?? 0) + 64 > this.config.limits.maxPromptChars)
      return notify("补充内容过长，请精简后再发。");
    const files = envelope.attachments;
    const job = this.running.get(task.id);
    if (job?.verify || task.status === "NEEDS_RECONCILIATION" || task.status === "CANCEL_REQUESTED")
      return notify("正在核对上次回复的状态，请稍后再补充。");
    const receive = async () => {
      if (!files.length) return;
      this.mediaPending.set(task.id, session.senderId);
      try {
        for (const file of files) {
          const receipt = await attachments.register(session.senderId, session, file, { clarificationTaskId: task.id }).completion;
          if (!receipt) throw new Error("No verified file");
        }
      } finally { this.mediaPending.delete(task.id); }
    };
    if ((!job || question) && files.length && !filesReady) {
      // Registration is serialized. Fetching and validating bytes must not
      // hold a sender's ingress queue or prevent an immediate cancellation.
      this.background((async () => {
        try {
          await receive();
          const current = this.db.getTask(task.id);
          if (this.stopped || current?.status !== task.status || current.inputRevision !== task.inputRevision) return;
          await this.supplement(current, session, envelope, key, text, target, attachments, notify, at, latest, explicit, true);
        } catch {
          const current = this.db.getTask(task.id);
          if (this.stopped || current?.status !== task.status || current.inputRevision !== task.inputRevision) return;
          const missing = "补充附件没有通过校验。原问题还在，请重新发缺少的文件。";
          if (!question && current.status === "QUEUED") {
            this.db.updateTask(task.id, { status: "RUNNING", phase: "正在接收补充附件" });
            this.conversation.park(current, missing, this.config.limits.followUpTtlMs);
            const reporter = this.reporters.get(task.id);
            this.reporters.delete(task.id);
            this.targets.delete(task.id);
            await reporter?.dispose();
          }
          await notify(missing);
        } finally { this.pump(); }
      })());
      return;
    }
    const next = this.db.transaction(() => {
      const appended = this.conversation.append(task, key, text, text || "已补充附件，继续处理原问题。", at,
        this.config.limits.maxPromptChars, explicit);
      return job && !question ? appended : this.conversation.queue(appended, this.config.revision, this.policyDigest(task.prompt));
    });
    this.beginReply(next, envelope, target, next.status === "QUEUED" ? "已收到补充，正在排队。" : "已收到补充，正在核对。");
    if (job && !question) {
      const turn = job.turn;
      const apply = async () => {
        if (turn?.agent.steerTurn && turn.canSteer() && !job.repeat && !job.cancel.signal.aborted && task.status === "RUNNING" && !files.length
          && !namedSkills(text, turn.catalog).length) {
          const status = await turn.agent.steerTurn(turn.threadId, turn.turnId, sha256(key).slice(0, 32), text).catch(() => "uncertain");
          // Text already being emitted belongs to the previous input. If it
          // raced a confirmed steer, restart from the complete saved request.
          if (status === "applied" && job.turn === turn && turn.canSteer()) {
            job.revision = next.inputRevision!;
            this.conversation.mark(next, "APPLIED");
            this.conversation.recordEngine(next, job.cliVersion);
            this.db.audit("member.steer.applied", task.senderId, task.id, { revision: next.inputRevision });
            return;
          }
          if (status !== "unavailable" && status !== "applied") {
            job.verify = true;
            this.conversation.mark(next, "VERIFY");
            job.cancel.abort();
            return;
          }
        }
        job.repeat = true;
        job.cancel.abort();
        if (files.length) {
          try { await receive(); }
          catch { job.attachmentFailure = true; }
        }
      };
      const pending = apply();
      job.changing = pending;
      const settled = pending.finally(() => { if (job.changing === pending) delete job.changing; });
      if (files.length) this.background(settled);
      else await settled;
      return;
    }
    this.pump();
  }

  async handle(event: InboundChannelEvent, attachments: AttachmentService): Promise<void> {
    const { identity } = event;
    if (!this.config.members.enabled || this.stopped || event.kind !== "message" || identity.conversation.kind !== "direct"
      || identity.channelAccountId !== this.botId || identity.channelKind !== this.channel.kind || identity.installationId !== this.config.installationId
      || identity.conversation.id !== identity.senderIdentityId
      || !event.reply?.actions.includes("text") || !(Date.parse(event.reply.expiresAt) > Date.now())) return;
    const envelope = projectChannelMessage(event);
    // Both 2.9.1 routes may already have accepted this message. Never choose a
    // key by user role. Delay the actual claim until batch or command admission.
    const wecom = identity.channelKind === "wecom";
    const key = wecom ? deployedWeComEventKey(event) : genericEventKey(event);
    const compatibilityKey = wecom ? genericEventKey(event) : undefined;
    let claimed = false;
    const target: ReplyDeliveryTarget = { mode: "reply", identity, capability: event.reply };
    const notify = async (markdown: string) => {
      await this.channel.send({ kind: "reply-text", target, markdown,
        tracking: { kind: "best-effort", operationRef: event.eventRef } }).catch(() => undefined);
    };
    try {
      if (compatibilityKey) {
        const sender = this.db.inboundSender(key) ?? this.db.inboundSender(compatibilityKey);
        if (sender !== undefined) {
          if (sender !== envelope.senderId) this.logger.warn({ event: "member.inbound.id_collision" }, "Inbound identity mismatch");
          return;
        }
      }

      const project = this.options.projectAlias;
      const userText = projectChannelMessage({ ...event, parts: event.parts.filter(p => p.kind === "text" && p.source !== "voice-transcript") }).text?.trim() ?? "";
      const session = this.sessions.member(envelope, project);
      const timestamp = Date.parse(event.occurredAt);
      const at = Number.isFinite(timestamp) ? Math.min(timestamp, Date.now()) : Date.now();
      const latest = at + (event.timeSource === "provider" && at % 1000 === 0 ? 1000 : 1);
      const direct = event.parts.every(p => p.kind !== "text" || p.source !== "voice-transcript")
        && event.parts.every(p => p.kind !== "media" || p.origin === "body");
      const quoted = event.parts.flatMap(p => p.kind === "quote" && p.text ? [p.text.trim()] : []);
      const mediaOnly = !envelope.text && envelope.attachments.length > 0;
      const natural = /^(?:取消|取消任务|停下|停一下|停止|停止任务|别查了|先不做了|不用继续了)[。！!]?$/u.test(userText) ? "/cancel"
        : /^(?:查看进度|查看状态|进度|进度如何|现在进度|处理到哪了)[？?。]?$/u.test(userText) ? "/status"
        : /^(?:帮助|使用说明)$/u.test(userText) ? "/help" : null;
      let command = parseCommand(userText === "恢复自动选择" ? "/use-skill none" : natural ?? userText);
      if (!userText && envelope.text && !envelope.text.trim().startsWith("/"))
        command = { type: "submit", prompt: envelope.text };
      const { current: selection, stale } = this.conversation.selection(session, latest);
      const index = /^(?:选|第)?(\d{1,2})(?:个|项)?$/u.exec(userText)?.[1];
      const chosen = selection && index ? selection.entries[Number(index) - 1] : undefined;
      const open = this.conversation.open(session);
      for (const [id, job] of this.running) {
        if (job.senderId !== session.senderId) continue;
        const active = this.db.getTask(id);
        if (active?.sessionId === session.id && active.senderId === session.senderId && active.status === "SUCCEEDED"
          && active.deliveryStatus !== "DELIVERED") open.push(active);
      }
      const waiting = open.filter(t => t.status === "WAITING_INPUT");
      const valid = open.filter(t => t.status !== "WAITING_INPUT" || (this.conversation.question(t)?.expires ?? 0) > Date.now());
      const claim = () => claimed = this.db.claimInbound(key, session.senderId, envelope.messageId,
        envelope.attachments.length ? "attachment" : "text", compatibilityKey);
      const sharing = this.config.members.sharing;
      if (!sharing.readAttachments && (envelope.attachments.length || /^\/attachments(?:\s|$)/iu.test(userText)
        || selection?.kind === "attachment" && (index || /^\d[\d，,、\s]+$/u.test(userText)))) {
        if (claim()) await notify("当前未开放附件读取。可以直接发送文字。");
        return;
      }
      if (!userText && quoted.length && !envelope.attachments.length && direct) {
        if (claim()) await notify("请在引用之外补充你的问题。");
        return;
      }
      if (envelope.unsupportedType || directSecret.test(userText)) {
        if (!claim()) return;
        return notify(envelope.unsupportedType ? "暂时无法读取这类消息。可以发文字、支持的文件，或截取关键画面并说明问题。" : "请先移除凭据或验证码。");
      }
      const multiple = /^(?:选|选择)?\s*(\d{1,2}(?:[，,、\s]+\d{1,2}){1,19})$/u.exec(userText)?.[1];
      if ((index || multiple) && stale) {
        if (claim()) await notify("这条序号与当前清单的时间不符。请重新打开清单后选择。");
        return;
      }
      if (selection?.kind === "attachment" && (index || multiple)) {
        if (!claim()) return;
        const picks = (multiple ?? index!).split(/[，,、\s]+/u).map(n => selection.entries[Number(n) - 1]);
        if (!direct || quoted.length || envelope.attachments.length || picks.some(f => !f))
          return notify("请直接回复本页的附件序号，例如 1、3。");
        // Keep this list until the next non-selection message or its original expiry.
        return await this.chooseAttachments(session, picks.map(f => f!.id), notify);
      }
      if (selection && (multiple || index && (!chosen || !direct || quoted.length || envelope.attachments.length))) {
        if (claim()) await notify("请回复当前清单里的一个序号。");
        return;
      }
      if (chosen && selection) {
        if (selection.kind === "file") {
          if (claim()) {
            this.conversation.clearSelection(session);
            await this.collectResult(session, target, key, selection.input ?? "", notify, chosen);
          }
          return;
        }
        if (["cancel", "status", "continue"].includes(selection.kind)
          && !open.some(t => t.id === chosen.id && t.inputRevision === chosen.revision)) {
          if (claim()) await notify("对话已更新，请先查看进度。");
          return;
        }
      }
      if (selection) this.conversation.clearSelection(session);
      if (direct && !quoted.length && !envelope.attachments.length && /^(?:取消(?:附件)?选择|重选附件|\/attachments clear)$/iu.test(userText)) {
        if (!claim()) return;
        this.db.clearAttachmentSelection(session.senderId, session.id);
        return notify("已取消本次附件选择，原文件仍在本会话。用 /attachments 可以重新选择。");
      }
      if (chosen && selection) {
        if (selection.kind === "session") command = { type: "resume", sessionId: chosen.id };
        if (selection.kind === "skill") command = { type: "use-skill", name: chosen.id };
        if (selection.kind === "status" || selection.kind === "cancel") command = { type: selection.kind, taskId: chosen.id };
      }
      if (direct && !envelope.attachments.length && (command.type === "artifacts" || /^\/artifacts$/iu.test(userText)
        || resultRequest.test(userText) || fileRequest.test(userText))) {
        if (!sharing.createFiles) {
          if (claim()) await notify("当前未开放文件交付。");
          return;
        }
        if (claim()) await this.collectResult(session, target, key, userText, notify, undefined,
          command.type === "artifacts" ? command.taskId : undefined);
        return;
      }
      // An unknown command must never answer a pending question. A path like
      // /api/orders can still be supplied as text when Codex asks for one.
      const slashAnswer = waiting.length && command.type === "invalid" && /^\/[^/\s]*\//u.test(userText);
      const submit = command.type === "submit" ? command : null;
      const explicit = explicitlyContinue.test(userText) || !!(chosen && selection?.kind === "continue");
      const candidates = resolveCandidates(explicit ? open : valid, userText, quoted, task => this.conversation.question(task)?.question)
        .filter(t => !chosen || selection?.kind !== "continue" || t.id === chosen.id);
      const newTopic = attachmentCommand.test(userText) || (!explicit && separateTopic.test(userText));
      if (this.unconfirmedStops.size && (command.type === "skills" || command.type === "use-skill" || submit || mediaOnly)) {
        if (claim()) await notify("正在核对引擎退出状态，已暂停接收新问题。请稍后重试或联系维护者。");
        return;
      }
      if ((submit || mediaOnly || slashAnswer) && !newTopic && direct && candidates.length && (userText || envelope.attachments.length)) {
        if (!claim()) return;
        if (candidates.length > 1) return this.choices(session, "continue", "要接着处理哪件事？", candidates.map(taskChoice), notify, userText);
        const task = candidates[0]!;
        return await this.supplement(task, session, envelope, key,
          chosen && selection?.kind === "continue" ? selection.input ?? "" : userText, target, attachments, notify, at, latest, explicit);
      }
      if (!newTopic && waiting.length && !valid.length && (submit || mediaOnly || slashAnswer)) {
        if (claim()) await notify("上次的追问已过期。回复“继续”并补充条件，我会重新核对。另问一件事可用 /run。");
        return;
      }
      if (submit || mediaOnly) {
        // Explicitly independent requests must not join an unsealed earlier
        // question. Ordinary follow-up lines still share the collection window.
        if (submit && newTopic) await this.input.separateQuestion(session);
        const prompt = submit && userText.startsWith("/") ? submit.prompt : envelope.text;
        return await this.input.collect(envelope, session, key, submit ? prompt : null, userText.startsWith("/"),
          attachments, { target, notify, userText, observedAt: at }, compatibilityKey);
      }
      if (!claim()) return;
      if (envelope.attachments.length) return notify("附件请与问题一起发送，不要和控制指令混发。");
      switch (command.type) {
        case "attachments": {
          const offset = ((command.page ?? 1) - 1) * 10;
          const available = this.db.pendingAttachments(session.senderId, session.id);
          const page = available.slice(offset, offset + 10);
          if (!page.length) return notify("本页没有可用附件。");
          const next = available.length > offset + 10 ? " 下一页用 /attachments list " + (offset / 10 + 2) + "。" : "";
          return this.choices(session, "attachment", "回复序号选择文件，可连续选择或一次回复 1、3。发“重选附件”可取消选择。仅处理附件可发 /attachments only 加问题。" + next, page.map(f =>
            ({ id: f.id, revision: 0, label: f.originalName + " · " + f.sizeBytes + " 字节 · " + f.id })), notify);
        }
        case "use-attachment": return await this.chooseAttachments(session, [command.attachmentId], notify);
        case "skills": {
          const skills = await this.options.listSkills();
          if (!skills.length) return notify("当前没有可用的共享技能。");
          return this.choices(session, "skill", "当前技能为" + (session.selectedSkill ?? "自动选择") + "。回复序号切换。",
            skills.map(skill => ({ id: skill.pluginId ? skill.pluginId + "::" + skill.name : skill.name,
              revision: 0, label: "$" + skill.name + (skill.pluginId ? " · " + skill.pluginId : "") })), notify);
        }
        case "use-skill": {
          if (["none", "off", "关闭", "无"].includes(command.name.toLowerCase())) {
            this.db.setSessionSkill(session.id, null);
            return await notify("已取消当前会话的默认技能，恢复自动选择。可在单条消息中用 $技能名 点名。");
          }
          const separator = command.name.indexOf("::");
          const pluginId = separator > 0 ? command.name.slice(0, separator) : null;
          const name = (separator > 0 ? command.name.slice(separator + 2) : command.name).replace(/^\$/u, "");
          const skills = await this.options.listSkills();
          const matches = skills.filter(skill => skill.name === name && (pluginId === null || skill.pluginId === pluginId));
          if (!matches.length) return await notify("该技能当前不可用，请发送 /skills 查看。");
          if (matches.length > 1) return await notify("技能名称存在多个来源，请使用 /use-skill <插件 ID>::<技能名>。");
          const selected = matches[0]!;
          this.db.setSessionSkill(session.id, selected.name, selected.pluginId);
          return await notify(`已选择 ${inlineCode(`$${selected.name}`)}，从本会话的下个问题开始生效。`);
        }
        case "input": {
          const result = await this.input.control(session, command.action);
          if (result) await notify(result);
          return;
        }
        case "new-session": {
          const fresh = this.sessions.member(envelope, project, "new");
          return notify("已新建会话 " + fresh.id + "。用 /sessions 可以切回之前的对话。");
        }
        case "session": return await notify("当前会话 " + session.id);

        case "sessions": {
          const entries = this.db.memberSessions(envelope, project)
            .map(s => {
              if (s.projectAlias !== project) return { id: s.id, label: "原会话 · 将按当前共享范围重新开始 · " + s.id, revision: 0 };
              const latest = this.conversation.latest(s);
              const title = latest && this.ownTask(latest.id, session.senderId) ? taskTitle(latest) : "新对话";
              const waiting = this.conversation.open(s).some(t => t.status === "WAITING_INPUT");
              const label = [s.id === session.id ? "当前" : "", title, waiting ? "待补充" : "", s.id].filter(Boolean).join(" · ");
              return { id: s.id, label, revision: 0 };
            });
          return this.choices(session, "session", "回复序号切换会话。", entries, notify);
        }
        case "resume": {
          const resumed = this.sessions.member(envelope, project, { resume: command.sessionId });
          this.conversation.clearSelection(resumed);
          const pending = this.conversation.open(resumed).filter(t => t.status === "WAITING_INPUT" && this.ownTask(t.id, resumed.senderId));
          const extra = pending.length === 1 ? "\n\n" + this.statusText(pending[0]!)
            : pending.length ? "\n\n有 " + pending.length + " 个问题待补充，回复“查看进度”可以选择。" : "";
          return notify("已切回会话 " + resumed.id + "。" + (resumed.id !== command.sessionId
            ? "共享范围已变化，已隔离原上下文和文件。" : "") + extra);
        }
        case "status":
        case "cancel": {
          const taskId = command.taskId;
          const candidates = taskId ? open.filter(t => t.id === taskId) : open;
          if (!taskId && !candidates.length) {
            const pending = await this.input.control(session, command.type, null);
            if (pending) return notify(pending);
          }
          if (candidates.length > 1) return this.choices(session, command.type,
            command.type === "cancel" ? "要取消哪件事？" : "要查看哪件事？", candidates.map(taskChoice), notify);
          const task = candidates[0] ?? (command.type === "status" ? this.db.listScopedTasks(envelope, 50)
            .find(t => t.sessionId === session.id && (!taskId || t.id === taskId) && this.ownTask(t.id, session.senderId)) : undefined);
          if (!task) return notify("当前没有对应的对话。");
          if (command.type === "status" || task.status === "NEEDS_RECONCILIATION") return notify(this.statusText(task));
          if (task.status === "QUEUED" || task.status === "WAITING_INPUT") {
            this.db.updateTask(task.id, { status: "CANCELLED", phase: "已取消", finishedAt: now() });
            const old = this.reporters.get(task.id);
            this.reporters.delete(task.id);
            this.targets.delete(task.id);
            if (old) this.background(old.freeze("已取消。"));
            return notify(task.status === "QUEUED" ? "已取消排队。" : "已取消。");
          }
          const job = this.running.get(task.id);
          if (!job) return notify("这次对话已经结束。");
          job.repeat = false;
          this.db.updateTask(task.id, { status: "CANCEL_REQUESTED", phase: "正在停止" });
          job.cancel.abort();
          void this.reporters.get(task.id)?.drainProgress();
          return notify("正在停止，已发出的请求可能仍会返回。");
        }
        case "invalid": return notify(waiting.length ? "请直接回复补充内容。输入 /help 查看可用指令。" : helpConversation);
        default: return notify(helpConversation);
      }
    } catch {
      await notify("请求不可用，请检查自己的会话和输入。");
    } finally {
      if (claimed) this.db.setInboundStatus(key, "PROCESSED");
    }
  }

  private policyDigest(prompt: string) {
    return sha256(JSON.stringify([attachmentCommand.test(prompt) ? "attachments" : "private",
      this.options.projectAlias, this.options.model, this.options.reasoningEffort]));
  }

  private buildTask(session: SessionRecord, prompt: string): TaskRecord {
    const createdAt = now();
    const { model, reasoningEffort } = this.options;
    const record: TaskRecord = {
      id: taskId(), senderId: session.senderId, sessionId: session.id, projectAlias: session.projectAlias,
      mode: "analyze", prompt, status: "QUEUED", phase: "排队中", model, reasoningEffort,
      configRevision: this.config.revision, policyDigest: this.policyDigest(prompt),
      codexThreadId: null, codexTurnId: null, worktreePath: null, worktreeBaseCommit: null,
      deliveryStatus: "NOT_STARTED", resultText: null, errorText: null,
      createdAt, updatedAt: createdAt, startedAt: null, finishedAt: null,
    };
    return record;
  }

  private async ask(task: TaskRecord, markdown: string, target?: ReplyDeliveryTarget, reporter?: ConversationStream) {
    const revision = task.inputRevision ?? 0;
    const intent = { taskId: task.id, inputRevision: revision, artifactId: null, intentId: task.id + ":reply:" + revision + ":question" };
    try {
      await reporter?.drainProgress();
      const current = this.ownTask(task.id, task.senderId);
      if (current?.inputRevision !== revision || current.status !== "WAITING_INPUT" || !this.conversation.question(current)) return;
      const tracking = { kind: "durable" as const, ...intent };
      // Once the original callback has closed, a still-pending question is a
      // distinct message. Never replay a question whose own ACK was lost.
      if (target && !reporter?.passiveUnavailable && Date.parse(target.capability.expiresAt) > Date.now()
        && (reporter?.isLive || target.capability.actions.includes("text"))) {
        await trackedSend(this.db, { ...intent, channelKind: "reply-question" }, async () => {
          if (reporter?.isLive) return reporter.finishPayload(markdown);
          requireAccepted(await this.channel.send({ kind: "reply-text", target, tracking, markdown }));
        });
      } else {
        if (!this.config.members?.enabled || !this.config.wecom.proactiveSend || !this.channel.connected)
          throw new Error("Question available on request");
        const recipient = durableTarget({ installationId: this.config.installationId, channelAccountId: this.botId,
          channelKind: "wecom", senderIdentityId: current.senderId, conversation: { kind: "direct", id: current.senderId } });
        await trackedSend(this.db, { ...intent, channelKind: "proactive-question" }, async () => {
          requireAccepted(await this.channel.send({ kind: "proactive-markdown", target: recipient, tracking, markdown }));
        });
      }
      this.db.audit("member.question.acked", task.senderId, task.id, { revision });
    } catch {
      this.db.audit("member.question.unconfirmed", task.senderId, task.id, { revision });
    } finally { await reporter?.dispose(); }
  }

  // Keep replies ordered for each sender, even across sessions. File receipts
  // and pending uploads do not reserve execution capacity for other senders.
  private get capacity() {
    let free = concurrentUserLimit(this.config);
    const busy = new Set(this.mediaPending.values());
    for (const job of this.running.values()) {
      busy.add(job.senderId);
      if (!job.delivering) free--;
    }
    return { free, busy };
  }

  private canStart(senderId: string) {
    const { free, busy } = this.capacity;
    return free > 0 && !busy.has(senderId) && !this.stopped && !this.options.gate?.paused && !this.unconfirmedStops.size;
  }

  // Probe only our recorded child. A recycled PID or denied probe keeps the
  // queue paused. Without an identifiable child, maintenance must verify exit
  // offline and reconcile that task before restarting the service.
  private reconcileStops(): void {
    for (const [id, pid] of this.unconfirmedStops) {
      if (pid === null || this.running.has(id)) continue;
      try { process.kill(pid, 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      try {
        this.db.transaction(() => {
          const task = this.db.getTask(id);
          if (task?.status !== "NEEDS_RECONCILIATION") return;
          this.db.updateTask(id, task.resultText
            ? { status: "SUCCEEDED", phase: answerPhase(task.errorText === FILE_SAVE_FAILED) }
            : { status: "FAILED", phase: "引擎已退出，未自动重试，请重新提问" });
          this.db.audit("member.engine.exit_confirmed", null, id, {});
        });
      } catch {
        this.logger.warn({ event: "member.engine.reconciliation_failed", taskId: id }, "Could not persist engine exit");
        continue;
      }
      this.unconfirmedStops.delete(id);
    }
    if (!this.stopCheck && [...this.unconfirmedStops.values()].some(pid => pid !== null)) {
      this.stopCheck = setTimeout(() => {
        delete this.stopCheck;
        this.pump();
      }, 5_000).unref();
    }
  }

  private pump(): void {
    if (this.unconfirmedStops.size && !this.stopped && !this.options.gate?.paused) {
      this.reconcileStops();
      if (this.unconfirmedStops.size) return;
    }
    while (!this.stopped && !this.options.gate?.paused) {
      const { free, busy } = this.capacity;
      if (free <= 0) break;
      const task = this.db.transaction(() => {
        const next = this.db.nextQueuedTask("member", {
          installationId: this.config.installationId, botId: this.botId, projectAlias: this.options.projectAlias,
        }, [...busy]);
        if (!next) return null;
        return this.db.updateTask(next.id, { status: "PREPARING", phase: "正在准备回复", startedAt: next.startedAt ?? now() });
      });
      if (!task) break;
      const cancel = new AbortController();
      const job: Job = { senderId: task.senderId, cancel, done: Promise.resolve(), delivering: false, revision: task.inputRevision ?? 0 };
      this.running.set(task.id, job);
      this.reporters.get(task.id)?.update(attachmentCommand.test(task.prompt) ? "本次只使用附件，不连接内部资料。" : "正在处理你的问题。");
      const execute = () => this.execute(task, job);
      const done = (this.options.gate ? this.options.gate.run(execute) : Promise.resolve().then(execute)).catch(() => {
        this.logger.error({ event: "member.execution.unsettled", taskId: task.id }, "Member task needs reconciliation");
        if (this.running.get(task.id)?.delivering) this.db.updateTask(task.id, { deliveryStatus: "UNCERTAIN" });
        else this.db.updateTask(task.id, { status: "NEEDS_RECONCILIATION", phase: "执行状态待核对", finishedAt: now() });
      }).finally(async () => {
        if (job.changing) await job.changing.catch(() => undefined);
        const current = this.db.getTask(task.id);
        if (job.delivering && current?.status === "CANCEL_REQUESTED") {
          this.db.updateTask(task.id, { status: "CANCELLED", phase: "已停止后续发送", finishedAt: now() });
        }
        if (job.repeat && !job.verify && current && current.status === "SUCCEEDED" && current.inputRevision !== job.revision) {
          this.conversation.queue(current, this.config.revision, this.policyDigest(current.prompt));
        }
        if (this.db.getTask(task.id)?.status !== "QUEUED") {
          const reporter = this.reporters.get(task.id);
          this.reporters.delete(task.id);
          this.targets.delete(task.id);
          await reporter?.dispose();
        }
        this.running.delete(task.id);
        this.pump();
      });
      job.done = done;
    }
  }

  private async execute(record: TaskRecord, job: Job): Promise<void> {
    const cancel = job.cancel.signal;
    const effective = this.conversation.effective(record);
    const attachmentsOnly = attachmentCommand.test(record.prompt);
    const task = { ...record, prompt: effective.prompt.replace(attachmentCommand, "") };
    const started = performance.now();
    const target = this.targets.get(task.id);
    const session = this.db.getSession(task.sessionId);
    if (!session || !this.ownTask(task.id, task.senderId) || task.configRevision !== this.config.revision
      || task.policyDigest !== this.policyDigest(record.prompt) || task.model !== this.options.model || task.reasoningEffort !== this.options.reasoningEffort
      || (target && (session.senderId !== target.identity.senderIdentityId || session.botId !== target.identity.channelAccountId))) {
      this.db.updateTask(task.id, { status: "FAILED", phase: "原私聊或配置已改变，未执行", finishedAt: now() });
      return;
    }
    this.conversation.mark(task, "APPLIED");
    const remaining = this.config.codex.turnTimeoutMs - (task.executionMs ?? 0);
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(Math.max(1, remaining))]);
    let agent: AgentAdapter | undefined;
    let answer: string | undefined;
    let preflightMessage: string | undefined;
    let failureHint: string | undefined;
    let policyMismatch = false;
    let restoreFailed = false;
    const files: ArtifactRecord[] = [];
    let saveFailed = false;
    let stopped = true;
    try {
      signal.throwIfAborted();
      const { sharing } = this.config.members;
      const { available, missing, replaced } = this.conversation.materials(task);
      if (attachmentsOnly && !available.length && !missing) {
        job.question = "请发来这次要处理的附件。";
        throw new SuspendForInput();
      }
      if (missing) {
        job.question = "已记下你的补充。原附件有 " + missing + " 份已过期，请重新发送这 " + missing + " 份文件。";
        throw new SuspendForInput();
      }
      const catalog = attachmentsOnly ? [] : await cancellable(signal, this.options.listSkills);
      const skills = attachmentsOnly ? [] : resolveTaskSkills(effective.userText, session, catalog);
      for (const skill of skills) this.db.audit("member.task.skill_selected", task.senderId, task.id, { name: skill.name, pluginId: skill.pluginId });
      const fileWork = new TaskFiles();
      const create = sharing.createFiles;
      const canRead = sharing.readAttachments;
      const tools = fileWork.tools({
        create,
        tabular: canRead && available.some(f => f.kind === "csv" || f.kind === "xlsx" || f.kind === "text" && /\.tsv$/iu.test(f.originalName)),
        media: canRead && available.some(f => f.kind === "image" || f.kind === "pdf"),
      });
      const currentInput = () => {
        const current = this.db.getTask(task.id);
        return !cancel.aborted && !job.changing && current?.inputRevision === job.revision && current.status === "RUNNING";
      };
      const run: MemberRun = {
        sessionId: session.id, attachmentsOnly, skills, tools, signal,
        current: () => !signal.aborted && currentInput(),
        verified: ({ tools, skills }) => this.db.audit("member.thread.verified", task.senderId, task.id, { tools, skills, revision: job.revision }),
        charge: bytes => {
          if (this.conversation.used(task.id, "intermediate") + Math.max(1, bytes) > 1024 * 1024) return false;
          this.conversation.charge(task.id, "intermediate", bytes);
          return true;
        },
      };
      // Only cancel this job's wait. Other members may still need the same discovery.
      agent = await cancellable(signal, async () => {
        const created = await prepareMemberEngine(async () => this.options.createAgent(run));
        if (signal.aborted) await created.stop();
        return created;
      });
      signal.throwIfAborted();
      const isolate = replaced || this.conversation.isolate(task, session);
      job.cliVersion = await this.options.taskCliVersion?.().catch(() => null) ?? null;
      const progress = new MemberProgress((value, fact) => {
        if (!signal.aborted && !job.changing) {
          if (fact) job.confirmed = fact;
          this.reporters.get(task.id)?.update(value, fact);
        }
      }, snapshot => {
        if (!signal.aborted && !job.changing && this.db.getTask(task.id)?.inputRevision === job.revision)
          this.reporters.get(task.id)?.publish(snapshot);
      });
      await runMemberWorkflow(agent, fileWork, this.db, this.logger,
        this.config, session, task, skills, signal, question => {
          if (sensitiveQuestion.test(question) || directSecret.test(question)) throw new Error("无法追问");
          job.question = truncateUtf8(sanitizeMarkdownForChat(question).trim(), 8_000);
          if (!job.question) throw new Error("追问为空");
          throw new SuspendForInput();
        }, progress, async (result, recovered) => {
          const reviewed = fileWork.reviewed();
          if (!run.current()) throw new Error("本次输入已更新");
          // A verified answer survives a local file error. Only the artifacts
          // committed by ArtifactService may be sent or collected later.
          const save = async (write: () => Promise<ArtifactRecord[]>) => {
            progress.writing(this.db.updateTask(task.id, { phase: "正在生成文件" }));
            try { files.push(...await write()); }
            catch (error) {
              if (!currentInput()) throw error;
              saveFailed = true;
              this.logger.warn({ event: "member.file.save_failed", taskId: task.id, revision: job.revision,
                fingerprint: diagnosticError(error).fingerprint }, "Verified answer retained after file save failure");
            }
          };
          if (reviewed.length) {
            if (!create) throw new Error("未开放文件交付");
            await save(() => this.artifacts.writeReviewed(task.id, reviewed, signal, job.revision));
          }
          const text = [recovered ? "原线程已丢失，未保留此前上下文。" : null, result,
            fileWork.unregistered ? "本轮没有登记通过核验的成品，未发送文件。" : null,
            this.conversation.previousFiles(task.id, job.revision)].filter(Boolean).join("\n\n");
          const completed = { ...task, inputRevision: job.revision, status: "SUCCEEDED" as const, phase: answerPhase(saveFailed) };
          const presentation = conversationResult(text, files.length, {
            allowFile: create, inlineMaxBytes: this.config.wecom.inlineMaxBytes,
          });
          if (presentation.resultNeedsFile) {
            await save(async () => [await this.artifacts.writeResult(completed, text, signal)]);
          }
          if (!currentInput()) throw new Error("本次输入已更新");
          answer = create ? text : presentation.payload;
        }, {
          start: (threadId, turnId, canSteer) => {
            this.conversation.recordEngine({ ...task, inputRevision: job.revision }, job.cliVersion);
            if (canSteer()) job.turn = { agent: agent!, threadId, turnId, canSteer, catalog };
          },
          finish: async () => {
            if (job.changing) await job.changing;
            delete job.turn;
            signal.throwIfAborted();
            return job.revision;
          },
          fresh: isolate, attachmentsOnly, reply: effective.reply,
          attachments: available,
        });
    } catch (error) {
      const current = this.db.getTask(task.id);
      const confirmed = error instanceof ConfirmedMemberTurnFailure && typeof error.kind === "string"
        && Object.hasOwn(memberFailureHints, error.kind);
      if (confirmed) failureHint = memberFailureHints[error.kind];
      if (isAgentAcknowledgementUncertain(error)) {
        failureHint = "暂时无法确认请求是否已收到。为避免重复处理，请先联系维护者核对。";
        this.db.audit("member.engine.ack_uncertain", task.senderId, task.id, { turnAcknowledged: !!current?.codexTurnId });
      } else if (error instanceof AgentOperationError && error.kind === "capability-unavailable") {
        failureHint = "助手暂时无法处理这类请求，请联系维护者。";
      } else if (error instanceof AgentOperationError && error.kind === "temporary-unavailable") {
        failureHint = "助手暂时不可用，请稍后再试。";
      }
      if (error instanceof TaskPreflightError) preflightMessage = error.message;
      policyMismatch = error instanceof AgentOperationError
        && (error.kind === "member-policy-mismatch" || error.kind === "member-skills-changed" || error.kind === "member-tools-changed");
      restoreFailed = error instanceof AgentOperationError && error.kind === "member-restore-failed";
      if (!job.question && !job.repeat) this.logger.warn({ event: "member.execution.failed", taskId: task.id, phase: current?.phase,
        turnAcknowledged: !!current?.codexTurnId, reason: error instanceof AgentOperationError || confirmed ? error.kind : "other",
        fingerprint: diagnosticError(error).fingerprint }, "Member task did not complete");
    } finally {
      if (agent) await agent.stop().catch((error: unknown) => {
        stopped = false;
        const pid = error instanceof Error && "code" in error && error.code === "AGENT_EXIT_UNCONFIRMED"
          && "pid" in error && typeof error.pid === "number" && Number.isSafeInteger(error.pid) && error.pid > 0 ? error.pid : null;
        this.unconfirmedStops.set(task.id, pid);
        this.logger.warn({ event: "member.engine.stop_unconfirmed", taskId: task.id, automaticCheck: pid !== null },
          "Queue paused pending engine exit confirmation");
      });
    }
    this.conversation.addTime(task.id, performance.now() - started);
    if (job.changing) await job.changing;
    const latest = this.db.getTask(task.id)!;
    if (stopped && job.verify) {
      this.db.updateTask(task.id, { status: "NEEDS_RECONCILIATION", phase: "补充是否被采用还需核对", finishedAt: now() });
      this.db.audit("member.steer.unconfirmed", task.senderId, task.id, { revision: latest.inputRevision });
      const stream = this.reporters.get(task.id);
      await stream?.finishPayload("补充是否被采用还需核对。我已停止发送旧结果，请联系维护者。").catch(() => undefined);
      return;
    }
    if (stopped && latest.status !== "CANCEL_REQUESTED" && !this.stopped) {
      if (job.attachmentFailure) job.question = "补充附件没有通过校验，请重新发缺少的文件。";
      if (job.repeat && !job.attachmentFailure) {
        this.conversation.queue(latest, this.config.revision, this.policyDigest(latest.prompt));
        return;
      }
      if (job.question && !signal.aborted || job.attachmentFailure) {
        const question = job.question!;
        if (latest.status === "PREPARING") this.db.updateTask(task.id, { status: "RUNNING", phase: "等待补充" });
        const pending = this.conversation.park(latest, question, this.config.limits.followUpTtlMs);
        const reporter = this.reporters.get(task.id);
        this.reporters.delete(task.id);
        this.background(this.ask(pending, question, this.targets.get(task.id), reporter));
        return;
      }
    }
    // An unconfirmed exit still holds the global slot. It does not invalidate
    // a verified answer for the exact, unchanged input.
    const success = !!answer && !cancel.aborted && !job.verify && !job.repeat && !job.attachmentFailure
      && latest.status === "RUNNING" && latest.inputRevision === job.revision;
    const phase = !stopped ? (success ? "答复已生成，正在核对引擎退出状态" : "执行状态待核对")
      : cancel.aborted ? "已取消" : success ? answerPhase(saveFailed)
      : signal.aborted ? "回复超时"
      : latest.phase === "正在接收补充附件" ? "补充附件接收失败，本次分析已停止。请检查文件，重新提问并附上所需文件。"
      : policyMismatch ? "暂时无法确认可用的资料范围，请稍后再试。"
      : restoreFailed ? "暂时无法恢复原会话，请稍后再试。"
      : latest.phase === "正在生成文件" ? "文件生成失败，未发送文件。请简化内容或改用其他格式重试。"
      : preflightMessage ? preflightMessage
      : latest.phase === "正在解析附件" ? "附件解析失败，请检查文件后重新发送。Excel 请用未加密的 .xlsx 或 .csv。"
      : failureHint ?? "这次没能拿到完整回复，请稍后再试。";
    const finished = this.db.transaction(() => {
      if (!stopped) this.db.audit("member.engine.stop_unconfirmed", null, task.id, { pid: this.unconfirmedStops.get(task.id) });
      return this.db.updateTask(task.id, {
        status: !stopped ? "NEEDS_RECONCILIATION" : cancel.aborted ? "CANCELLED" : success ? "SUCCEEDED" : "FAILED",
        finishedAt: now(), resultText: success ? answer! : null, phase, errorText: success && saveFailed ? FILE_SAVE_FAILED : null,
      });
    });
    // The agent has stopped. Keep tracking the send for shutdown, but let
    // another member start without waiting for a file upload or its receipt.
    if (stopped) {
      job.delivering = true;
      this.pump();
    }
    // Keep only a confirmed public milestone on interruption. Unchecked
    // model output, unfinished numbers and draft files never become a result.
    const milestone = job.revision === finished.inputRevision && job.confirmed;
    const interrupted = stopped && !success && milestone && (cancel.aborted || signal.aborted);
    const message = interrupted ? { ...finished, phase: milestone + "\n\n" + (cancel.aborted
      ? "已停止，没有发送本次未完成的文件。" : "本次处理超时，尚未完成核对，没有发送未完成的文件。") } : finished;
    await this.delivery.send(message, this.targets.get(task.id) ?? target, success ? files : [], undefined, this.reporters.get(task.id));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopWatching?.();
    delete this.stopWatching;
    clearTimeout(this.stopCheck);
    await this.input.stop();
    for (const active of this.running.values()) active.cancel.abort();
    await Promise.allSettled([...this.running.values()].map(active => active.done));
    await this.warming;
    await Promise.allSettled(this.settling);
    await Promise.allSettled([...this.reporters.values()].map(reporter => reporter.dispose()));
    this.reporters.clear();
    this.targets.clear();
  }
}
