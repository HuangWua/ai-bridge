export function truncateUtf8(input: string, maxBytes: number, suffix = "\n\n[内容过长，已截断]"): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes > maxBytes) return prefixWithinBytes(suffix, maxBytes);
  const budget = Math.max(0, maxBytes - suffixBytes);
  return `${prefixWithinBytes(input, budget)}${suffix}`;
}

function prefixWithinBytes(input: string, budget: number): string {
  let low = 0;
  let high = input.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(input.slice(0, mid), "utf8") <= budget) low = mid;
    else high = mid - 1;
  }
  let prefix = input.slice(0, low);
  while (prefix.length > 0 && /[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  return prefix;
}

export function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
