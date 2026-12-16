export type TaskMode = "analyze" | "edit";

export type ReasoningEffort = string;

export type TaskStatus =
  | "RECEIVED"
  | "QUEUED"
  | "PREPARING"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "WAITING_INPUT"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCEL_REQUESTED"
  | "CANCELLED"
  | "NEEDS_RECONCILIATION";

export type DeliveryStatus = "NOT_STARTED" | "PENDING" | "DELIVERED" | "FAILED" | "UNCERTAIN";

export type MessageExperienceMode = "classic" | "designer-v1";
export type TaskMessageRoute = "classic" | "combined-stream-card" | "stream-plus-card" | "stream-only";

export interface HistoricalTaskResultPolicySnapshot {
  routingMode: "legacy" | "adaptive-v1";
  inlineMaxBytes: number;
  inlineMaxLines: number;
  summaryMaxBytes: number;
  allowInlineTables: boolean;
  maxInlineTableColumns: number;
  maxInlineTableRows: number;
  allowInlineCodeBlocks: boolean;
  maxInlineCodeBlockBytes: number;
  maxInlineCodeBlockLines: number;
  maxUnbrokenLineChars: number;
}

export interface SizeOnlyTaskResultPolicySnapshot {
  routingMode: "size-only-v1";
}

export type TaskResultPolicySnapshot = HistoricalTaskResultPolicySnapshot | SizeOnlyTaskResultPolicySnapshot;

export function isHistoricalTaskResultPolicySnapshot(value: unknown): value is HistoricalTaskResultPolicySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const policy = value as Record<string, unknown>;
  return (policy.routingMode === "legacy" || policy.routingMode === "adaptive-v1")
    && typeof policy.inlineMaxBytes === "number"
    && typeof policy.inlineMaxLines === "number"
    && typeof policy.summaryMaxBytes === "number"
    && typeof policy.allowInlineTables === "boolean"
    && typeof policy.maxInlineTableColumns === "number"
    && typeof policy.maxInlineTableRows === "number"
    && typeof policy.allowInlineCodeBlocks === "boolean"
    && typeof policy.maxInlineCodeBlockBytes === "number"
    && typeof policy.maxInlineCodeBlockLines === "number"
    && typeof policy.maxUnbrokenLineChars === "number";
}

export interface TaskMessageProfile {
  statusSymbols?: boolean;
  stream: {
    detailLevel: "concise" | "activity";
    showToolActivity: boolean;
    showCompletedSteps: boolean;
    showTaskContext: boolean;
    maxActivityItems: number;
    maxActivityItemChars: number;
    updateIntervalMs: number;
    heartbeatMs: number;
    maxLifetimeMs: number;
    contentBudgetBytes: number;
  };
  result: TaskResultPolicySnapshot;
  cards: {
    density: "compact" | "comfortable";
    showPrompt: boolean;
    promptPlacement: "title" | "description";
    titleMaxChars: number;
    descriptionMaxChars: number;
    promptOverflow: "ellipsis" | "move-to-description";
    showProject: boolean;
    showExecution: boolean;
    showModel: boolean;
    showReasoningEffort: boolean;
    showDelivery: boolean;
    showSnapshotTime: boolean;
    maxFields: number;
  };
}

export interface TaskMessageSnapshot {
  mode: MessageExperienceMode;
  templateVersion: "classic-v3" | "designer-v1";
  route: TaskMessageRoute;
  profile: TaskMessageProfile | null;
}

export interface SkillCapabilityRecord {
  name: string;
  pluginId: string | null;
  enabled: boolean;
}

export interface McpServerCapabilityRecord {
  pluginId: string | null;
  enabled: boolean;
  approvalMode: "inherit" | "task";
  required: boolean;
  toolMode?: "inherit" | "allowlist";
  tools: Record<string, McpToolCapabilityRecord>;
}

export interface McpToolCapabilityRecord {
  enabled: boolean;
  approvalMode: "inherit" | "task";
}

export interface PluginCapabilityRecord {
  enabled: boolean;
  sourceType: "local" | null;
  version: string | null;
  sourcePathDigest: string | null;
  packageDigest: string | null;
  runtimeDigest: string | null;
}

export interface ProjectRecord {
  alias: string;
  displayName: string;
  root: string;
  enabled: boolean;
  allowWrite: boolean;
  requireWorktreeForWrite: boolean;
  networkAccess: boolean;
  skills: SkillCapabilityRecord[];
  mcpServers: Record<string, McpServerCapabilityRecord>;
  plugins: Record<string, PluginCapabilityRecord>;
}

export interface SessionRecord {
  id: string;
  sessionKey: string;
  installationId: string;
  botId: string;
  senderId: string;
  channelKey: string;
  projectAlias: string;
  sessionAlias: string;
  codexThreadId: string | null;
  /** V12 lifecycle pointer. The legacy codexThreadId stays dual-written during rollout. */
  activeThreadBindingId?: string | null;
  /** At most one session-scoped edit workspace may be active. */
  activeWorkspaceId?: string | null;
  /** Internal note injected once after a workspace lifecycle transition. */
  pendingWorkspaceNote?: string | null;
  selectedSkill: string | null;
  selectedSkillPluginId: string | null;
  selectedModel: string | null;
  selectedReasoningEffort: ReasoningEffort | null;
  /** V18 durable admission fence. */
  lifecycleState?: "ACTIVE" | "ARCHIVING" | "ARCHIVED";
  archiveRequestedAt?: string | null;
  archivedAt?: string | null;
  archiveOperationId?: string | null;
  archiveErrorKind?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  inputRevision?: number;
  executionMs?: number;
  /** Present only for tasks atomically dispatched from a sealed Input Batch. */
  inputBatchId?: string | null;
  sessionId: string;
  senderId: string;
  projectAlias: string;
  prompt: string;
  mode: TaskMode;
  status: TaskStatus;
  phase: string;
  codexThreadId: string | null;
  codexTurnId: string | null;
  threadBindingId?: string | null;
  workspaceId?: string | null;
  executionCwd?: string | null;
  runtimePolicyDigest?: string;
  extensionRuntimeDigest?: string;
  threadResolution?: ThreadResolution;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  configRevision: number;
  policyDigest: string;
  messageSnapshot?: TaskMessageSnapshot;
  worktreePath: string | null;
  worktreeBaseCommit: string | null;
  resultText: string | null;
  errorText: string | null;
  deliveryStatus: DeliveryStatus;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskSchedulingContext {
  activeTasks: number;
  queuedTasks: number;
  queuedAhead: number;
  queuePosition: number | null;
  blockingStatus: TaskStatus | null;
}

export type AttachmentKind = "image" | "text" | "pdf" | "docx" | "xlsx" | "csv" | "unsupported";

export type ThreadBindingState = "CURRENT" | "SUPERSEDED" | "BROKEN" | "ARCHIVED";
export type ThreadSubscriptionState = "RELEASED" | "LOADED" | "RELEASE_PENDING" | "UNKNOWN";
export type ThreadResolution = "NONE" | "CREATED" | "RESUMED" | "RECOVERED";

export interface SessionThreadBinding {
  id: string;
  sessionId: string;
  generation: number;
  codexThreadId: string;
  state: ThreadBindingState;
  subscriptionState: ThreadSubscriptionState;
  createdByTaskId: string | null;
  runtimeDigest: string;
  initialCwd: string;
  lastCwd: string;
  supersedeReason: string | null;
  createdAt: string;
  lastUsedAt: string;
  releasedAt: string | null;
  endedAt: string | null;
}

/** V19 projection. Legacy rows deliberately retain an unknown instance and capability source. */
export interface AgentConversationBinding {
  id: string;
  sessionId: string;
  generation: number;
  agentKind: string;
  agentInstanceId: string | null;
  instanceOrigin: "CONFIGURED" | "LEGACY_UNRECORDED";
  externalConversationId: string;
  capabilitySnapshotJson: string | null;
  state: ThreadBindingState;
  subscriptionState: ThreadSubscriptionState;
  createdByTaskId: string | null;
  runtimeDigest: string;
  initialCwd: string;
  lastCwd: string;
  supersedeReason: string | null;
  createdAt: string;
  lastUsedAt: string;
  releasedAt: string | null;
  endedAt: string | null;
}

export type SessionWorkspaceScope = "SESSION" | "LEGACY_TASK";
export type SessionWorkspaceState = "CREATING" | "ACTIVE" | "REVIEWABLE" | "NEEDS_REVIEW" | "CLEANING" | "CLEANED" | "MISSING";
export type WorkspaceDirtyState = "CLEAN" | "CHANGED" | "UNKNOWN";

export interface SessionWorkspace {
  id: string;
  sessionId: string;
  projectAlias: string;
  path: string;
  baseCommit: string;
  state: SessionWorkspaceState;
  scope: SessionWorkspaceScope;
  creatorTaskId: string | null;
  lastTaskId: string | null;
  lastPatchArtifactId: string | null;
  dirtyState: WorkspaceDirtyState;
  sourceDirtyAtCreate: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  cleanupReason: string | null;
}

export type TaskAttachmentSource =
  | "NEW"
  | "BATCH_RECEIPT"
  | "AUTO_SESSION_LIBRARY"
  | "EXPLICIT"
  | "CONTEXT_REOPEN"
  | "LEGACY";

export interface TaskAttachmentRef {
  taskId: string;
  attachmentId: string;
  source: TaskAttachmentSource;
  injected: boolean;
  referencedAt: string;
}

export interface AttachmentRecord {
  id: string;
  senderId: string;
  sessionId: string;
  taskId: string | null;
  originalName: string;
  safePath: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  kind: AttachmentKind;
  status: "AVAILABLE" | "PENDING" | "CLAIMED" | "REJECTED" | "EXPIRED" | "CLEARED";
  createdAt: string;
  expiresAt: string;
}

export interface ApprovalRecord {
  id: string;
  taskId: string;
  senderId: string;
  serverRequestId: string;
  requestType: "command" | "file-change" | "permissions" | "user-input" | "mcp-elicitation" | "task-capabilities";
  summary: string;
  summaryHash: string;
  tokenHash: string;
  status: "PENDING" | "APPROVED" | "DENIED" | "EXPIRED" | "ORPHANED";
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
}

export interface InboundEnvelope {
  installationId: string;
  botId: string;
  messageId: string;
  requestId: string;
  senderId: string;
  chatType: "single" | "group";
  channelKey: string;
  text: string | null;
  attachments: InboundAttachment[];
  responseUrl?: string;
  responseUrlExpiresAt?: string;
  unsupportedType?: string;
  /** Opaque channel capability; only the adapter can resolve its provider context. */
  replyCapability?: import("../channels/types.js").ReplyCapability;
  /** Legacy SDK normalization still returns this locally; the Engine projection never does. */
  rawReplyContext?: unknown;
}

export interface InboundCardAction {
  installationId: string;
  botId: string;
  eventId: string;
  requestId: string;
  senderId: string;
  chatType: "single" | "group";
  channelKey: string;
  cardInstanceId: string;
  actionKey: string;
  selectedItems?: Array<{ questionKey: string; optionIds: string[] }>;
  responseUrl?: string;
  responseUrlExpiresAt?: string;
  replyCapability?: import("../channels/types.js").ReplyCapability;
  rawReplyContext?: unknown;
}

export type CardInstanceKind = "task-control" | "approval" | "model-settings" | "effort-settings" | "attachment-management";
export type CardInstanceStatus = "ACTIVE" | "CONSUMED" | "EXPIRED" | "FAILED";
export type CardActionKind = "status" | "artifacts" | "cancel" | "approve" | "deny" | "set-model" | "set-effort"
  | "attachment-list" | "attachment-clear-preview" | "attachment-clear-confirm";
export type CardActionStatus = "PENDING" | "CLAIMED" | "SUCCEEDED" | "FAILED" | "SUPERSEDED" | "EXPIRED";

export interface CardInstanceRecord {
  id: string;
  botId: string;
  senderId: string;
  channelKey: string;
  sessionId: string | null;
  taskId: string | null;
  kind: CardInstanceKind;
  status: CardInstanceStatus;
  expectedSessionUpdatedAt: string | null;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
}

export interface CardActionRecord {
  id: string;
  cardInstanceId: string;
  actionKey: string;
  senderId: string;
  taskId: string | null;
  kind: CardActionKind;
  targetId: string | null;
  status: CardActionStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  lastError: string | null;
}

export interface InboundAttachment {
  type: "image" | "file";
  /** Only legacy test and SDK-local normalization carry a raw transport address. */
  url?: string;
  aesKey?: string;
  mediaRef?: import("../channels/types.js").ChannelMediaRef;
  originalName?: string;
  receivedAt?: string;
  urlExpiresAt?: string;
}

// Receipt metadata never contains the temporary URL, AES key, or raw error.
export interface AttachmentReceipt {
  id: string;
  senderId: string;
  sessionId: string;
  originalName: string;
  status: "RECEIVING" | "VALIDATING" | "READY" | "CLAIMED" | "REJECTED" | "EXPIRED" | "CLEARED";
  attachmentId: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AttachmentInputSnapshot {
  id: string;
  senderId: string;
  sessionId: string;
  inputBatchId: string | null;
  attachmentIds: string[];
  receiptIds: string[];
}

export interface TaskProgress {
  taskId: string;
  projectAlias: string;
  prompt?: string;
  status: TaskStatus;
  phase: string;
  mode?: TaskMode;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  detail?: string;
  completedSteps?: string[];
  activity?: string[];
}
