import { z } from "zod";

const revisionSchema = z.number().int().min(1);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u, "必须是 64 位小写 SHA-256");
const reviewedToolPins = z.array(digestSchema).max(500).optional();
const operationIdSchema = z.string().uuid().optional();
const taskIdSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9._-]+$/u).nullable().default(null);
const diagnosticWindowSchema = z.union([z.literal(10), z.literal(60), z.literal(1_440)]).default(60);

const snapshotRequestSchema = z.object({ command: z.literal("snapshot"), operationId: operationIdSchema }).strict();
const inventoryRequestSchema = z.object({
  command: z.literal("inventory"),
  operationId: operationIdSchema,
  expectedRevision: revisionSchema,
  expectedDigest: digestSchema,
  draft: z.unknown(),
}).strict();
const historyRequestSchema = z.object({ command: z.literal("history"), operationId: operationIdSchema }).strict();
const doctorRequestSchema = z.object({ command: z.literal("doctor"), operationId: operationIdSchema }).strict();
const fileEnvironmentRequestSchema = z.object({ command: z.literal("fileEnvironment"), operationId: operationIdSchema }).strict();
const serviceRequestSchema = z.object({
  command: z.literal("service"),
  operationId: operationIdSchema,
  action: z.enum([
    "status",
    "start",
    "stop",
    "restart",
    "enable-login-autostart",
    "disable-login-autostart",
  ]),
}).strict();
const previewRequestSchema = z.object({
  command: z.literal("preview"),
  reviewedToolPins,
  operationId: operationIdSchema,
  expectedRevision: revisionSchema,
  expectedDigest: digestSchema,
  draft: z.unknown(),
}).strict();
const applyRequestSchema = z.object({
  command: z.literal("apply"),
  reviewedToolPins,
  operationId: operationIdSchema,
  expectedRevision: revisionSchema,
  expectedDigest: digestSchema,
  confirmedChangeDigest: digestSchema,
  draft: z.unknown(),
}).strict();
const rollbackRequestSchema = z.object({
  command: z.literal("rollback"),
  operationId: operationIdSchema,
  targetRevision: revisionSchema,
  expectedRevision: revisionSchema,
  expectedDigest: digestSchema,
}).strict();
const diagnosticsStatusRequestSchema = z.object({
  command: z.literal("diagnosticsStatus"),
  operationId: operationIdSchema,
}).strict();
const diagnosticsAnalyzeRequestSchema = z.object({
  command: z.literal("diagnosticsAnalyze"),
  operationId: operationIdSchema,
  windowMinutes: diagnosticWindowSchema,
  taskId: taskIdSchema,
}).strict();
const diagnosticsExportRequestSchema = z.object({
  command: z.literal("diagnosticsExport"),
  operationId: operationIdSchema,
  windowMinutes: diagnosticWindowSchema,
  taskId: taskIdSchema,
  includeScreenshot: z.boolean().default(false),
}).strict();
const diagnosticsEnhancedRequestSchema = z.object({
  command: z.literal("diagnosticsEnhanced"),
  operationId: operationIdSchema,
  minutes: z.union([z.literal(10), z.literal(30)]).nullable(),
}).strict();
const inputBatchDiagnosticsRequestSchema = z.object({
  command: z.literal("inputBatchDiagnostics"),
  operationId: operationIdSchema,
  limit: z.number().int().min(1).max(100).default(50),
}).strict();

const runtimeCAS = { operationId: z.string().uuid(), expectedRevision: revisionSchema, expectedDigest: digestSchema };
const cliCheckRequestSchema = z.strictObject({ command: z.literal("runtimeCheckCli"), ...runtimeCAS });
const cliUpdateRequestSchema = z.strictObject({ command: z.enum(["runtimeUpdateCli", "runtimeRestoreCli"]), ...runtimeCAS, confirmedPreviewDigest: digestSchema });
const runtimeOperationStatusRequestSchema = z.object({ command: z.literal("runtimeOperationStatus"), operationId: operationIdSchema,
  targetOperationId: z.uuid() }).strict();

export const controlRequestSchema = z.discriminatedUnion("command", [
  cliCheckRequestSchema, cliUpdateRequestSchema,
  runtimeOperationStatusRequestSchema,
  snapshotRequestSchema,
  inventoryRequestSchema,
  historyRequestSchema,
  doctorRequestSchema,
  fileEnvironmentRequestSchema,
  serviceRequestSchema,
  previewRequestSchema,
  applyRequestSchema,
  rollbackRequestSchema,
  diagnosticsStatusRequestSchema,
  diagnosticsAnalyzeRequestSchema,
  diagnosticsExportRequestSchema,
  diagnosticsEnhancedRequestSchema,
  inputBatchDiagnosticsRequestSchema,
]);

export type ControlRequest = z.infer<typeof controlRequestSchema>;

export interface ControlSuccess<T = unknown> {
  ok: true;
  data: T;
}

export interface ControlFailure {
  ok: false;
  error: {
    code: "INVALID_REQUEST" | "OPERATION_FAILED";
    message: string;
  };
}

export type ControlResponse<T = unknown> = ControlSuccess<T> | ControlFailure;

export function parseControlRequest(value: unknown): ControlRequest {
  return controlRequestSchema.parse(value);
}
