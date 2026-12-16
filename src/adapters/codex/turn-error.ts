import type { AgentTurnFailureKind } from "../../agents/types.js";
import type { TurnError } from "../../generated/codex/v2/TurnError.js";

const authHint = { kind: "authentication", message: "Codex 身份验证失败。请在本机检查 Codex 登录状态，恢复后先核对原任务进度。" } as const;
const rateHint = { kind: "rate-limit", message: "Codex 请求受到限流。请稍后查看进度，避免重复提交。" } as const;

// The pinned protocol also accepts arbitrary future variants. Only inspect
// HTTP status fields on the documented model transport variants.
function modelHttpStatus(info: TurnError["codexErrorInfo"]): number | null {
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  const entries = Object.entries(info);
  if (entries.length !== 1) return null;
  const [kind, detail] = entries[0]!;
  if (!["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
    "responseTooManyFailedAttempts"].includes(kind)) return null;
  return detail && typeof detail === "object" && "httpStatusCode" in detail
    && typeof detail.httpStatusCode === "number" ? detail.httpStatusCode : null;
}

// Call only for Codex turn errors. MCP items, attachment failures and WeCom
// transport errors have their own origin and must retain their own handling.
export function codexTurnError(error: TurnError): { message: string; kind?: AgentTurnFailureKind } {
  if (typeof error.message !== "string") throw new Error("Invalid Codex turn error");
  const info = error.codexErrorInfo;
  switch (info) {
    case "unauthorized": return authHint;
    case "sessionBudgetExceeded": return { kind: "budget", message: "本次 Codex 会话已达到预算上限。请在本机核对会话预算。" };
    case "usageLimitExceeded":
    case "apiKeySpendLimitExceeded":
    case "projectSpendLimitExceeded":
    case "organizationSpendLimitExceeded":
      return { kind: "quota", message: "Codex 使用额度已达上限。请在本机核对可用额度和恢复时间。" };
    case "rateLimitExceeded": return rateHint;
    case "modelNotFound": return { kind: "model", message: "当前 Codex 模型不可用。请在本机核对模型选择和访问权限。" };
    case "serverOverloaded":
    case "policyCapacityUnavailable":
    case "flexUnavailable":
      return { kind: "capacity", message: "Codex 暂时无法提供所选服务。请稍后查看进度。" };
    case "other":
      // Workspace routing has a distinct platform message, with no free-form prefix or suffix.
      if (error.message === "workspace routing discovery unauthorized (401)") return authHint;
      // Older transports can lose the typed HTTP variant. Match only the
      // status line, never a 401 embedded in tool diagnostics or user text.
      if (/^(?:HTTP(?:\/\d(?:\.\d)?)? )?401 Unauthorized$/iu.test(error.message.trim())
        || /^unexpected status 401 Unauthorized(?:[,:] [^\r\n]*)?$/iu.test(error.message.trim())) return authHint;
      break;
  }
  const status = modelHttpStatus(info);
  if (status === 401) return authHint;
  if (status === 429) return rateHint;
  return { message: error.message };
}
