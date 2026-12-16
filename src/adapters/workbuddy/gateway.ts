import { z } from "zod";

/** Bridge-owned fixture contract. No WorkBuddy wire protocol is implied. */
export const WORKBUDDY_GATEWAY_CONTRACT = { major: 0, minor: 0 } as const;
export const WORKBUDDY_GATEWAY_FEATURES = [
  "conversation", "turn", "turnInspection", "interruption", "approvals", "userInput",
  "subscriptionRelease", "readOnlySandbox", "singleAgentEnforcement", "modelSelection", "skills",
  "writeSandbox", "networkPolicy", "mcp", "plugins", "images",
] as const;

const featureNames = new Set<string>(WORKBUDDY_GATEWAY_FEATURES);
const opaqueId = z.string().min(1).max(512);
const text = z.string().max(128_000);
const profileSchema = z.enum(["local-assistant", "cloud-acp"]);
const capabilityStateSchema = z.enum(["supported", "unsupported", "unknown"]);
const featuresSchema = z.record(z.string(), capabilityStateSchema).refine(
  (features) => Object.keys(features).every((feature) => featureNames.has(feature)),
);

const helloSchema = z.object({
  contract: z.object({ major: z.number().int().nonnegative(), minor: z.number().int().nonnegative() }).strict(),
  instanceId: opaqueId,
  profile: profileSchema,
  providerProtocol: opaqueId,
  providerVersion: opaqueId.nullable(),
  source: z.literal("test-fixture"),
  authentication: z.enum(["ready", "required", "unknown"]),
  reachability: z.enum(["ready", "unavailable", "unknown"]),
  features: featuresSchema,
}).strict();

const planStepSchema = z.object({ step: text, status: opaqueId }).strict();
const eventPayloadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turnStarted") }).strict(),
  z.object({ type: z.literal("planUpdated"), plan: z.array(planStepSchema).max(128), explanation: text.nullable() }).strict(),
  z.object({ type: z.literal("messageDelta"), itemId: opaqueId, delta: text }).strict(),
  z.object({ type: z.literal("agentMessage"), itemId: opaqueId, text, phase: z.enum(["commentary", "final_answer"]) }).strict(),
  z.object({ type: z.literal("turnCompleted"), status: z.enum(["completed", "interrupted", "failed"]), error: text.nullable(), providerConfirmed: z.literal(true) }).strict(),
  z.object({ type: z.literal("error"), message: text, willRetry: z.boolean() }).strict(),
  z.object({ type: z.literal("toolActivity"), kind: opaqueId }).strict(),
]);
const eventSchema = z.object({
  instanceId: opaqueId, profile: profileSchema, conversationId: opaqueId, turnId: opaqueId,
  eventId: opaqueId, cursor: opaqueId.nullable(), payload: eventPayloadSchema,
}).strict();

const questionSchema = z.object({
  id: opaqueId, question: text, isSecret: z.boolean(),
  options: z.array(z.object({ label: text }).strict()).max(32).nullable(),
}).strict();
const requestSchema = z.object({
  instanceId: opaqueId, profile: profileSchema, conversationId: opaqueId, turnId: opaqueId,
  requestId: opaqueId,
  kind: z.enum(["commandApproval", "fileChangeApproval", "userInput", "permissionExtension", "mcpElicitation", "dynamicTool", "credential", "unknown"]),
  command: text.nullable(), cwd: text.nullable(), reason: text.nullable(), grantRoot: text.nullable(),
  filePaths: z.array(text).max(128), networkExtension: z.boolean(), questions: z.array(questionSchema).max(16),
}).strict().refine((request) => {
  if (request.kind === "commandApproval") return Boolean(request.command);
  if (request.kind === "fileChangeApproval") return Boolean(request.grantRoot) || request.filePaths.length > 0;
  if (request.kind === "userInput") return request.questions.length > 0;
  return true;
});

const messageItemSchema = z.object({
  type: z.literal("agentMessage"), id: opaqueId, text, phase: z.enum(["commentary", "final_answer"]).nullable(),
}).strict();
const turnSchema = z.object({
  conversationId: opaqueId, id: opaqueId, status: z.enum(["completed", "interrupted", "failed", "inProgress"]),
  items: z.array(messageItemSchema).max(1024),
  error: z.object({ message: text }).strict().nullable(), providerConfirmed: z.boolean(),
}).strict().refine((turn) => (turn.status === "inProgress") !== turn.providerConfirmed);

const idResultSchema = z.object({ id: opaqueId }).strict();
const turnIdResultSchema = z.object({ turnId: opaqueId }).strict();
const conversationStatusSchema = z.enum(["notLoaded", "idle", "active", "systemError"]);
const releaseResultSchema = z.enum(["notLoaded", "notSubscribed", "unsubscribed"]);

export type GatewayProfile = z.infer<typeof profileSchema>;
export type GatewayHello = z.infer<typeof helloSchema>;
export type GatewayEvent = z.infer<typeof eventSchema>;
export type GatewayRequest = z.infer<typeof requestSchema>;
export type GatewayTurn = z.infer<typeof turnSchema>;
export type GatewayConversationStatus = z.infer<typeof conversationStatusSchema>;
export type GatewayReleaseResult = z.infer<typeof releaseResultSchema>;
export type GatewayResponse = { decision: "approve" | "deny" } | { decision: "answer"; answers: Record<string, { answers: string[] }> };

export interface GatewayConversationOptions { cwd: string; mode: "analyze"; }
export interface GatewayTurnOptions { conversationId: string; cwd: string; text: string; }

/** Only a definite pre-write failure may use not-sent. */
export class GatewayFailure extends Error {
  constructor(readonly kind:
    | "not-sent" | "ack-uncertain" | "conversation-missing-confirmed" | "active-writer"
    | "temporary-unavailable" | "authentication-required" | "protocol-invalid" | "capability-unavailable",
  ) { super(`Gateway ${kind}`); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new GatewayFailure("protocol-invalid");
  return result.data;
}

export const parseGatewayHello = (value: unknown): GatewayHello => parse(helloSchema, value);
export const parseGatewayEvent = (value: unknown): GatewayEvent => parse(eventSchema, value);
export const parseGatewayRequest = (value: unknown): GatewayRequest => parse(requestSchema, value);
export const parseGatewayTurn = (value: unknown): GatewayTurn => parse(turnSchema, value);
export const parseGatewayConversationId = (value: unknown): string => parse(idResultSchema, value).id;
export const parseGatewayTurnId = (value: unknown): string => parse(turnIdResultSchema, value).turnId;
export const parseGatewayConversationStatus = (value: unknown): GatewayConversationStatus => parse(conversationStatusSchema, value);
export const parseGatewayReleaseResult = (value: unknown): GatewayReleaseResult => parse(releaseResultSchema, value);

/** Internal semantic port. Implementations in T5-A are test fixtures only. */
export interface WorkBuddyGateway {
  readonly instanceId: string;
  readonly profile: GatewayProfile;
  probe(): Promise<unknown>;
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(handlers: { event(value: unknown): void; request(value: unknown): void; exit(): void }): () => void;
  createConversation(options: GatewayConversationOptions): Promise<unknown>;
  resumeConversation(id: string, options: GatewayConversationOptions): Promise<unknown>;
  readConversationStatus(id: string): Promise<unknown>;
  releaseConversation(id: string): Promise<unknown>;
  beginTurn(options: GatewayTurnOptions): Promise<unknown>;
  interruptTurn(conversationId: string, turnId: string): Promise<void>;
  inspectTurn(conversationId: string, turnId: string): Promise<unknown>;
  inspectPersistedTurn(conversationId: string, turnId: string): Promise<unknown>;
  respondToRequest(requestId: string, response: GatewayResponse): Promise<void>;
  rejectRequest(requestId: string): Promise<void>;
}
