/**
 * Viapost Media Worker
 * -----------------------------------------------------------------------------
 * Purpose
 *   Serve private objects from a Cloudflare R2 bucket to external media
 *   platforms (for example, a social platform fetching a video or image).
 *   The external platform receives a short-lived URL signed by Viapost's
 *   backend. This Worker validates that signature before reading from R2.
 *
 * High-level request flow
 *   1. Accept GET and HEAD only. This Worker is intentionally download-only.
 *   2. Parse and validate the object key and allowed file extension.
 *   3. Validate exp and sig, including the HMAC-SHA256 signature.
 *   4. Validate a single HTTP byte range when a Range request will be applied.
 *   5. Atomically reserve one request against the signed URL's Durable Object
 *      counter. The reservation happens BEFORE accessing R2, so an exhausted
 *      URL cannot continue generating R2 reads.
 *   6. Read the object (or requested byte range) from the private R2 bucket.
 *   7. Return the R2 metadata and body, while forcing private/no-store caching.
 *   8. Emit one structured log event for each authenticated signed-URL request.
 *
 * Important semantics
 *   - MAX_REQUESTS is a cumulative HTTP-request limit per signed URL, not a
 *     count of completed file downloads.
 *   - A GET, HEAD, Range GET, or retry each consumes one request.
 *   - Multiple Range requests for one file normally use the SAME signed URL;
 *     therefore all of them consume the SAME counter.
 *   - A syntactically invalid Range is rejected before consuming a request.
 *   - Once the signed URL is authenticated and the request shape is valid, the
 *     counter is consumed before R2 access. Therefore a validly signed request
 *     that later returns 404, 416, or an R2 error still consumes one request.
 *     This ordering is deliberate: it prevents over-limit requests from
 *     reaching R2. It also means the counter measures authorized attempts, not
 *     successful or fully completed downloads.
 *   - A response log records the status returned by this Worker. It does NOT
 *     prove that the remote client received the entire response body; the body
 *     is streamed by the platform after the Worker has returned the Response.
 *
 * Security and privacy decisions
 *   - R2 must remain private. Do not enable the bucket's public r2.dev URL or
 *     an R2 public custom domain. The public media.viapost.net hostname should
 *     route to this Worker, not directly to the R2 bucket.
 *   - Do not log the request URL, exp, sig, HMAC secret, raw R2 object key,
 *     client IP address, or Referer.
 *   - object_key_hash is a truncated HMAC of the object key using the signing
 *     secret and a separate log-specific prefix. It allows correlation of
 *     requests for the same key without writing the raw key to logs.
 *   - User-Agent, Range, CF-Ray, and colo are recorded in bounded fields to
 *     help diagnose platform fetch patterns. User-Agent is informational and
 *     must not be treated as an authenticated platform identity.
 *   - In Wrangler, disable invocation_logs while keeping custom Workers Logs
 *     enabled. Invocation logs can contain the request URL; this URL contains
 *     exp and sig query parameters. The custom event in this file deliberately
 *     avoids recording those query parameters.
 *
 * Required bindings / secrets
 *   BUCKET             R2 bucket binding, pointing at the PRIVATE userinfo bucket.
 *   REQUEST_COUNTERS   SQLite-backed Durable Object namespace binding.
 *   MEDIA_SIGN_SECRET  Worker secret; must match the backend signing secret.
 *   MAX_REQUESTS       Optional positive integer; defaults to 1000.
 *
 * Backend signing contract
 *   signature = lowercase_hex(HMAC_SHA256(UTF8(MEDIA_SIGN_SECRET),
 *                                         UTF8(`${key}.${exp}`)))
 *   where key is the exact decoded R2 key string and exp is Unix time in seconds.
 *   The backend and this Worker must use the exact same key normalization and
 *   secret encoding. Do not add Unicode normalization on only one side.
 *
 * Cloudflare deployment note
 *   MediaRequestCounter must be bound as a SQLite-backed Durable Object class
 *   using a Wrangler migration with new_sqlite_classes. This JavaScript file
 *   does not create the namespace binding or migration automatically.
 */

import { DurableObject } from "cloudflare:workers";

// Keep this conservative initially. Increase only after observing legitimate
// platform traffic. This is per signed URL, not per file or per user.
const DEFAULT_MAX_REQUESTS = 1_000;

// The backend currently issues URLs for up to 7200 seconds (2 hours).
// CLOCK_SKEW_SECONDS permits a small difference between backend and Worker clocks.
// Keep the backend MEDIA_PUBLISH_URL_TTL_SECONDS and this value aligned.
const MAX_URL_TTL_SECONDS = 2 * 60 * 60;
const CLOCK_SKEW_SECONDS = 60;

// Only serve file types that Viapost intends to expose through this endpoint.
// This is an allowlist, not a content inspection mechanism; the backend should
// still validate uploaded file content independently.
const ALLOWED_EXTENSIONS = new Set([
  // Images
  "jpg", "jpeg", "png", "gif", "webp",
  // Video
  "mp4", "mpeg", "mpg", "mov", "avi", "webm", "m4v",
  // Audio
  "mp3", "m4a", "aac", "ogg", "wav",
  // Documents
  "pdf",
]);

const encoder = new TextEncoder();

// CryptoKey import is relatively expensive. Reuse the imported HMAC key in a
// Worker isolate. Isolates may be restarted at any time, so this is only a
// performance cache and is never relied on for correctness or persistence.
let cachedHmacSecret = null;
let cachedHmacKeyPromise = null;

/**
 * Create a response with conservative cache/security headers.
 *
 * HEAD responses must not contain a response body. Error responses also pass
 * through this helper so they do not accidentally become cacheable.
 */
function makeResponse(request, status, body, extraHeaders = {}) {
  const headers = new Headers(extraHeaders);
  headers.set("Cache-Control", "private, no-store, max-age=0");
  headers.set("Pragma", "no-cache");
  headers.set("X-Content-Type-Options", "nosniff");

  const responseBody = request.method === "HEAD" ? null : body;
  return new Response(responseBody, { status, headers });
}

/**
 * Parse an optional positive integer Worker variable.
 *
 * Missing / empty means use the supplied default. Zero, negative numbers,
 * decimals, strings such as "abc", and values outside JavaScript's safe
 * integer range are configuration errors. We fail closed rather than silently
 * turning the request limit off or converting it to NaN.
 */
function parsePositiveInteger(value, name, defaultValue) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${name} must be a positive integer`);
  }

  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }

  return number;
}

/**
 * Convert URL.pathname into the exact R2 object key expected by the backend.
 *
 * URL.pathname is percent-encoded. Decode exactly once because the backend
 * signs the decoded R2 key. Decoding more than once can make two different URL
 * representations resolve to the same key and can break signature parity.
 *
 * Deliberately do NOT apply Unicode NFC/NFD normalization. If the backend signs
 * one Unicode representation and the Worker normalizes it differently, valid
 * signatures will fail or the wrong object key could be requested.
 *
 * Reject control characters, backslashes, empty keys, oversized keys, and
 * traversal-like path segments. These are not expected in generated Viapost
 * object keys. Keep backend key generation consistent with these restrictions.
 */
function getObjectKey(pathname) {
  const encodedPath = pathname.startsWith("/") ? pathname.slice(1) : pathname;

  let key;
  try {
    key = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }

  if (!key || encoder.encode(key).byteLength > 1_024) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(key)) return null;

  const segments = key.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }

  return key;
}

/** Return true only when the final path component has an allowed extension. */
function hasAllowedExtension(key) {
  const filename = key.slice(key.lastIndexOf("/") + 1);
  const dot = filename.lastIndexOf(".");

  if (dot <= 0 || dot === filename.length - 1) return false;
  return ALLOWED_EXTENSIONS.has(filename.slice(dot + 1).toLowerCase());
}

/**
 * Validate one HTTP byte range.
 *
 * R2 Workers API supports a single byte range. This function rejects malformed
 * and multi-range values before they reach R2. Well-formed but unsatisfiable
 * ranges (for example, a start position beyond EOF) are detected by R2 and
 * converted to HTTP 416 below.
 *
 * Accepted examples:
 *   bytes=0-1023       first 1024 bytes
 *   bytes=1024-        from byte 1024 to EOF
 *   bytes=-1024        final 1024 bytes
 *
 * Rejected examples:
 *   bytes=             empty range
 *   bytes=0-10,20-30   multiple ranges
 *   bytes=10-5         end before start
 *   bytes=-0           zero-length suffix
 */
function isValidSingleByteRange(value) {
  if (!value) return true;
  if (value.includes(",")) return false;

  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match) return false;

  const [, startText, endText] = match;
  if (!startText && !endText) return false;

  if (startText) {
    const start = Number(startText);
    if (!Number.isSafeInteger(start) || start < 0) return false;
  }

  if (endText) {
    const end = Number(endText);
    if (!Number.isSafeInteger(end) || end < 0) return false;
  }

  if (startText && endText && Number(endText) < Number(startText)) {
    return false;
  }

  if (!startText && endText && Number(endText) === 0) return false;
  return true;
}

/** Import and cache the HMAC-SHA256 key derived from the UTF-8 secret string. */
async function getHmacKey(secret) {
  if (!secret) throw new Error("MEDIA_SIGN_SECRET is missing");

  if (cachedHmacSecret !== secret || !cachedHmacKeyPromise) {
    cachedHmacSecret = secret;
    cachedHmacKeyPromise = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  }

  return cachedHmacKeyPromise;
}

/** Convert an ArrayBuffer into lowercase hexadecimal. */
function toHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Constant-time comparison for two already-validated hexadecimal strings.
 * Length is checked first because signatures are required to be exactly 64
 * lowercase hexadecimal characters before this function is called.
 */
function constantTimeHexEqual(expected, actual) {
  if (expected.length !== actual.length) return false;

  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Validate exp and sig and verify the backend's HMAC contract.
 *
 * Exactly one exp and one sig are required. Unknown query parameters are
 * rejected so the URL has one canonical shape. Do not add tracking parameters
 * to these signed media URLs unless the signing contract is deliberately
 * updated on both the backend and Worker.
 */
async function verifySignedUrl(url, key, secret) {
  const expValues = url.searchParams.getAll("exp");
  const sigValues = url.searchParams.getAll("sig");

  if (expValues.length !== 1 || sigValues.length !== 1) {
    return { ok: false, status: 403, reason: "invalid_query_parameters" };
  }

  for (const name of url.searchParams.keys()) {
    if (name !== "exp" && name !== "sig") {
      return { ok: false, status: 403, reason: "unknown_query_parameter" };
    }
  }

  const expText = expValues[0];
  const providedSignature = sigValues[0];

  if (!/^\d+$/.test(expText) || !/^[0-9a-f]{64}$/.test(providedSignature)) {
    return { ok: false, status: 403, reason: "invalid_signature_format" };
  }

  const exp = Number(expText);
  if (!Number.isSafeInteger(exp)) {
    return { ok: false, status: 403, reason: "invalid_expiry" };
  }

  const now = Math.floor(Date.now() / 1_000);
  if (exp <= now) {
    return { ok: false, status: 410, reason: "url_expired" };
  }

  if (exp > now + MAX_URL_TTL_SECONDS + CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 403, reason: "url_ttl_too_long" };
  }

  const cryptoKey = await getHmacKey(secret);
  const expectedBytes = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(`${key}.${expText}`),
  );
  const expectedSignature = toHex(expectedBytes);

  if (!constantTimeHexEqual(expectedSignature, providedSignature)) {
    return { ok: false, status: 403, reason: "signature_mismatch" };
  }

  return { ok: true, exp, signature: providedSignature };
}

/**
 * Produce a stable, privacy-preserving identifier for logs.
 *
 * This is a separate HMAC message domain from the signed URL itself. The raw
 * object key is never written to logs, and the logged value is not the signed
 * URL signature. The first 128 bits are retained, which is sufficient for
 * operational correlation while keeping log fields compact.
 */
async function makeObjectKeyLogHash(key, secret) {
  const cryptoKey = await getHmacKey(secret);
  const digest = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(`viapost-media-log-key-v1:${key}`),
  );
  return toHex(digest).slice(0, 32);
}

/**
 * Produce a privacy-preserving identifier for one exact signed URL.
 *
 * object_key_hash groups requests for the same R2 object across URL renewals;
 * signed_url_id groups only requests that share the same signed URL/counter.
 * This second field is necessary to distinguish a newly issued URL from
 * retries or additional Range requests made against the previous URL.
 */
async function makeSignedUrlLogId(signature, secret) {
  const cryptoKey = await getHmacKey(secret);
  const digest = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(`viapost-media-log-url-v1:${signature}`),
  );
  return toHex(digest).slice(0, 32);
}

/** Return a bounded, single-line representation of an untrusted header value. */
function boundedHeader(value, maxLength) {
  if (value === null || value === undefined) return null;
  return String(value).replace(/[\r\n\u0000]/g, "").slice(0, maxLength);
}

/**
 * Consume one request from the strongly consistent counter for this signed URL.
 *
 * The Durable Object ID is derived from the signature, so all requests using
 * the same signed URL (including different Range headers and retries) reach
 * the same counter. A URL reissued with a different exp has a different sig
 * and therefore starts a new counter.
 */
async function consumeRequest(env, signature, exp, maxRequests) {
  if (!env.REQUEST_COUNTERS) {
    throw new Error("REQUEST_COUNTERS Durable Object binding is missing");
  }

  const id = env.REQUEST_COUNTERS.idFromName(`media-url-v1:${signature}`);
  const stub = env.REQUEST_COUNTERS.get(id);

  const counterResponse = await stub.fetch("https://counter.internal/consume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ exp, maxRequests }),
  });

  if (!counterResponse.ok) {
    throw new Error(`Request counter returned HTTP ${counterResponse.status}`);
  }

  const result = await counterResponse.json();
  if (
    typeof result?.allowed !== "boolean" ||
    !Number.isSafeInteger(result?.count) ||
    result.count < 0
  ) {
    throw new Error("Invalid response from request counter");
  }

  return result;
}

/**
 * Build the response headers from R2 metadata.
 *
 * writeHttpMetadata copies supported R2 HTTP metadata such as Content-Type,
 * Content-Disposition, Content-Encoding, and Cache-Control. We intentionally
 * overwrite Cache-Control AFTER this call, so an object's stored metadata can
 * never make the Worker response publicly cacheable.
 */
function createObjectHeaders(object, isPartial, rangeOffset, rangeLength) {
  const headers = new Headers();
  object.writeHttpMetadata(headers);

  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/octet-stream");
  }

  if (object.httpEtag) {
    headers.set("ETag", object.httpEtag);
  }

  if (object.uploaded instanceof Date) {
    headers.set("Last-Modified", object.uploaded.toUTCString());
  }

  headers.set("Accept-Ranges", "bytes");
  headers.set("X-Content-Type-Options", "nosniff");

  if (isPartial) {
    headers.set("Content-Length", String(rangeLength));
    headers.set(
      "Content-Range",
      `bytes ${rangeOffset}-${rangeOffset + rangeLength - 1}/${object.size}`,
    );
  } else {
    headers.set("Content-Length", String(object.size));
    headers.delete("Content-Range");
  }

  // Force the private response policy after copying R2's metadata.
  headers.set("Cache-Control", "private, no-store, max-age=0");
  headers.set("Pragma", "no-cache");

  return headers;
}

/**
 * Cloudflare R2 Workers API documents InvalidRange as error code 10039, exposed
 * as an Error whose message ends in "(10039)". Keep the instanceof check to
 * avoid accidentally treating arbitrary thrown values as R2 range errors.
 */
function isUnsatisfiableRangeError(error) {
  return error instanceof Error && error.message.endsWith("(10039)");
}

/**
 * Durable Object calls are internal service calls, but still validate their
 * payload. This function intentionally does not log exp, signature, or object
 * key; the Worker emits the user-facing structured request log instead.
 */
function isValidCounterPayload(exp, maxRequests) {
  return (
    Number.isSafeInteger(exp) &&
    Number.isSafeInteger(maxRequests) &&
    maxRequests >= 1 &&
    exp > Math.floor(Date.now() / 1_000)
  );
}

export default {
  async fetch(request, env) {
    const startedAt = Date.now();
    const requestUrl = new URL(request.url);

    // These are populated only after a URL has passed HMAC authentication.
    // This avoids logging details about arbitrary unauthenticated requests.
    let logContext = null;
    let logWritten = false;
    let counterResult = null;
    let objectSize = null;

    /**
     * Emit one structured event for an authenticated signed-URL request.
     * Cloudflare Workers Logs can index object fields when console.log receives
     * an object. The event records a response decision, not body-completion.
     */
    const logRequest = (responseStatus, outcome, additionalFields = {}) => {
      if (!logContext || logWritten) return;
      logWritten = true;

      console.log({
        event: "viapost_media_request",
        timestamp: new Date().toISOString(),
        ...logContext,
        request_count: counterResult?.count ?? null,
        object_size: objectSize,
        response_status: responseStatus,
        outcome,
        duration_ms: Math.max(0, Date.now() - startedAt),
        ...additionalFields,
      });
    };

    try {
      // This endpoint deliberately serves media only. In particular, PUT,
      // POST, and DELETE are not accepted; uploads use the backend/R2 path.
      if (request.method !== "GET" && request.method !== "HEAD") {
        return makeResponse(request, 405, "Method Not Allowed", {
          Allow: "GET, HEAD",
        });
      }

      // Validate bindings before doing crypto or storage work. A configuration
      // problem is a service error (503), not a client authentication error.
      if (!env.BUCKET) {
        console.error({
          event: "viapost_media_configuration_error",
          timestamp: new Date().toISOString(),
          setting: "BUCKET",
        });
        return makeResponse(request, 503, "Service Unavailable");
      }

      if (!env.MEDIA_SIGN_SECRET) {
        console.error({
          event: "viapost_media_configuration_error",
          timestamp: new Date().toISOString(),
          setting: "MEDIA_SIGN_SECRET",
        });
        return makeResponse(request, 503, "Service Unavailable");
      }

      if (!env.REQUEST_COUNTERS) {
        console.error({
          event: "viapost_media_configuration_error",
          timestamp: new Date().toISOString(),
          setting: "REQUEST_COUNTERS",
        });
        return makeResponse(request, 503, "Service Unavailable");
      }

      let maxRequests;
      try {
        maxRequests = parsePositiveInteger(
          env.MAX_REQUESTS,
          "MAX_REQUESTS",
          DEFAULT_MAX_REQUESTS,
        );
      } catch (error) {
        // Invalid runtime configuration must fail closed. Report the setting
        // name and safe validation message, but never dump the whole env object.
        console.error({
          event: "viapost_media_configuration_error",
          timestamp: new Date().toISOString(),
          setting: "MAX_REQUESTS",
          reason: boundedHeader(error?.message ?? "invalid value", 160),
        });
        return makeResponse(request, 503, "Service Unavailable");
      }

      const key = getObjectKey(requestUrl.pathname);
      if (!key || !hasAllowedExtension(key)) {
        return makeResponse(request, 404, "Not Found");
      }

      const auth = await verifySignedUrl(
        requestUrl,
        key,
        env.MEDIA_SIGN_SECRET,
      );
      if (!auth.ok) {
        // Do not log invalid signatures or their raw URL parameters. Expired
        // and invalid links are normal events and do not consume the counter.
        return makeResponse(
          request,
          auth.status,
          auth.status === 410 ? "URL Expired" : "Forbidden",
        );
      }

      const incomingRange = request.headers.get("Range");
      const hasIfRange = request.headers.has("If-Range");

      // Match Cloudflare's documented R2 Workers example: when If-Range is
      // present, do not pass Range to R2; the full representation is returned.
      // HEAD also ignores Range because this endpoint uses HEAD for metadata.
      const applyRange =
        request.method === "GET" && Boolean(incomingRange) && !hasIfRange;

      // Create log context only after HMAC authentication succeeds. Never put
      // raw object keys, the full URL, exp, or sig into this object.
      logContext = {
        object_key_hash: await makeObjectKeyLogHash(key, env.MEDIA_SIGN_SECRET),
        signed_url_id: await makeSignedUrlLogId(auth.signature, env.MEDIA_SIGN_SECRET),
        http_method: request.method,
        range_requested: Boolean(incomingRange),
        range_header: boundedHeader(incomingRange, 128),
        range_header_truncated: Boolean(incomingRange && incomingRange.length > 128),
        range_applied: applyRange,
        if_range_present: hasIfRange,
        max_requests: maxRequests,
        request_id: boundedHeader(request.headers.get("cf-ray"), 80),
        colo: boundedHeader(request.cf?.colo ?? null, 16),
        user_agent: boundedHeader(request.headers.get("user-agent"), 160),
      };

      // Reject malformed or multi-range values before using a request slot.
      // A valid but unsatisfiable range (start >= object size) is detected by
      // R2 later and DOES consume a slot because the request is well-formed.
      if (applyRange && !isValidSingleByteRange(incomingRange)) {
        logRequest(400, "invalid_range_header");
        return makeResponse(request, 400, "Invalid Range Header");
      }

      // IMPORTANT ORDERING: reserve a counter slot before touching R2. This
      // ensures a URL at its limit cannot keep triggering R2 GET/HEAD operations.
      // Every authenticated, well-formed GET/HEAD attempt consumes one slot,
      // including requests that later return 404, 416, or 5xx from R2.
      try {
        counterResult = await consumeRequest(
          env,
          auth.signature,
          auth.exp,
          maxRequests,
        );
      } catch (error) {
        console.error({
          event: "viapost_media_counter_error",
          timestamp: new Date().toISOString(),
          object_key_hash: logContext.object_key_hash,
          http_method: request.method,
          request_id: logContext.request_id,
          error_name: boundedHeader(error?.name ?? "Error", 80),
        });
        logRequest(503, "request_counter_unavailable");
        return makeResponse(request, 503, "Request Counter Unavailable");
      }

      if (!counterResult.allowed) {
        // count is the current count (normally equal to max_requests). The DO
        // does not increment beyond the cap, so repeated blocked attempts do
        // not inflate the stored counter.
        logRequest(429, "request_limit_exceeded");
        return makeResponse(request, 429, "Request Limit Exceeded", {
          "Retry-After": String(Math.max(1, auth.exp - Math.floor(Date.now() / 1_000))),
        });
      }

      let object;

      if (request.method === "HEAD") {
        // R2 head() fetches object metadata without reading the body.
        object = await env.BUCKET.head(key);
      } else if (applyRange) {
        try {
          // Passing request.headers lets R2 parse the one supported byte range.
          object = await env.BUCKET.get(key, { range: request.headers });
        } catch (error) {
          if (!isUnsatisfiableRangeError(error)) throw error;

          // R2 uses error code 10039 for a well-formed but unsatisfiable range.
          // A HEAD read is needed only to learn the total object size for 416.
          const head = await env.BUCKET.head(key);
          if (!head) {
            logRequest(404, "object_not_found");
            return makeResponse(request, 404, "Not Found");
          }

          objectSize = head.size;
          logRequest(416, "range_not_satisfiable");
          return makeResponse(request, 416, "Range Not Satisfiable", {
            "Content-Range": `bytes */${head.size}`,
            "Accept-Ranges": "bytes",
          });
        }
      } else {
        // No Range header, HEAD ignored it, or If-Range was supplied: return the
        // complete representation. R2's body remains streamed; it is not
        // buffered in Worker memory.
        object = await env.BUCKET.get(key);
      }

      if (!object) {
        logRequest(404, "object_not_found");
        return makeResponse(request, 404, "Not Found");
      }

      objectSize = object.size;

      // R2 returns range.offset and range.length for a ranged GET. A request
      // that happens to cover the entire object is correctly returned as 200,
      // not 206, in accordance with the R2 Workers API example.
      const range = request.method === "GET" ? object.range : undefined;
      const rangeOffset = range?.offset ?? 0;
      const rangeLength = range?.length ?? object.size;
      const isPartial = Boolean(
        request.method === "GET" &&
        range &&
        (rangeOffset !== 0 || rangeLength !== object.size),
      );

      const headers = createObjectHeaders(
        object,
        isPartial,
        rangeOffset,
        rangeLength,
      );

      const status = isPartial ? 206 : 200;
      const body = request.method === "HEAD" ? null : object.body;

      logRequest(status, isPartial ? "partial_content" : "ok");
      return new Response(body, { status, headers });
    } catch (error) {
      // Avoid error.message here: infrastructure error messages can sometimes
      // contain object identifiers or request details. The structured request
      // log contains a safe key hash and the final status instead.
      console.error({
        event: "viapost_media_worker_error",
        timestamp: new Date().toISOString(),
        object_key_hash: logContext?.object_key_hash ?? null,
        http_method: request.method,
        request_id: boundedHeader(request.headers.get("cf-ray"), 80),
        error_name: boundedHeader(error?.name ?? "Error", 80),
      });

      logRequest(500, "internal_error");
      return makeResponse(request, 500, "Internal Server Error");
    }
  },
};

/**
 * SQLite-backed Durable Object: one instance per signed media URL.
 *
 * Why Durable Objects instead of Workers KV?
 *   Workers KV is eventually consistent and read-modify-write counters can
 *   lose increments under concurrency. A URL may receive many parallel Range
 *   requests, so the counter must serialize the check-and-increment operation.
 *   A Durable Object provides a single coordination point for its ID, and its
 *   SQLite transaction makes the limit check and increment atomic.
 *
 * Why one Durable Object per signed URL?
 *   `idFromName("media-url-v1:" + signature)` sends all requests for that exact
 *   signed URL to the same counter. Separate signatures (for example, a URL
 *   reissued with a new expiration time) use separate counters. This is a URL
 *   budget, not a permanent per-object quota.
 *
 * Cleanup
 *   The DO schedules an alarm for exp + 60 seconds on first use. The Worker
 *   rejects the URL after exp, so the extra minute is only a cleanup margin.
 *   Once the alarm fires, the alarm is cleared and Durable Object storage is
 *   fully released with deleteAll(). Deleting only the counter row would
 *   leave the Durable Object's storage allocation in place.
 */
export class MediaRequestCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    // Creating the table is idempotent and safe across restarts/deployments.
    // The DO must be configured with the SQLite storage backend in Wrangler.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS request_counter (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        request_count INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || path !== "/consume") {
      return new Response("Not Found", { status: 404 });
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const exp = Number(payload?.exp);
    const maxRequests = Number(payload?.maxRequests);
    if (!isValidCounterPayload(exp, maxRequests)) {
      return Response.json({ error: "Invalid counter parameters" }, { status: 400 });
    }

    // Schedule expiration cleanup before inserting the first row. If setting
    // the alarm fails, fail closed and do not authorize an untracked counter.
    // Concurrent first requests may both schedule the same alarm; that is safe.
    const existingRows = this.ctx.storage.sql
      .exec("SELECT request_count, expires_at FROM request_counter WHERE id = 1")
      .toArray();

    if (existingRows.length === 0) {
      try {
        await this.ctx.storage.setAlarm((exp + CLOCK_SKEW_SECONDS) * 1_000);
      } catch (error) {
        console.error({
          event: "viapost_media_counter_alarm_error",
          timestamp: new Date().toISOString(),
          error_name: boundedHeader(error?.name ?? "Error", 80),
        });
        return Response.json({ error: "Counter cleanup unavailable" }, { status: 503 });
      }
    }

    try {
      // transactionSync runs the read/check/increment sequence atomically.
      // The callback must remain synchronous: do not await inside it.
      const result = this.ctx.storage.transactionSync(() => {
        const rows = this.ctx.storage.sql
          .exec("SELECT request_count, expires_at FROM request_counter WHERE id = 1")
          .toArray();
        const current = rows[0];

        // A signature-derived DO should always map to one exp. A mismatch
        // indicates a programming/configuration error; do not treat it as a
        // normal quota denial.
        if (current && Number(current.expires_at) !== exp) {
          return { internalError: "counter_expiry_mismatch" };
        }

        const count = current ? Number(current.request_count) : 0;
        if (!Number.isSafeInteger(count) || count < 0) {
          return { internalError: "invalid_stored_counter" };
        }

        // Do not increment after the cap. The count returned for a denied
        // request is the current count, normally equal to maxRequests.
        if (count >= maxRequests) {
          return { allowed: false, count };
        }

        const nextCount = count + 1;
        if (current) {
          this.ctx.storage.sql.exec(
            "UPDATE request_counter SET request_count = ? WHERE id = 1",
            nextCount,
          );
        } else {
          this.ctx.storage.sql.exec(
            "INSERT INTO request_counter (id, request_count, expires_at) VALUES (1, ?, ?)",
            nextCount,
            exp,
          );
        }

        return { allowed: true, count: nextCount };
      });

      if (result.internalError) {
        console.error({
          event: "viapost_media_counter_integrity_error",
          timestamp: new Date().toISOString(),
          reason: result.internalError,
        });
        return Response.json({ error: "Counter integrity error" }, { status: 500 });
      }

      return Response.json(result, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    } catch (error) {
      console.error({
        event: "viapost_media_counter_storage_error",
        timestamp: new Date().toISOString(),
        error_name: boundedHeader(error?.name ?? "Error", 80),
      });
      return Response.json({ error: "Counter unavailable" }, { status: 503 });
    }
  }

  async alarm() {
    console.log({
      event: "viapost_media_counter_cleanup_started",
      timestamp: new Date().toISOString(),
    });

    // The signed URL is already expired. Clear the alarm and release the
    // entire Durable Object storage allocation, not just the counter row.
    // Deleting only the row leaves the DO storage in place and accumulates
    // one allocated storage per expired signed URL.
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();

    console.log({
      event: "viapost_media_counter_cleanup_completed",
      timestamp: new Date().toISOString(),
    });
  }
}
