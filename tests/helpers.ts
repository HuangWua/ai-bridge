import { EventEmitter } from "node:events";
import pino from "pino";
import type { ServerNotification } from "../src/generated/codex/ServerNotification.js";
import type { ServerRequest } from "../src/generated/codex/ServerRequest.js";
import type { SkillMetadata } from "../src/generated/codex/v2/SkillMetadata.js";
import type { Model } from "../src/generated/codex/v2/Model.js";
import type { Turn } from "../src/generated/codex/v2/Turn.js";
import type { TurnItemsView } from "../src/generated/codex/v2/TurnItemsView.js";
import type { BridgeConfig } from "../src/config/schema.js";
import { bridgeConfigSchema } from "../src/config/schema.js";
import type {
  CodexAdapter,
  CodexAdapterEvents,
  CodexThreadOptions,
  CodexTurnHandle,
  CodexTurnOptions,
  McpReloadResult,
  RpcId,
} from "../src/adapters/codex/types.js";
import type { ReplyChannel, TaskCard, WeComAdapter, WeComAdapterEvents } from "./legacy/channel.js";
import { deliveryFailureKind, type ChannelDelivery, type ChannelHealth, type ChannelIdentity, type ChannelMediaRef, type DeliveryReceipt, type DownloadedMedia, type InboundChannelEvent } from "./legacy/channel.js";
import type { InboundCardAction, InboundEnvelope } from "../src/domain/types.js";
import { CodexAgentAdapter } from "../src/adapters/codex/agent-adapter.js";
import type { AgentAdapter, AgentConversationOptions, AgentTurnOptions, AgentRequest, AgentRequestResponse, AgentItemsView } from "../src/agents/types.js";

export function captureLogger() {
  const records: Array<Record<string, unknown>> = [];
  const logger = pino({ level: "debug", base: null }, { write(line) { records.push(JSON.parse(line) as Record<string, unknown>); } });
  return { logger, records };
}

export function testConfig(projectRoot: string, stateDir: string, overrides: Record<string, unknown> = {}): BridgeConfig {
  return bridgeConfigSchema.parse({
    schemaVersion: 10,
    inputBatch: { enabled: false },
    revision: 1,
    updatedAt: null,
    installationId: "test-installation",
    stateDir,
    wecom: {
      enabled: false,
      allowGroupChats: false,
      singleInstance: true,
      proactiveSend: false,
    },
    codex: {
      // Allow cold mock subprocess startup during parallel build and WASM tests.
      requestTimeoutMs: 10_000,
      turnTimeoutMs: 10_000,
      environmentPassthrough: [],
    },
    limits: {
      maxQueuedTasks: 5,
      maxAttachmentsPerTask: 5,
      maxAttachmentBytes: 1_000_000,
      maxTotalAttachmentBytes: 2_000_000,
      downloadTimeoutMs: 2_000,
      extractedTextChars: 20_000,
      maxImagePixels: 5_000_000,
      maxArchiveExpandedBytes: 20_000_000,
      maxArchiveEntries: 1_000,
    },
    retention: { attachmentDays: 7, artifactDays: 14, redactedLogDays: 14 },
    logging: { level: "silent" },
    ...overrides,
  });
}

export class FakeReplyChannel implements ReplyChannel {
  readonly streamId = "fake-stream";
  hasFallback = false;
  readonly updates: Array<{ content: string; finish: boolean; card?: TaskCard }> = [];
  readonly fallbacks: Array<{ content: string; card?: TaskCard }> = [];
  readonly cards: TaskCard[] = [];
  readonly files: Array<{ filePath: string; filename: string }> = [];

  constructor(
    private readonly cardError?: Error,
    private readonly updateError?: Error,
    private readonly fileError?: Error,
  ) {}

  async update(content: string, finish = false, _guaranteed = false, card?: TaskCard): Promise<"sent"> {
    if (this.updateError) throw this.updateError;
    this.updates.push({ content, finish, ...(card ? { card } : {}) });
    return "sent";
  }

  async sendFallback(content: string, card?: TaskCard): Promise<void> {
    if (!this.hasFallback) throw new Error("fallback unavailable");
    this.hasFallback = false;
    this.fallbacks.push({ content, ...(card ? { card } : {}) });
  }

  async sendFile(filePath: string, filename: string): Promise<void> {
    if (this.fileError) throw this.fileError;
    this.files.push({ filePath, filename });
  }

  async sendCard(card: TaskCard): Promise<void> {
    if (this.cardError) throw this.cardError;
    this.cards.push(card);
  }
}

export class FakeWeCom extends EventEmitter implements WeComAdapter {
  readonly kind = "wecom";
  connected = true;
  readonly proactive: Array<{ senderId: string; content: string }> = [];
  readonly proactiveFiles: Array<{ senderId: string; filePath: string; filename: string }> = [];
  readonly responseUrlReplies: Array<{ responseUrl: string; content: string; card?: TaskCard }> = [];
  readonly replies: Array<{ envelope: InboundEnvelope; content: string }> = [];
  readonly cardUpdates: Array<{ action: InboundCardAction; card: TaskCard }> = [];
  readonly channels: FakeReplyChannel[] = [];
  cardSendError: Error | null = null;
  replyChannelUpdateError: Error | null = null;
  replyChannelFileError: Error | null = null;
  replyChannelHasFallback = false;
  cardUpdateError: Error | null = null;
  cardUpdateFailuresRemaining = 0;

  override on<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this {
    return super.on(event, listener);
  }

  override off<K extends keyof WeComAdapterEvents>(event: K, listener: (...args: WeComAdapterEvents[K]) => void): this {
    return super.off(event, listener);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  health(): ChannelHealth { return { state: this.connected ? "READY" : "DISCONNECTED" }; }
  declaredCapabilities(): ReadonlySet<string> { return new Set(["C-IN-TEXT", "C-REPLY-STREAM"]); }
  onInbound(handler: (event: InboundChannelEvent) => Promise<void>): () => void {
    const listener = (event: InboundChannelEvent) => { void handler(event).catch(() => undefined); };
    super.on("channel-event", listener);
    return () => { super.off("channel-event", listener); };
  }
  subscribeLegacyFixture(message: (envelope: InboundEnvelope) => Promise<void>,
    interaction: (action: InboundCardAction) => Promise<void>): () => void {
    const onMessage = (envelope: InboundEnvelope) => { void message(envelope).catch(() => undefined); };
    const onInteraction = (action: InboundCardAction) => {
      if (action.responseUrl && action.responseUrlExpiresAt) {
        action.replyCapability = { handle: `fixture:${action.eventId}`, expiresAt: action.responseUrlExpiresAt,
          actions: ["card-update", "text"] };
      }
      void interaction(action).catch(() => undefined);
    };
    this.on("inbound", onMessage);
    this.on("interaction", onInteraction);
    return () => { this.off("inbound", onMessage); this.off("interaction", onInteraction); };
  }
  async send(delivery: ChannelDelivery): Promise<DeliveryReceipt> {
    try {
      if (delivery.kind === "proactive-markdown") await this.sendProactive(delivery.target.identity.senderIdentityId, delivery.markdown);
      else if (delivery.kind === "proactive-file") {
        await delivery.file.readValidated();
        await this.sendProactiveFile(delivery.target.identity.senderIdentityId, delivery.file.artifactId, delivery.file.safeFilename);
      } else throw new Error(`Unhandled fake delivery: ${delivery.kind}`);
      return { outcome: "ACKED" };
    } catch (error) {
      const kind = deliveryFailureKind(error);
      return { outcome: kind === "not-sent" ? "NOT_SENT" : kind === "rejected" ? "REJECTED" : "UNCERTAIN",
        reasonCode: "fixture-send-failed" };
    }
  }
  async fetchMedia(_reference: ChannelMediaRef, _identity: ChannelIdentity): Promise<DownloadedMedia> {
    throw new Error("Fake media capability was not configured");
  }

  createReplyChannel(): ReplyChannel {
    const channel = new FakeReplyChannel(
      this.cardSendError ?? undefined,
      this.replyChannelUpdateError ?? undefined,
      this.replyChannelFileError ?? undefined,
    );
    channel.hasFallback = this.replyChannelHasFallback;
    this.channels.push(channel);
    return channel;
  }

  async reply(envelope: InboundEnvelope, content: string): Promise<void> {
    this.replies.push({ envelope, content });
  }

  async updateCard(action: InboundCardAction, card: TaskCard): Promise<void> {
    if (this.cardUpdateFailuresRemaining > 0) {
      this.cardUpdateFailuresRemaining -= 1;
      throw this.cardUpdateError ?? new Error("template card update unavailable");
    }
    this.cardUpdates.push({ action, card });
  }

  async sendResponseUrl(action: InboundCardAction, content: string, card?: TaskCard): Promise<void> {
    if (!action.responseUrl) throw new Error("response URL unavailable");
    this.responseUrlReplies.push({ responseUrl: action.responseUrl, content, ...(card ? { card } : {}) });
  }

  async sendProactive(senderId: string, content: string): Promise<void> {
    this.proactive.push({ senderId, content });
  }

  async sendProactiveFile(senderId: string, filePath: string, filename: string): Promise<void> {
    this.proactiveFiles.push({ senderId, filePath, filename });
  }
}

export type FakeTurnBehavior = (adapter: FakeCodex, options: CodexTurnOptions, turnId: string) => Promise<void> | void;

export const TEST_MODELS: Model[] = [{
  id: "gpt-test",
  model: "gpt-test",
  upgrade: null,
  upgradeInfo: null,
  availabilityNux: null,
  displayName: "GPT Test",
  description: "Offline test model",
  modelSpecialty: null,
  hidden: false,
  supportedReasoningEfforts: [
    { reasoningEffort: "low", description: "Low" },
    { reasoningEffort: "medium", description: "Medium" },
    { reasoningEffort: "high", description: "High" },
  ],
  defaultReasoningEffort: "medium",
  inputModalities: ["text", "image"],
  supportsPersonality: false,
  multiAgentVersion: "disabled",
  additionalSpeedTiers: [],
  serviceTiers: [],
  defaultServiceTier: null,
  availableAccessPrograms: null,
  isDefault: true,
}];

export class FakeCodex extends EventEmitter implements CodexAdapter {
  readonly kind = "codex";
  private readonly agentFacade = new CodexAgentAdapter(this);
  private threadCounter = 0;
  private turnCounter = 0;
  readonly responses: Array<{ requestId: RpcId; result?: unknown; error?: { code: number; message: string } }> = [];
  readonly turnOptions: CodexTurnOptions[] = [];
  readonly startedThreads: string[] = [];
  readonly resumedThreads: string[] = [];
  readonly releasedThreads: string[] = [];
  readonly archivedThreads: string[] = [];
  readonly threadStatuses = new Map<string, "notLoaded" | "idle" | "systemError" | "active">();
  readonly turns = new Map<string, Turn>();
  readonly persistedTurns = new Map<string, Turn>();
  persistedTurnReads = 0;
  interrupted = false;
  started = false;
  restarts = 0;
  mcpReloads = 0;
  mcpReloadError: Error | null = null;
  mcpReloadResult: McpReloadResult = "connected";

  constructor(
    private readonly behavior: FakeTurnBehavior = defaultTurnBehavior,
    readonly skills: SkillMetadata[] = [],
    readonly models: Model[] = TEST_MODELS,
  ) {
    super();
  }

  override on<K extends keyof CodexAdapterEvents>(event: K, listener: (...args: CodexAdapterEvents[K]) => void): this {
    return super.on(event, listener);
  }

  override off<K extends keyof CodexAdapterEvents>(event: K, listener: (...args: CodexAdapterEvents[K]) => void): this {
    return super.off(event, listener);
  }

  capabilities() { return this.agentFacade.capabilities(); }
  subscribe(handlers: Parameters<AgentAdapter["subscribe"]>[0]) { return this.agentFacade.subscribe(handlers); }
  createConversation(options: AgentConversationOptions) { return this.agentFacade.createConversation(options); }
  resumeConversation(id: string, options: AgentConversationOptions) { return this.agentFacade.resumeConversation(id, options); }
  readConversationStatus(id: string) { return this.agentFacade.readConversationStatus(id); }
  releaseConversation(id: string) { return this.agentFacade.releaseConversation(id); }
  archiveConversation(id: string) { return this.agentFacade.archiveConversation(id); }
  beginTurn(options: AgentTurnOptions) { return this.agentFacade.beginTurn(options); }
  interruptTurn(conversationId: string, turnId: string) { return this.agentFacade.interruptTurn(conversationId, turnId); }
  inspectTurn(conversationId: string, turnId: string, view?: AgentItemsView) { return this.agentFacade.inspectTurn(conversationId, turnId, view); }
  inspectPersistedTurn(conversationId: string, turnId: string, view?: AgentItemsView) { return this.agentFacade.inspectPersistedTurn(conversationId, turnId, view); }
  reloadToolProvider(conversationId: string, provider: string, pluginId: string | null) { return this.agentFacade.reloadToolProvider(conversationId, provider, pluginId); }
  respondToRequest(request: AgentRequest, response: AgentRequestResponse) { return this.agentFacade.respondToRequest(request, response); }
  rejectRequest(request: AgentRequest, message?: string) { return this.agentFacade.rejectRequest(request, message); }

  async start(): Promise<void> { this.started = true; }
  async stop(): Promise<void> { this.started = false; }
  async restart(): Promise<void> { this.restarts += 1; this.started = true; }
  async reloadMcpServer(): Promise<McpReloadResult> {
    this.mcpReloads += 1;
    if (this.mcpReloadError) throw this.mcpReloadError;
    return this.mcpReloadResult;
  }
  async startThread(_options: CodexThreadOptions): Promise<string> {
    const threadId = `thread-${++this.threadCounter}`;
    this.startedThreads.push(threadId);
    this.threadStatuses.set(threadId, "idle");
    return threadId;
  }
  async resumeThread(threadId: string, _options: CodexThreadOptions): Promise<string> {
    this.resumedThreads.push(threadId);
    this.threadStatuses.set(threadId, "idle");
    return threadId;
  }
  async readThreadStatus(threadId: string): Promise<"notLoaded" | "idle" | "systemError" | "active"> {
    return this.threadStatuses.get(threadId) ?? "notLoaded";
  }
  async readTurn(_threadId: string, turnId: string, _itemsView?: TurnItemsView): Promise<Turn | null> {
    return this.turns.get(turnId) ?? null;
  }
  async readPersistedTurn(_threadId: string, turnId: string, _itemsView?: TurnItemsView): Promise<Turn | null> {
    this.persistedTurnReads += 1;
    return this.persistedTurns.get(turnId) ?? this.turns.get(turnId) ?? null;
  }
  async releaseThread(threadId: string): Promise<"notLoaded" | "notSubscribed" | "unsubscribed"> {
    this.releasedThreads.push(threadId);
    this.threadStatuses.set(threadId, "notLoaded");
    return "unsubscribed";
  }
  async archiveThread(threadId: string): Promise<void> {
    this.archivedThreads.push(threadId);
    this.threadStatuses.set(threadId, "notLoaded");
  }

  async startTurn(options: CodexTurnOptions): Promise<CodexTurnHandle> {
    this.turnOptions.push(options);
    const turnId = `turn-${++this.turnCounter}`;
    this.turns.set(turnId, {
      id: turnId,
      clientTurnId: null,
      rootTurnId: null,
      items: [],
      itemsView: "full",
      status: "inProgress",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    });
    setImmediate(() => void this.behavior(this, options, turnId));
    return { turnId };
  }

  async interrupt(threadId: string, turnId: string): Promise<void> {
    this.interrupted = true;
    this.emitNotification({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "interrupted", error: null, startedAt: null, completedAt: null, durationMs: null } },
    } as ServerNotification);
  }

  async listSkills(): Promise<SkillMetadata[]> { return this.skills; }
  async listModels(): Promise<Model[]> { return this.models; }
  async respond(requestId: RpcId, result: unknown): Promise<void> { this.responses.push({ requestId, result }); }
  async respondError(requestId: RpcId, code: number, message: string): Promise<void> { this.responses.push({ requestId, error: { code, message } }); }
  emitNotification(notification: ServerNotification): void {
    if (notification.method === "turn/started" || notification.method === "turn/completed") {
      const incoming = notification.params.turn;
      const previous = this.turns.get(incoming.id);
      const status = incoming.status ?? previous?.status ?? (notification.method === "turn/started" ? "inProgress" : "completed");
      this.turns.set(incoming.id, {
        id: incoming.id,
        clientTurnId: incoming.clientTurnId ?? previous?.clientTurnId ?? null,
        rootTurnId: incoming.rootTurnId ?? previous?.rootTurnId ?? null,
        items: Array.isArray(incoming.items) ? incoming.items : previous?.items ?? [],
        itemsView: incoming.itemsView ?? previous?.itemsView ?? "notLoaded",
        status,
        error: incoming.error ?? previous?.error ?? null,
        startedAt: incoming.startedAt ?? previous?.startedAt ?? null,
        completedAt: incoming.completedAt ?? previous?.completedAt ?? null,
        durationMs: incoming.durationMs ?? previous?.durationMs ?? null,
      });
      this.threadStatuses.set(notification.params.threadId, status === "inProgress" ? "active" : "idle");
    } else if (notification.method === "item/completed") {
      const turn = this.turns.get(notification.params.turnId);
      if (turn) this.turns.set(turn.id, { ...turn, items: [...turn.items, notification.params.item] });
    }
    this.emit("notification", notification);
  }
  emitRequest(request: ServerRequest): void { this.emit("serverRequest", request); }
}

function defaultTurnBehavior(adapter: FakeCodex, options: CodexTurnOptions, turnId: string): void {
  adapter.emitNotification({
    method: "turn/started",
    params: { threadId: options.threadId, turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } },
  } as ServerNotification);
  adapter.emitNotification({
    method: "item/completed",
    params: {
      threadId: options.threadId,
      turnId,
      completedAtMs: Date.now(),
      item: { type: "agentMessage", id: "message-1", text: "离线测试完成", phase: "final_answer", moderation: null, memoryCitation: null, delivery: null, questions: null },
    },
  } as ServerNotification);
  adapter.emitNotification({
    method: "turn/completed",
    params: { threadId: options.threadId, turn: { id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null } },
  } as ServerNotification);
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
