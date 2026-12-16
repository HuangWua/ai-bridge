import { z } from "zod";
import { WECOM_STREAM_HARD_LIMIT_BYTES } from "../config/schema.js";

// Historical SQLite task snapshots only. No access to live settings.
export const messageDesignDefaults = {
  mode: "classic",
  stream: {
    detailLevel: "activity",
    showToolActivity: true,
    showCompletedSteps: true,
    showTaskContext: true,
    maxActivityItems: 5,
    maxActivityItemChars: 72,
    updateIntervalMs: 2_000,
    heartbeatMs: 30_000,
    maxLifetimeMs: 570_000,
    contentBudgetBytes: 20_480,
  },
  result: {
    routingMode: "size-only-v1",
  },
  cards: {
    density: "comfortable",
    showPrompt: true,
    promptPlacement: "description",
    titleMaxChars: 26,
    descriptionMaxChars: 112,
    promptOverflow: "move-to-description",
    showProject: true,
    showExecution: true,
    showModel: true,
    showReasoningEffort: true,
    showDelivery: true,
    showSnapshotTime: true,
    maxFields: 3,
  },
  delivery: {
    taskSurface: "auto",
    combinedStreamCard: "verified-client-only",
    capabilityTtlDays: 30,
  },
} as const;

function createMessageDesignDefaults() {
  return {
    mode: messageDesignDefaults.mode,
    stream: { ...messageDesignDefaults.stream },
    result: { ...messageDesignDefaults.result },
    cards: { ...messageDesignDefaults.cards },
    delivery: { ...messageDesignDefaults.delivery },
  };
}

// Kept only to reconstruct historical V7 task policy during V6 -> V7 -> V8
// migration. These values are deliberately not part of the V8 public schema.
export const HISTORICAL_ADAPTIVE_RESULT_DEFAULTS = {
  routingMode: "adaptive-v1",
  inlineMaxBytes: 10_000,
  inlineMaxLines: 80,
  summaryMaxBytes: 1_500,
  allowInlineTables: true,
  maxInlineTableColumns: 4,
  maxInlineTableRows: 10,
  allowInlineCodeBlocks: true,
  maxInlineCodeBlockBytes: 6_000,
  maxInlineCodeBlockLines: 40,
  maxUnbrokenLineChars: 600,
} as const;

export const LEGACY_RESULT_POLICY_SNAPSHOT = {
  ...HISTORICAL_ADAPTIVE_RESULT_DEFAULTS,
  routingMode: "legacy",
} as const;

export const messageDesignSchema = z.object({
  mode: z.enum(["classic", "designer-v1"]).default(messageDesignDefaults.mode),
  stream: z.object({
    detailLevel: z.enum(["concise", "activity"]).default(messageDesignDefaults.stream.detailLevel),
    showToolActivity: z.boolean().default(messageDesignDefaults.stream.showToolActivity),
    showCompletedSteps: z.boolean().default(messageDesignDefaults.stream.showCompletedSteps),
    showTaskContext: z.boolean().default(messageDesignDefaults.stream.showTaskContext),
    maxActivityItems: z.number().int().min(1).max(8).default(messageDesignDefaults.stream.maxActivityItems),
    maxActivityItemChars: z.number().int().min(24).max(120).default(messageDesignDefaults.stream.maxActivityItemChars),
    updateIntervalMs: z.number().int().min(500).max(10_000).default(messageDesignDefaults.stream.updateIntervalMs),
    heartbeatMs: z.number().int().min(0).max(300_000)
      .refine((value) => value === 0 || value >= 5_000, "Heartbeat must be disabled or at least 5 seconds")
      .default(messageDesignDefaults.stream.heartbeatMs),
    maxLifetimeMs: z.number().int().min(60_000).max(570_000).default(messageDesignDefaults.stream.maxLifetimeMs),
    contentBudgetBytes: z.number().int().min(4_096).max(WECOM_STREAM_HARD_LIMIT_BYTES).default(messageDesignDefaults.stream.contentBudgetBytes),
  }).strict().default(() => ({ ...messageDesignDefaults.stream })),
  result: z.object({
    routingMode: z.enum(["legacy", "size-only-v1"]).default(messageDesignDefaults.result.routingMode),
  }).strict().default(() => ({ ...messageDesignDefaults.result })),
  cards: z.object({
    density: z.enum(["compact", "comfortable"]).default(messageDesignDefaults.cards.density),
    showPrompt: z.boolean().default(messageDesignDefaults.cards.showPrompt),
    promptPlacement: z.enum(["title", "description"]).default(messageDesignDefaults.cards.promptPlacement),
    titleMaxChars: z.number().int().min(12).max(26).default(messageDesignDefaults.cards.titleMaxChars),
    descriptionMaxChars: z.number().int().min(48).max(112).default(messageDesignDefaults.cards.descriptionMaxChars),
    promptOverflow: z.enum(["ellipsis", "move-to-description"]).default(messageDesignDefaults.cards.promptOverflow),
    showProject: z.boolean().default(messageDesignDefaults.cards.showProject),
    showExecution: z.boolean().default(messageDesignDefaults.cards.showExecution),
    showModel: z.boolean().default(messageDesignDefaults.cards.showModel),
    showReasoningEffort: z.boolean().default(messageDesignDefaults.cards.showReasoningEffort),
    showDelivery: z.boolean().default(messageDesignDefaults.cards.showDelivery),
    showSnapshotTime: z.boolean().default(messageDesignDefaults.cards.showSnapshotTime),
    maxFields: z.number().int().min(1).max(3).default(messageDesignDefaults.cards.maxFields),
  }).strict().default(() => ({ ...messageDesignDefaults.cards })),
  delivery: z.object({
    // These are deliberately constrained policies rather than arbitrary
    // transport switches. Runtime selection remains capability-gated.
    taskSurface: z.literal("auto").default(messageDesignDefaults.delivery.taskSurface),
    combinedStreamCard: z.literal("verified-client-only").default(messageDesignDefaults.delivery.combinedStreamCard),
    capabilityTtlDays: z.number().int().min(1).max(90).default(messageDesignDefaults.delivery.capabilityTtlDays),
  }).strict().default(() => ({ ...messageDesignDefaults.delivery })),
}).strict().default(createMessageDesignDefaults).superRefine((design, context) => {
  if (design.stream.heartbeatMs !== 0 && design.stream.heartbeatMs >= design.stream.maxLifetimeMs) {
    context.addIssue({
      code: "custom",
      path: ["stream", "heartbeatMs"],
      message: "heartbeatMs must be disabled or less than maxLifetimeMs",
    });
  }
  if (design.stream.updateIntervalMs >= design.stream.maxLifetimeMs) {
    context.addIssue({
      code: "custom",
      path: ["stream", "updateIntervalMs"],
      message: "updateIntervalMs must be less than maxLifetimeMs",
    });
  }
});
