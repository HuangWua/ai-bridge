import type { HistoricalConfig as BridgeConfig } from "../config.js";
import { LEGACY_RESULT_POLICY_SNAPSHOT } from "../../../src/storage/task-snapshot.js";
import type { MessageCapabilityRecord } from "./capabilities.js";
import type { TaskMessageProfile, TaskMessageSnapshot } from "../../../src/domain/types.js";
import { effectiveCapability } from "./capabilities.js";

export const COMBINED_STREAM_CARD_CAPABILITY = "combined-stream-card" as const;

export function isVerifiedCombinedCapability(
  capability: MessageCapabilityRecord | null | undefined,
  at = Date.now(),
): boolean {
  if (!capability || capability.capability !== COMBINED_STREAM_CARD_CAPABILITY || capability.status !== "VERIFIED") return false;
  const expiresAt = new Date(capability.expiresAt).getTime();
  return Number.isFinite(expiresAt) && expiresAt > at;
}

export function resolveTaskMessageSnapshot(
  config: BridgeConfig,
  capability?: MessageCapabilityRecord | null,
  at = Date.now(),
  declaredCapabilities?: ReadonlySet<string>,
): TaskMessageSnapshot {
  const result: TaskMessageProfile["result"] = config.messageDesign.result.routingMode === "legacy"
    ? { ...LEGACY_RESULT_POLICY_SNAPSHOT }
    : { routingMode: "size-only-v1" };
  const profile: TaskMessageProfile = {
    statusSymbols: config.wecom.statusSymbols,
    stream: { ...config.messageDesign.stream },
    result,
    cards: { ...config.messageDesign.cards },
  };
  if (config.messageDesign.mode === "classic") {
    return { mode: "classic", templateVersion: "classic-v3", route: "classic", profile };
  }

  if (!config.wecom.taskCards) {
    return { mode: "designer-v1", templateVersion: "designer-v1", route: "stream-only", profile };
  }
  if (capability && effectiveCapability({
    id: "C-COMBINED-CARD", provider: "wecom", sdkVersion: "1.0.7",
    declared: declaredCapabilities?.has("C-COMBINED-CARD") ?? true,
    implemented: true, configured: config.wecom.taskCards,
    verification: capability.status, source: capability.source,
    observedAt: capability.observedAt, expiresAt: capability.expiresAt,
  }, at).usable && isVerifiedCombinedCapability(capability, at)) {
    return { mode: "designer-v1", templateVersion: "designer-v1", route: "combined-stream-card", profile };
  }
  if (config.wecom.proactiveSend) {
    return { mode: "designer-v1", templateVersion: "designer-v1", route: "stream-plus-card", profile };
  }
  return { mode: "designer-v1", templateVersion: "designer-v1", route: "stream-only", profile };
}

export function messageRouteLabel(route: TaskMessageSnapshot["route"]): string {
  switch (route) {
    case "classic": return "经典稳定链路";
    case "combined-stream-card": return "流式正文 + 同消息卡片";
    case "stream-plus-card": return "流式正文 + 独立卡片";
    case "stream-only": return "仅流式正文";
  }
}
