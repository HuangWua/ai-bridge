const SENSITIVE_KEYS = /(?:secret|token|authorization|cookie|aeskey|password|credential|prompt|resulttext|payload|requestbody|responsebody|toolarguments|attachmenturl)/i;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const INLINE_SECRET = /\b(secret|token|authorization|cookie|aeskey|password|credential)\s*[:=]\s*[^\s,;]+/gi;
const LONG_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/g;
const URL_CREDENTIALS = /(https?:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;
const HTTP_URL = /\bhttps?:\/\/[^\s<>"']+/gi;
const LOCAL_PATH = /(?:\/Users|\/private|\/var|\/tmp)\/[^\s,;)]+/g;
const SAFE_CORRELATION_ID = /\b(?:sha256:[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\b/gi;

export function redactText(value: string): string {
  const protectedValues: string[] = [];
  const protectedText = value.replace(SAFE_CORRELATION_ID, (match) => {
    const marker = `@@SAFE${protectedValues.length}@@`;
    protectedValues.push(match);
    return marker;
  });
  const redacted = protectedText
    .replace(BEARER, "Bearer [REDACTED]")
    .replace(INLINE_SECRET, "$1=[REDACTED]")
    .replace(URL_CREDENTIALS, "$1[REDACTED]@")
    .replace(HTTP_URL, (candidate) => {
      try {
        const parsed = new URL(candidate);
        return `${parsed.protocol}//${parsed.host}/[REDACTED]`;
      } catch {
        return "[URL REDACTED]";
      }
    })
    .replace(LOCAL_PATH, "<path>")
    .replace(LONG_TOKEN, "[REDACTED]");
  return redacted.replace(/@@SAFE(\d+)@@/gu, (_, index: string) => protectedValues[Number(index)] ?? "[REDACTED]");
}

export function redactObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactObject);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: safeError(value),
    };
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        SENSITIVE_KEYS.test(key) ? "[REDACTED]" : redactObject(item),
      ]),
    );
  }
  return typeof value === "string" ? redactText(value) : value;
}

export function safeError(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error)).slice(0, 4_000);
}
