import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

const hash = (value: string) => createHash("sha256").update(value).digest();

export function parseOutboundUrl(value: string): URL {
  if (value.length > 8192) throw new Error("Target URL exceeds 8192 characters.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Expected an absolute HTTP(S) URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Use an HTTP(S) URL without user info or a fragment.");
  }
  return url;
}

export function safeUrlLabel(value: string): string {
  const url = new URL(value);
  // Remove embedded credentials and query/fragment data before display or persistence.
  return url.origin + url.pathname;
}

function checkPath(pathname: string): void {
  // Refuse ambiguous encodings and separators that intermediaries can normalize differently.
  if (/%(?:25|2e|2f|3b|3f|23|5c|0[0-9a-f]|1[0-9a-f]|7f)|\/\/|;/i.test(pathname)) {
    throw new Error("Target path uses an ambiguous encoding or separator.");
  }
}

export function withinTarget(url: URL, base: URL): boolean {
  const prefix = base.pathname.replace(/\/+$/, "");
  return url.origin === base.origin && (url.pathname === prefix || url.pathname.startsWith(prefix + "/"));
}

export class TargetPolicy {
  private readonly allowed: URL[];

  constructor(configured: string | undefined, fallback?: string) {
    const entries = !configured?.trim() ? [fallback ?? ""] : configured.split(",");
    this.allowed = entries.map((entry) => entry.trim()).filter(Boolean).map((entry) => {
      const url = parseOutboundUrl(entry);
      if (configured?.trim() && url.search) throw new Error("Target rules cannot contain queries.");
      checkPath(url.pathname);
      return url;
    });
  }

  check(value: string): URL {
    const url = parseOutboundUrl(value);
    checkPath(url.pathname);
    if (!this.allowed.some((target) => withinTarget(url, target))) {
      throw new Error("URL is outside the configured allowed targets.");
    }
    return url;
  }
}

export function resolveApiTarget(base: string, operation: string, params?: Record<string, string>): URL {
  const url = parseOutboundUrl(base);
  if (url.search || !operation.startsWith("/") || /[?#\\\s]/.test(operation)) {
    throw new Error("Expected an API base URL and an absolute endpoint path without query or fragment.");
  }
  const resolved = operation.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    if (!params || !Object.hasOwn(params, name)) throw new Error("Required path parameter is missing.");
    return encodeURIComponent(params[name]);
  });
  const basePath = url.pathname.replace(/\/+$/, "");
  checkPath(basePath + resolved);
  if (resolved.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error("Endpoint path cannot contain dot segments.");
  }
  const target = new URL(url);
  target.pathname = basePath + resolved;
  if (!withinTarget(target, url)) throw new Error("Endpoint path leaves the configured API base.");
  return target;
}

export function createHttpAuthenticator(configured: string | undefined): (header?: string) => string | undefined {
  let values: unknown;
  try {
    values = JSON.parse(configured ?? "null");
  } catch {
    throw new Error("MCP_HTTP_CLIENTS must be a JSON object mapping clients to bearer tokens.");
  }
  if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length === 0) {
    throw new Error("MCP_HTTP_CLIENTS must configure at least one client bearer token.");
  }
  const seen = new Set<string>();
  const clients = Object.entries(values).map(([principal, token]) => {
    if (!principal || typeof token !== "string" || !/^[A-Za-z0-9._~+\/=-]+$/.test(token) || seen.has(token)) {
      throw new Error("MCP_HTTP_CLIENTS must contain distinct, non-empty bearer tokens.");
    }
    seen.add(token);
    return { principal, digest: hash(token) };
  });
  return (header) => {
    const token = header?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!token) return undefined;
    const digest = hash(token);
    let principal: string | undefined;
    for (const client of clients) {
      if (timingSafeEqual(digest, client.digest)) principal = client.principal;
    }
    return principal;
  };
}

export class CallApproval {
  private pending?: { id: string; digest: Buffer; expires: number };

  issue(request: object, now = Date.now()): string {
    const id = randomUUID();
    this.pending = { id, digest: hash(JSON.stringify(request)), expires: now + 60_000 };
    return id;
  }

  consume(id: string | undefined, request: object, now = Date.now()): boolean {
    const pending = this.pending;
    if (!pending || id !== pending.id) return false;
    this.clear();
    return now < pending.expires && timingSafeEqual(pending.digest, hash(JSON.stringify(request)));
  }

  clear(): void {
    this.pending = undefined;
  }
}

const permittedHeaders = new Set([
  "accept", "accept-language", "authorization", "content-type", "cookie",
  "if-match", "if-none-match", "idempotency-key", "x-api-key",
]);

export function targetHeaders(headers: Record<string, string> | undefined, restricted: boolean): Record<string, string> {
  const output: Record<string, string> = Object.create(null);
  let remainingBytes = 16_384;
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase();
    remainingBytes -= Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
    if (remainingBytes < 0 || Object.keys(output).length >= 64) throw new Error("Request headers exceed size limits.");
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(key) || /[\r\n\0]/.test(value) ||
        (restricted && !permittedHeaders.has(key))) {
      throw new Error("A request header is invalid or disallowed by policy.");
    }
    output[key] = value;
  }
  return output;
}

const secretField = /authorization|cookie|token|password|passwd|secret|api[-_ ]?key|credential|signature/i;

export function redactFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFields);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) =>
      [key, secretField.test(key) ? "[redacted]" : redactFields(field)]));
  }
  return value;
}

export function redactRequestSecrets(text: string, headers: Record<string, string>): string {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (!value || !secretField.test(name)) continue;
    secrets.add(value);
    if (name === "authorization") secrets.add(value.replace(/^\S+\s+/, ""));
    if (name === "cookie") {
      for (const cookie of value.split(";")) {
        const equal = cookie.indexOf("=");
        if (equal >= 0) secrets.add(cookie.slice(equal + 1).trim());
      }
    }
  }
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    variants.add(secret);
    variants.add(JSON.stringify(secret).slice(1, -1));
  }
  if (!variants.size) return text;
  const literals = [...variants].sort((a, b) => b.length - a.length)
    .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(literals.join("|"), "g"), "[redacted]");
}
