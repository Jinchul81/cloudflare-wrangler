// Slice 112 — Reader `media.reader.unhandled_error` surface audit + pins
// (Slice 97 residual; Slice 77/62 precedent).
//
// AUDIT SUMMARY (full table in slice112-reader-unhandled-error-report.md):
// Every `handle()` throw in src/index.ts reaches the fetch() catch
// (`src/index.ts:243-255`), which emits exactly one
// `media.reader.unhandled_error` via `logReaderError` (Slice 77-scrubbed
// `errorMessage`) and then RETHROWS the original error — in this harness
// SELF.fetch rejects (status stays null), no Response is produced.
// Catalog status: `media.reader.unhandled_error` IS cataloged in Gateway
// Slice 82 `EXPECTED_READER_EVENTS` (test/event-catalog-completeness.spec.ts);
// Slice 97 excluded it from its 26-event baseline inventory only because it
// carries no cache/byte inputs.
//
// This file pins the paths Slice 77 did NOT cover (it pinned only the
// bucket-`get` throw site rethrown at src/index.ts:541):
//   - every `MEDIA_BUCKET.head` await site that escapes `handle()` with no
//     local catch: If-None-Match probe (:343), HEAD probe (:366), valid-
//     threshold probe (:422), If-Range probe (:455), unsatisfiable-range
//     probe (:482), and the 10039-branch head (:521, throws out of the
//     bucket-get catch block);
//   - the bucket-`get` site (:503) re-pinned here with an ALL-console
//     cleanliness assertion (Slice 77 asserted the structured payload only;
//     the preceding `console.error("[Media Reader] bucket get failed", …)`
//     line at :516 carried the RAW message — DEFECT cell below, fixed by
//     routing that line through the same `readerErrorMessage` scrub);
//   - non-Error throw shapes through the head site: dirty string, plain
//     object, dirty-toString object (characterization: Slice 77-scrubbed
//     payload), plus exotic shapes — null-prototype object and
//     throwing-toString object — that secondary-throw at the fetch-catch
//     span lines (:251-253, raw `String(error)`) BEFORE `logReaderError`
//     runs, silently dropping the unhandled_error payload — DEFECT cells
//     below, fixed by computing the span message via `readerErrorMessage`
//     (safe String + wholesale scrub) instead of raw `String(error)`.
// A null-prototype throw through the bucket-`get` site additionally proves
// the :516 line must use the safe extraction (it evaluates `String(error)`
// first on that path).
//
// Reader has no `cache.put` / `caches.default` / `ctx.waitUntil` call
// (grep-verified): the Workers Cache surface is the platform, keyed by the
// response URL/headers — there is no cache API call site to throw.
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ORIGINAL_KEY = "user/tenant-1/media-original.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const VALID_FP = "fp-test-00000000000000000000000000000000";
const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";
const THRESHOLD_ENV = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

// Slice 77 message classes, re-used verbatim.
const LONG_TOKEN = "s3cr3tT0k3nValueAb3dEf7hJk9MnP2qRs5TuV8wXyZ0123";
const SIGNATURE_MARKER = "SIGNATUREMARKER112";
const QUERY_TOKEN_MARKER = "querytokenMARKER112";
const STRING_THROW_MARKER = "STRINGMARKER112";

function gatewayContext(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "X-Gateway-Grant-Fingerprint": VALID_FP,
    "X-Gateway-Grant-Uuid": VALID_UUID,
    ...extra,
  };
}

type Call = { method: "log" | "warn" | "error"; args: unknown[] };
type Payload = Record<string, unknown>;

/** Capture every console.* call (objects AND raw strings), Slice 62/77 pattern. */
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

/** Serialize every captured arg (_slice62 pattern) so markers in ANY console shape fail. */
function serializeCalls(calls: Call[]): string {
  return calls
    .map((c) =>
      c.args
        .map((a) => {
          if (typeof a === "string") return a;
          if (a instanceof Error) return String(a);
          const s = JSON.stringify(a);
          return s === undefined ? String(a) : s;
        })
        .join(" "),
    )
    .join("\n");
}

// Exact unhandled_error field set emitted by logReaderError
// (src/index.ts:79-95): {...event, service, errorMessage} (+ traceId iff an
// active span carries a non-zero traceId — locally absent in every capture
// this harness class produces, Slice 62 §1.B; pinned exact below and the
// traceId allowance documented in the report).
const UNHANDLED_CORE_FIELDS = ["durationMs", "errorCode", "errorMessage", "event", "requestId", "service"] as const;

describe("Slice 112 Reader unhandled_error surface — escaping head/get throw paths", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  let origThreshold: unknown;

  beforeEach(async () => {
    origThreshold = (env as Record<string, unknown>)[THRESHOLD_ENV];
    delete (env as Record<string, unknown>)[THRESHOLD_ENV]; // unset = pure CACHE_FIRST unless a cell sets it
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origThreshold === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
    else (env as Record<string, unknown>)[THRESHOLD_ENV] = origThreshold;
  });

  interface RunResult {
    calls: Call[];
    errors: Payload[];
    rejected: boolean;
    status: number | null;
  }

  /** Run one request under pre-installed bucket stubs; capture all console. */
  async function runRequest(
    url: string,
    init: { method?: string; headers: Record<string, string> },
  ): Promise<RunResult> {
    const cap = captureAll();
    let rejected = false;
    let status: number | null = null;
    try {
      const res = await SELF.fetch(url, init);
      status = res.status;
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      // The fetch() catch rethrows the original error (src/index.ts:255):
      // SELF surfaces the worker throw as a rejection. The captured
      // unhandled_error payload is the pinned surface either way; the
      // rejection itself is asserted in expectUnhandled.
      rejected = true;
    } finally {
      cap.stop();
    }
    return { calls: cap.calls, errors: payloads(cap.calls, "media.reader.unhandled_error"), rejected, status };
  }

  function stubHeadThrow(thrown: unknown): () => void {
    const bucket = env.MEDIA_BUCKET as unknown as Record<string, unknown>;
    const originalHead = bucket.head;
    expect(typeof originalHead).toBe("function"); // anti-vacuity: wrap is live
    bucket.head = async () => {
      throw thrown;
    };
    return () => {
      bucket.head = originalHead;
    };
  }

  function stubGetThrow(thrown: unknown): () => void {
    const bucket = env.MEDIA_BUCKET as unknown as Record<string, unknown>;
    const originalGet = bucket.get;
    expect(typeof originalGet).toBe("function"); // anti-vacuity: wrap is live
    bucket.get = async () => {
      throw thrown;
    };
    return () => {
      bucket.get = originalGet;
    };
  }

  /**
   * Shared unhandled-surface assertions: exactly one scrubbed/expected
   * payload with the exact field set, no completed event, SELF rejected
   * (rethrow contract pinned actual), and no marker in ANY console arg.
   */
  function expectUnhandled(r: RunResult, rid: string, expectedMessage: string, markers: string[]): void {
    expect(r.rejected, rid).toBe(true);
    expect(r.status, rid).toBeNull();
    expect(r.errors, rid).toHaveLength(1);
    const p = r.errors[0];
    expect(p.event).toBe("media.reader.unhandled_error");
    expect(p.requestId).toBe(rid);
    expect(p.errorCode).toBe("READER_INTERNAL");
    expect(p.service).toBe("viapost-media-reader");
    expect(typeof p.durationMs).toBe("number");
    expect(p.durationMs as number).toBeGreaterThanOrEqual(0);
    expect(p.errorMessage).toBe(expectedMessage);
    expect(Object.keys(p).sort()).toEqual([...UNHANDLED_CORE_FIELDS]);
    expect(payloads(r.calls, "media.reader.completed"), rid).toHaveLength(0);
    const serialized = serializeCalls(r.calls);
    for (const m of markers) expect(serialized, rid).not.toContain(m);
  }

  const KEY_DIRTY = () => new Error(`R2 failed for object ${ORIGINAL_KEY} (access denied)`);

  // ---- head() sites (no local catch; escape straight to fetch catch) ----

  it("If-None-Match head (:343) throw -> one scrubbed unhandled_error, exact fields, all-console clean", async () => {
    const rid = "slice112-req-ifnone";
    const restore = stubHeadThrow(KEY_DIRTY());
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": rid, "If-None-Match": '"etag-x"' }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [ORIGINAL_KEY, encodeURIComponent(ORIGINAL_KEY), "tenant-1"]);
  });

  it("HEAD head (:366) throw with URL+signature message -> scrubbed wholesale", async () => {
    const rid = "slice112-req-head";
    const url = `https://media.test/objects/${encodeURIComponent(ORIGINAL_KEY)}?token=${QUERY_TOKEN_MARKER}&X-Amz-Signature=${SIGNATURE_MARKER}`;
    const restore = stubHeadThrow(new Error(`HEAD ${url} failed with 403`));
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [SIGNATURE_MARKER, QUERY_TOKEN_MARKER, encodeURIComponent(ORIGINAL_KEY)]);
  });

  it("valid-threshold probe head (:422) throw -> scrubbed wholesale", async () => {
    const rid = "slice112-req-threshold";
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "512"; // valid -> probe head() before get()
    const restore = stubHeadThrow(new Error(`hmac=${LONG_TOKEN} mismatch`));
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expect(LONG_TOKEN.length).toBeGreaterThanOrEqual(40); // anti-vacuity on the fixture
    expectUnhandled(r!, rid, "[redacted]", [LONG_TOKEN]);
  });

  it("If-Range probe head (:455) throw -> scrubbed wholesale", async () => {
    const rid = "slice112-req-ifrange";
    const restore = stubHeadThrow(new Error(`upstream rejected ${LONG_TOKEN} with 401`));
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, {
        headers: gatewayContext({ "X-Request-Id": rid, "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=0-9", "If-Range": '"etag-x"' }),
      });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [LONG_TOKEN]);
  });

  it("unsatisfiable-range probe head (:482) throw -> scrubbed wholesale", async () => {
    const rid = "slice112-req-rangeprobe";
    const restore = stubHeadThrow(KEY_DIRTY());
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, {
        headers: gatewayContext({ "X-Request-Id": rid, "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=999-1000" }),
      });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [ORIGINAL_KEY, encodeURIComponent(ORIGINAL_KEY), "tenant-1"]);
  });

  // ---- bucket get() sites ----

  it("bucket get (:503->:541) throw: payload scrubbed AND bucket-failure line carries no raw message (DEFECT cell)", async () => {
    const rid = "slice112-req-getdirty";
    const restore = stubGetThrow(KEY_DIRTY());
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    // Anti-vacuity: the failure line really logged (Slice 62 pin).
    expect(serializeCalls(r!.calls)).toContain("bucket get failed");
    expectUnhandled(r!, rid, "[redacted]", [ORIGINAL_KEY, encodeURIComponent(ORIGINAL_KEY), "tenant-1"]);
  });

  it("10039-branch head (:521) throw escapes the get catch -> scrubbed unhandled_error, no 416", async () => {
    const rid = "slice112-req-10039head";
    const restoreGet = stubGetThrow(new Error("range unsatisfiable (10039)"));
    const restoreHead = stubHeadThrow(KEY_DIRTY());
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, {
        headers: gatewayContext({ "X-Request-Id": rid, "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=999-1000" }),
      });
    } finally {
      restoreHead();
      restoreGet();
    }
    expectUnhandled(r!, rid, "[redacted]", [ORIGINAL_KEY, encodeURIComponent(ORIGINAL_KEY), "tenant-1"]);
  });

  // ---- non-Error throw shapes through the HEAD head site (:366) ----

  it("non-Error string throw via head scrubbed wholesale", async () => {
    const rid = "slice112-req-headstring";
    const restore = stubHeadThrow(`boom token=${STRING_THROW_MARKER} failed`);
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [STRING_THROW_MARKER]);
  });

  it("non-Error plain-object throw via head handled without secondary throw", async () => {
    const rid = "slice112-req-headobject";
    const restore = stubHeadThrow({ code: "SLICE112OBJ" });
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[object Object]", []);
  });

  it("non-Error dirty-toString object via head scrubbed wholesale", async () => {
    const rid = "slice112-req-headdirtytostring";
    const dirty = { toString: () => `authorization: Bearer ${STRING_THROW_MARKER}` };
    const restore = stubHeadThrow(dirty);
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", [STRING_THROW_MARKER, "Bearer"]);
  });

  it("exotic null-prototype throw via head still emits one [redacted] unhandled_error (DEFECT cell: span String() bypass)", async () => {
    const rid = "slice112-req-headnullproto";
    const exotic: unknown = Object.create(null);
    const restore = stubHeadThrow(exotic);
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", []);
  });

  it("exotic throwing-toString throw via head still emits one [redacted] unhandled_error (DEFECT cell)", async () => {
    const rid = "slice112-req-headthrowing";
    const exotic = {
      toString: () => {
        throw new Error("toString-boom-slice112");
      },
    };
    const restore = stubHeadThrow(exotic);
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", ["toString-boom-slice112"]);
  });

  it("exotic null-prototype throw via bucket get still emits one [redacted] unhandled_error (DEFECT cell: bucket-line String() bypass)", async () => {
    const rid = "slice112-req-getnullproto";
    const exotic: unknown = Object.create(null);
    const restore = stubGetThrow(exotic);
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, "[redacted]", []);
  });

  it("benign Error via head passes through verbatim (no over-scrub guard)", async () => {
    const rid = "slice112-req-headbenign";
    const message = "boom-slice112-generic failure";
    const restore = stubHeadThrow(new Error(message));
    let r: RunResult;
    try {
      r = await runRequest(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) });
    } finally {
      restore();
    }
    expectUnhandled(r!, rid, message, []);
  });
});
