import type { ServerNotification } from "../../generated/codex/ServerNotification.js";
import type { ServerRequest } from "../../generated/codex/ServerRequest.js";
import type { ThreadItem } from "../../generated/codex/v2/ThreadItem.js";
import type { Turn } from "../../generated/codex/v2/Turn.js";
import type { UserInput } from "../../generated/codex/v2/UserInput.js";
import type {
  AgentAdapter, AgentCapabilities, AgentConversationOptions, AgentEvent, AgentEventPayload, AgentInput, AgentItem,
  AgentQuestion, AgentRequest, AgentRequestKind, AgentRequestResponse, AgentTokenUsage, AgentTurn, AgentTurnHandle, AgentTurnOptions,
} from "../../agents/types.js";
import { AgentOperationError, AgentResponseFailure } from "../../agents/types.js";
import { codexTurnError } from "./turn-error.js";
import { MemberPolicyMismatch } from "./member-policy.js";
import {
  CodexResponseFailure, CodexRpcError, isCodexThreadActiveWriterError, isCodexThreadArchivedError, isCodexThreadMissingError,
  isCodexThreadNotLoadedError, type CodexAdapter, type CodexThreadOptions,
} from "./types.js";

function translateError(error: unknown): never {
  if (error instanceof CodexResponseFailure) {
    throw new AgentResponseFailure(error.message, error.kind, { cause: error });
  }
  if (isCodexThreadActiveWriterError(error)) {
    throw new AgentOperationError("active-writer", (error as Error).message, { cause: error });
  }
  if (isCodexThreadArchivedError(error)) {
    throw new AgentOperationError("conversation-archived", (error as Error).message, { cause: error });
  }
  if (isCodexThreadMissingError(error)) {
    throw new AgentOperationError("conversation-missing", (error as Error).message, { cause: error });
  }
  if (error instanceof CodexRpcError) {
    throw new AgentOperationError("other", error.message, { cause: error });
  }
  throw error;
}

function translateStartError(error: unknown): never {
  if (error instanceof MemberPolicyMismatch) {
    if (error.reason === "definition") throw new AgentOperationError("member-tools-changed", error.message);
    throw new AgentOperationError(error.extraPaths.length ? "member-skills-changed" : "member-policy-mismatch", error.message);
  }
  if (error instanceof Error && (/^Codex request timed out: (?:thread\/(?:start|resume)|turn\/start)$/u.test(error.message)
    || /^Codex app-server exited/u.test(error.message))) {
    throw new AgentOperationError("ack-uncertain", "Codex 启动请求的接收状态未知", { cause: error });
  }
  translateError(error);
}

function asThreadOptions(options: AgentConversationOptions): CodexThreadOptions {
  return {
    cwd: options.cwd, mode: options.mode, model: options.model,
    ...(options.skillSourceCwd ? { skillSourceCwd: options.skillSourceCwd } : {}),
    reasoningEffort: options.reasoningEffort, networkAccess: options.networkAccess,
    allowedSkills: options.allowedSkills, selectedSkills: options.selectedSkills,
    allowedMcpServers: options.allowedMcpServers, allowedPlugins: options.allowedPlugins,
    ...(options.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}),
    ...(options.diagnosticTaskId ? { diagnosticTaskId: options.diagnosticTaskId } : {}),
  };
}

function asUserInput(input: AgentInput): UserInput {
  switch (input.kind) {
    case "text": return { type: "text", text: input.text, text_elements: [] };
    case "inlineImage": return { type: "image", url: input.dataUrl, detail: "original" };
    case "localImage": return { type: "localImage", path: input.path, detail: input.detail };
    case "skill": return { type: "skill", name: input.name, path: input.path };
  }
}

export function codexItemToAgent(item: ThreadItem): AgentItem {
  switch (item.type) {
    case "agentMessage": {
      // Recovered answers can carry display restrictions. Never project their raw
      // text into the stream, final response, or structured workflow artifacts.
      const display = item.moderation?.display;
      if ((display && display.mode !== "show") || (!display && item.moderation?.moderated)) {
        return { type: "unsupported", id: item.id, sourceType: "restrictedAgentMessage" };
      }
      // Async questions can have phase=final_answer, followed by a second,
      // structured final message. Neither the tool body nor an async notice
      // is a deliverable. Carry just the validated public question fields.
      if (item.delivery === "async") {
        const questions = item.questions;
        if (questions == null || Array.isArray(questions) && !questions.length) return { type: "passive", id: item.id };
        if (!Array.isArray(questions) || questions.some(q => !q || typeof q.title !== "string" || !q.title.trim()
          || "isSecret" in q || "is_secret" in q || q.options != null && (!Array.isArray(q.options)
            || q.options.some(option => typeof option !== "string" || !option.trim())))) {
          throw new AgentOperationError("protocol-invalid", "异步追问格式无效");
        }
        return { type: "userQuestion", id: item.id, questions: questions.map(q => ({
          question: q.title.trim(), options: q.options?.map(label => ({ label: label.trim() })) ?? null,
        })) };
      }
      return { type: "agentMessage", id: item.id, text: item.text, phase: item.phase };
    }
    case "commandExecution": return {
      type: "commandExecution", id: item.id, cwd: item.cwd, pluginId: item.pluginId, status: item.status,
      commandActions: item.commandActions.map((action) => action.type === "unknown"
        ? { type: "unknown" as const }
        : { type: action.type, path: action.path }),
    };
    case "fileChange": return { type: "fileChange", id: item.id, status: item.status, changes: item.changes.map((change) => ({ path: change.path })) };
    case "mcpToolCall": return {
      type: "mcpToolCall", id: item.id, server: item.server, tool: item.tool, pluginId: item.pluginId,
      status: item.status, result: item.result, durationMs: item.durationMs,
      error: item.error ? { message: item.error.message } : null,
    };
    case "dynamicToolCall": return { type: "dynamicToolCall", id: item.id, namespace: item.namespace, tool: item.tool, status: item.status, success: item.success };
    case "imageView": return { type: "imageView", id: item.id, path: item.path };
    case "collabAgentToolCall":
    case "subAgentActivity": return { type: item.type, id: item.id };
    case "webSearch":
    case "imageGeneration":
    case "contextCompaction":
    case "sleep": return { type: item.type, id: item.id };
    case "userMessage":
    case "hookPrompt":
    case "functionCallOutput":
    case "plan":
    case "reasoning": return { type: "reasoning", id: item.id };
    case "enteredReviewMode":
    case "exitedReviewMode": return { type: "passive", id: item.id };
    default: return { type: "unsupported", id: "unknown", sourceType: (item as { type: string }).type };
  }
}

function codexTurnToAgent(turn: Pick<Turn, "id" | "status" | "items" | "error">): AgentTurn {
  if (typeof turn.id !== "string" || !["completed", "interrupted", "failed", "inProgress"].includes(turn.status)
    || !Array.isArray(turn.items) || (turn.error !== null && typeof turn.error?.message !== "string")) {
    throw new AgentOperationError("protocol-invalid", "Codex Turn 数据结构无效");
  }
  const items = turn.items.map(codexItemToAgent);
  if (items.some((item) => !validEvent({ type: "itemCompleted", conversationId: null, turnId: turn.id, item }))) {
    throw new AgentOperationError("protocol-invalid", "Codex Turn Item 数据结构无效");
  }
  const failure = turn.error ? codexTurnError(turn.error) : null;
  return { id: turn.id, status: turn.status, items, error: failure ? { message: failure.message } : null,
    ...(turn.status === "failed" && failure?.kind ? { failureKind: failure.kind } : {}) };
}

function correlation(notification: ServerNotification): { conversationId: string | null; turnId: string | null } {
  const params = notification.params && typeof notification.params === "object"
    ? notification.params as unknown as Record<string, unknown> : {};
  const turn = params.turn as { id?: unknown } | undefined;
  return {
    conversationId: typeof params.threadId === "string" ? params.threadId : null,
    turnId: typeof params.turnId === "string" ? params.turnId : typeof turn?.id === "string" ? turn.id : null,
  };
}

function validEvent(event: AgentEventPayload): boolean {
  if (event.conversationId !== null && typeof event.conversationId !== "string") return false;
  if (event.turnId !== null && typeof event.turnId !== "string") return false;
  switch (event.type) {
    case "turnStarted":
    case "turnCompleted": return typeof event.turnId === "string" && event.turnId.length > 0
      && (event.type !== "turnCompleted" || ["completed", "failed", "interrupted"].includes(event.status));
    case "messageDelta": return typeof event.itemId === "string" && typeof event.delta === "string";
    case "planUpdated": return Array.isArray(event.plan) && event.plan.every((step) => typeof step.step === "string" && typeof step.status === "string");
    case "itemStarted":
    case "itemCompleted": {
      const item = event.item;
      if (!item || typeof item.id !== "string" || !item.id) return false;
      if (item.type === "agentMessage") return typeof item.text === "string"
        && (item.phase === null || item.phase === "commentary" || item.phase === "partial_answer" || item.phase === "final_answer");
      if (item.type === "commandExecution") return typeof item.cwd === "string" && typeof item.status === "string" && Array.isArray(item.commandActions)
        && item.commandActions.every((action) => action.type === "unknown"
          || (["read", "listFiles", "search"].includes(action.type)
            && (typeof action.path === "string" || action.path === null)));
      if (item.type === "fileChange") return typeof item.status === "string" && Array.isArray(item.changes)
        && item.changes.every((change) => typeof change.path === "string");
      if (item.type === "mcpToolCall") return typeof item.server === "string" && typeof item.tool === "string"
        && typeof item.status === "string" && (item.pluginId === null || typeof item.pluginId === "string")
        && (item.durationMs === null || typeof item.durationMs === "number")
        && (item.error === null || typeof item.error?.message === "string");
      if (item.type === "imageView") return typeof item.path === "string";
      return true;
    }
    case "error": return typeof event.message === "string" && typeof event.willRetry === "boolean";
    default: return true;
  }
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("Invalid Codex request field");
  return value;
}

function codexCumulativeUsage(value: AgentTokenUsage | undefined): AgentTokenUsage | null {
  if (!value) return null;
  const { inputTokens, cachedInputTokens, outputTokens, totalTokens } = value;
  if (![inputTokens, cachedInputTokens, outputTokens, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)
    || cachedInputTokens > inputTokens || totalTokens !== inputTokens + outputTokens) return null;
  return { inputTokens, cachedInputTokens, outputTokens, totalTokens };
}

export function codexNotificationToAgent(notification: ServerNotification): AgentEventPayload | null {
  const ids = correlation(notification);
  switch (notification.method) {
    case "turn/started": return { type: "turnStarted", ...ids, turnId: notification.params.turn.id };
    case "thread/tokenUsage/updated": return ids.conversationId && ids.turnId ? {
      type: "tokenUsageUpdated", conversationId: ids.conversationId, turnId: ids.turnId,
      // Codex can publish a total-only context-window sentinel. It breaks the
      // accounting baseline and must not be interpreted as billed tokens.
      total: codexCumulativeUsage(notification.params?.tokenUsage?.total),
    } : null;
    case "turn/plan/updated": return {
      type: "planUpdated", ...ids,
      plan: notification.params.plan.map((step) => ({ step: step.step, status: step.status })),
      explanation: notification.params.explanation,
    };
    case "item/started": return { type: "itemStarted", ...ids, item: codexItemToAgent(notification.params.item) };
    case "item/completed": return { type: "itemCompleted", ...ids, item: codexItemToAgent(notification.params.item) };
    case "item/agentMessage/delta": return { type: "messageDelta", ...ids, itemId: notification.params.itemId, delta: notification.params.delta };
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/plan/delta": return { type: "activityObserved", ...ids };
    case "skills/changed": return { type: "skillsChanged", ...ids };
    case "hook/started": return { type: "hookStarted", ...ids };
    case "hook/completed": return { type: "hookCompleted", ...ids };
    case "error": return { type: "error", ...ids, message: codexTurnError(notification.params.error).message, willRetry: notification.params.willRetry };
    case "turn/completed": {
      const turn = notification.params.turn;
      const items = turn.items?.filter(item => item.type === "agentMessage");
      return {
        type: "turnCompleted", ...ids, turnId: turn.id, status: turn.status,
        error: turn.error ? codexTurnError(turn.error).message : null,
        ...(turn.status === "completed" && items?.length ? { messages: codexTurnToAgent({ ...turn, items }).items } : {}),
      };
    }
    default: return null;
  }
}

function requestKind(request: ServerRequest): AgentRequestKind {
  switch (request.method) {
    case "item/commandExecution/requestApproval": {
      // The stable client does not negotiate humanCommand approval replays.
      const kind = request.params.kind;
      return kind === undefined || kind === "command" || kind === "writeStdin" ? "commandApproval" : "unknown";
    }
    case "execCommandApproval": return "commandApproval";
    case "item/fileChange/requestApproval":
    case "applyPatchApproval": return "fileChangeApproval";
    case "item/tool/requestUserInput": return "userInput";
    case "item/permissions/requestApproval": return "permissionExtension";
    case "mcpServer/elicitation/request": return "mcpElicitation";
    case "item/tool/call": return "dynamicTool";
    case "account/chatgptAuthTokens/refresh":
    case "attestation/generate": return "credential";
    default: return "unknown";
  }
}

function simpleMcpConfirmation(request: ServerRequest): AgentRequest["confirmation"] {
  if (request.method !== "mcpServer/elicitation/request") return;
  const params = request.params;
  // An environment-scoped registration is not the thread-wide provider on the card.
  if (params.environmentId != null || params.mode !== "form" || typeof params.serverName !== "string" || !/^[A-Za-z0-9._-]{1,200}$/u.test(params.serverName)
    || typeof params.message !== "string" || !params.message.trim() || params.message.length > 1_600
    || Buffer.byteLength(params.message.replace(/`/gu, "ˋ"), "utf8") > 3_000) return;
  const schema = params.requestedSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || schema.type !== "object"
    || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)
    || Object.keys(schema.properties).length !== 0
    || (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length !== 0))
    || Object.keys(schema).some((key) => !["$schema", "type", "properties", "required"].includes(key))) return;
  return { provider: params.serverName, message: params.message };
}

export function codexRequestToAgent(request: ServerRequest): AgentRequest {
  if (!((typeof request.id === "string" && request.id.length > 0)
    || (typeof request.id === "number" && Number.isSafeInteger(request.id)))) throw new Error("Invalid Codex request id");
  if (!request.params || typeof request.params !== "object" || Array.isArray(request.params)) throw new Error("Invalid Codex request parameters");
  const params = request.params as unknown as Record<string, unknown>;
  const base: AgentRequest = {
    id: `${typeof request.id}:${String(request.id)}`, kind: requestKind(request),
    conversationId: typeof params.threadId === "string" ? params.threadId : typeof params.conversationId === "string" ? params.conversationId : null,
    turnId: typeof params.turnId === "string" ? params.turnId : null,
    command: null, cwd: null, reason: null, grantRoot: null, filePaths: [], networkExtension: false, questions: [],
  };
  switch (request.method) {
    case "mcpServer/elicitation/request": {
      const confirmation = simpleMcpConfirmation(request);
      return { ...base, ...(confirmation ? { confirmation } : {}) };
    }
    case "item/commandExecution/requestApproval":
      if (base.kind === "unknown") return base;
      return { ...base, command: nullableString(request.params.command), cwd: nullableString(request.params.cwd),
        reason: nullableString(request.params.reason), networkExtension: request.params.networkApprovalContext != null
          || (request.params.proposedNetworkPolicyAmendments?.length ?? 0) > 0 };
    case "execCommandApproval":
      if (!Array.isArray(request.params.command) || !request.params.command.every((part) => typeof part === "string")) throw new Error("Invalid legacy Codex command");
      return { ...base, command: request.params.command.join(" "), cwd: nullableString(request.params.cwd), reason: nullableString(request.params.reason) };
    case "item/fileChange/requestApproval":
      return { ...base, grantRoot: nullableString(request.params.grantRoot), reason: nullableString(request.params.reason) };
    case "applyPatchApproval":
      if (!request.params.fileChanges || typeof request.params.fileChanges !== "object" || Array.isArray(request.params.fileChanges)) throw new Error("Invalid legacy Codex file changes");
      return { ...base, grantRoot: nullableString(request.params.grantRoot), filePaths: Object.keys(request.params.fileChanges), reason: nullableString(request.params.reason) };
    case "item/tool/requestUserInput":
      if (!Array.isArray(request.params.questions) || request.params.questions.length === 0
        || request.params.questions.some((question) => typeof question.id !== "string" || typeof question.question !== "string"
          || typeof question.isSecret !== "boolean" || (question.options != null && (!Array.isArray(question.options)
            || question.options.some((option) => typeof option.label !== "string"))))) {
        throw new Error("Invalid Codex user input questions");
      }
      return { ...base, questions: request.params.questions.map((question): AgentQuestion => ({
        id: question.id, question: question.question, isSecret: question.isSecret,
        options: question.options?.map((option) => ({ label: option.label })) ?? null,
      })) };
    default: return base;
  }
}

/** Codex protocol translation; no generated protocol types cross this boundary. */
export class CodexAgentAdapter implements AgentAdapter {
  readonly kind = "codex";
  private readonly requests = new Map<string, ServerRequest>();

  constructor(private readonly client: CodexAdapter, private readonly cleanup?: () => Promise<void>) {}

  capabilities(): AgentCapabilities {
    return {
      schemaVersion: 1, kind: this.kind, adapterVersion: "1", protocolVersion: "app-server/v2",
      source: "generated-protocol",
      features: {
        ...(this.client.memberToolIsolation ? { memberToolIsolation: "supported" as const } : {}),
        conversation: "supported", turn: "supported", turnInspection: "supported", interruption: "supported",
        userInput: "supported", images: "supported", skills: "supported",
        mcp: "supported", plugins: "supported", modelSelection: "supported", subscriptionRelease: "supported",
        readOnlySandbox: "supported", networkPolicy: "supported", singleAgentEnforcement: "supported",
      },
    };
  }

  start(): Promise<void> { return this.client.start(); }
  async stop(): Promise<void> {
    this.requests.clear();
    const [model, local] = await Promise.allSettled([this.client.stop(), this.cleanup?.()]);
    if (local.status === "rejected") throw local.reason;
    if (model.status === "rejected") throw model.reason;
  }
  restart(): Promise<void> { this.requests.clear(); return this.client.restart(); }

  subscribe(handlers: { event(event: AgentEvent): void; request(request: AgentRequest): void; exit(): void }): () => void {
    let sequence = 0;
    const emit = (event: AgentEventPayload) => handlers.event({ ...event, sequence: ++sequence });
    const onNotification = (raw: ServerNotification) => {
      let event: AgentEventPayload | null;
      try {
        event = codexNotificationToAgent(raw);
        if (event && !validEvent(event)) event = { type: "protocolInvalid", conversationId: null, turnId: null };
      } catch {
        event = { type: "protocolInvalid", conversationId: null, turnId: null };
      }
      if (event) emit(event);
    };
    const onRequest = (raw: ServerRequest) => {
      let request: AgentRequest;
      try {
        request = codexRequestToAgent(raw);
        if (this.requests.has(request.id)) throw new Error("Duplicate Codex request id");
        this.requests.set(request.id, raw);
      } catch {
        emit({ type: "protocolInvalid", conversationId: null, turnId: null });
        if (typeof raw.id === "string" || typeof raw.id === "number") {
          void this.client.respondError(raw.id, -32_600, "Invalid Codex request").catch(() => undefined);
        }
        return;
      }
      handlers.request(request);
    };
    const onExit = () => { this.requests.clear(); handlers.exit(); };
    this.client.on("notification", onNotification);
    this.client.on("serverRequest", onRequest);
    this.client.on("exit", onExit);
    return () => {
      this.client.off("notification", onNotification);
      this.client.off("serverRequest", onRequest);
      this.client.off("exit", onExit);
    };
  }

  async createConversation(options: AgentConversationOptions): Promise<string> {
    try { return await this.client.startThread(asThreadOptions(options)); } catch (error) { translateStartError(error); }
  }
  async resumeConversation(id: string, options: AgentConversationOptions): Promise<string> {
    try { return await this.client.resumeThread(id, asThreadOptions(options)); } catch (error) { translateStartError(error); }
  }
  async readConversationStatus(id: string) {
    try {
      return await this.client.readThreadStatus(id);
    } catch (error) {
      if (isCodexThreadNotLoadedError(error, id)) {
        throw new AgentOperationError("conversation-not-loaded", error.message, { cause: error });
      }
      translateError(error);
    }
  }
  async releaseConversation(id: string) {
    try { return await this.client.releaseThread(id); } catch (error) { translateError(error); }
  }
  async archiveConversation(id: string): Promise<void> {
    try { await this.client.archiveThread(id); } catch (error) { translateError(error); }
  }
  setBridgeConversationArchived(id: string, cwd: string, turnId: string, archived: boolean, signal: AbortSignal): Promise<boolean> {
    return this.client.setBridgeThreadArchived?.(id, cwd, turnId, archived, signal) ?? Promise.resolve(false);
  }
  async beginTurn(options: AgentTurnOptions): Promise<AgentTurnHandle> {
    try {
      const result = await this.client.startTurn({ ...asThreadOptions(options), threadId: options.conversationId,
        inputs: options.inputs.map(asUserInput), writableRoots: options.writableRoots,
        ...(options.serviceTierForTurn ? { serviceTierForTurn: options.serviceTierForTurn } : {}),
      });
      return { turnId: result.turnId };
    } catch (error) { translateStartError(error); }
  }
  async steerTurn(conversationId: string, turnId: string, messageId: string, text: string) {
    return this.client.steerTurn?.(conversationId, turnId, messageId, text) ?? "unavailable" as const;
  }
  async interruptTurn(conversationId: string, turnId: string): Promise<void> {
    try { await this.client.interrupt(conversationId, turnId); } catch (error) { translateError(error); }
  }
  async inspectTurn(conversationId: string, turnId: string, view?: "summary" | "full" | "status" | "answer"): Promise<AgentTurn | null> {
    try {
      const turn = await this.client.readTurn(conversationId, turnId, view === "status" ? "notLoaded" : view);
      return turn ? codexTurnToAgent(turn) : null;
    } catch (error) { translateError(error); }
  }
  async inspectPersistedTurn(conversationId: string, turnId: string, view?: "summary" | "full"): Promise<AgentTurn | null> {
    try { const turn = await this.client.readPersistedTurn(conversationId, turnId, view); return turn ? codexTurnToAgent(turn) : null; } catch (error) { translateError(error); }
  }
  async reloadToolProvider(conversationId: string, provider: string, pluginId: string | null) {
    try { return await this.client.reloadMcpServer(conversationId, provider, pluginId); } catch (error) { translateError(error); }
  }
  async listSkills(cwd: string) {
    try { return await this.client.listSkills(cwd); } catch (error) { translateError(error); }
  }
  async listToolProviders(conversationId: string) {
    if (!this.client.listMcpServerStatuses) throw new Error("Tool provider inspection unavailable");
    const statuses = await this.client.listMcpServerStatuses(conversationId);
    return statuses.map((item) => ({ name: item.name, pluginId: item.pluginId,
      status: item.runtimeStatus ?? "unknown" as const, toolNames: Object.keys(item.tools), catalogFailed: item.toolsError != null }));
  }
  async listModels() {
    try { return await this.client.listModels(); } catch (error) { translateError(error); }
  }

  async respondToRequest(request: AgentRequest, response: AgentRequestResponse): Promise<void> {
    const raw = this.requests.get(request.id);
    if (!raw) throw new AgentResponseFailure("Agent request is no longer active", "not-sent");
    try {
      if (raw.method === "item/tool/requestUserInput") {
        if (response.decision !== "answer") await this.client.respondError(raw.id, -32_001, "User input request expired or was cancelled");
        else await this.client.respond(raw.id, { answers: response.answers });
      } else {
        await this.rejectRequest(request);
        return;
      }
      this.requests.delete(request.id);
    } catch (error) { translateError(error); }
  }

  async rejectRequest(request: AgentRequest, message = "Request denied by bridge policy"): Promise<void> {
    const raw = this.requests.get(request.id);
    if (!raw) throw new AgentResponseFailure("Agent request is no longer active", "not-sent");
    try {
      switch (raw.method) {
        case "item/commandExecution/requestApproval":
        case "item/fileChange/requestApproval": await this.client.respond(raw.id, { decision: "decline" }); break;
        case "execCommandApproval":
        case "applyPatchApproval": await this.client.respond(raw.id, { decision: { denied: { rejection: message } } }); break;
        case "item/permissions/requestApproval": await this.client.respond(raw.id, { permissions: {}, scope: "turn" }); break;
        case "mcpServer/elicitation/request": await this.client.respond(raw.id, { action: "cancel", content: null, _meta: null }); break;
        case "item/tool/call": await this.client.respond(raw.id, { success: false, contentItems: [{ type: "inputText", text: "Dynamic tools are disabled by the personal bridge." }] }); break;
        case "account/chatgptAuthTokens/refresh":
        case "attestation/generate": await this.client.respondError(raw.id, -32_601, "Credential and attestation callbacks are disabled"); break;
        default: await this.client.respondError(raw.id, -32_001, message);
      }
      this.requests.delete(request.id);
    } catch (error) { translateError(error); }
  }
}
