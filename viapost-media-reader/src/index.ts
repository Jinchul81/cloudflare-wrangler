import { tracing } from "cloudflare:workers";

// Inlined reader logger (mirrors ./observability/logger.ts) so the
// auto-generated test/reader-entry.js stays a single file for the aux
// worker; workerd cannot resolve the relative import. Keep the two in
// sync — check-invariants.mjs inspects Reader logger fields, and the
// transpiled copy must not import it.

interface ReaderLogEvent {
  event: string;
  requestId?: string;
  deliveryId?: string;
  status?: number;
  outcome?: string;
  errorCode?: string;
  durationMs?: number;
}

function logReaderEvent(level: "info" | "warn" | "error", event: ReaderLogEvent): void {
  const payload: Record<string, unknown> = { ...event, service: "viapost-media-reader" };
  try {
    const span = tracing.getActiveSpan();
    const ctx = span?.spanContext();
    if (ctx?.traceId && !ctx.traceId.startsWith("0000000")) {
      payload.traceId = ctx.traceId;
    }
  } catch {
    /* ignore */
  }
  if (level === "info") console.log(payload);
  else if (level === "warn") console.warn(payload);
  else console.error(payload);
}

// Slice 77: errorMessage scrub (Slice 62 residual), applied in
// logReaderError — the completed-event path and the invalid-threshold
// operator logs keep their current behavior. (Slice 112 extends the same
// safe extraction — via readerErrorMessage below — to the fetch-catch span
// attributes and the bucket-get failure line, which previously carried the
// raw message; both are on the unhandled_error path.) Detectors port the Gateway
// Slice 31 scrub approach wholesale (URL/scheme, secret assignment,
// Bearer, IPv4, JWT) plus two Reader extensions: key-like paths (raw and
// percent-encoded, e.g. `user/<tenant>/…`) and bare long opaque tokens
// (>=40 chars) — the classes a raw R2 message could carry. A match
// replaces the WHOLE message with "[redacted]" (Gateway wording);
// errorCode is retained, so a scrubbed error stays identifiable. Clean
// messages pass verbatim. Ordering: handle()'s 10039 check inspects the
// RAW message before the rethrow reaches this logger, so scrubbing here
// cannot disturb the 10039→416 mapping.
const UNSAFE_READER_ERROR_MESSAGE_RE = new RegExp(
  [
    "https?://",
    "[a-z][a-z0-9+.-]*://",
    "\\b(?:token|secret|password|passwd|cookie|authorization|hmac|signingsecret|lookupsecret|sessiontoken|granttoken|signature)\\b\\s*[:=]",
    "\\bbearer\\s+\\S+",
    "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+",
    "(?:[\\w.-]+/){2,}[\\w.-]+",
    "(?:[\\w.-]+%2f){2,}[\\w.-]+",
    "[A-Za-z0-9_-]{40,}",
  ].join("|"),
  "i",
);

const REDACTED_READER_ERROR_MESSAGE = "[redacted]";

function scrubReaderErrorMessage(message: string): string {
  return UNSAFE_READER_ERROR_MESSAGE_RE.test(message) ? REDACTED_READER_ERROR_MESSAGE : message;
}

function readerErrorMessage(error: unknown): string {
  try {
    return scrubReaderErrorMessage(error instanceof Error ? error.message : String(error));
  } catch {
    return REDACTED_READER_ERROR_MESSAGE;
  }
}

function logReaderError(event: ReaderLogEvent, error: unknown): void {
  const payload: Record<string, unknown> = {
    ...event,
    service: "viapost-media-reader",
    errorMessage: readerErrorMessage(error),
  };
  try {
    const span = tracing.getActiveSpan();
    const ctx = span?.spanContext();
    if (ctx?.traceId && !ctx.traceId.startsWith("0000000")) {
      payload.traceId = ctx.traceId;
    }
  } catch {
    /* ignore */
  }
  console.error(payload);
}

const FORBIDDEN_LOG_FIELDS = ["r2ObjectKey", "grantFingerprint", "grantUuid", "clientIp"] as const;
void FORBIDDEN_LOG_FIELDS;

interface Env {
  MEDIA_BUCKET: R2Bucket;
  /**
   * P0-12-R05 oversize bypass threshold (Decimal MB per P0-03 catalog).
   * UNSET per catalog (gated U-08/P0-24) → no gate, today's CACHE_FIRST
   * behavior preserved. Invalid values fail closed (see resolveCacheThreshold).
   * This slice never invents a production default.
   */
  WORKERS_CACHE_MAX_OBJECT_SIZE_MB?: string;
  /** B23 (V2 §6.2/§6.4): internal Workers Cache TTL; unset/empty -> 604800. */
  READER_CACHE_TTL_SECONDS?: string;
}

/** B23: strict positive-integer Reader cache TTL. Unset/blank -> 604800 (7 days). */
export function resolveReaderCacheTtl(
  raw: string | undefined,
): { ok: true; seconds: number } | { ok: false; raw: string } {
  if (raw === undefined || raw.trim() === "") return { ok: true, seconds: 604800 };
  if (!/^[1-9]\d*$/.test(raw)) return { ok: false, raw };
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds)) return { ok: false, raw };
  return { ok: true, seconds };
}

// P0-12-R05 / T05: oversize bypass decision (pure helper). 3-state:
// unset → today's behavior preserved; valid decimal-MB →
// size > thresholdBytes bypasses cache-first to direct (strictly greater);
// invalid / malformed / negative / inexact / overflow → fail closed
// (never widest-cap).
//
// Parity with the P0-03 settings catalog (Gateway
// src/config/settings-catalog.ts parseDecimalMbToBytes; slice 17/20):
// exact BigInt ×1,000,000 conversion — no float, no Number() parsing,
// no trimming. Canonical decimal only (/^-?\d+(\.\d+)?$/); a fraction
// finer than 6dp is valid only when every extra digit is '0'; negative
// (incl. "-0") is invalid; bytes > Number.MAX_SAFE_INTEGER is invalid;
// zero is the finite value 0 bytes, never unlimited. Present-but-empty
// is malformed/invalid, never unset — undefined is the ONLY unset case
// (U-08 canonical value remains unset; no default is invented).
// Duplicated here (not imported) because Reader is a standalone package
// whose entry is synced into Gateway as a single file.
const CACHE_THRESHOLD_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CACHE_THRESHOLD_MAX_SAFE_BYTES = BigInt(Number.MAX_SAFE_INTEGER);

export function resolveCacheThreshold(
  raw: string | undefined,
): { kind: "unset" } | { kind: "valid"; maxBytes: number } | { kind: "invalid"; raw: string } {
  if (raw === undefined) return { kind: "unset" };
  if (!CACHE_THRESHOLD_DECIMAL_RE.test(raw)) return { kind: "invalid", raw };
  if (raw.startsWith("-")) return { kind: "invalid", raw };
  const dot = raw.indexOf(".");
  const intPart = dot === -1 ? raw : raw.slice(0, dot);
  let fracPart = dot === -1 ? "" : raw.slice(dot + 1);
  if (fracPart.length > 6) {
    // Exact in whole bytes only when every digit beyond the 6th place is '0'.
    if (!/^0+$/.test(fracPart.slice(6))) return { kind: "invalid", raw };
    fracPart = fracPart.slice(0, 6);
  }
  const bytes = BigInt(intPart) * 1_000_000n + BigInt(fracPart.padEnd(6, "0"));
  if (bytes > CACHE_THRESHOLD_MAX_SAFE_BYTES) return { kind: "invalid", raw };
  return { kind: "valid", maxBytes: Number(bytes) };
}

// P0-12-R07/T07 (Slice 23): inner-path parsing / cache-key construction.
// The Gateway builds `/objects/{schemaVersion}/{encodeURIComponent(key)}`
// (see Gateway reader-service.ts buildReaderObjectPath). Staging-only:
// deployed Workers Cache behavior not claimed from local runs — in
// production the platform cache may key by that URL, so the schema
// version segment is intended to isolate cache entries across schema
// bumps. The charset below
// mirrors the Gateway's conservative segment-safe pattern (provisional
// pending U-09); duplicated, not imported, because Reader is a standalone
// package whose entry is synced into Gateway as a single file.
const READER_CACHE_SCHEMA_VERSION_RE = /^[A-Za-z0-9._-]+$/;

export type ReaderObjectPathParse =
  | { kind: "versioned"; schemaVersion: string; objectKey: string }
  | { kind: "legacy"; objectKey: string }
  | { kind: "invalid" };

/**
 * Parse an inner pathname back to the EXACT original object key.
 *
 * Ambiguity is impossible by segment count: encodeURIComponent escapes
 * "/" as %2F (and ":" as %3A, etc.), so a legacy-form remainder has
 * ZERO literal "/" (one segment) and a versioned remainder has exactly
 * ONE (version segment + encoded-key segment). A legacy key that merely
 * looks version-prefixed (e.g. "test-v1/secret.mp4" encodes to the
 * single segment "test-v1%2Fsecret.mp4") therefore decodes as legacy,
 * never as version + "secret.mp4". Raw multi-segment forms (more than
 * one literal "/") were never a produced encoding — Gateway and the
 * direct tests always encodeURIComponent the whole key — so they are
 * rejected ({ kind: "invalid" } -> 400 no-store) instead of guessed,
 * as are malformed version segments.
 *
 * Legacy single-segment form is RETAINED (documented back-compat /
 * test-only): the Gateway always sends the versioned form; the legacy
 * form exists only so pre-existing direct Reader tests/callers keep
 * working unchanged. The schema version value itself is not enforced
 * against any Reader-side expected value — it is a cache namespace
 * segment (isolation comes from the URL differing), never identity or
 * authorization (grant-context headers gate access, checked by the
 * caller before this parse is trusted).
 */
export function parseReaderObjectPath(pathname: string): ReaderObjectPathParse {
  const prefix = "/objects/";
  if (!pathname.startsWith(prefix)) return { kind: "invalid" };
  const remainder = pathname.slice(prefix.length);
  if (!remainder) return { kind: "invalid" };
  const segments = remainder.split("/");
  try {
    if (segments.length === 1) {
      const objectKey = decodeURIComponent(segments[0]);
      return objectKey ? { kind: "legacy", objectKey } : { kind: "invalid" };
    }
    if (segments.length === 2) {
      const [schemaVersion, encodedKey] = segments;
      if (
        !READER_CACHE_SCHEMA_VERSION_RE.test(schemaVersion) ||
        schemaVersion === "." ||
        schemaVersion === ".."
      ) {
        return { kind: "invalid" };
      }
      const objectKey = decodeURIComponent(encodedKey);
      return objectKey
        ? { kind: "versioned", schemaVersion, objectKey }
        : { kind: "invalid" };
    }
  } catch {
    return { kind: "invalid" };
  }
  return { kind: "invalid" };
}

export default {
  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {
    const requestId = request.headers.get("X-Request-Id") ?? crypto.randomUUID();
    return tracing.enterSpan("media.reader.fetch", async (span) => {
      span.setAttribute("media.request_id", requestId);
      span.setAttribute("media.reader.method", request.method);
      const startedAt = Date.now();
      try {
        const res = await handle(request, env, requestId);
        span.setAttribute("media.reader.status", res.status);
        logReaderEvent(res.status >= 500 ? "error" : "info", {
          event: "media.reader.completed",
          requestId,
          status: res.status,
          outcome: res.status >= 400 ? "READER_ERROR" : "READER_COMPLETED",
          durationMs: Date.now() - startedAt,
        });
        return res;
      } catch (error) {
        // Slice 112: span attributes previously carried the RAW message via
        // `String(error)` — evaluated BEFORE logReaderError below, so an
        // exotic thrown value (null-prototype / throwing toString) could
        // secondary-throw there and drop the unhandled_error payload
        // entirely. readerErrorMessage is the same safe extraction the
        // logger uses (scrub + "[redacted]" fallback), so the surface is
        // scrubbed and the logger is always reached.
        const errorMessage = readerErrorMessage(error);
        span.recordException(errorMessage);
        span.setStatus({ code: "error", message: errorMessage });
        logReaderError({ event: "media.reader.unhandled_error", requestId, errorCode: "READER_INTERNAL", durationMs: Date.now() - startedAt }, error);
        throw error;
      }
    });
  },
};

async function handle(
  request: Request,
  env: Env,
  requestId: string
): Promise<Response> {

    if (
      request.method !== "GET" &&
      request.method !== "HEAD"
    ) {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: {
          "Allow": "GET, HEAD",
          "Cache-Control": "no-store"
        }
      });
    }

    const url = new URL(request.url);

    const prefix = "/objects/";

    if (!url.pathname.startsWith(prefix)) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          "Cache-Control": "no-store"
        }
      });
    }

    let objectKey: string;

    // Internal calls only: the caller must be Gateway (Service Binding) presenting a
    // verified grant context. Direct public access is rejected.
    const grantFp = request.headers.get("X-Gateway-Grant-Fingerprint");
    const grantUuid = request.headers.get("X-Gateway-Grant-Uuid");
    if (!grantFp || !grantUuid) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "Cache-Control": "no-store" },
      });
    }
    // Reader must never see a browser User-Agent on legitimate deliveries —
    // absence of gateway context is already rejected above; this just documents it.
    const ua = request.headers.get("User-Agent");
    void ua;

    // P0-12-R07 cache-key construction: the cache key contains ONLY the
    // immutable object key + schema version (the inner URL is the
    // intended platform cache key; staging-only: deployed Workers Cache
    // behavior not claimed from local runs). Identity never keys the
    // cache — user / grant / token / platform / account / requestId /
    // client IP / binding per-call properties travel only in
    // X-Gateway-* headers (checked above) and must never enter the path.
    // Ordering invariants (also
    // stated at their handling sites below): cache-first never returns
    // partial-as-full, and the direct path never alters the requested
    // interval. Malformed version segments / segment counts fail closed
    // (400 no-store) rather than being guessed (see
    // parseReaderObjectPath — legacy single-segment form retained for
    // back-compat/test-only; the Gateway always sends versioned paths).
    const parsedPath = parseReaderObjectPath(url.pathname);
    if (parsedPath.kind === "invalid") {
      return new Response("Invalid Object Key", {
        status: 400,
        headers: {
          "Cache-Control": "no-store"
        }
      });
    }
    objectKey = parsedPath.objectKey;

    // B23: V2 internal cache TTL (`public, max-age=<READER_CACHE_TTL_SECONDS>`);
    // invalid -> fail closed to `no-store` on every cacheable path below.
    const readerTtl = resolveReaderCacheTtl(env.READER_CACHE_TTL_SECONDS);
    if (!readerTtl.ok) {
      console.error("[Media Reader] invalid READER_CACHE_TTL_SECONDS (fail closed: no-store)", readerTtl.raw);
    }
    const readerCacheControl = readerTtl.ok ? `public, max-age=${readerTtl.seconds}` : "no-store";

    // If-None-Match (RFC 9110 §8.8.3, §13.2.2): evaluated BEFORE Range/If-Range.
    // Weak comparison, list, and wildcard are all supported. Any match → 304
    // regardless of Range. Evaluation uses HEAD so no body is read for a 304.
    // This is GET and HEAD safe: HEAD returns the same precondition result.
    let object: R2ObjectBody | null;
    const ifNoneMatch = request.headers.get("If-None-Match");

    if (ifNoneMatch) {
      const head = await env.MEDIA_BUCKET.head(objectKey);
      if (!head) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (ifNoneMatchMatches(ifNoneMatch, head.httpEtag)) {
        return new Response(null, {
          status: 304,
          headers: {
            ETag: head.httpEtag,
            "Cache-Control": readerCacheControl,
          },
        });
      }
    }

    // P0-12-R06 cold-cache HEAD protection: a HEAD must never cause a
    // full-object R2 read. Use metadata-only head() for HEAD and return
    // headers without any get(); the GET path below is unchanged.
    // (If-None-Match above already resolved 304/404 head-only probes.)
    if (request.method === "HEAD") {
      const meta = await env.MEDIA_BUCKET.head(objectKey);
      if (!meta) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }
      const headHeaders = new Headers();
      meta.writeHttpMetadata(headHeaders);
      headHeaders.set("ETag", meta.httpEtag);
      headHeaders.set("Accept-Ranges", "bytes");
      headHeaders.set("Content-Length", String(meta.size));
      // Slice 30: HEAD Cache-Control follows the same forceDirect decision
      // as GET (below), reusing the already-fetched `meta` — no additional
      // head() probe and still zero get(). R2_ONLY routing, an invalid
      // threshold (fail closed, same loud log as GET), or a valid threshold
      // exceeded by meta.size (strictly greater; equality stays cacheable)
      // -> no-store; otherwise -> public, max-age=<READER_CACHE_TTL_SECONDS> unchanged.
      const headReadMode = (request.headers.get("X-Gateway-Read-Mode") ?? "CACHE_FIRST").toUpperCase();
      const headThreshold = resolveCacheThreshold(env.WORKERS_CACHE_MAX_OBJECT_SIZE_MB);
      let headForceDirect = headReadMode === "R2_ONLY";
      if (headThreshold.kind === "invalid") {
        console.error("[Media Reader] invalid WORKERS_CACHE_MAX_OBJECT_SIZE_MB (fail closed: cache-first disabled)", headThreshold.raw);
        headForceDirect = true;
      } else if (headThreshold.kind === "valid" && meta.size > headThreshold.maxBytes) {
        headForceDirect = true;
      }
      headHeaders.set("Cache-Control", headForceDirect || !readerTtl.ok ? "no-store" : readerCacheControl);
      return new Response(null, { status: 200, headers: headHeaders });
    }

    // Read mode comes from the verified Gateway (X-Gateway-Read-Mode, never
    // client-supplied: Gateway overwrites it). CACHE_FIRST: Reader returns
    // the Full 200 representation locally and never forwards Range to R2
    // (docs/prompts §775). Staging-only: deployed Workers Cache behavior
    // not claimed from local runs — in production the platform cache may
    // slice Range from the cached object. R2_ONLY: Reader keeps its own
    // Range slicing (206), and the Gateway fetch bypasses cache (no-store).
    const readMode = (request.headers.get("X-Gateway-Read-Mode") ?? "CACHE_FIRST").toUpperCase();
    const r2Only = readMode === "R2_ONLY";

    // P0-12-R05: oversize bypass. When a valid threshold is set, probe size
    // via head() (cheap; same pattern as If-None-Match above) BEFORE get().
    //  - unset: no gate, unchanged behavior.
    //  - invalid: fail closed — every response becomes direct/no-store with
    //    a loud log; cache-first is never assumed.
    //  - valid + size > threshold: bypass cache-first entirely (direct
    //    path); no `public, max-age=<READER_CACHE_TTL_SECONDS>` full response.
    const threshold = resolveCacheThreshold(env.WORKERS_CACHE_MAX_OBJECT_SIZE_MB);
    let forceDirect = r2Only;
    let invalidThreshold = false;
    if (threshold.kind === "invalid") {
      console.error("[Media Reader] invalid WORKERS_CACHE_MAX_OBJECT_SIZE_MB (fail closed: cache-first disabled)", threshold.raw);
      invalidThreshold = true;
      forceDirect = true;
    } else if (threshold.kind === "valid") {
      const probe = await env.MEDIA_BUCKET.head(objectKey);
      if (!probe) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (probe.size > threshold.maxBytes) forceDirect = true;
    }

    // P0-12-R03 — Direct-path range contract: If-Range validator is
    // evaluated BEFORE any Range forwarding. If the validator does not
    // match, the range is ignored entirely and the full object is returned
    // as 200 (never a partial). When the validator matches or is absent,
    // the range is forwarded and R2 slices it natively (206 exact
    // interval / 416 unsatisfiable); the direct path must never alter
    // the requested interval.
    //
    // On the CACHE_FIRST path the Range header is never forwarded (the
    // Max 200 fill is produced for the cache; staging-only: deployed
    // Workers Cache behavior not claimed from local runs — in production
    // the platform cache may slice from it), but If-Range/If-None-Match
    // validators must still be evaluated: an If-Range on CACHE_FIRST just
    // behaves like If-None-Match for the purpose of range evaluation.
    // Unsatisfiable ranges on the direct path surface either as an R2
    // exception (10039) or as an R2 range result — both are mapped to 416.
    // A range that R2 clip-or-satisfy back to the full object is never
    // upgraded to 416 here; only an explicit R2 unsatisfiable error is.
    const ifRange = request.headers.get("If-Range");
    let ifRangeMismatch = false;
    let ifRangePresent = false;
    if (forceDirect && ifRange) {
      ifRangePresent = true;
      const probe = await env.MEDIA_BUCKET.head(objectKey);
      if (!probe) {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (!ifNoneMatchMatches(ifRange, probe.httpEtag)) ifRangeMismatch = true;
    }
    void ifRangeMismatch;

    const rangeHeaders = (forceDirect && !ifRange)
      ? request.headers
      : (forceDirect && ifRange && !ifRangeMismatch ? request.headers : undefined);

    // P0-12-R03 — Unsatisfiable range detection on the direct path. R2's
    // own 10039 mapping below is the second line of defense, but boundary
    // offsets (start == size) surface different errors in this harness, so
    // detect unsatisfiability deterministically here: a single range whose
    // first-byte-pos >= complete-length is unsatisfiable (RFC 9110 §14.3)
    // and must return 416 before any body read. Only runs when the range is
    // actually being forwarded (If-Range mismatch already dropped it).
    if (rangeHeaders) {
      const rangeH = request.headers.get("Range");
      if (rangeH && !rangeH.includes(",")) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeH.trim());
        if (m && Number(m[1]) >= 0) {
          const meta = await env.MEDIA_BUCKET.head(objectKey);
          if (!meta) {
            return new Response("Not Found", {
              status: 404,
              headers: { "Cache-Control": "no-store" },
            });
          }
          if (Number(m[1]) >= meta.size) {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: {
                "Content-Range": `bytes */${meta.size}`,
                "Cache-Control": "no-store",
              },
            });
          }
        }
      }
    }

    try {
      object = await env.MEDIA_BUCKET.get(
        objectKey,
        {
          range: rangeHeaders
        }
      );

    } catch (error) {
      // Slice 112: same safe scrubbed extraction as logReaderError (was raw
      // message — a key/secret-bearing R2 message leaked here verbatim, and
      // `String(error)` could secondary-throw on exotic throws before the
      // rethrow reaches the fetch catch). Clean messages pass verbatim;
      // the raw-message 10039 check below is untouched (fresh copy only).
      console.error("[Media Reader] bucket get failed", readerErrorMessage(error));
      if (
        error instanceof Error &&
        error.message.endsWith("(10039)")
      ) {
        const head = await env.MEDIA_BUCKET.head(objectKey);

        if (!head) {
          return new Response("Not Found", {
            status: 404,
            headers: {
              "Cache-Control": "no-store"
            }
          });
        }

        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: {
            "Content-Range": `bytes */${head.size}`,
            "Cache-Control": "no-store"
          }
        });
      }

      throw error;
    }

    if (!object) {
      return new Response("Not Found", {
        status: 404,
        headers: {
          "Cache-Control": "no-store"
        }
      });
    }

    const headers = new Headers();

    object.writeHttpMetadata(headers);

    headers.set("ETag", object.httpEtag);

    headers.set("Accept-Ranges", "bytes");

    const range = object.range;

    // Partial is only reachable in R2_ONLY (Range passed through above).
    // In CACHE_FIRST the Range header was never forwarded to R2, so
    // object.range is undefined and the Full 200 branch below runs.
    const partial =
      range !== undefined &&
      "offset" in range &&
      typeof range.offset === "number" &&
      typeof range.length === "number" &&
      range.length > 0 &&
      range.length < object.size;

    if (partial) {
      const end = (range.offset as number) + (range.length as number) - 1;
      const len = range.length as number;

      headers.set(
        "Content-Range",
        `bytes ${range.offset}-${end}/${object.size}`
      );

      headers.set(
        "Content-Length",
        String(len)
      );

      headers.set("Cache-Control", "no-store");

      // GET only: HEAD returns earlier (metadata-only). The old HEAD-body
      // checks here are unreachable; GET always carries the body.
      return new Response(object.body, {
        status: 206,
        headers
      });
    }

    // Full representation. In CACHE_FIRST this is the only Worker-visible
    // success locally: the response carries `public, max-age=<READER_CACHE_TTL_SECONDS>` below.
    // Staging-only: deployed Workers Cache behavior not claimed from
    // local runs — in production the platform cache may store it and
    // slice Range (206) from the cached copy on later requests. In
    // R2_ONLY this branch also runs for non-Range GETs (same cache policy
    // is inert — the Gateway fetch used `cache: no-store`).
    //
    // P0-12-R05: when forceDirect is on (oversize bypass, invalid-threshold
    // fail-closed, or R2_ONLY), the full response must NEVER carry the
    // cacheable header — use `no-store` so the cache never fills.
    headers.set(
      "Content-Length",
      String(object.size)
    );

    headers.set(
      "Cache-Control",
      forceDirect || invalidThreshold || !readerTtl.ok ? "no-store" : readerCacheControl
    );

    // GET only (HEAD returns earlier): always carry the body.
    return new Response(object.body, {
      status: 200,
      headers
    });
  }

/**
 * RFC 9110 §8.8.3 If-None-Match weak comparison: list, wildcard, W/ prefix.
 * The list is comma-separated, but an opaque-tag itself is `"..."`-quoted and
 * MAY contain commas, so commas inside quotes are not delimiters.
 */
function splitETagList(headerValue: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < headerValue.length; i++) {
    const ch = headerValue[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "," && !inQuotes) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

function ifNoneMatchMatches(headerValue: string, currentETag: string): boolean {
  const candidates = splitETagList(headerValue);
  if (candidates.length === 0) return false;
  const stripWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);
  const current = stripWeak(currentETag);
  for (const candidate of candidates) {
    if (candidate === "*") return true;
    if (stripWeak(candidate) === current) return true;
  }
  return false;
}
