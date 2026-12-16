import { z } from "zod";
import { WORKBUDDY_GATEWAY_FEATURES } from "./gateway.js";

/** Offline evidence index only. Passing this check never enables a provider. */
const profileSchema = z.enum(["local-assistant", "cloud-acp"]);
const dateSchema = z.iso.date();
const evidenceIdSchema = z.string().regex(/^[A-Z][A-Z0-9-]{1,31}$/);
const referenceSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/);
const sourceIdsSchema = z.array(evidenceIdSchema).min(1);
const questionIdsSchema = z.array(z.string().regex(/^[LC][0-9]{2}$/)).min(1);

const unknownEvidenceSchema = z.object({
  state: z.literal("unknown"),
  sourceIds: sourceIdsSchema,
  questionIds: questionIdsSchema,
}).strict();

const unsupportedEvidenceSchema = z.object({
  state: z.literal("unsupported"),
  sourceIds: sourceIdsSchema,
  questionIds: questionIdsSchema,
  vendorContractRef: referenceSchema,
  negativeProbeRef: referenceSchema,
}).strict();

const supportedEvidenceSchema = z.object({
  state: z.literal("supported"),
  sourceIds: sourceIdsSchema,
  questionIds: questionIdsSchema,
  vendorContractRef: referenceSchema,
  positiveProbeRef: referenceSchema,
  negativeProbeRef: referenceSchema,
}).strict();

const capabilityEvidenceSchema = z.discriminatedUnion("state", [
  unknownEvidenceSchema, unsupportedEvidenceSchema, supportedEvidenceSchema,
]);

const sourceSchema = z.object({
  id: evidenceIdSchema,
  url: z.string().url(),
  observedAt: dateSchema,
  revision: referenceSchema.nullable(),
  appliesTo: z.enum(["both", "local-assistant", "cloud-acp"]),
}).strict();

const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  observedAt: dateSchema,
  sources: z.array(sourceSchema).min(1),
  profiles: z.array(z.object({
    profile: profileSchema,
    providerVersion: referenceSchema.nullable(),
    features: z.record(z.string(), capabilityEvidenceSchema),
  }).strict()).length(2),
}).strict();

export type WorkBuddyEvidenceSnapshot = z.infer<typeof snapshotSchema>;

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

export function parseWorkBuddyEvidenceSnapshot(value: unknown): WorkBuddyEvidenceSnapshot {
  const result = snapshotSchema.safeParse(value);
  if (!result.success) throw new Error("WorkBuddy evidence snapshot has an invalid shape");
  const snapshot = result.data;
  const sourceIds = snapshot.sources.map((source) => source.id);
  if (!unique(sourceIds)) throw new Error("WorkBuddy evidence sources are duplicated");
  const sources = new Map(snapshot.sources.map((source) => [source.id, source]));
  for (const source of snapshot.sources) {
    const url = new URL(source.url);
    if (url.protocol !== "https:" || url.hostname !== "open.workbuddy.cn" || url.search || url.hash
      || !/^\/(?:en\/)?docs\//.test(url.pathname)) {
      throw new Error("WorkBuddy evidence source is not a public official document");
    }
    if (source.observedAt > snapshot.observedAt) {
      throw new Error("WorkBuddy evidence source is newer than its snapshot");
    }
  }
  if (!unique(snapshot.profiles.map((profile) => profile.profile))) {
    throw new Error("WorkBuddy evidence profiles are duplicated");
  }
  const expected = new Set<string>(WORKBUDDY_GATEWAY_FEATURES);
  for (const profile of snapshot.profiles) {
    const names = Object.keys(profile.features);
    if (names.length !== expected.size || names.some((name) => !expected.has(name))) {
      throw new Error("WorkBuddy evidence does not cover the exact Gateway feature set");
    }
    for (const evidence of Object.values(profile.features)) {
      if (!unique(evidence.sourceIds) || !unique(evidence.questionIds)) {
        throw new Error("WorkBuddy evidence references are duplicated");
      }
      for (const id of evidence.sourceIds) {
        const source = sources.get(id);
        if (!source || (source.appliesTo !== "both" && source.appliesTo !== profile.profile)) {
          throw new Error("WorkBuddy evidence source does not match its profile");
        }
      }
      if (evidence.state !== "unknown" && profile.providerVersion === null) {
        throw new Error("WorkBuddy evidence cannot be upgraded without a provider version");
      }
    }
  }
  return snapshot;
}
