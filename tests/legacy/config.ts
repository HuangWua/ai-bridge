// Test-only project and approval fixtures. No migration or configuration
// path in the running service can select this format.
import { z } from "zod";
import { bridgeConfigSchema, inputBatchConfigSchema, type BridgeConfig as Current } from "../../src/config/schema.js";
import { messageDesignSchema } from "../../src/storage/task-snapshot.js";

const reasoningEffortSchema = z.string()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/, "Reasoning effort must be a lowercase Codex effort name");

// Omission preserves the existing config digest and follows the thread's tier.
const serviceTierSchema = z.enum(["default", "priority"]).nullable().optional();

const hostnameSchema = z.string()
  .min(1)
  .max(253)
  .transform((value) => value.toLowerCase().replace(/^\.+|\.+$/gu, ""))
  .pipe(z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u, "Must be a DNS hostname suffix"));

const skillIdentityPartSchema = z.string()
  .min(1)
  .max(200)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), "Must not contain control characters");

const sha256DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u, "Must be a sha256 digest");

export const skillPolicySchema = z.object({
  name: skillIdentityPartSchema,
  pluginId: z.literal(null).default(null),
  enabled: z.boolean().default(false),
}).strict();

export const mcpToolPolicySchema = z.object({
  enabled: z.boolean(),
  approvalMode: z.enum(["inherit", "task"]).default("inherit"),
}).strict();

export const mcpServerPolicySchema = z.object({
  pluginId: skillIdentityPartSchema.nullable().default(null),
  enabled: z.boolean().default(false),
  approvalMode: z.enum(["inherit", "task"]).default("inherit"),
  required: z.boolean().default(false),
  toolMode: z.enum(["inherit", "allowlist"]).default("inherit"),
  toolOverrides: z.record(skillIdentityPartSchema, mcpToolPolicySchema).default({}),
}).strict();

export const localPluginSchema = z.object({
  sourceType: z.literal("local"),
  version: z.string().min(1).max(200),
  sourcePathDigest: sha256DigestSchema,
  packageDigest: sha256DigestSchema,
  runtimeDigest: sha256DigestSchema,
}).strict();

export const pluginPolicySchema = z.object({
  enabled: z.boolean().default(false),
}).strict();

export const projectExtensionsSchema = z.object({
  skills: z.array(skillPolicySchema).max(500).default([]),
  mcpServers: z.record(skillIdentityPartSchema, mcpServerPolicySchema).default({}),
  plugins: z.record(skillIdentityPartSchema, pluginPolicySchema).default({}),
}).strict().default({ skills: [], mcpServers: {}, plugins: {} });

export const projectSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  root: z.string().min(1),
  enabled: z.boolean().default(true),
  allowWrite: z.boolean().default(false),
  requireWorktreeForWrite: z.literal(true).default(true),
  networkAccess: z.boolean().default(false),
  extensions: projectExtensionsSchema,
}).strict();

export const archivedConfigV8 = z.object({
  schemaVersion: z.literal(8),
  revision: z.number().int().min(1),
  updatedAt: z.string().datetime({ offset: true }).nullable().default(null),
  installationId: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/),
  stateDir: z.string().min(1),
  defaultProject: z.string().min(1),
  wecom: z.object({
    enabled: z.boolean().default(true),
    credentialsFile: z.string().min(1).nullable().default(null),
    botIdEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("WECOM_BOT_ID"),
    botSecretEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("WECOM_BOT_SECRET"),
    allowedUserIds: z.array(z.string().min(1)).max(1).default([]),
    allowGroupChats: z.literal(false).default(false),
    singleInstance: z.literal(true).default(true),
    proactiveSend: z.boolean().default(false),
    taskCards: z.boolean().default(true),
    messageTheme: z.literal("professional").default("professional"),
    statusSymbols: z.boolean().default(true),
    statusCards: z.boolean().default(true),
    controlCards: z.boolean().default(false),
    approvalCards: z.boolean().default(false),
    settingsCards: z.boolean().default(false),
    completionCards: z.boolean().default(false),
    cardActionTtlMs: z.number().int().min(30_000).max(86_400_000).default(900_000),
    trustedAttachmentHostSuffixes: z.array(hostnameSchema).max(20).default([
      "wework.qpic.cn",
      "wwcdn.weixin.qq.com",
      "imunion.weixin.qq.com",
      "qyapi.weixin.qq.com",
      "work.weixin.qq.com",
    ]),
  }).strict(),
  codex: z.object({
    binary: z.string().min(1),
    model: z.string().min(1).nullable().default(null),
    reasoningEffort: reasoningEffortSchema.nullable().default(null),
    serviceTier: serviceTierSchema,
    defaultMode: z.literal("analyze").default("analyze"),
    maxActiveTasks: z.literal(1).default(1),
    subagentsEnabled: z.literal(false).default(false),
    requestTimeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
    turnTimeoutMs: z.number().int().min(10_000).max(86_400_000).default(1_800_000),
    networkAccess: z.boolean().default(false),
    environmentPassthrough: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(100).default([]),
  }).strict(),
  localExtensions: z.object({
    plugins: z.record(skillIdentityPartSchema, localPluginSchema).default({}),
  }).strict().default({ plugins: {} }),
  projects: z.record(z.string().regex(/^[A-Za-z0-9._-]+$/), projectSchema),
  progress: z.object({
    mode: z.enum(["two-frame", "stage-summary"]).default("two-frame"),
    coalesceMs: z.number().int().min(250).max(30_000).default(1_000),
  }).strict(),
  messageDesign: messageDesignSchema,
  inputBatch: inputBatchConfigSchema,
  limits: z.object({
    maxQueuedTasks: z.number().int().min(1).max(100).default(5),
    maxPromptChars: z.number().int().min(1_000).max(100_000).default(20_000),
    maxAttachmentsPerTask: z.number().int().min(1).max(20).default(5),
    maxAttachmentBytes: z.number().int().min(1_024).max(100 * 1024 * 1024).default(20 * 1024 * 1024),
    maxTotalAttachmentBytes: z.number().int().min(1_024).max(500 * 1024 * 1024).default(50 * 1024 * 1024),
    downloadTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
    approvalTtlMs: z.number().int().min(30_000).max(3_600_000).default(300_000),
    extractedTextChars: z.number().int().min(1_000).max(1_000_000).default(120_000),
    maxImagePixels: z.number().int().min(1_000_000).max(100_000_000).default(25_000_000),
    maxArchiveExpandedBytes: z.number().int().min(1_024 * 1_024).max(1024 * 1024 * 1024).default(200 * 1024 * 1024),
    maxArchiveEntries: z.number().int().min(1).max(100_000).default(10_000),
    maxRetainedWorktrees: z.number().int().min(1).max(100).default(10),
  }).strict(),
  retention: z.object({
    attachmentDays: z.number().int().min(1).max(365).default(7),
    artifactDays: z.number().int().min(1).max(365).default(14),
    worktreeDays: z.number().int().min(1).max(365).default(7),
    redactedLogDays: z.number().int().min(1).max(365).default(14),
  }).strict(),
  logging: z.object({
    level: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    maxFileMiB: z.number().int().min(1).max(128).default(8),
    maxTotalMiB: z.number().int().min(16).max(2_048).default(200),
    diagnosticBundleDays: z.number().int().min(1).max(90).default(7),
    wecomCliCapture: z.boolean().default(true),
  }).strict().default({
    level: "info",
    maxFileMiB: 8,
    maxTotalMiB: 200,
    diagnosticBundleDays: 7,
    wecomCliCapture: true,
  }),
}).strict();


export type HistoricalConfig = Current & Omit<z.infer<typeof archivedConfigV8>, "schemaVersion">;
export type BridgeConfig = HistoricalConfig;
export function v8Config(projectRoot: string, stateDir: string, overrides: Record<string, unknown> = {}){
  return archivedConfigV8.parse({
    schemaVersion: 8,
    inputBatch: { enabled: false },
    revision: 1,
    updatedAt: null,
    installationId: "test-installation",
    stateDir,
    defaultProject: "test",
    wecom: {
      enabled: false,
      allowedUserIds: ["user-1"],
      allowGroupChats: false,
      singleInstance: true,
      proactiveSend: false,
    },
    codex: {
      binary: process.execPath,
      model: null,
      reasoningEffort: null,
      defaultMode: "analyze",
      maxActiveTasks: 1,
      subagentsEnabled: false,
      // Allow cold mock subprocess startup during parallel build and WASM tests.
      requestTimeoutMs: 10_000,
      turnTimeoutMs: 10_000,
      networkAccess: false,
      environmentPassthrough: [],
    },
    localExtensions: { plugins: {} },
    projects: {
      test: {
        displayName: "Test project",
        root: projectRoot,
        enabled: true,
        allowWrite: true,
        requireWorktreeForWrite: true,
        networkAccess: false,
        extensions: { skills: [], mcpServers: {}, plugins: {} },
      },
    },
    progress: {
      coalesceMs: 250,
    },
    limits: {
      maxQueuedTasks: 5,
      maxAttachmentsPerTask: 5,
      maxAttachmentBytes: 1_000_000,
      maxTotalAttachmentBytes: 2_000_000,
      downloadTimeoutMs: 2_000,
      approvalTtlMs: 30_000,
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


export function testConfig(projectRoot: string, stateDir: string, overrides: Record<string, unknown> = {}): HistoricalConfig {
  const archive = v8Config(projectRoot, stateDir, overrides);
  return { ...archive, schemaVersion: 10, members: bridgeConfigSchema.shape.members.parse({}),
    wecom: { ...archive.wecom, fileAckTimeoutMs: 30000, streamMaxLifetimeMs: 300000, inlineMaxBytes: 20480 },
    limits: { ...archive.limits, followUpTtlMs: 86400000 } };
}
