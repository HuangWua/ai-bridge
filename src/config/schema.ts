import { z } from "zod";

const reasoningEffortSchema = z.string()
  .min(1)
  .max(32)
  .regex(/^[a-z][a-z0-9_-]*$/, "Reasoning effort must be a lowercase Codex effort name");

const serviceTierSchema = z.enum(["default", "priority"]).nullable().optional();

const hostnameSchema = z.string()
  .min(1)
  .max(253)
  .transform((value) => value.toLowerCase().replace(/^\.+|\.+$/gu, ""))
  .pipe(z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u, "Must be a DNS hostname suffix"));

export const WECOM_STREAM_HARD_LIMIT_BYTES = 20_480;
// Raw images are base64-encoded together in a single turn/start request.
export const MAX_INLINE_IMAGE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_STREAM_WINDOW_MS = 300_000;
export const fileAckTimeoutSchema = z.number().int().min(5_000).max(120_000).multipleOf(1_000).default(30_000);

export const validSharingPart = (value: string) => !Object.hasOwn(Object.prototype, value) && value !== "prototype";
const selections = (pattern: RegExp) => z.record(z.string().max(320).regex(pattern)
  .refine(key => key.split("/").every(validSharingPart)), z.string().regex(/^[a-f0-9]{64}$/u))
  .refine(rows => Object.keys(rows).length <= 500).default({});

// Pins cover the reviewed source, definition and access constraints.
// An empty map shares nothing, including siblings in the same plugin.
export const sharingSchema = z.object({
  readOnlyRoots: z.array(z.string().regex(/^\/[^*?{}[\]\\\p{Cc}]+$/u, "共享目录必须是绝对路径，不能包含通配符"))
    .transform(roots => [...new Set(roots)].sort()).default([]),
  skillRoot: z.string().trim().min(1).nullable().default(null),
  skills: selections(/^[a-zA-Z0-9_@.:-]+\/[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.: ()（）-]*$/u),
  tools: selections(/^[a-zA-Z0-9_@.:-]+\/[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/u),
  readAttachments: z.boolean().default(true),
  createFiles: z.boolean().default(true),
  publicSearch: z.boolean().default(false),
}).strict();
export type Sharing = z.infer<typeof sharingSchema>;

export const inputBatchDefaults = {
  enabled: true,
  quietWindowMs: 2_000,
  hardWindowMs: 20_000,
  mediaWaitMs: 30_000,
  maxItems: 20,
} as const;

function createInputBatchDefaults() {
  return { ...inputBatchDefaults };
}

export const inputBatchConfigSchema = z.object({
  enabled: z.boolean().default(inputBatchDefaults.enabled),
  quietWindowMs: z.number().int().min(1_000).max(10_000).default(inputBatchDefaults.quietWindowMs),
  hardWindowMs: z.number().int().min(5_000).max(60_000).default(inputBatchDefaults.hardWindowMs),
  mediaWaitMs: z.number().int().min(1_000).max(120_000).default(inputBatchDefaults.mediaWaitMs),
  maxItems: z.number().int().min(2).max(50).default(inputBatchDefaults.maxItems),
}).strict().default(createInputBatchDefaults).superRefine((config, context) => {
  if (config.quietWindowMs >= config.hardWindowMs) {
    context.addIssue({
      code: "custom",
      path: ["quietWindowMs"],
      message: "quietWindowMs must be less than hardWindowMs",
    });
  }
});

export const bridgeConfigSchema = z.object({
  schemaVersion: z.literal(10),
  revision: z.number().int().min(1),
  updatedAt: z.string().datetime({ offset: true }).nullable().default(null),
  installationId: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/),
  stateDir: z.string().min(1),
  wecom: z.object({
    enabled: z.boolean().default(true),
    credentialsFile: z.string().min(1).nullable().default(null),
    botIdEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("WECOM_BOT_ID"),
    botSecretEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("WECOM_BOT_SECRET"),
    allowGroupChats: z.literal(false).default(false),
    singleInstance: z.literal(true).default(true),
    proactiveSend: z.boolean().default(false),
    fileAckTimeoutMs: fileAckTimeoutSchema,
    inlineMaxBytes: z.number().int().min(4_096).max(WECOM_STREAM_HARD_LIMIT_BYTES).default(WECOM_STREAM_HARD_LIMIT_BYTES),
    streamMaxLifetimeMs: z.number().int().min(60_000).max(570_000).multipleOf(1_000).default(DEFAULT_STREAM_WINDOW_MS),
    trustedAttachmentHostSuffixes: z.array(hostnameSchema).max(20).default([
      "wework.qpic.cn",
      "wwcdn.weixin.qq.com",
      "imunion.weixin.qq.com",
      "qyapi.weixin.qq.com",
      "work.weixin.qq.com",
    ]),
  }).strict(),
  codex: z.object({
    requestTimeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
    turnTimeoutMs: z.number().int().min(10_000).max(86_400_000).default(1_800_000),
    environmentPassthrough: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(100).default([]),
  }).strict(),
  inputBatch: inputBatchConfigSchema,
  members: z.object({
    enabled: z.boolean().default(false),
    sharing: sharingSchema.prefault({}),
    model: z.string().trim().min(1).max(160).nullable().default(null),
    reasoningEffort: reasoningEffortSchema.nullable().default(null),
    serviceTier: serviceTierSchema,
  }).strict().prefault({}),
  limits: z.object({
    // Apply the default at use time so loading an existing V10 file preserves its digest.
    maxConcurrentUsers: z.number().int().min(1).max(8).optional(),
    maxQueuedTasks: z.number().int().min(1).max(100).default(5),
    maxPromptChars: z.number().int().min(1_000).max(100_000).default(20_000),
    maxAttachmentsPerTask: z.number().int().min(1).max(20).default(5),
    maxAttachmentBytes: z.number().int().min(1_024).max(100 * 1024 * 1024).default(20 * 1024 * 1024),
    maxTotalAttachmentBytes: z.number().int().min(1_024).max(500 * 1024 * 1024).default(50 * 1024 * 1024),
    downloadTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
    followUpTtlMs: z.number().int().min(60_000).max(7 * 86_400_000).default(86_400_000),
    extractedTextChars: z.number().int().min(1_000).max(1_000_000).default(120_000),
    maxImagePixels: z.number().int().min(1_000_000).max(100_000_000).default(25_000_000),
    maxArchiveExpandedBytes: z.number().int().min(1_024 * 1_024).max(1024 * 1024 * 1024).default(200 * 1024 * 1024),
    maxArchiveEntries: z.number().int().min(1).max(100_000).default(10_000),
  }).strict(),
  retention: z.object({
    attachmentDays: z.number().int().min(1).max(365).default(7),
    artifactDays: z.number().int().min(1).max(365).default(14),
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
}).strict().superRefine((config, context) => {
  const reservedEnvironmentNames = new Set(["HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "SHELL", "CODEX_HOME"]);
  for (const [key, name] of [["botIdEnv", config.wecom.botIdEnv], ["botSecretEnv", config.wecom.botSecretEnv]] as const) {
    if (reservedEnvironmentNames.has(name)) {
      context.addIssue({ code: "custom", path: ["wecom", key], message: `${name} is reserved and cannot hold WeCom credentials` });
    }
  }
  if (config.wecom.botIdEnv === config.wecom.botSecretEnv) {
    context.addIssue({ code: "custom", path: ["wecom", "botSecretEnv"], message: "Bot ID and Bot Secret must use different environment variables" });
  }
  for (const [index, name] of config.codex.environmentPassthrough.entries()) {
    if (name === config.wecom.botIdEnv || name === config.wecom.botSecretEnv) {
      context.addIssue({
        code: "custom",
        path: ["codex", "environmentPassthrough", index],
        message: "WeCom credential variables cannot be forwarded to Codex",
      });
    }
  }
  if (config.members?.reasoningEffort && !config.members.model) {
    context.addIssue({ code: "custom", path: ["members", "model"], message: "设置助手推理强度时须指定模型" });
  }
  if (config.members?.serviceTier === "priority" && !config.members.model) {
    context.addIssue({ code: "custom", path: ["members", "serviceTier"], message: "选择助手快速档时须指定模型" });
  }
  if (config.logging.maxTotalMiB < config.logging.maxFileMiB * 2) {
    context.addIssue({
      code: "custom",
      path: ["logging", "maxTotalMiB"],
      message: "maxTotalMiB must be at least twice maxFileMiB so an active log can rotate safely",
    });
  }
});

export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;
export type InputBatchConfig = z.infer<typeof inputBatchConfigSchema>;

export function concurrentUserLimit(config: BridgeConfig): number {
  return config.limits.maxConcurrentUsers ?? 3;
}
