// Gateway → Reader Service Binding proxy (Phase 3/4).
// Trusted-context boundary (contract §18):
//   - Gateway verifies the grant BEFORE calling Reader; Reader never sees untrusted input.
//   - Reader accepts only the internal `/objects/{schemaVersion}/{key}` API + a pre-verified context header.
//   - Client IP is extracted at the Gateway edge only (`CF-Connecting-IP`); arbitrary
//     `X-Forwarded-For` is never trusted as Client IP. Only Gateway-forwarded context reaches Reader.
// Grant issuance preserves r2ObjectKey opaquely; the filename is never used to reconstruct a key.
import type { GatewayEnv } from "../config";
import { logEvent } from "../observability/logger";

export type ReadMode = "CACHE_FIRST" | "R2_ONLY";

// P0-12-R07/T07 (Slice 23): conservative segment-safe charset for the
// cache schema version, provisional pending the U-09 format decision.
// The catalog value is an opaque non-empty token; this narrower pattern
// additionally guarantees the version is a single URL path segment (no
// "/", no whitespace, no percent-encoding ambiguity). "." and ".." are
// rejected on top of the pattern: as whole segments they would be
// collapsed by URL dot-segment normalization and lose the version.
const READER_CACHE_SCHEMA_VERSION_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Build the identity-free Reader inner path (the platform cache key in
 * production, where Workers Cache keys by this URL):
 * `/objects/{schemaVersion}/{encodeURIComponent(r2ObjectKey)}`.
 *
 * Inputs are ONLY (r2ObjectKey, schemaVersion) — user / grant / token /
 * platform / account / requestId / client IP / binding per-call
 * properties must never influence the output (they travel as
 * X-Gateway-* headers only, unchanged), so requests for the same
 * immutable object key under different identities resolve to one
 * shared key construction. A version bump changes the path and thus
 * isolates prior cache entries (purge policy itself is U-09-gated and
 * not claimed here).
 *
 * Fail closed: a missing/invalid version throws BEFORE any
 * MEDIA_READER.fetch — never silently fall back to an unversioned URL,
 * which would silently share entries across schema versions.
 */
export function buildReaderObjectPath(
  r2ObjectKey: string,
  schemaVersion: string | undefined,
): string {
  if (
    !schemaVersion ||
    schemaVersion === "." ||
    schemaVersion === ".." ||
    !READER_CACHE_SCHEMA_VERSION_RE.test(schemaVersion)
  ) {
    throw new Error("Invalid READER_CACHE_SCHEMA_VERSION");
  }
  // Charset-validated above (all chars pass through encodeURIComponent
  // unescaped), so the version segment is inserted verbatim; the key
  // segment is fully encoded ("/" -> %2F, ":" -> %3A, ...), which is
  // what makes the version/key segment boundary unambiguous to parse.
  return `/objects/${schemaVersion}/${encodeURIComponent(r2ObjectKey)}`;
}

export function readMode(env: GatewayEnv): ReadMode {
  const mode = (env.MEDIA_READ_MODE ?? "CACHE_FIRST").toUpperCase();
  if (mode !== "CACHE_FIRST" && mode !== "R2_ONLY") throw new Error(`Invalid MEDIA_READ_MODE: ${mode}`);
  return mode;
}

/** Client IP at the Cloudflare edge. `CF-Connecting-IP` is set by the edge; never trust forwarded headers. */
export function clientIp(request: Request): string | null {
  const fromEdge = request.headers.get("CF-Connecting-IP");
  if (fromEdge) return fromEdge;
  return null;
}

/**
 * Proxy to Reader. The `r2ObjectKey` is the exact key Backend persisted — the Gateway never
 * derives a key from the delivery filename. Range / If-Range / If-None-Match are forwarded as-is.
 */
export async function proxyToReader(
  env: GatewayEnv,
  request: Request,
  r2ObjectKey: string,
  verifiedContext?: { grantFingerprint: string; uuid: string; requestId?: string; tenantRef?: string; providerId?: string },
): Promise<Response> {
  const url = new URL("https://reader.internal");
  // Throws on missing/invalid READER_CACHE_SCHEMA_VERSION before any
  // MEDIA_READER.fetch below (fail closed per P0-12-R07).
  url.pathname = buildReaderObjectPath(r2ObjectKey, env.READER_CACHE_SCHEMA_VERSION);
  const headers = new Headers();
  for (const name of ["Range", "If-Range", "If-None-Match"]) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  // Cache mode is a Gateway policy decision; never echo a client-supplied
  // copy. In CACHE_FIRST Reader returns Full 200 and Workers Cache slices
  // Range from the cached representation (docs/prompts §775); in R2_ONLY
  // Reader keeps its own Range slicing (no-store fetch bypasses cache).
  const mode = readMode(env);
  headers.delete("X-Gateway-Read-Mode");
  headers.set("X-Gateway-Read-Mode", mode);
  // Never echo client-supplied X-Gateway-* headers to Reader: overwrite them with the
  // verified context. A client that sends a forged X-Gateway-* header is normalized away.
  if (verifiedContext) {
    headers.delete("X-Gateway-Grant-Fingerprint");
    headers.delete("X-Gateway-Grant-Uuid");
    headers.delete("X-Gateway-Client-Ip");
    headers.delete("X-Request-Id");
    headers.set("X-Gateway-Grant-Fingerprint", verifiedContext.grantFingerprint);
    headers.set("X-Gateway-Grant-Uuid", verifiedContext.uuid);
    // Correlate gateway + reader logs/traces to the same requestId.
    // Reader reads X-Request-Id; its forged inbound copy is deleted above.
    if (verifiedContext.requestId) headers.set("X-Request-Id", verifiedContext.requestId);
    const ip = clientIp(request);
    if (ip) headers.set("X-Gateway-Client-Ip", ip);
  }
  const inner = new Request(url.toString(), { method: request.method, headers });
  const res = await (mode === "R2_ONLY"
    ? env.MEDIA_READER.fetch(inner, { cache: "no-store" })
    : env.MEDIA_READER.fetch(inner));
  // Slice 59 (Slice 50 G6): structured proxy-layer Reader-5xx observation.
  // Distinct from the handler-layer media.reader.unavailable decision
  // (index.ts, emitted once per failed public request): proxyToReader is
  // shared by the main fetch AND the dashboard conditional-GET preflight,
  // whose 5xx branch carries no handler structured event, so this layer
  // event is the only structured 5xx signal for the preflight path and
  // must not reuse the unavailable name (that would double-count the
  // Slice 35 exactly-one pin on the main path).
  // Slice 178: tenantRef/providerId attribution (pre-normalized by callers;
  // `|| undefined` here is the defense-in-depth second normalization).
  // Log-only: verifiedContext is in-process — these are NEVER forwarded
  // to Reader as headers.
  if (res.status >= 500) {
    logEvent("error", {
      event: "media.reader.proxy_5xx",
      outcome: "READER_PROXY_5XX",
      status: res.status,
      requestId: verifiedContext?.requestId,
      tenantRef: verifiedContext?.tenantRef || undefined,
      providerId: verifiedContext?.providerId || undefined,
    });
  }
  // Workers Cache result in the Service Binding response. MISSING = header
  // absent (older workers / local miniflare, which has no Workers Cache).
  // Kept in logs only — never forwarded to the client response.
  // Slice 87: emit via the allowlist sanitizer (was raw console.log) at
  // info — same console.log sink and identical 5 fields/values; the
  // sanitizer drops `requestId` when undefined (Slice 62 pin updated).
  const cacheStatus = res.headers.get("cf-cache-status") ?? "MISSING";
  logEvent("info", {
    event: "media.reader.cache_result",
    requestId: verifiedContext?.requestId,
    readMode: mode,
    readerStatus: res.status,
    cacheStatus,
  });
  return res;
}

/**
 * V2 §6.9 Browser Cache Policy (B25/B27): outward Gateway media responses emit
 * `public, max-age=<BROWSER_CACHE_TTL_SECONDS>, immutable` (4h default, 14400) + ETag
 * (conditional GET revalidates / 304 short-circuits the stream), so both
 * browser cache and Gateway Workers Caching (`cache.enabled: true`,
 * `cross_version_cache: true`) can cache immutable media and serve
 * `cf-cache-status: HIT` at the edge. Reader's internal cache independently
 * uses `public, max-age=<READER_CACHE_TTL_SECONDS>` (7 days) for the
 * internal R2-serving cache only; its value (and `cf-cache-status`) must
 * NOT be forwarded to the client.
 */
export function browserCacheHeaders(
  etag: string | null,
  maxAgeSeconds: number = 14400,
): HeadersInit {
  const headers = new Headers();
  if (etag) headers.set("ETag", etag);
  headers.set("Cache-Control", `public, max-age=${maxAgeSeconds}, immutable`);
  return headers;
}

/** Reader may forward only this allow-list of response metadata to the client. */
export const FORWARDED_HEADERS = [
  "accept-ranges",
  "content-type",
  "content-length",
  "content-range",
  "content-disposition",
  "content-encoding",
  "etag",
  "last-modified",
] as const;

/** Persisted R2 object metadata (Backend-confirmed values) vs Reader-emitted headers. */
export interface ObjectMetadata {
  size: number;
  httpEtag: string;
  uploaded: Date;
}
