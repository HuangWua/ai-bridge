import type {
  AgentAdapter, AgentCapabilities, AgentConversationOptions, AgentConversationStatus, AgentEvent, AgentEventPayload,
  AgentItemsView, AgentModel, AgentQuestion, AgentRequest, AgentRequestResponse, AgentSkill,
  AgentTurn, AgentTurnOptions,
} from "../../src/agents/types.js";

/** Protocol-free test adapter. It cannot launch Codex or contact WeCom. */
export class FakeAgent implements AgentAdapter {
  private readonly subscriptions = new Set<{ event(event: AgentEvent): void; request(request: AgentRequest): void; exit(): void }>();
  private readonly statuses = new Map<string, AgentConversationStatus>();
  private readonly turns = new Map<string, AgentTurn>();
  private conversationCounter = 0;
  private turnCounter = 0;
  private eventSequence = 0;
  readonly starts: AgentConversationOptions[] = [];
  readonly resumes: string[] = [];
  readonly turnOptions: AgentTurnOptions[] = [];
  readonly responses: { request: AgentRequest; response: AgentRequestResponse | null }[] = [];
  readonly released: string[] = [];
  readonly archived: string[] = [];
  started = false;

  constructor(private readonly featureOverrides: Record<string, "supported" | "unsupported" | "unknown"> = {},
    readonly kind = "codex") {}

  capabilities(): AgentCapabilities {
    return { schemaVersion: 1, kind: this.kind, adapterVersion: "fake-v1", protocolVersion: "fake-v1", source: "test-fixture", features: {
      conversation: "supported", turn: "supported", turnInspection: "supported", interruption: "supported",
      approvals: "supported", userInput: "supported", images: "supported", skills: "supported",
      mcp: "supported", plugins: "supported", modelSelection: "supported", subscriptionRelease: "supported",
      readOnlySandbox: "supported", writeSandbox: "supported", networkPolicy: "supported", singleAgentEnforcement: "supported",
      structuredOutput: "supported",
      ...this.featureOverrides,
    } };
  }

  async start(): Promise<void> { this.started = true; }
  async stop(): Promise<void> { this.started = false; }
  async restart(): Promise<void> { this.started = true; }
  subscribe(handlers: { event(event: AgentEvent): void; request(request: AgentRequest): void; exit(): void }): () => void {
    this.subscriptions.add(handlers);
    return () => { this.subscriptions.delete(handlers); };
  }
  emit(event: AgentEventPayload): void {
    const numbered = { ...event, sequence: ++this.eventSequence };
    for (const handlers of this.subscriptions) handlers.event(numbered);
  }
  request(request: AgentRequest): void { for (const handlers of this.subscriptions) handlers.request(request); }
  exit(): void { for (const handlers of this.subscriptions) handlers.exit(); }

  async createConversation(options: AgentConversationOptions): Promise<string> {
    this.starts.push(options);
    const id = `fake-conversation-${++this.conversationCounter}`;
    this.statuses.set(id, "idle");
    return id;
  }
  async resumeConversation(id: string): Promise<string> {
    if (!this.statuses.has(id)) throw new Error("Fake conversation missing");
    this.resumes.push(id);
    this.statuses.set(id, "idle");
    return id;
  }
  async readConversationStatus(id: string): Promise<AgentConversationStatus> { return this.statuses.get(id) ?? "notLoaded"; }
  async releaseConversation(id: string): Promise<"unsubscribed"> {
    this.released.push(id);
    this.statuses.set(id, "notLoaded");
    return "unsubscribed";
  }
  async archiveConversation(id: string): Promise<void> { this.archived.push(id); this.statuses.set(id, "notLoaded"); }

  async beginTurn(options: AgentTurnOptions): Promise<{ turnId: string }> {
    this.turnOptions.push(options);
    const turnId = `fake-turn-${++this.turnCounter}`;
    this.turns.set(turnId, { id: turnId, status: "inProgress", items: [], error: null });
    this.statuses.set(options.conversationId, "active");
    queueMicrotask(() => {
      this.emit({ type: "turnStarted", conversationId: options.conversationId, turnId });
      const item = { type: "agentMessage" as const, id: `fake-message-${turnId}`, text: "Fake Agent 已完成", phase: "final_answer" as const };
      this.emit({ type: "itemCompleted", conversationId: options.conversationId, turnId, item });
      this.turns.set(turnId, { id: turnId, status: "completed", items: [item], error: null });
      this.statuses.set(options.conversationId, "idle");
      this.emit({ type: "turnCompleted", conversationId: options.conversationId, turnId, status: "completed", error: null });
    });
    return { turnId };
  }
  async interruptTurn(conversationId: string, turnId: string): Promise<void> {
    this.statuses.set(conversationId, "idle");
    this.turns.set(turnId, { id: turnId, status: "interrupted", items: [], error: null });
    this.emit({ type: "turnCompleted", conversationId, turnId, status: "interrupted", error: null });
  }
  async inspectTurn(_conversationId: string, turnId: string, _view?: AgentItemsView): Promise<AgentTurn | null> { return this.turns.get(turnId) ?? null; }
  async inspectPersistedTurn(conversationId: string, turnId: string, view?: AgentItemsView): Promise<AgentTurn | null> {
    return this.inspectTurn(conversationId, turnId, view);
  }
  async reloadToolProvider(): Promise<"connected"> { return "connected"; }
  async listSkills(): Promise<AgentSkill[]> { return []; }
  async listModels(): Promise<AgentModel[]> { return []; }
  async respondToRequest(request: AgentRequest, response: AgentRequestResponse): Promise<void> { this.responses.push({ request, response }); }
  async rejectRequest(request: AgentRequest): Promise<void> { this.responses.push({ request, response: null }); }
}
