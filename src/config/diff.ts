import { concurrentUserLimit, type BridgeConfig } from "./schema.js";
import { canonicalJson } from "./canonical.js";

export type ConfigChangeRisk = "low" | "medium" | "high";

export interface ConfigChange {
  path: string;
  before: unknown;
  after: unknown;
  risk: ConfigChangeRisk;
}

function displayValue(path: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (/^\/members\/sharing\/(skills|tools)\//u.test(path) && typeof value === "string") return value.slice(0, 12);
  if (path === "/wecom/credentialsFile") return value ? "已配置" : "未配置";
  return value;
}

function riskFor(path: string, before: unknown, after: unknown): ConfigChangeRisk {
  if (path.startsWith("/members/sharing/")) return after ? "high" : "medium";
  if ((path === "/retention/attachmentDays" || path === "/retention/artifactDays")
    && typeof before === "number" && typeof after === "number" && after < before) return "high";
  if ((path === "/members/enabled" || path === "/wecom/proactiveSend") && before !== true && after === true) return "high";
  if (/\/enabled$/u.test(path) || path.startsWith("/codex/")) return "medium";
  return "low";
}

function visit(path: string, before: unknown, after: unknown, changes: ConfigChange[]): void {
  if (canonicalJson(before) === canonicalJson(after)) return;
  const beforeRecord = before !== null && typeof before === "object" && !Array.isArray(before)
    ? before as Record<string, unknown>
    : null;
  const afterRecord = after !== null && typeof after === "object" && !Array.isArray(after)
    ? after as Record<string, unknown>
    : null;
  if (beforeRecord || afterRecord) {
    const keys = [...new Set([...Object.keys(beforeRecord ?? {}), ...Object.keys(afterRecord ?? {})])].sort();
    for (const key of keys) {
      visit(
        `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        beforeRecord?.[key],
        afterRecord?.[key],
        changes,
      );
    }
    return;
  }
  const beforeArray = Array.isArray(before) ? before : null;
  const afterArray = Array.isArray(after) ? after : null;
  if (beforeArray || afterArray) {
    const length = Math.max(beforeArray?.length ?? 0, afterArray?.length ?? 0);
    for (let index = 0; index < length; index += 1) {
      visit(`${path}/${index}`, beforeArray?.[index], afterArray?.[index], changes);
    }
    return;
  }
  changes.push({
    path: path || "/",
    before: displayValue(path, before),
    after: displayValue(path, after),
    risk: riskFor(path, before, after),
  });
}

export function diffConfigs(before: BridgeConfig, after: BridgeConfig): ConfigChange[] {
  const changes: ConfigChange[] = [];
  const effective = (config: BridgeConfig) => ({
    ...config, limits: { ...config.limits, maxConcurrentUsers: concurrentUserLimit(config) },
  });
  visit("", effective(before), effective(after), changes);
  return changes.filter((change) => !["/revision", "/updatedAt"].includes(change.path));
}
