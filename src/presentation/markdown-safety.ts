const DANGEROUS_BLOCK = /<\s*(script|style|iframe|object)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/giu;
const DANGEROUS_TAG = /<\s*\/?\s*(?:script|style|iframe|object|embed)\b[^>]*>/giu;
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(((?:\\.|[^()\n]|\([^()\n]*\))*)\)/gu;
const MARKDOWN_LINK = /\[([^\]]+)\]\(((?:\\.|[^()\n]|\([^()\n]*\))*)\)/gu;
const SAFE_REMOTE_TARGET = /^(?:https?:|mailto:|tel:)/iu;

function destinationOnly(rawTarget: string): string {
  const target = rawTarget.trim();
  if (target.startsWith("<")) {
    const closing = target.indexOf(">");
    return closing >= 0 ? target.slice(1, closing).trim() : target.slice(1).trim();
  }

  let depth = 0;
  let escaped = false;
  for (let index = 0; index < target.length; index += 1) {
    const character = target[index] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "(") depth += 1;
    if (character === ")" && depth > 0) depth -= 1;
    if (/\s/u.test(character) && depth === 0) return target.slice(0, index).trim();
  }
  return target;
}

function isUnsafeResource(target: string): boolean {
  const destination = destinationOnly(target);
  return destination.length === 0
    || (!destination.startsWith("#") && !SAFE_REMOTE_TARGET.test(destination));
}

/**
 * Produces the chat-only copy of Agent Markdown. The original result artifact
 * is never rewritten. This transformation is deliberately independent from
 * carrier selection: safe tables and code fences remain untouched.
 */
export function sanitizeMarkdownForChat(markdown: string): string {
  let sanitized = markdown.replace(/\r\n?/gu, "\n");
  sanitized = sanitized.replace(DANGEROUS_BLOCK, "[已移除不安全的嵌入内容]");
  sanitized = sanitized.replace(DANGEROUS_TAG, "[已移除不安全的嵌入内容]");
  sanitized = sanitized.replace(MARKDOWN_IMAGE, (full, label: string, target: string) => (
    isUnsafeResource(target) ? `图片“${label || "未命名"}”仅保留在成果文件中` : full
  ));
  sanitized = sanitized.replace(MARKDOWN_LINK, (full, label: string, target: string) => (
    isUnsafeResource(target) ? label : full
  ));
  sanitized = sanitized.replace(/^\s*(\[[^\]]+\]:\s*)(\S+)(.*)$/gmu, (full, prefix: string, target: string, tail: string) => (
    isUnsafeResource(target) ? `${prefix}[不安全或本地资源已移除]${tail}` : full
  ));
  sanitized = sanitized.replace(/<img\b[^>]*>/giu, (full) => {
    const target = full.match(/\bsrc\s*=\s*["']([^"']*)["']/iu)?.[1];
    const label = full.match(/\balt\s*=\s*["']([^"']*)["']/iu)?.[1] ?? "图片";
    return target && !isUnsafeResource(target)
      ? `![${label}](${target})`
      : `${label}仅保留在成果文件中`;
  });
  sanitized = sanitized.replace(
    /<a\b[^>]*>([\s\S]*?)<\/a>/giu,
    (full, label: string) => {
      const target = full.match(/\bhref\s*=\s*["']([^"']*)["']/iu)?.[1];
      if (!target) return label;
      return isUnsafeResource(target) ? label : `[${label}](${target})`;
    },
  );
  sanitized = sanitized.replace(/<\/?a\b[^>]*>/giu, "");
  return sanitized;
}

export function inlineCode(value: string): string {
  return `\`${value.replace(/`/gu, "ˋ").replace(/[\r\n]+/gu, " ").trim()}\``;
}
