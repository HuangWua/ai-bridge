export interface MessageCapabilityRecord {
  capability: "combined-stream-card";
  status: "VERIFIED" | "UNSUPPORTED";
  source: "native-visual-probe";
  observedAt: string;
  expiresAt: string;
  updatedAt: string;
}

export type EvidenceState = "VERIFIED" | "UNSUPPORTED" | "UNKNOWN";

export interface CapabilityEvidence {
  readonly id: string;
  readonly provider: string;
  readonly sdkVersion: string;
  readonly declared: boolean;
  readonly implemented: boolean;
  readonly configured: boolean;
  readonly verification: EvidenceState;
  readonly source: string;
  readonly observedAt: string;
  readonly expiresAt?: string;
}

export interface EffectiveCapability {
  readonly usable: boolean;
  readonly reasonCode: "available" | "not-declared" | "not-implemented" | "not-configured"
    | "unverified" | "expired";
}

/** A Task may snapshot only evidence available at creation; health is checked at send time. */
export function effectiveCapability(evidence: CapabilityEvidence, at = Date.now()): EffectiveCapability {
  if (!evidence.declared) return { usable: false, reasonCode: "not-declared" };
  if (!evidence.implemented) return { usable: false, reasonCode: "not-implemented" };
  if (!evidence.configured) return { usable: false, reasonCode: "not-configured" };
  if (evidence.verification !== "VERIFIED") return { usable: false, reasonCode: "unverified" };
  const observed = new Date(evidence.observedAt).getTime();
  if (!Number.isFinite(observed) || observed > at) return { usable: false, reasonCode: "unverified" };
  if (evidence.expiresAt !== undefined) {
    const expiry = new Date(evidence.expiresAt).getTime();
    if (!Number.isFinite(expiry) || expiry <= at) return { usable: false, reasonCode: "expired" };
  }
  return { usable: true, reasonCode: "available" };
}
