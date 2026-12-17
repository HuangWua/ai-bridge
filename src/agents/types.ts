import type { McpServerCapabilityRecord, PluginCapabilityRecord, ReasoningEffort, SkillCapabilityRecord } from "../domain/types.js";

export type AgentCapabilityState = "supported" | "unsupported" | "unknown";
export interface AgentCapabilities {
  schemaVersion: 1;
  kind: string;
  adapterVersion: string;
  protocolVersion: string;
  source: "generated-protocol" | "test-fixture";
  features: Record<string, AgentCapabilityState>;
}

export interface AgentConversationOptions {
  cwd: string;
  /** Read workflow inventory from the selected source project, even in an edit worktree. */
  skillSourceCwd?: string;
  mode: "analyze" | "edit";
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  networkAccess: boolean;
  allowedSkills: SkillCapabilityRecord[];
  selectedSkills: Pick<SkillCapabilityRecord, "name" | "pluginId">[];
  allowedMcpServers: Record<string, McpServerCapabilityRecord>;
  allowedPlugins: Record<string, PluginCapabilityRecord>;
  ephemeral?: boolean;
  diagnosticTaskId?: string;
}

export type AgentInput =
  | { kind: "text"; text: string }
  | { kind: "inlineImage"; dataUrl: string }
  | { kind: "localImage"; path: string; detail: "original" }
  | { kind: "skill"; name: string; path: string };

export type ServiceTier = "default" | "priority";

export interface AgentTurnHandle {
  turnId: string;
}

export interface AgentTurnOptions extends AgentConversationOptions {
  conversationId: string;
  inputs: AgentInput[];
  writableRoots: string[];
  serviceTierForTurn?: ServiceTier;
}

export interface AgentToolProviderStatus {
  name: string;
  pluginId: string | null;
  status: "notStarted" | "starting" | "connected" | "authenticationRequired" | "failed" | "cancelled" | "disabled" | "unknown";
  toolNames: string[];
  catalogFailed: boolean;
}

export interface AgentModel {
  id: string;
  model: string;
  displayName: string;
  hidden: boolean;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  serviceTiers?: { id: string; name: string; description: string }[];
}

export interface AgentSkill {
  name: string;
  description: string;
  explicitOnly?: boolean;
  shortDescription?: string;
  interface?: { shortDescription?: string | null };
  path: string;
  enabled: boolean;
  pluginId: string | null;
}

export type AgentConversationStatus = "notLoaded" | "idle" | "active" | "systemError";
export type AgentReleaseResult = "notLoaded" | "notSubscribed" | "unsubscribed";
export type AgentTurnStatus = "completed" | "interrupted" | "failed" | "inProgress";
export type AgentItemsView = "summary" | "full";

export type AgentCommandAction =
  | { type: "read" | "listFiles" | "search"; path: string | null }
  | { type: "unknown" };

export type AgentMessagePhase = "commentary" | "partial_answer" | "final_answer" | null;

/** A question delivered as a message has no outstanding request to answer. */
export type AgentPrompt = Pick<AgentQuestion, "question" | "options">;

export type AgentItem =
  | { type: "userQuestion"; id: string; questions: AgentPrompt[] }
  | { type: "agentMessage"; id: string; text: string; phase: AgentMessagePhase }
  | { type: "commandExecution"; id: string; cwd: string; pluginId: string | null; commandActions: AgentCommandAction[]; status: string }
  | { type: "fileChange"; id: string; changes: { path: string }[]; status: string }
  | { type: "mcpToolCall"; id: string; server: string; tool: string; pluginId: string | null; status: string; result: unknown | null; durationMs: number | null; error: { message: string } | null }
  | { type: "dynamicToolCall"; id: string; namespace: string | null; tool: string; status: string; success: boolean | null }
  | { type: "imageView"; id: string; path: string }
  | { type: "collabAgentToolCall" | "subAgentActivity"; id: string }
  | { type: "webSearch" | "imageGeneration" | "contextCompaction" | "sleep" | "passive"; id: string }
  | { type: "reasoning"; id: string; summary?: string[]; content?: string[] }
  | { type: "unsupported"; id: string; sourceType: string };

export type AgentTurnFailureKind = "authentication" | "budget" | "quota" | "rate-limit" | "model" | "capacity";

export interface AgentTurn {
  /** Optional, populated only on a confirmed failed turn. Never contains provider text. */
  failureKind?: AgentTurnFailureKind;
  id: string;
  status: AgentTurnStatus;
  items: AgentItem[];
  error: { message: string } | null;
}

export interface AgentTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export type AgentEventPayload =
  | { type: "turnStarted"; conversationId: string | null; turnId: string }
  | { type: "tokenUsageUpdated"; conversationId: string; turnId: string; total: AgentTokenUsage | null }
  | { type: "planUpdated"; conversationId: string | null; turnId: string | null; plan: { step: string; status: string }[]; explanation: string | null }
  | { type: "itemStarted" | "itemCompleted"; conversationId: string | null; turnId: string | null; item: AgentItem }
  | { type: "messageDelta"; conversationId: string | null; turnId: string | null; itemId: string; delta: string }
  | { type: "activityObserved"; conversationId: string | null; turnId: string | null }
  | { type: "skillsChanged" | "hookStarted" | "hookCompleted"; conversationId: string | null; turnId: string | null }
  | { type: "error"; conversationId: string | null; turnId: string | null; message: string; willRetry: boolean }
  | { type: "protocolInvalid"; conversationId: string | null; turnId: string | null }
  | { type: "turnCompleted"; conversationId: string | null; turnId: string; status: AgentTurnStatus; error: string | null;
      /** Validated messages supplied with the terminal event, never streamed fragments. */
      messages?: AgentItem[] };

/** Local ordering within one adapter subscription; never a persisted provider sequence. */
export type AgentEvent = AgentEventPayload & { sequence: number };

export interface AgentQuestion {
  id: string;
  question: string;
  isSecret: boolean;
  options: { label: string }[] | null;
}

export type AgentRequestKind = "commandApproval" | "fileChangeApproval" | "userInput" | "permissionExtension" | "mcpElicitation" | "dynamicTool" | "credential" | "unknown";
export interface AgentRequest {
  id: string;
  kind: AgentRequestKind;
  conversationId: string | null;
  turnId: string | null;
  command: string | null;
  cwd: string | null;
  reason: string | null;
  grantRoot: string | null;
  filePaths: string[];
  networkExtension: boolean;
  questions: AgentQuestion[];
  /** A fieldless external-service confirmation; never a credential/form payload. */
  confirmation?: { provider: string; message: string };
}

export type AgentRequestResponse =
  | { decision: "approve" | "deny" }
  | { decision: "answer"; answers: Record<string, { answers: string[] }> };

export type AgentReloadResult = "connected" | "authenticationRequired" | "timedOut";

/** Only a definite pre-write failure may be marked not-sent. */
export class AgentResponseFailure extends Error {
  constructor(message: string, readonly kind: "not-sent" | "uncertain", options?: ErrorOptions) {
    super(message, options);
  }
}

export class AgentOperationError extends Error {
  constructor(readonly kind: "active-writer" | "conversation-missing" | "conversation-archived" | "conversation-not-loaded" | "capability-unavailable" | "protocol-invalid" | "ack-uncertain" | "temporary-unavailable" | "member-skills-changed" | "member-tools-changed" | "member-policy-mismatch" | "member-restore-failed" | "other", message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/** An unknown capability is never treated as permission to start work. */
export function requireAgentFeatures(agent: AgentAdapter, features: readonly string[]): AgentCapabilities {
  const snapshot = agent.capabilities();
  if (snapshot?.schemaVersion !== 1 || !agent.kind || snapshot.kind !== agent.kind || !snapshot.adapterVersion || !snapshot.protocolVersion
    || !snapshot.features || typeof snapshot.features !== "object" || Array.isArray(snapshot.features)
    || !["generated-protocol", "test-fixture"].includes(snapshot.source)) {
    throw new AgentOperationError("protocol-invalid", "Agent 能力快照与适配器身份不一致");
  }
  const unavailable = features.find((feature) => !Object.hasOwn(snapshot.features, feature) || snapshot.features[feature] !== "supported");
  if (unavailable) throw new AgentOperationError("capability-unavailable", `Agent 缺少必需能力：${unavailable}`);
  return snapshot;
}

export function isAgentActiveWriterError(error: unknown): boolean {
  return error instanceof AgentOperationError && error.kind === "active-writer";
}

export function isAgentConversationMissingError(error: unknown): boolean {
  return error instanceof AgentOperationError && error.kind === "conversation-missing";
}

export function isAgentAcknowledgementUncertain(error: unknown): boolean {
  return error instanceof AgentOperationError && error.kind === "ack-uncertain";
}

export interface AgentAdapter {
  readonly kind: string;
  capabilities(): AgentCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  subscribe(handlers: { event(event: AgentEvent): void; request(request: AgentRequest): void; exit(): void }): () => void;
  createConversation(options: AgentConversationOptions): Promise<string>;
  resumeConversation(id: string, options: AgentConversationOptions): Promise<string>;
  readConversationStatus(id: string): Promise<AgentConversationStatus>;
  releaseConversation(id: string): Promise<AgentReleaseResult>;
  archiveConversation(id: string): Promise<void>;
  setBridgeConversationArchived?(id: string, cwd: string, turnId: string, archived: boolean, signal: AbortSignal): Promise<boolean>;
  beginTurn(options: AgentTurnOptions): Promise<AgentTurnHandle>;
  /** Same conversation and active turn only. Never replay an unconfirmed steer. */
  steerTurn?(conversationId: string, turnId: string, messageId: string, text: string): Promise<"applied" | "unavailable" | "uncertain">;
  interruptTurn(conversationId: string, turnId: string): Promise<void>;
  inspectTurn(conversationId: string, turnId: string, view?: AgentItemsView | "status" | "answer"): Promise<AgentTurn | null>;
  inspectPersistedTurn(conversationId: string, turnId: string, view?: AgentItemsView): Promise<AgentTurn | null>;
  reloadToolProvider(conversationId: string, provider: string, pluginId: string | null): Promise<AgentReloadResult>;
  listSkills(cwd: string): Promise<AgentSkill[]>;
  listToolProviders?(conversationId: string): Promise<AgentToolProviderStatus[]>;
  listModels(): Promise<AgentModel[]>;
  respondToRequest(request: AgentRequest, response: AgentRequestResponse): Promise<void>;
  rejectRequest(request: AgentRequest, message?: string): Promise<void>;
}
