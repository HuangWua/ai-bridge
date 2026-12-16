import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import type { IncomingHttpHeaders } from "node:http";
import type { BridgeConfig } from "../config/schema.js";

export interface DownloadedAttachment {
  buffer: Buffer;
  filename?: string;
  contentType?: string;
}

export interface AttachmentDownloader {
  download(rawUrl: string, aesKey: string, options?: { urlExpiresAt?: string }): Promise<DownloadedAttachment>;
}

export interface AttachmentDownloadTarget {
  url: URL;
  address: string;
  family: 4 | 6;
  certificateHost: string;
}

export interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  buffer: Buffer;
}

export type AttachmentDownloadCode =
  | "SECURITY"
  | "EXPIRED"
  | "TIMEOUT"
  | "TOO_LARGE"
  | "HTTP_TRANSIENT"
  | "HTTP_REJECTED"
  | "DECRYPT";

export class AttachmentDownloadError extends Error {
  constructor(
    readonly code: AttachmentDownloadCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AttachmentDownloadError";
  }
}

// Keep IPv4 and IPv6 rules in separate BlockLists. Node represents IPv4
// addresses internally as IPv4-mapped IPv6 values; mixing an IPv6 ::/96 rule
// into the same list would therefore reject every public IPv4 address.
const deniedIpv4Addresses = new BlockList();
const deniedIpv6Addresses = new BlockList();
const syntheticProxyAddresses = new BlockList();
const weComAiBotCosHostname = /^ww-aibot-img-[0-9]{6,20}\.cos\.ap-[a-z0-9]+(?:-[a-z0-9]+)*\.myqcloud\.com$/u;
syntheticProxyAddresses.addSubnet("198.18.0.0", 15, "ipv4");
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) deniedIpv4Addresses.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 96], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2001:2::", 48], ["2001:10::", 28], ["2001:20::", 28],
  ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) deniedIpv6Addresses.addSubnet(address, prefix, "ipv6");

function bareHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isForbidden(address: string, family: number): boolean {
  return family === 4
    ? deniedIpv4Addresses.check(address, "ipv4")
    : deniedIpv6Addresses.check(address, "ipv6");
}

function isSyntheticProxyAddress(address: string, family: number): boolean {
  return family === 4 && syntheticProxyAddresses.check(address, "ipv4");
}

export function isTrustedAttachmentHostname(hostname: string, suffixes: readonly string[]): boolean {
  const normalized = bareHostname(hostname).toLowerCase().replace(/\.$/u, "");
  if (isIP(normalized)) return false;
  return weComAiBotCosHostname.test(normalized)
    || suffixes.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

export type AttachmentHostCategory = "ip-literal" | "wecom-aibot-cos" | "configured-wecom" | "untrusted" | "invalid-url";

export function attachmentHostCategory(rawUrl: string, suffixes: readonly string[]): AttachmentHostCategory {
  try {
    const hostname = bareHostname(new URL(rawUrl).hostname).toLowerCase().replace(/\.$/u, "");
    if (isIP(hostname)) return "ip-literal";
    if (weComAiBotCosHostname.test(hostname)) return "wecom-aibot-cos";
    if (suffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))) return "configured-wecom";
    return "untrusted";
  } catch {
    return "invalid-url";
  }
}

export function normalizeWeComAesKey(aesKey: string): string {
  const compact = aesKey.trim().replace(/\s+/gu, "");
  if (!compact) throw new Error("Attachment AES key is empty");
  if (/^[0-9a-f]{64}$/iu.test(compact)) return Buffer.from(compact, "hex").toString("base64");

  const standard = compact.replace(/-/gu, "+").replace(/_/gu, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(standard) || /=/.test(standard.slice(0, -2))) {
    throw new Error("Attachment AES key encoding is invalid");
  }
  const unpadded = standard.replace(/=+$/u, "");
  const remainder = unpadded.length % 4;
  if (remainder === 1) throw new Error("Attachment AES key encoding is invalid");
  const padded = unpadded + "=".repeat((4 - remainder) % 4);
  const decoded = Buffer.from(padded, "base64");
  if (decoded.byteLength !== 32) throw new Error("Attachment AES key must decode to 32 bytes");
  if (decoded.toString("base64").replace(/=+$/u, "") !== unpadded) {
    throw new Error("Attachment AES key encoding is invalid");
  }
  return decoded.toString("base64");
}

export type HostResolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultResolver: HostResolver = async (hostname) => lookup(hostname, { all: true, verbatim: true });

export async function resolveAttachmentDownloadTarget(
  rawUrl: string,
  trustedSuffixes: readonly string[],
  resolver: HostResolver = defaultResolver,
): Promise<AttachmentDownloadTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    throw new AttachmentDownloadError("SECURITY", "Attachment URL is invalid", { cause: error });
  }
  if (url.protocol !== "https:") throw new AttachmentDownloadError("SECURITY", "Attachment URL must use HTTPS");
  if (url.username || url.password) throw new AttachmentDownloadError("SECURITY", "Attachment URL must not contain credentials");
  if (url.port && url.port !== "443") throw new AttachmentDownloadError("SECURITY", "Attachment URL must use the standard HTTPS port");
  if (url.hash) throw new AttachmentDownloadError("SECURITY", "Attachment URL must not contain a fragment");
  const certificateHost = bareHostname(url.hostname);
  const literalVersion = isIP(certificateHost);
  if (literalVersion && isForbidden(certificateHost, literalVersion)) {
    throw new AttachmentDownloadError("SECURITY", "Attachment host resolves to a private or reserved address");
  }
  const trustedHostname = isTrustedAttachmentHostname(certificateHost, trustedSuffixes);
  if (!trustedHostname) throw new AttachmentDownloadError("SECURITY", "Attachment download address is not a trusted WeCom host");
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = literalVersion
      ? [{ address: certificateHost, family: literalVersion }]
      : await resolver(certificateHost);
  } catch (error) {
    throw new AttachmentDownloadError("HTTP_TRANSIENT", "Attachment host lookup failed", { cause: error });
  }
  if (addresses.length === 0) throw new AttachmentDownloadError("HTTP_TRANSIENT", "Attachment host did not resolve");
  for (const item of addresses) {
    if ((item.family !== 4 && item.family !== 6) || isIP(item.address) !== item.family) {
      throw new AttachmentDownloadError("SECURITY", "Attachment host resolved to an invalid address");
    }
    if (isForbidden(item.address, item.family) && !(trustedHostname && isSyntheticProxyAddress(item.address, item.family))) {
      throw new AttachmentDownloadError("SECURITY", "Attachment host resolves to a private or reserved address");
    }
  }
  const selected = addresses[0]!;
  if (selected.family !== 4 && selected.family !== 6) {
    throw new AttachmentDownloadError("SECURITY", "Attachment host resolved to an invalid address");
  }
  return { url, address: selected.address, family: selected.family, certificateHost };
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function requestPinned(target: AttachmentDownloadTarget, maxBytes: number, signal: AbortSignal): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = request({
      protocol: "https:",
      hostname: target.address,
      family: target.family,
      port: target.url.port ? Number(target.url.port) : 443,
      method: "GET",
      path: `${target.url.pathname}${target.url.search}`,
      servername: target.certificateHost,
      rejectUnauthorized: true,
      checkServerIdentity: (_host, certificate) => checkServerIdentity(target.certificateHost, certificate),
      signal,
      headers: {
        host: target.url.host,
        "user-agent": "wecom-codex-bridge/1.0",
        accept: "application/octet-stream,*/*;q=0.8",
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.resume();
        if (!settled) {
          settled = true;
          resolve({ status, headers: response.headers, buffer: Buffer.alloc(0) });
        }
        return;
      }
      const declared = Number(header(response.headers, "content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.destroy();
        finishReject(new AttachmentDownloadError("TOO_LARGE", `Attachment exceeds ${maxBytes} bytes`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          response.destroy();
          finishReject(new AttachmentDownloadError("TOO_LARGE", `Attachment exceeds ${maxBytes} bytes`));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.once("end", () => {
        if (settled) return;
        settled = true;
        resolve({ status, headers: response.headers, buffer: Buffer.concat(chunks, total) });
      });
      response.once("error", finishReject);
    });
    req.once("error", finishReject);
    req.end();
  });
}

function filenameFromDisposition(value: string | null): string | undefined {
  if (!value) return undefined;
  const utf8 = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const regular = value.match(/filename="?([^";]+)"?/i)?.[1];
  const candidate = utf8 ?? regular;
  if (!candidate) return undefined;
  try {
    return decodeURIComponent(candidate.trim());
  } catch {
    return candidate.trim();
  }
}

export class SecureWeComDownloader {
  constructor(
    private readonly config: BridgeConfig,
    private readonly dependencies: {
      resolver?: HostResolver;
      requestPinned?: typeof requestPinned;
      decrypt?: (encrypted: Buffer, aesKey: string) => Buffer;
      sleep?: (milliseconds: number) => Promise<void>;
      random?: () => number;
    } = {},
  ) {}

  async download(rawUrl: string, aesKey: string, options: { urlExpiresAt?: string } = {}): Promise<DownloadedAttachment> {
    if (!aesKey) throw new AttachmentDownloadError("DECRYPT", "Encrypted WeCom attachment is missing aeskey");
    let normalizedAesKey: string;
    try {
      normalizedAesKey = normalizeWeComAesKey(aesKey);
    } catch (error) {
      throw new AttachmentDownloadError("DECRYPT", "Encrypted WeCom attachment has an invalid aeskey", { cause: error });
    }
    const expiresAt = options.urlExpiresAt ? new Date(options.urlExpiresAt).getTime() : null;
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
      throw new AttachmentDownloadError("EXPIRED", "Attachment download URL has expired");
    }
    let lastError: AttachmentDownloadError | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (expiresAt !== null && expiresAt <= Date.now()) {
        throw new AttachmentDownloadError("EXPIRED", "Attachment download URL has expired");
      }
      try {
        return await this.downloadOnce(rawUrl, normalizedAesKey);
      } catch (error) {
        const failure = this.normalizeFailure(error);
        lastError = failure;
        if (!this.retryable(failure) || attempt === 2) throw failure;
        const random = this.dependencies.random?.() ?? Math.random();
        const delay = Math.round(100 * (2 ** attempt) * (0.8 + Math.max(0, Math.min(1, random)) * 0.4));
        await (this.dependencies.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(delay);
      }
    }
    throw lastError ?? new AttachmentDownloadError("HTTP_TRANSIENT", "Attachment download failed");
  }

  private async downloadOnce(rawUrl: string, aesKey: string): Promise<DownloadedAttachment> {
    let target = await resolveAttachmentDownloadTarget(
      rawUrl,
      this.config.wecom.trustedAttachmentHostSuffixes,
      this.dependencies.resolver ?? defaultResolver,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.limits.downloadTimeoutMs);
    try {
      for (let redirects = 0; redirects <= 3; redirects += 1) {
        // Connect directly to the already-vetted address while keeping the original
        // hostname for SNI, certificate verification, and the Host header. This
        // removes the DNS rebinding window between validation and download.
        const response = await (this.dependencies.requestPinned ?? requestPinned)(
          target,
          this.config.limits.maxAttachmentBytes + 64,
          controller.signal,
        );
        if (response.status >= 300 && response.status < 400) {
          const location = header(response.headers, "location");
          if (!location || redirects === 3) throw new AttachmentDownloadError("HTTP_REJECTED", "Attachment redirect limit exceeded");
          target = await resolveAttachmentDownloadTarget(
            new URL(location, target.url).toString(),
            this.config.wecom.trustedAttachmentHostSuffixes,
            this.dependencies.resolver ?? defaultResolver,
          );
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          const code = response.status === 408 || response.status === 429 || response.status >= 500
            ? "HTTP_TRANSIENT"
            : "HTTP_REJECTED";
          throw new AttachmentDownloadError(code, `Attachment download failed with HTTP ${response.status}`);
        }
        let decrypted: Buffer;
        try {
          if (!this.dependencies.decrypt) throw new Error("WeCom decryptor is unavailable");
          decrypted = this.dependencies.decrypt!(response.buffer, aesKey);
        } catch (error) {
          throw new AttachmentDownloadError("DECRYPT", "Attachment decryption failed", { cause: error });
        }
        if (decrypted.byteLength > this.config.limits.maxAttachmentBytes) {
          throw new AttachmentDownloadError("TOO_LARGE", `Decrypted attachment exceeds ${this.config.limits.maxAttachmentBytes} bytes`);
        }
        const filename = filenameFromDisposition(header(response.headers, "content-disposition"));
        const contentTypeHeader = header(response.headers, "content-type");
        return {
          buffer: decrypted,
          ...(filename ? { filename } : {}),
          ...(contentTypeHeader ? { contentType: contentTypeHeader.split(";")[0]!.trim() } : {}),
        };
      }
      throw new AttachmentDownloadError("HTTP_REJECTED", "Attachment redirect limit exceeded");
    } catch (error) {
      if (controller.signal.aborted) throw new AttachmentDownloadError("TIMEOUT", "Attachment download timed out", { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private normalizeFailure(error: unknown): AttachmentDownloadError {
    if (error instanceof AttachmentDownloadError) return error;
    return new AttachmentDownloadError("HTTP_TRANSIENT", "Attachment download failed", { cause: error });
  }

  private retryable(error: AttachmentDownloadError): boolean {
    return error.code === "TIMEOUT" || error.code === "HTTP_TRANSIENT";
  }
}
