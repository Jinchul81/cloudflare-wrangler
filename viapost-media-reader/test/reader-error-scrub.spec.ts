// Slice 77 — Reader `errorMessage` scrubbing parity (Slice 62 residual).
//
// Slice 62 §1C/§4 recorded that `logReaderError` (`src/index.ts:50` sink,
// call `:202`) passes `error.message` verbatim into the
// `media.reader.unhandled_error` payload, unlike the Gateway Slice 31
// scrub (`[redacted]` wholesale replacement). Captured paths carried no
// identity/key, but deployed R2 messages are UNVERIFIED — a key-, URL-,
// or secret-bearing message would leak into Workers Logs verbatim.
//
// This file pins the scrub on the ACTUAL emit path (the inlined logger in
// `src/index.ts`, used by the fetch() wrapper), reusing the Slice 62
// throwing-`MEDIA_BUCKET.get` harness. Scope per brief: assertions are on
// the `media.reader.unhandled_error` PAYLOAD's `errorMessage` only — the
// fix applies in `logReaderError` ONLY (completed-event path and the
// Slice 30 invalid-threshold operator logs are untouched by design, and
// the bucket-get failure `console.error` prefix line keeps its message).
//
// Scrub convention matches Gateway Slice 31 exactly: whole message →
// "[redacted]" when a detector matches; clean messages verbatim;
// errorCode always retained. Reader extends the Gateway detectors with
// key-like paths (raw + percent-encoded) and bare long opaque tokens,
// which are the brief's (a)/(c) pins and Gateway's documented
// false-negative class.
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ORIGINAL_KEY = "user/tenant-1/media-original.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const VALID_FP = "fp-test-00000000000000000000000000000000";
const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";
const THRESHOLD_ENV = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

// 48-char mixed-case/digit opaque token (no assignment shape, no slashes):
// only the bare-long-token detector can catch it.
const LONG_TOKEN = "s3cr3tT0k3nValueAb3dEf7hJk9MnP2qRs5TuV8wXyZ0123";
const SIGNATURE_MARKER = "SIGNATUREMARKER77";
const QUERY_TOKEN_MARKER = "querytokenMARKER88";
const STRING_THROW_MARKER = "STRINGMARKER77";

function gatewayContext(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "X-Gateway-Grant-Fingerprint": VALID_FP,
    "X-Gateway-Grant-Uuid": VALID_UUID,
    ...extra,
  };
}

type Call = { method: "log" | "warn" | "error"; args: unknown[] };
type Payload = Record<string, unknown>;

/** Capture every console.* call (objects AND raw strings), Slice 62 pattern. */
function captureAll(): { calls: Call[]; stop: () => void } {
  const calls: Call[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
    }),
  );
  return { calls, stop: () => spies.forEach((s) => s.mockRestore()) };
}

function payloads(calls: Call[], event: string): Payload[] {
  const out: Payload[] = [];
  for (const c of calls) {
    for (const a of c.args) {
      if (a && typeof a === "object" && (a as Payload).event === event) out.push(a as Payload);
    }
  }
  return out;
}

describe("Slice 77 Reader errorMessage scrub — unhandled_error payload pins", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  let origThreshold: unknown;

  beforeEach(async () => {
    origThreshold = (env as Record<string, unknown>)[THRESHOLD_ENV];
    delete (env as Record<string, unknown>)[THRESHOLD_ENV]; // unset = pure CACHE_FIRST
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origThreshold === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
    else (env as Record<string, unknown>)[THRESHOLD_ENV] = origThreshold;
  });

  /**
   * Throw `thrown` from MEDIA_BUCKET.get (Slice 62 harness), run one GET,
   * and return the captured `media.reader.unhandled_error` payloads plus
   * the resolved response status (null when SELF surfaces the rethrow).
   */
  async function runBucketThrow(
    thrown: unknown,
    requestId: string,
  ): Promise<{ errors: Payload[]; status: number | null }> {
    const bucket = env.MEDIA_BUCKET as unknown as Record<string, unknown>;
    const originalGet = bucket.get;
    expect(typeof originalGet).toBe("function"); // anti-vacuity: wrap is live
    bucket.get = async () => {
      throw thrown;
    };
    const cap = captureAll();
    let status: number | null = null;
    try {
      try {
        const res = await SELF.fetch(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": requestId }) });
        status = res.status;
        await res.arrayBuffer().catch(() => undefined);
      } catch {
        // SELF may surface the worker rethrow as a rejection; the captured
        // unhandled_error payload is the surface under pin either way.
      }
    } finally {
      cap.stop();
      bucket.get = originalGet;
    }
    return { errors: payloads(cap.calls, "media.reader.unhandled_error"), status };
  }

  function expectScrubbed(errors: Payload[], requestId: string, forbidden: string[]): void {
    // Anti-vacuity: the failure path really emitted exactly one payload.
    expect(errors, requestId).toHaveLength(1);
    const p = errors[0];
    expect(p.event).toBe("media.reader.unhandled_error");
    expect(p.requestId).toBe(requestId);
    expect(p.errorCode).toBe("READER_INTERNAL"); // scrub keeps errorCode (Slice 31)
    expect(p.errorMessage).toBe("[redacted]"); // Gateway Slice 31 wording, verbatim
    const serialized = JSON.stringify(p);
    for (const f of forbidden) expect(serialized, requestId).not.toContain(f);
  }

  it("(a) raw object key embedded in the error message is scrubbed wholesale", async () => {
    const rid = "slice77-req-key";
    const { errors } = await runBucketThrow(
      new Error(`R2 get failed for object ${ORIGINAL_KEY} (access denied)`),
      rid,
    );
    expectScrubbed(errors, rid, [ORIGINAL_KEY, encodeURIComponent(ORIGINAL_KEY), "tenant-1"]);
  });

  it("(b) URL with query string + signature-shaped token is scrubbed wholesale", async () => {
    const rid = "slice77-req-url";
    const url = `https://media.test/objects/${encodeURIComponent(ORIGINAL_KEY)}?token=${QUERY_TOKEN_MARKER}&X-Amz-Signature=${SIGNATURE_MARKER}`;
    const { errors } = await runBucketThrow(new Error(`GET ${url} failed with 403`), rid);
    expectScrubbed(errors, rid, [
      SIGNATURE_MARKER,
      QUERY_TOKEN_MARKER,
      "media.test",
      "https://",
      encodeURIComponent(ORIGINAL_KEY),
    ]);
  });

  it("(c1) secret assignment with a long token is scrubbed (Gateway Slice 31 parity)", async () => {
    const rid = "slice77-req-assignment";
    expect(LONG_TOKEN.length).toBeGreaterThanOrEqual(40); // anti-vacuity on the fixture
    const { errors } = await runBucketThrow(new Error(`hmac=${LONG_TOKEN} mismatch`), rid);
    expectScrubbed(errors, rid, [LONG_TOKEN]);
  });

  it("(c2) bare long opaque token (no assignment shape) is scrubbed (Reader extension)", async () => {
    const rid = "slice77-req-bare-token";
    const { errors } = await runBucketThrow(new Error(`upstream rejected ${LONG_TOKEN} with 401`), rid);
    expectScrubbed(errors, rid, [LONG_TOKEN]);
  });

  it.each([
    ["R2 object not found for media"],
    ["boom-slice77-generic failure"],
  ])("benign generic message passes through unchanged: %s", async (message) => {
    const rid = `slice77-req-benign-${message.replace(/[^a-z0-9]+/gi, "-")}`;
    const { errors } = await runBucketThrow(new Error(message), rid);
    expect(errors, rid).toHaveLength(1);
    const p = errors[0];
    expect(p.event).toBe("media.reader.unhandled_error");
    expect(p.requestId).toBe(rid);
    expect(p.errorCode).toBe("READER_INTERNAL");
    // No over-scrub of operator-useful text (Slice 31 clean-passthrough parity).
    expect(p.errorMessage).toBe(message);
  });

  it("non-Error string throw is scrubbed without a secondary throw", async () => {
    const rid = "slice77-req-string-throw";
    const { errors } = await runBucketThrow(`boom token=${STRING_THROW_MARKER} failed`, rid);
    expectScrubbed(errors, rid, [STRING_THROW_MARKER]);
  });

  it("non-Error object throw is handled without a secondary throw", async () => {
    const rid = "slice77-req-object-throw";
    const { errors } = await runBucketThrow({ code: "SLICE77OBJ" }, rid);
    expect(errors, rid).toHaveLength(1);
    const p = errors[0];
    expect(p.event).toBe("media.reader.unhandled_error");
    expect(p.requestId).toBe(rid);
    expect(p.errorCode).toBe("READER_INTERNAL");
    // String(plain object) semantics preserved; no detector matches.
    expect(p.errorMessage).toBe("[object Object]");
  });

  it("non-Error object whose String() is secret-bearing is scrubbed", async () => {
    const rid = "slice77-req-object-tostring";
    const dirty = {
      toString: () => `authorization: Bearer ${STRING_THROW_MARKER}`,
    };
    const { errors } = await runBucketThrow(dirty, rid);
    expectScrubbed(errors, rid, [STRING_THROW_MARKER, "Bearer"]);
  });

  it("10039 branch ordering: raw-message check still maps to 416, no unhandled_error", async () => {
    // The 10039→416 branch in handle() inspects the RAW message before the
    // error is rethrown to logReaderError — pin that scrubbing (which runs
    // only in the logger) cannot disturb it.
    const rid = "slice77-req-10039";
    const { errors, status } = await runBucketThrow(new Error("range unsatisfiable (10039)"), rid);
    expect(status).toBe(416);
    expect(errors).toHaveLength(0);
  });
});
