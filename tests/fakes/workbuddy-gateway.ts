import {
  GatewayFailure, WORKBUDDY_GATEWAY_CONTRACT, type GatewayConversationOptions, type GatewayConversationStatus,
  type GatewayEvent, type GatewayHello, type GatewayProfile, type GatewayReleaseResult, type GatewayRequest,
  type GatewayResponse, type GatewayTurn, type GatewayTurnOptions, type WorkBuddyGateway,
} from "../../src/adapters/workbuddy/gateway.js";

type FaultOperation = "create" | "resume" | "begin" | "release" | "interrupt" | "respond" | "reject";
type Handlers = { event(value: unknown): void; request(value: unknown): void; exit(): void };

/** Deterministic, in-memory fixture. It has no network, filesystem or billable work. */
export class FakeWorkBuddyGateway implements WorkBuddyGateway {
  readonly instanceId: string;
  readonly profile: GatewayProfile;
  readonly hello: GatewayHello;
  readonly creates: GatewayConversationOptions[] = [];
  readonly resumes: string[] = [];
  readonly begins: GatewayTurnOptions[] = [];
  readonly releases: string[] = [];
  readonly interruptions: { conversationId: string; turnId: string }[] = [];
  readonly responses: { requestId: string; response: GatewayResponse | null }[] = [];
  readonly statuses = new Map<string, GatewayConversationStatus>();
  readonly turns = new Map<string, GatewayTurn>();
  readonly faults = new Map<FaultOperation, GatewayFailure[]>();
  readonly subscriptions = new Set<Handlers>();
  probeResult: unknown;
  started = false;
  autoComplete = true;
  probes = 0;
  starts = 0;
  stops = 0;
  archives = 0;
  private conversationCounter = 0;
  private turnCounter = 0;
  private eventCounter = 0;

  constructor(instanceId = "workbuddy-fixture", profile: GatewayProfile = "local-assistant") {
    this.instanceId = instanceId;
    this.profile = profile;
    this.hello = {
      contract: { ...WORKBUDDY_GATEWAY_CONTRACT }, instanceId, profile, providerProtocol: "fixture-v0",
      providerVersion: null, source: "test-fixture", authentication: "ready", reachability: "ready",
      features: {
        conversation: "supported", turn: "supported", turnInspection: "supported", interruption: "supported",
        approvals: "supported", userInput: "supported", subscriptionRelease: "supported",
        readOnlySandbox: "unknown", singleAgentEnforcement: "unknown", modelSelection: "unknown", skills: "unknown",
        writeSandbox: "unknown", networkPolicy: "unknown", mcp: "unknown", plugins: "unknown", images: "unknown",
      },
    };
    this.probeResult = this.hello;
  }

  queueFault(operation: FaultOperation, kind: GatewayFailure["kind"]): void {
    const faults = this.faults.get(operation) ?? [];
    faults.push(new GatewayFailure(kind));
    this.faults.set(operation, faults);
  }

  private nextFault(operation: FaultOperation): GatewayFailure | null {
    return this.faults.get(operation)?.shift() ?? null;
  }

  private assertStarted(): void {
    if (!this.started) throw new GatewayFailure("not-sent");
  }

  async probe(): Promise<unknown> { this.probes += 1; return this.probeResult; }
  async start(): Promise<void> { this.starts += 1; this.started = true; }
  async stop(): Promise<void> { this.stops += 1; this.started = false; }
  subscribe(handlers: Handlers): () => void {
    this.subscriptions.add(handlers);
    return () => { this.subscriptions.delete(handlers); };
  }

  emitEvent(value: unknown): void { for (const handlers of this.subscriptions) handlers.event(value); }
  emitRequest(value: unknown): void { for (const handlers of this.subscriptions) handlers.request(value); }
  exit(): void { this.started = false; for (const handlers of this.subscriptions) handlers.exit(); }

  event(conversationId: string, turnId: string, payload: GatewayEvent["payload"], eventId: string | null = null): GatewayEvent {
    return {
      instanceId: this.instanceId, profile: this.profile, conversationId, turnId,
      eventId: eventId ?? `fixture-event-${++this.eventCounter}`, cursor: null, payload,
    };
  }

  request(conversationId: string, turnId: string, requestId: string, kind: GatewayRequest["kind"] = "commandApproval"): GatewayRequest {
    return {
      instanceId: this.instanceId, profile: this.profile, conversationId, turnId, requestId, kind,
      command: kind === "commandApproval" ? "fixture command" : null, cwd: null, reason: null,
      grantRoot: null, filePaths: [], networkExtension: false, questions: [],
    };
  }

  async createConversation(options: GatewayConversationOptions): Promise<unknown> {
    this.assertStarted();
    this.creates.push(options);
    const fault = this.nextFault("create");
    if (fault?.kind === "not-sent" || fault?.kind === "active-writer") throw fault;
    const id = `fixture-conversation-${++this.conversationCounter}`;
    this.statuses.set(id, "idle");
    if (fault) throw fault;
    return { id };
  }

  async resumeConversation(id: string, _options: GatewayConversationOptions): Promise<unknown> {
    this.assertStarted();
    this.resumes.push(id);
    const fault = this.nextFault("resume");
    if (fault) throw fault;
    if (!this.statuses.has(id)) throw new GatewayFailure("conversation-missing-confirmed");
    this.statuses.set(id, "idle");
    return { id };
  }

  async readConversationStatus(id: string): Promise<unknown> { this.assertStarted(); return this.statuses.get(id) ?? "notLoaded"; }

  async releaseConversation(id: string): Promise<unknown> {
    this.assertStarted();
    this.releases.push(id);
    const fault = this.nextFault("release");
    if (fault?.kind === "not-sent") throw fault;
    const result: GatewayReleaseResult = this.statuses.has(id) ? "unsubscribed" : "notLoaded";
    this.statuses.set(id, "notLoaded");
    if (fault) throw fault;
    return result;
  }

  async beginTurn(options: GatewayTurnOptions): Promise<unknown> {
    this.assertStarted();
    this.begins.push(options);
    const fault = this.nextFault("begin");
    if (fault?.kind === "not-sent" || fault?.kind === "active-writer") throw fault;
    if (!this.statuses.has(options.conversationId)) throw new GatewayFailure("conversation-missing-confirmed");
    const turnId = `fixture-turn-${++this.turnCounter}`;
    this.turns.set(turnId, { conversationId: options.conversationId, id: turnId, status: "inProgress", items: [], error: null, providerConfirmed: false });
    this.statuses.set(options.conversationId, "active");
    if (fault) throw fault;
    if (this.autoComplete) queueMicrotask(() => this.completeTurn(options.conversationId, turnId));
    return { turnId };
  }

  completeTurn(conversationId: string, turnId: string, text = "Fake WorkBuddy 已完成"): void {
    const item = { type: "agentMessage" as const, id: `fixture-message-${turnId}`, text, phase: "final_answer" as const };
    this.emitEvent(this.event(conversationId, turnId, { type: "turnStarted" }));
    this.emitEvent(this.event(conversationId, turnId, { type: "agentMessage", itemId: item.id, text: item.text, phase: item.phase }));
    this.turns.set(turnId, { conversationId, id: turnId, status: "completed", items: [item], error: null, providerConfirmed: true });
    this.statuses.set(conversationId, "idle");
    this.emitEvent(this.event(conversationId, turnId, { type: "turnCompleted", status: "completed", error: null, providerConfirmed: true }));
  }

  async interruptTurn(conversationId: string, turnId: string): Promise<void> {
    this.assertStarted();
    this.interruptions.push({ conversationId, turnId });
    const fault = this.nextFault("interrupt");
    if (fault?.kind === "not-sent") throw fault;
    this.turns.set(turnId, { conversationId, id: turnId, status: "interrupted", items: [], error: null, providerConfirmed: true });
    this.statuses.set(conversationId, "idle");
    if (fault) throw fault;
    this.emitEvent(this.event(conversationId, turnId, { type: "turnCompleted", status: "interrupted", error: null, providerConfirmed: true }));
  }

  async inspectTurn(_conversationId: string, turnId: string): Promise<unknown> { this.assertStarted(); return this.turns.get(turnId) ?? null; }
  async inspectPersistedTurn(_conversationId: string, turnId: string): Promise<unknown> { this.assertStarted(); return this.turns.get(turnId) ?? null; }

  async respondToRequest(requestId: string, response: GatewayResponse): Promise<void> {
    this.assertStarted();
    const fault = this.nextFault("respond");
    if (fault?.kind === "not-sent") throw fault;
    this.responses.push({ requestId, response });
    if (fault) throw fault;
  }

  async rejectRequest(requestId: string): Promise<void> {
    this.assertStarted();
    const fault = this.nextFault("reject");
    if (fault?.kind === "not-sent") throw fault;
    this.responses.push({ requestId, response: null });
    if (fault) throw fault;
  }
}
