import { createHash } from "node:crypto";
import type {
  AgentAdapter, AgentCapabilities, AgentConversationOptions, AgentEvent, AgentEventPayload, AgentItemsView,
  AgentModel, AgentRequest, AgentRequestResponse, AgentSkill, AgentTurn, AgentTurnOptions,
} from "../../agents/types.js";
import { AgentOperationError, AgentResponseFailure } from "../../agents/types.js";
import {
  GatewayFailure, WORKBUDDY_GATEWAY_CONTRACT, WORKBUDDY_GATEWAY_FEATURES,
  parseGatewayConversationId, parseGatewayConversationStatus, parseGatewayEvent, parseGatewayHello,
  parseGatewayReleaseResult, parseGatewayRequest, parseGatewayTurn, parseGatewayTurnId,
  type GatewayEvent, type GatewayHello, type GatewayProfile, type GatewayRequest, type GatewayResponse,
  type WorkBuddyGateway,
} from "./gateway.js";

type Handlers = { event(event: AgentEvent): void; request(request: AgentRequest): void; exit(): void };
const fixtureOperations = new Set([
  "conversation", "turn", "turnInspection", "interruption", "approvals", "userInput", "subscriptionRelease",
]);
const MAX_EVENT_IDS = 4096;
const MAX_TURN_EVENTS = 4096;
const MAX_PENDING_REQUESTS = 16;

function definitelyNotWritten(error: unknown): boolean {
  return error instanceof GatewayFailure
    && ["not-sent", "active-writer", "conversation-missing-confirmed"].includes(error.kind);
}

function operationError(error: unknown): never {
  if (error instanceof AgentOperationError) throw error;
  if (error instanceof GatewayFailure) {
    switch (error.kind) {
      case "ack-uncertain": throw new AgentOperationError("ack-uncertain", "Gateway 请求接收状态未知");
      case "conversation-missing-confirmed": throw new AgentOperationError("conversation-missing", "Gateway 已确认会话不存在");
      case "active-writer": throw new AgentOperationError("active-writer", "Gateway 已有活动执行");
      case "protocol-invalid": throw new AgentOperationError("protocol-invalid", "Gateway 协议数据无效");
      case "capability-unavailable":
      case "authentication-required": throw new AgentOperationError("capability-unavailable", "Gateway 所需能力不可用");
      case "not-sent":
      case "temporary-unavailable": throw new AgentOperationError("temporary-unavailable", "Gateway 暂时不可用");
    }
  }
  throw new AgentOperationError("other", "Gateway 操作失败");
}

function responseError(error: unknown): never {
  if (error instanceof AgentResponseFailure) throw error;
  if (error instanceof GatewayFailure && error.kind === "not-sent") {
    throw new AgentResponseFailure("Gateway 请求未送达", "not-sent");
  }
  throw new AgentResponseFailure("Gateway 请求提交状态未知", "uncertain");
}

function writeError(error: unknown): never {
  if (error instanceof AgentOperationError && error.kind === "ack-uncertain") throw error;
  if (error instanceof GatewayFailure) {
    if (error.kind === "not-sent") throw new AgentOperationError("temporary-unavailable", "Gateway 请求未送达");
    if (error.kind === "active-writer") throw new AgentOperationError("active-writer", "Gateway 已有活动执行");
    if (error.kind === "conversation-missing-confirmed") throw new AgentOperationError("conversation-missing", "Gateway 已确认会话不存在");
  }
  throw new AgentOperationError("ack-uncertain", "Gateway 写入接收状态未知");
}

function assertReadOnlyTextOptions(options: AgentConversationOptions, inputs?: AgentTurnOptions["inputs"], writableRoots?: string[]): string | null {
  if (!options.cwd || options.mode !== "analyze" || options.model !== null || options.reasoningEffort !== null
    || options.networkAccess || options.allowedSkills.length > 0 || options.selectedSkills.length > 0
    || Object.keys(options.allowedMcpServers).length > 0 || Object.keys(options.allowedPlugins).length > 0
    || options.ephemeral || options.diagnosticTaskId || (writableRoots && writableRoots.length > 0)) {
    throw new AgentOperationError("capability-unavailable", "Gateway 尚不支持该执行策略");
  }
  if (inputs === undefined) return null;
  if (inputs.length !== 1 || inputs[0]?.kind !== "text" || !inputs[0].text) {
    throw new AgentOperationError("capability-unavailable", "Gateway 仅接受单段测试文本");
  }
  return inputs[0].text;
}

function agentRequestFromGateway(request: GatewayRequest): AgentRequest {
  return {
    id: request.requestId, kind: request.kind, conversationId: request.conversationId,
    turnId: request.turnId, command: request.command, cwd: request.cwd, reason: request.reason,
    grantRoot: request.grantRoot, filePaths: request.filePaths, networkExtension: request.networkExtension,
    questions: request.questions,
  };
}

function agentTurnFromGateway(raw: unknown, expectedConversationId: string, expectedTurnId: string): AgentTurn | null {
  if (raw === null) return null;
  const turn = parseGatewayTurn(raw);
  if (turn.conversationId !== expectedConversationId || turn.id !== expectedTurnId) throw new GatewayFailure("protocol-invalid");
  return {
    id: turn.id, status: turn.status,
    items: turn.items.map((item) => ({ type: "agentMessage", id: item.id, text: item.text, phase: item.phase })),
    error: turn.error,
  };
}

/** Fixture-only mapping. Its policy capabilities deliberately cannot admit an Engine task. */
export class WorkBuddyFixtureAgentAdapter implements AgentAdapter {
  readonly kind = "workbuddy";
  private hello: GatewayHello | null = null;
  private unsubscribeGateway: (() => void) | null = null;
  private readonly handlers = new Set<Handlers>();
  private readonly conversations = new Set<string>();
  private readonly pendingRequests = new Map<string, { source: GatewayRequest; signature: string; publicRequest: AgentRequest }>();
  private readonly uncertainRequests = new Set<string>();
  private readonly seenRequestIds = new Set<string>();
  private readonly seenEventIds = new Map<string, string>();
  private readonly startedTurns = new Set<string>();
  private readonly completedTurns = new Map<string, string>();
  private sequence = 0;
  private activeTurn: { conversationId: string; turnId: string } | null = null;
  private pendingBegin: { conversationId: string; turnId: string | null } | null = null;
  private turnEventCount = 0;
  private blocked = false;
  private needsReconciliation = false;

  constructor(private readonly gateway: WorkBuddyGateway, readonly instanceId: string, readonly profile: GatewayProfile) {}

  capabilities(): AgentCapabilities {
    const features: AgentCapabilities["features"] = {};
    for (const feature of WORKBUDDY_GATEWAY_FEATURES) {
      features[feature] = this.hello && !this.blocked && !this.needsReconciliation
        && fixtureOperations.has(feature) && this.hello.features[feature] === "supported"
        ? "supported" : "unknown";
    }
    return {
      schemaVersion: 1, kind: this.kind, adapterVersion: "workbuddy-fixture-v0",
      protocolVersion: this.hello?.providerProtocol ?? "gateway-v0-unverified", source: "test-fixture", features,
    };
  }

  async start(): Promise<void> {
    if (this.hello) return;
    let parsed: GatewayHello;
    try { parsed = parseGatewayHello(await this.gateway.probe()); } catch (error) { operationError(error); }
    if (parsed.contract.major !== WORKBUDDY_GATEWAY_CONTRACT.major
      || parsed.contract.minor !== WORKBUDDY_GATEWAY_CONTRACT.minor
      || parsed.instanceId !== this.instanceId || parsed.profile !== this.profile
      || this.gateway.instanceId !== this.instanceId || this.gateway.profile !== this.profile) {
      throw new AgentOperationError("protocol-invalid", "Gateway 版本或身份不匹配");
    }
    if (parsed.authentication !== "ready" || parsed.reachability !== "ready") {
      throw new AgentOperationError("capability-unavailable", "Gateway 未就绪");
    }
    this.blocked = this.needsReconciliation;
    const unsubscribe = this.gateway.subscribe({
      event: (raw) => this.onGatewayEvent(raw), request: (raw) => this.onGatewayRequest(raw),
      exit: () => this.onGatewayExit(),
    });
    try { await this.gateway.start(); } catch (error) { unsubscribe(); operationError(error); }
    this.unsubscribeGateway = unsubscribe;
    this.hello = parsed;
  }

  async stop(): Promise<void> {
    if (this.activeTurn || this.pendingBegin || this.uncertainRequests.size > 0 || this.pendingRequests.size > 0 || this.blocked) {
      this.needsReconciliation = true;
    }
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    this.hello = null;
    this.pendingRequests.clear();
    this.uncertainRequests.clear();
    this.seenRequestIds.clear();
    this.seenEventIds.clear();
    this.startedTurns.clear();
    // Keep known IDs in memory for read-only reconciliation after a same-process restart.
    this.activeTurn = null;
    this.pendingBegin = null;
    this.turnEventCount = 0;
    this.blocked = this.needsReconciliation;
    try { await this.gateway.stop(); } catch (error) { operationError(error); }
  }

  async restart(): Promise<void> { await this.stop(); await this.start(); }

  subscribe(handlers: Handlers): () => void {
    this.handlers.add(handlers);
    return () => { this.handlers.delete(handlers); };
  }

  private emit(event: AgentEventPayload): void {
    const numbered = { ...event, sequence: ++this.sequence };
    for (const handler of this.handlers) handler.event(numbered);
  }

  private protocolInvalid(): void {
    if (this.blocked) return;
    this.blocked = true;
    this.emit({ type: "protocolInvalid", conversationId: null, turnId: null });
  }

  private assertReady(feature?: string, allowBlocked = false): void {
    if (!this.hello || (this.blocked && !allowBlocked)) throw new AgentOperationError("capability-unavailable", "Gateway 不可用于新操作");
    if (feature && (!fixtureOperations.has(feature) || this.hello.features[feature] !== "supported")) {
      throw new AgentOperationError("capability-unavailable", `Gateway 缺少能力：${feature}`);
    }
  }

  private assertConversation(id: string): void {
    if (!this.conversations.has(id)) throw new AgentOperationError("protocol-invalid", "Gateway 会话关联未知");
  }

  private validIdentity(value: { instanceId: string; profile: GatewayProfile; conversationId: string; turnId: string }): boolean {
    return value.instanceId === this.instanceId && value.profile === this.profile
      && this.conversations.has(value.conversationId);
  }

  private matchesCurrentTurn(conversationId: string, turnId: string): boolean {
    return (this.activeTurn?.conversationId === conversationId && this.activeTurn.turnId === turnId)
      || (this.pendingBegin?.conversationId === conversationId && this.pendingBegin.turnId === turnId);
  }

  private onGatewayEvent(raw: unknown): void {
    let event: GatewayEvent;
    try { event = parseGatewayEvent(raw); } catch { this.protocolInvalid(); return; }
    if (!this.validIdentity(event) || this.blocked) { this.protocolInvalid(); return; }
    const key = `${event.conversationId}\u0000${event.turnId}`;
    const eventKey = `${key}\u0000${event.eventId}`;
    const signature = createHash("sha256").update(JSON.stringify(event)).digest("hex");
    const previous = this.seenEventIds.get(eventKey);
    if (previous !== undefined) {
      if (previous !== signature) this.protocolInvalid();
      return;
    }
    if (this.seenEventIds.size >= MAX_EVENT_IDS) { this.protocolInvalid(); return; }
    this.seenEventIds.set(eventKey, signature);
    if (++this.turnEventCount > MAX_TURN_EVENTS) { this.protocolInvalid(); return; }
    if (event.payload.type === "turnStarted") {
      if (this.pendingBegin?.conversationId === event.conversationId && this.pendingBegin.turnId === null) {
        this.pendingBegin.turnId = event.turnId;
      } else if (!this.matchesCurrentTurn(event.conversationId, event.turnId)) {
        this.protocolInvalid(); return;
      }
      if (this.startedTurns.has(key)) return;
      this.startedTurns.add(key);
      this.emit({ type: "turnStarted", conversationId: event.conversationId, turnId: event.turnId });
      return;
    }
    if (!this.startedTurns.has(key)) { this.protocolInvalid(); return; }
    if (this.completedTurns.has(key)) {
      if (event.payload.type === "turnCompleted" && this.completedTurns.get(key) === JSON.stringify(event.payload)) return;
      this.protocolInvalid(); return;
    }
    if (!this.matchesCurrentTurn(event.conversationId, event.turnId)) { this.protocolInvalid(); return; }
    switch (event.payload.type) {
      case "planUpdated": this.emit({ type: "planUpdated", conversationId: event.conversationId, turnId: event.turnId,
        plan: event.payload.plan, explanation: event.payload.explanation }); break;
      case "messageDelta": this.emit({ type: "messageDelta", conversationId: event.conversationId, turnId: event.turnId,
        itemId: event.payload.itemId, delta: event.payload.delta }); break;
      case "agentMessage": this.emit({ type: "itemCompleted", conversationId: event.conversationId, turnId: event.turnId,
        item: { type: "agentMessage", id: event.payload.itemId, text: event.payload.text, phase: event.payload.phase } }); break;
      case "error": this.emit({ type: "error", conversationId: event.conversationId, turnId: event.turnId,
        message: event.payload.message, willRetry: event.payload.willRetry }); break;
      case "turnCompleted":
        this.completedTurns.set(key, JSON.stringify(event.payload));
        if (this.activeTurn?.conversationId === event.conversationId && this.activeTurn.turnId === event.turnId) this.activeTurn = null;
        for (const [requestId, pending] of this.pendingRequests) {
          if (pending.source.conversationId === event.conversationId && pending.source.turnId === event.turnId) {
            this.pendingRequests.delete(requestId);
          }
        }
        this.emit({ type: "turnCompleted", conversationId: event.conversationId, turnId: event.turnId,
          status: event.payload.status, error: event.payload.error });
        break;
      case "toolActivity": this.protocolInvalid(); break;
    }
  }

  private onGatewayRequest(raw: unknown): void {
    let request: GatewayRequest;
    try { request = parseGatewayRequest(raw); } catch { this.protocolInvalid(); return; }
    const turnKey = `${request.conversationId}\u0000${request.turnId}`;
    if (!this.validIdentity(request) || !this.matchesCurrentTurn(request.conversationId, request.turnId)
      || !this.startedTurns.has(turnKey) || this.completedTurns.has(turnKey)
      || this.blocked || this.seenRequestIds.has(request.requestId)) {
      this.protocolInvalid();
      return;
    }
    if (this.pendingRequests.size >= MAX_PENDING_REQUESTS || this.seenRequestIds.size >= MAX_EVENT_IDS) {
      this.protocolInvalid();
      void this.gateway.rejectRequest(request.requestId).catch(() => this.protocolInvalid());
      return;
    }
    if (!["commandApproval", "userInput"].includes(request.kind)
      || request.networkExtension || request.questions.some((question) => question.isSecret)) {
      this.protocolInvalid();
      void this.gateway.rejectRequest(request.requestId).catch(() => this.protocolInvalid());
      return;
    }
    const mapped = agentRequestFromGateway(request);
    this.seenRequestIds.add(mapped.id);
    this.pendingRequests.set(mapped.id, { source: request, publicRequest: mapped, signature: JSON.stringify(mapped) });
    for (const handler of this.handlers) handler.request(mapped);
  }

  private onGatewayExit(): void {
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    this.hello = null;
    this.blocked = true;
    this.needsReconciliation = true;
    this.pendingRequests.clear();
    for (const handler of this.handlers) handler.exit();
  }

  async createConversation(options: AgentConversationOptions): Promise<string> {
    this.assertReady("conversation");
    assertReadOnlyTextOptions(options);
    try {
      const id = parseGatewayConversationId(await this.gateway.createConversation({ cwd: options.cwd, mode: "analyze" }));
      if (this.conversations.has(id)) throw new GatewayFailure("protocol-invalid");
      this.conversations.add(id);
      return id;
    } catch (error) {
      if (!definitelyNotWritten(error)) this.blocked = true;
      writeError(error);
    }
  }

  async resumeConversation(id: string, options: AgentConversationOptions): Promise<string> {
    this.assertReady("conversation");
    assertReadOnlyTextOptions(options);
    try {
      const resumed = parseGatewayConversationId(await this.gateway.resumeConversation(id, { cwd: options.cwd, mode: "analyze" }));
      if (resumed !== id) throw new GatewayFailure("protocol-invalid");
      this.conversations.add(id);
      return id;
    } catch (error) {
      if (!definitelyNotWritten(error)) this.blocked = true;
      writeError(error);
    }
  }

  async readConversationStatus(id: string) {
    this.assertReady("conversation", true);
    this.assertConversation(id);
    try { return parseGatewayConversationStatus(await this.gateway.readConversationStatus(id)); }
    catch (error) { operationError(error); }
  }

  async releaseConversation(id: string) {
    this.assertReady("subscriptionRelease");
    this.assertConversation(id);
    try { return parseGatewayReleaseResult(await this.gateway.releaseConversation(id)); }
    catch (error) {
      if (!definitelyNotWritten(error)) this.blocked = true;
      writeError(error);
    }
  }

  async archiveConversation(_id: string): Promise<void> {
    throw new AgentOperationError("capability-unavailable", "Gateway 物理归档尚未实现");
  }

  async beginTurn(options: AgentTurnOptions): Promise<{ turnId: string }> {
    this.assertReady("turn");
    this.assertConversation(options.conversationId);
    const text = assertReadOnlyTextOptions(options, options.inputs, options.writableRoots)!;
    if (this.activeTurn || this.pendingBegin) throw new AgentOperationError("active-writer", "Gateway 已有活动 Turn");
    this.pendingBegin = { conversationId: options.conversationId, turnId: null };
    this.turnEventCount = 0;
    try {
      const turnId = parseGatewayTurnId(await this.gateway.beginTurn({ conversationId: options.conversationId, cwd: options.cwd, text }));
      if (this.pendingBegin?.turnId && this.pendingBegin.turnId !== turnId) {
        this.blocked = true;
        throw new AgentOperationError("ack-uncertain", "Gateway Turn 关联不一致，执行状态待核对");
      }
      if (this.completedTurns.has(`${options.conversationId}\u0000${turnId}`) && this.pendingBegin?.turnId !== turnId) {
        throw new AgentOperationError("ack-uncertain", "Gateway 返回了已结束的 Turn 标识");
      }
      this.pendingBegin = null;
      if (!this.completedTurns.has(`${options.conversationId}\u0000${turnId}`)) {
        this.activeTurn = { conversationId: options.conversationId, turnId };
      }
      return { turnId };
    } catch (error) {
      if (definitelyNotWritten(error)) this.pendingBegin = null;
      else this.blocked = true;
      writeError(error);
    }
  }

  async interruptTurn(conversationId: string, turnId: string): Promise<void> {
    this.assertReady("interruption");
    if (!this.matchesCurrentTurn(conversationId, turnId)) throw new AgentOperationError("protocol-invalid", "Gateway Turn 关联未知");
    try { await this.gateway.interruptTurn(conversationId, turnId); }
    catch (error) {
      if (!definitelyNotWritten(error)) this.blocked = true;
      writeError(error);
    }
  }

  async inspectTurn(conversationId: string, turnId: string, _view?: AgentItemsView): Promise<AgentTurn | null> {
    this.assertReady("turnInspection", true);
    this.assertConversation(conversationId);
    try { return agentTurnFromGateway(await this.gateway.inspectTurn(conversationId, turnId), conversationId, turnId); }
    catch (error) { operationError(error); }
  }

  async inspectPersistedTurn(conversationId: string, turnId: string, _view?: AgentItemsView): Promise<AgentTurn | null> {
    this.assertReady("turnInspection", true);
    this.assertConversation(conversationId);
    try { return agentTurnFromGateway(await this.gateway.inspectPersistedTurn(conversationId, turnId), conversationId, turnId); }
    catch (error) { operationError(error); }
  }

  async reloadToolProvider(_conversationId: string, _provider: string, _pluginId: string | null): Promise<"connected" | "authenticationRequired" | "timedOut"> {
    throw new AgentOperationError("capability-unavailable", "Gateway 工具恢复尚未实现");
  }

  async listSkills(_cwd: string): Promise<AgentSkill[]> {
    throw new AgentOperationError("capability-unavailable", "Gateway Skill 清单尚未实现");
  }

  async listModels(): Promise<AgentModel[]> {
    throw new AgentOperationError("capability-unavailable", "Gateway 模型清单尚未实现");
  }

  private pending(request: AgentRequest): { source: GatewayRequest; publicRequest: AgentRequest } {
    const saved = this.pendingRequests.get(request.id);
    if (!saved || this.uncertainRequests.has(request.id) || JSON.stringify(request) !== saved.signature
      || request.conversationId !== saved.publicRequest.conversationId || request.turnId !== saved.publicRequest.turnId
      || request.kind !== saved.publicRequest.kind) {
      throw new AgentResponseFailure("Gateway 请求不存在或已失效", "not-sent");
    }
    return saved;
  }

  async respondToRequest(request: AgentRequest, response: AgentRequestResponse): Promise<void> {
    this.assertReady();
    const saved = this.pending(request);
    if (saved.source.kind === "userInput") {
      if (response.decision === "deny") return this.rejectRequest(request);
      const answerKeys = response.decision === "answer" && response.answers && typeof response.answers === "object"
        ? Object.keys(response.answers) : [];
      const questionIds = new Set(saved.source.questions.map((question) => question.id));
      if (response.decision !== "answer" || answerKeys.length !== questionIds.size
        || answerKeys.some((id) => !questionIds.has(id)
          || !Array.isArray(response.answers[id]?.answers)
          || response.answers[id].answers.some((answer) => typeof answer !== "string"))) {
        throw new AgentResponseFailure("Gateway 用户回答无效", "not-sent");
      }
    } else if (response.decision === "answer") {
      throw new AgentResponseFailure("Gateway 审批决定无效", "not-sent");
    }
    try {
      await this.gateway.respondToRequest(saved.source.requestId, response as GatewayResponse);
      this.pendingRequests.delete(request.id);
    } catch (error) {
      if (!(error instanceof GatewayFailure && error.kind === "not-sent")) this.uncertainRequests.add(request.id);
      responseError(error);
    }
  }

  async rejectRequest(request: AgentRequest, _message?: string): Promise<void> {
    this.assertReady();
    const saved = this.pending(request);
    try {
      await this.gateway.rejectRequest(saved.source.requestId);
      this.pendingRequests.delete(request.id);
    } catch (error) {
      if (!(error instanceof GatewayFailure && error.kind === "not-sent")) this.uncertainRequests.add(request.id);
      responseError(error);
    }
  }
}
