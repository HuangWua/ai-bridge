import { randomBytes } from "node:crypto";
import type { BaseMessage, EventMessageWith, TemplateCardEventData, TemplateCard, WsFrame, WSClient } from "@wecom/aibot-node-sdk";
import { normalizeCardAction } from "./card-fixtures.js";

type Transport = Pick<WSClient, "replyStream" | "replyTemplateCard" | "replyStreamWithCard" | "updateTemplateCard" | "sendMessage" | "uploadMedia" | "sendMediaMessage">;
export type ProbeScenario = "combined" | "combined-minimal" | "passive-card" | "independent-card";
export interface ProbeEvidence { step: string; result: "acked" | "uncertain" | "rejected" | "received"; at: string; elapsedMs: number; code?: number }

/** Fixed native payloads only. No production tasks, DB, files, URLs or settings. */
export class NativeMessageProbe {
  readonly nonce = randomBytes(8).toString("hex");
  readonly command = `/bridge-probe ${this.nonce}`;
  readonly evidence: ProbeEvidence[] = [];
  readonly cardId = `C-PROBE-${this.nonce}`;
  private started = false;
  private owner: string | null = null;
  private decision: "allow" | "deny" | null = null;
  private readonly seen = new Set<string>();
  private readonly expiresAt: number;

  constructor(private readonly transport: Transport, private readonly botId: string,
    private readonly allowedUserId: string, private readonly proactive: boolean,
    private readonly onEvidence: (entry: ProbeEvidence) => void = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly cardAtFinal = false,
    private readonly scenario: ProbeScenario = "combined",
    private readonly betweenFrames: () => Promise<void> = async () => undefined) {
    if (scenario === "independent-card" && !proactive) throw new Error("Independent card probe requires proactive test authorization");
    if (cardAtFinal && scenario !== "combined" && scenario !== "combined-minimal") throw new Error("Final-card timing requires a combined scenario");
    this.expiresAt = now() + 10 * 60_000;
  }

  private minimalCard(): TemplateCard {
    // Same field set as the official SDK README example, with test-bound IDs.
    return { card_type: "button_interaction", main_title: { title: "V3 最简卡片测试" },
      button_list: [{ text: "状态", key: `K-${this.nonce}-status` }], task_id: this.cardId };
  }

  private card(approval: boolean, receipt = false): TemplateCard {
    return {
      card_type: "button_interaction",
      task_id: `${this.cardId}${approval ? "-APPROVAL" : ""}`,
      source: { desc: "CODEX · 隔离验收样张", desc_color: receipt ? 3 : approval ? 2 : 1 },
      main_title: { title: receipt ? "测试决定已记录" : approval ? "允许本次模拟操作？" : "消息体验 V3 测试", desc: "虚构内容 · 不执行真实业务" },
      sub_title_text: receipt ? "仅记录模拟选择；没有授权任何业务操作。" : approval ? "用于验证独立审批卡与点击回执。允许或拒绝均不会修改文件或访问业务系统。" : "这是稳定入口。点击查看带时间的测试状态；不表示任务实时进度。",
      horizontal_content_list: [
        { keyname: "范围", value: "固定测试样张" },
        { keyname: receipt ? "决定" : "状态", value: receipt ? (this.decision === "allow" ? "模拟允许" : "模拟拒绝") : "等待点验" },
      ],
      card_action: { type: 0 },
      button_list: approval && !receipt
        ? [{ text: "允许", key: `K-${this.nonce}-allow`, style: 1 }, { text: "拒绝", key: `K-${this.nonce}-deny`, style: 2 }]
        : [{ text: "状态", key: `K-${this.nonce}-status`, style: 1 }],
    };
  }

  private async record(step: string, operation: () => Promise<unknown>): Promise<boolean> {
    const started = this.now();
    try {
      const ack = await operation();
      // SDK promises normally validate errcode; retain the barrier here so
      // future transports cannot mistake an empty reply for acceptance.
      const code = (ack as { errcode?: unknown } | undefined)?.errcode;
      if (code !== 0) {
        this.emit({ step, result: typeof code === "number" && Number.isSafeInteger(code) ? "rejected" : "uncertain", elapsedMs: this.now() - started,
          ...(typeof code === "number" && Number.isSafeInteger(code) ? { code } : {}) });
        return false;
      }
      this.emit({ step, result: "acked", elapsedMs: this.now() - started });
      return true;
    } catch (error) {
      // Never serialize SDK errors: they may include body, URL or credentials.
      const match = /errcode[=: ]+(\d+)/iu.exec(error instanceof Error ? error.message : "");
      this.emit({ step, result: match ? "rejected" : "uncertain", elapsedMs: this.now() - started,
        ...(match ? { code: Number(match[1]) } : {}) });
      return false;
    }
  }

  private emit(entry: Omit<ProbeEvidence, "at">): void {
    const item = { ...entry, at: new Date(this.now()).toISOString() };
    this.evidence.push(item);
    this.onEvidence(item);
  }

  async message(frame: WsFrame<BaseMessage>): Promise<void> {
    const body = frame.body;
    if (this.started || this.now() >= this.expiresAt || body?.aibotid !== this.botId || body.chattype !== "single"
      || body.from?.userid !== this.allowedUserId || body.msgtype !== "text"
      || (body as BaseMessage & { text?: { content?: string } }).text?.content?.trim() !== this.command) return;
    this.started = true;
    this.owner = body.from.userid;
    if (this.scenario === "passive-card") {
      await this.record("passive.task-card", () => this.transport.replyTemplateCard(frame, this.card(false)));
      return;
    }
    const firstText = "V3 隔离验收：正在检查原生消息载体。没有启动业务任务。";
    const finalText = "V3 隔离样张已生成。此处应只有一份结束文字和一个稳定入口；请点击卡片点验。没有读取业务数据。";
    if (this.scenario === "independent-card") {
      const first = await this.record("plain.first", () => this.transport.replyStream(frame, `probe-${this.nonce}`, firstText, false));
      if (!first) return;
      await this.record("proactive.task-card", () => this.transport.sendMessage(this.owner!, { msgtype: "template_card", template_card: this.card(false) }));
      await this.betweenFrames();
      await this.record("plain.final", () => this.transport.replyStream(frame, `probe-${this.nonce}`, finalText, true));
      return;
    }
    const card = this.scenario === "combined-minimal" ? this.minimalCard() : this.card(false);
    const first = await this.record("combined.first", () => this.transport.replyStreamWithCard(frame, `probe-${this.nonce}`,
      firstText, false, this.cardAtFinal ? undefined : { templateCard: card }));
    if (first) {
      await this.betweenFrames();
      await this.record("combined.final", () => this.transport.replyStreamWithCard(frame, `probe-${this.nonce}`,
        finalText, true, ...(this.cardAtFinal ? [{ templateCard: card }] : [])));
    }
    if (this.scenario !== "combined") return;
    if (!this.proactive) return;
    await this.record("proactive.approval", () => this.transport.sendMessage(this.owner!, { msgtype: "template_card", template_card: this.card(true) }));
    let mediaId: string | null = null;
    // Upload result is an SDK domain object rather than a raw WsFrame.
    const uploaded = await this.record("media.upload", async () => {
      const media = await this.transport.uploadMedia(Buffer.from("V3 native message acceptance fixture.\nNo user or business data.\n"), { type: "file", filename: "v3-message-probe.txt" });
      if (!media.media_id) return undefined;
      mediaId = media.media_id;
      return { errcode: 0 };
    });
    if (uploaded && mediaId) await this.record("proactive.file", () => this.transport.sendMediaMessage(this.owner!, "file", mediaId!));
  }

  async interaction(frame: WsFrame<EventMessageWith<TemplateCardEventData>>): Promise<void> {
    if (!this.owner || this.now() >= this.expiresAt || frame.body?.chattype !== "single") return;
    let action;
    try { action = normalizeCardAction(frame); } catch { return; }
    if (action.botId !== this.botId || action.senderId !== this.owner || this.seen.has(action.eventId)) return;
    const approval = action.cardInstanceId === `${this.cardId}-APPROVAL`;
    if (!approval && action.cardInstanceId !== this.cardId) return;
    const kind = ["status", ...(approval ? ["allow", "deny"] : [])].find((value) => action.actionKey === `K-${this.nonce}-${value}`);
    if (!kind) return;
    if (this.seen.size >= 30) return; // Bound memory as well as callback updates.
    this.seen.add(action.eventId);
    this.emit({ step: `callback.${kind}`, result: "received", elapsedMs: 0 });
    if ((kind === "allow" || kind === "deny") && this.decision === null) this.decision = kind;
    const receipt = this.card(approval, approval && this.decision !== null);
    if (kind === "status") {
      receipt.main_title = { title: "测试状态快照", desc: new Date(this.now()).toISOString().slice(11, 19) + " UTC" };
      receipt.sub_title_text = "这是点击时的固定测试状态；没有运行中的业务任务。";
    }
    await this.record(`callback.${kind}.update`, () => this.transport.updateTemplateCard(frame, receipt, [this.owner!]));
  }
}
