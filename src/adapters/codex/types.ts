import type { ServiceTier } from "../../agents/types.js";
import type { ServerNotification } from "../../generated/codex/ServerNotification.js";
import type { ServerRequest } from "../../generated/codex/ServerRequest.js";
import type { UserInput } from "../../generated/codex/v2/UserInput.js";
import type { SkillMetadata } from "../../generated/codex/v2/SkillMetadata.js";
import type { Model } from "../../generated/codex/v2/Model.js";
import type { Turn } from "../../generated/codex/v2/Turn.js";
import type { TurnItemsView } from "../../generated/codex/v2/TurnItemsView.js";
import type { McpServerStatus } from "../../generated/codex/v2/McpServerStatus.js";
import type {
  McpServerCapabilityRecord,
  PluginCapabilityRecord,
  ReasoningEffort,
  SkillCapabilityRecord,
} from "../../domain/types.js";

export type RpcId = string | number;

/** A response has no protocol ACK. Only failures before write are definite. */
export class CodexResponseFailure extends Error {
  constructor(message: string, readonly kind: "not-sent" | "uncertain", options?: ErrorOptions) {
    super(message, options);
  }
}

export class CodexRpcError extends Error {
  constructor(readonly rpcCode: number, message: string, readonly rpcData?: unknown) {
    super(`Codex RPC ${rpcCode}: ${message}`);
    this.name = "CodexRpcError";
  }
}

export function isCodexThreadActiveWriterError(error: unknown): boolean {
  return error instanceof CodexRpcError
    && error.rpcCode === -32600
    && /\balready has an active writer\b/iu.test(error.message);
}

export function isCodexThreadMissingError(error: unknown): boolean {
  return error instanceof CodexRpcError
    && !/\barchiv(?:e|ed|ing)\b/iu.test(error.message)
    && /(?:no rollout found|thread[^\n]*(?:not found|does not exist|missing)|rollout[^\n]*(?:not found|does not exist|missing))/iu.test(error.message);
}

export function isCodexThreadNotLoadedError(error: unknown, threadId: string): error is CodexRpcError {
  return error instanceof CodexRpcError && error.rpcCode === -32600
    && error.message === `Codex RPC -32600: thread not loaded: ${threadId}`;
}

export function isCodexThreadArchivedError(error: unknown): boolean {
  return error instanceof CodexRpcError && error.rpcCode === -32600
    && /\b(?:session|thread)(?: [\w-]+)? is archived\b/iu.test(error.message);
}

export type CodexThreadRuntimeStatus = "notLoaded" | "idle" | "systemError" | "active";
export type CodexThreadReleaseResult = "notLoaded" | "notSubscribed" | "unsubscribed";

export interface CodexThreadOptions {
  cwd: string;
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
  /** Bridge log correlation only; never sent to the Codex protocol. */
  diagnosticTaskId?: string;
}

export interface CodexTurnOptions extends CodexThreadOptions {
  threadId: string;
  inputs: UserInput[];
  writableRoots: string[];
  serviceTierForTurn?: ServiceTier;
}

export interface CodexTurnHandle {
  turnId: string;
}

export type McpReloadResult = "connected" | "authenticationRequired" | "timedOut";

export interface CodexAdapterEvents {
  notification: [ServerNotification];
  serverRequest: [ServerRequest];
  stderr: [string];
  exit: [number | null, NodeJS.Signals | null];
}

export interface CodexAdapter {
  readonly memberToolIsolation?: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  reloadMcpServer(threadId: string, server: string, pluginId: string | null): Promise<McpReloadResult>;
  startThread(options: CodexThreadOptions): Promise<string>;
  resumeThread(threadId: string, options: CodexThreadOptions): Promise<string>;
  readThreadStatus(threadId: string): Promise<CodexThreadRuntimeStatus>;
  readTurn(threadId: string, turnId: string, itemsView?: TurnItemsView | "answer"): Promise<Turn | null>;
  readPersistedTurn(threadId: string, turnId: string, itemsView?: TurnItemsView): Promise<Turn | null>;
  releaseThread(threadId: string): Promise<CodexThreadReleaseResult>;
  archiveThread(threadId: string): Promise<void>;
  setBridgeThreadArchived?(id: string, cwd: string, turnId: string, archived: boolean, signal: AbortSignal): Promise<boolean>;
  startTurn(options: CodexTurnOptions): Promise<CodexTurnHandle>;
  steerTurn?(threadId: string, turnId: string, messageId: string, text: string): Promise<"applied" | "unavailable" | "uncertain">;
  interrupt(threadId: string, turnId: string): Promise<void>;
  listSkills(cwd: string): Promise<SkillMetadata[]>;
  listMcpServerStatuses?(threadId: string): Promise<McpServerStatus[]>;
  listModels(): Promise<Model[]>;
  respond(requestId: RpcId, result: unknown): Promise<void>;
  respondError(requestId: RpcId, code: number, message: string): Promise<void>;
  on<K extends keyof CodexAdapterEvents>(event: K, listener: (...args: CodexAdapterEvents[K]) => void): this;
  off<K extends keyof CodexAdapterEvents>(event: K, listener: (...args: CodexAdapterEvents[K]) => void): this;
}
