// Structured logging helper for the Viapost Media Gateway.
//
// Why this exists (Observability Slice): Cloudflare Workers Logs indexes
// objects passed to console.* (JSON fields become queryable), but the
// gateway previously logged free-form strings like "[Media Gateway] ..."
//
// This module is the ONLY way the gateway emits structured events. It
// never takes arbitrary strings from untrusted input as free-form message.
// Free text must stay out — tenant/user IDs are pseudonymous refs only.
//
// Correlation IDs (do not rename without contract update):
//   requestId    — one UUID per external HTTP request (Gateway entry)
//   deliveryId   — same as requestId for now; kept as separate field for
//                  future logical-delivery grouping (multi-request).
//   reservationId— Byte Accounting correlation across Grant/Tenant DOs.
//   traceId      — Cloudflare trace ID (from active span), if available.
//
// NEVER log: HMAC secrets, full grant token, OAuth tokens, cookies/session
// tokens, raw client IP, R2 object keys, full grant fingerprint.
import { tracing } from "cloudflare:workers";

export type LogLevel = "info" | "warn" | "error";

export interface MediaLogEvent {
  /** Reverse-ish dotted event name, e.g. "media.delivery.stream_completed". */
  event: string;
  /** Per-HTTP-request correlation ID (UUID). */
  requestId?: string;
  deliveryId?: string;
  reservationId?: string;
  /** Tenant reference — pseudonymous (tenantId HMAC-truncated or hash).
   * NEVER raw tenantId/userId if those are direct PII. Today tenantId is
   * an internal system UUID, safe to log. */
  tenantRef?: string;
  /** Provider reference — pseudonymous (the internal social-account UUID
   * the Backend issues as providerId, e.g. the TikTok account id). Same
   * safety class as tenantRef: an internal system UUID, never a platform
   * credential or raw platform open-id. Emitted only on provider-error
   * sites (Slice 44) where the grant carries one. */
  providerId?: string;
  deliveryVersion?: number;
  accessMode?: string;
  /** HTTP status of the response that produced this event. */
  status?: number;
  /** Non-sensitive outcome code: e.g. "GRANT_ISSUED", "QUOTA_DENIED",
   * "STREAM_CAPACITY_EXCEEDED", "COMPLETED", "UNCERTAIN". */
  outcome?: string;
  /** Followable error code (counterpart of `outcome` on failure). */
  errorCode?: string;
  bytesForwarded?: string;
  bytesReserved?: string;
  completion?: string;
  durationMs?: number;
  /** Slice 87: `media.reader.cache_result` operational fields only
   * (Slice 62-proven non-identity: Gateway read-policy enum, Reader HTTP
   * status number, `cf-cache-status` enum verbatim or "MISSING"). */
  readMode?: string;
  readerStatus?: number;
  cacheStatus?: string;
}

export interface MediaErrorEvent extends MediaLogEvent {
  /** Underlying error (message + stack recorded, NOT throwable). */
  error?: unknown;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// --- Runtime redaction (P0-19-R02/T02) -----------------------------------
// Redaction precedes serialization: logEvent/logError build their payload
// ONLY from the allowlisted MediaLogEvent fields below (with the declared
// primitive types) and serialize that sanitized object to console.*.
// TypeScript rejection of forbidden keys is compile-time only — a runtime
// caller (any-cast, future field, nested object/array smuggled under an
// allowed name) must not leak grant tokens, secrets, cookies, raw client
// IPs, or R2 keys into Workers Logs. Everything not allowlisted, and any
// allowlisted field whose runtime value is not the declared primitive
// type, is dropped. traceId is the sole internal addition (from the
// active span, never from the caller).
//
// errorMessage (logError only) is the one free-text field, so it gets a
// conservative scrub (see UNSAFE_ERROR_MESSAGE_RE): when the raw message
// looks URL-/token-/secret-bearing it is replaced WHOLESALE with the
// fixed "[redacted]" string instead of pattern-redacting substrings,
// which could miss embedded values. errorCode (allowlisted) is kept, so
// a scrubbed error stays identifiable by event + errorCode.
//
// Performance: sanitizeEvent is 18 typeof checks — no regex, no deep
// traversal, no JSON round-trip — so the logEvent hot path stays O(1) in
// the number of allowlisted fields. The detector regexes run only on the
// logError path, over the single error message string.
const ALLOWED_STRING_FIELDS = [
  "event",
  "requestId",
  "deliveryId",
  "reservationId",
  "tenantRef",
  "providerId",
  "accessMode",
  "outcome",
  "errorCode",
  "bytesForwarded",
  "bytesReserved",
  "completion",
  "readMode",
  "cacheStatus",
] as const;

const ALLOWED_NUMBER_FIELDS = [
  "deliveryVersion",
  "status",
  "durationMs",
  "readerStatus",
] as const;

function sanitizeEvent(event: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (!event || typeof event !== "object") return payload;
  for (const field of ALLOWED_STRING_FIELDS) {
    const value = event[field];
    if (typeof value === "string") payload[field] = value;
  }
  for (const field of ALLOWED_NUMBER_FIELDS) {
    const value = event[field];
    if (typeof value === "number") payload[field] = value;
  }
  return payload;
}

/**
 * Detector (case-insensitive): a message is unsafe when it contains ANY:
 *   - a URL: `http(s)://` or any `scheme://` (signed URLs carry tokens)
 *   - a secret assignment: token|secret|password|passwd|cookie|
 *     authorization|hmac|signingSecret|lookupSecret|sessionToken|
 *     grantToken|signature immediately followed by `:` or `=`, or
 *     `Bearer <value>`
 *   - an IPv4 address (raw client IPs must never be logged)
 *   - a JWT-shaped value (`eyJ….…`)
 * Anything else (e.g. "R2 object not found") is preserved verbatim.
 */
const UNSAFE_ERROR_MESSAGE_RE = new RegExp(
  [
    "https?://",
    "[a-z][a-z0-9+.-]*://",
    "\\b(?:token|secret|password|passwd|cookie|authorization|hmac|signingsecret|lookupsecret|sessiontoken|granttoken|signature)\\b\\s*[:=]",
    "\\bbearer\\s+\\S+",
    "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+",
  ].join("|"),
  "i",
);

const REDACTED_ERROR_MESSAGE = "[redacted]";

function scrubErrorMessage(message: string): string {
  return UNSAFE_ERROR_MESSAGE_RE.test(message) ? REDACTED_ERROR_MESSAGE : message;
}

function attachTraceId(payload: Record<string, unknown>): void {
  // Attach traceId when available (Cloudflare custom-span API).
  try {
    const span = tracing.getActiveSpan();
    const ctx = span?.spanContext();
    if (ctx?.traceId && !ctx.traceId.startsWith("0000000")) {
      payload.traceId = ctx.traceId;
    }
  } catch {
    /* tracing unavailable — ignore */
  }
}

/**
 * Emit a structured log event via console.log/warn/error.
 * All fields are plain JSON — Workers Logs will index them.
 * The payload is allowlist-sanitized before serialization (see above).
 */
export function logEvent(level: LogLevel, event: MediaLogEvent): void {
  const payload = sanitizeEvent(event as unknown as Record<string, unknown>);
  attachTraceId(payload);
  if (level === "info") {
    console.log(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.error(payload);
  }
}

export function logError(event: MediaErrorEvent): void {
  const { error, ...rest } = event;
  const payload = sanitizeEvent(rest as Record<string, unknown>);
  payload.errorMessage = scrubErrorMessage(errorMessage(error));
  attachTraceId(payload);
  console.error(payload);
}

/** Guard used by tests / invariants: true if the key must never appear in logs. */
export const FORBIDDEN_LOG_FIELDS = [
  "hmacSecret",
  "signingSecret",
  "lookupSecret",
  "grantToken",
  "sessionToken",
  "cookie",
  "clientIp",
  "r2ObjectKey",
  "grantFingerprintFull",
] as const;
