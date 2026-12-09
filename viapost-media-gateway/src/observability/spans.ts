// Custom Span names used across Gateway + Reader (Observability Slice).
//
// Cloudflare's automatic instrumentation already traces fetch, R2, DO RPC,
// and handler calls. These custom spans add the business meaning on top.
//
// Rules:
//   - Names are stable; rename only via contract update (CI invariants).
//   - Long-lived stream span (`media.stream.forward`) uses startActiveSpan
//     so EOF/cancel/error ends it — see stream-wrap.ts finish path.
//   - Attributes NEVER include secrets, raw IP, R2 keys, tokens, or full
//     fingerprints. See logger.ts FORBIDDEN_LOG_FIELDS.
import { tracing } from "cloudflare:workers";

export const SPAN_NAMES = {
  GRANT_AUTHENTICATE: "media.grant.authenticate",
  GRANT_RESOLVE: "media.grant.resolve",
  POLICY_RESOLVE: "media.policy.resolve",
  ACCESS_CONSUME_SESSION: "media.access.consume_session",
  ACCESS_ACQUIRE_LEASE: "media.access.acquire_lease",
  QUOTA_GRANT_RESERVE: "media.quota.grant.reserve",
  QUOTA_TENANT_RESERVE: "media.quota.tenant.reserve",
  READER_PREFLIGHT: "media.reader.preflight",
  READER_FETCH: "media.reader.fetch",
  R2_GET: "media.r2.get",
  STREAM_FORWARD: "media.stream.forward",
  SETTLEMENT_GRANT: "media.settlement.grant",
  SETTLEMENT_TENANT: "media.settlement.tenant",
  SETTLEMENT_RECOVERY: "media.settlement.recovery",
  DISPATCHER_DRAIN: "media.dispatcher.drain",
  GRANT_ISSUE: "media.grant.issue",
  POLICY_SYNC: "media.policy.sync",
} as const;

export type SpanName = (typeof SPAN_NAMES)[keyof typeof SPAN_NAMES];

export const EXPECTED_SPAN_NAMES = Object.values(SPAN_NAMES);

export type SpanLike = ReturnType<typeof tracing.startSpan>;

/**
 * Begin a long-lived span whose end is driven by EOF/cancel/error
 * (media.stream.forward). Returns null when tracing is unavailable
 * (tests / older runtimes) so callers stay no-op safe.
 */
export function startStreamForwardSpan(): SpanLike | null {
  try {
    return tracing.startSpan(SPAN_NAMES.STREAM_FORWARD);
  } catch {
    return null;
  }
}

/** End a span created by startStreamForwardSpan. Safe to call twice. */
export function endStreamForwardSpan(span: SpanLike | null | undefined): void {
  try {
    span?.end();
  } catch {
    /* ignore */
  }
}

/** Record terminal attributes on a span, safe when span is null. */
export function setStreamForwardAttributes(
  span: SpanLike | null | undefined,
  attributes: Record<string, boolean | number | string | undefined>,
): void {
  if (!span) return;
  try {
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) span.setAttribute(key, value);
    }
  } catch {
    /* ignore */
  }
}
