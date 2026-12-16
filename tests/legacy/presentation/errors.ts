function containsChinese(value: string): boolean {
  return /[\u3400-\u9fff]/u.test(value);
}

function isTimeoutError(error: unknown, detail: string): boolean {
  if (error instanceof Error && error.name === "TimeoutError") return true;
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code.toUpperCase()
    : null;
  if (code && ["TIMEOUT", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code)) {
    return true;
  }
  return /\b(?:timeout|timed out)\b/iu.test(detail);
}

export function publicErrorMessage(error: unknown, context: "attachment" | "interaction" | "general" = "general"): string {
  const detail = error instanceof Error ? error.message : String(error);
  const normalized = detail.toLowerCase();
  const errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;

  if (context === "attachment") {
    if (errorCode === "EXPIRED") return "附件下载链接已过期（企微临时链接通常仅短时有效）。请重新发送原文件或图片。";
    if (errorCode === "DECRYPT") return "附件解密失败。请重新发送原文件；若仍失败，请改发截图或重新导出文件。";
    if (errorCode === "HTTP_TRANSIENT") return "企微附件服务暂时不可用，已完成有限重试。请重新发送原文件后再试。";
    if (errorCode === "HTTP_REJECTED") return "企微附件服务拒绝了下载请求。请重新发送原文件以生成新的临时链接。";
    if (errorCode === "SECURITY") return "附件下载地址未通过安全校验。请重新发送原文件；若仍失败，请联系维护者核对可信域名。";
    if (errorCode === "TIMEOUT") return "附件下载超时，已完成有限重试。请检查网络后重新发送，或换一个更小的文件。";
    if (errorCode === "TOO_LARGE") return "附件超过当前大小限制，请压缩或拆分后重新发送。";
    if (normalized.includes("private or reserved") || normalized.includes("download address")) {
      return "附件下载地址未通过安全校验。请重新发送原文件；若仍失败，请稍后再试。";
    }
    if (isTimeoutError(error, detail)) {
      return "附件下载超时。请检查网络后重新发送，或换一个更小的文件。";
    }
    if (normalized.includes("too large") || normalized.includes("size") || normalized.includes("bytes")) {
      return "附件超过当前大小限制，请压缩或拆分后重新发送。";
    }
    if (containsChinese(detail) && detail.length <= 160) return detail;
    return "附件暂时无法处理。请重新发送原文件；若仍失败，可先发送截图或文字说明。";
  }

  if (/failed to load configuration|invalid type[^\n]*mcp_servers/iu.test(detail)) {
    return "Codex 配置无效，请在本机检查 MCP 配置后重试。";
  }
  if (isTimeoutError(error, detail)) {
    return "操作等待超时，请稍后重试。";
  }
  if (containsChinese(detail) && detail.length <= 180 && !/[\\/][A-Za-z0-9_.-]+[\\/]/u.test(detail)) return detail;
  return context === "interaction"
    ? "这次操作未完成，请重新查询后再试；文字指令仍可使用。"
    : "操作未完成，请稍后重试。若持续出现，请记录发生时间和所用指令。";
}
