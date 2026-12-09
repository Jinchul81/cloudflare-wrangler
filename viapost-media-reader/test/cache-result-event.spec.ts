// Slice 62 — Reader `media.reader.cache_result` payload audit + identity
// pins (test-first).
//
// PREMISE CORRECTION (verified by grep this slice): the Reader worker does
// NOT emit `media.reader.cache_result` anywhere in src/. That event is
// emitted by the GATEWAY proxy (`viapost-media-gateway/src/services/
// reader-service.ts`, raw `console.log` object) — see the companion pins
// in the Gateway repo (`test/cache-result-event.spec.ts`). The Reader's
// own per-request structured event is `media.reader.completed`, emitted
// via the inlined `logReaderEvent` at `src/index.ts` fetch() wrapper.
//
// This file therefore pins, for the Reader standalone surface:
//   1. ZERO `media.reader.cache_result` payloads per Reader request on
//      every audited path (GET 200 cache-first, HEAD, 206 direct, 404,
//      400 malformed, 403 context) — the event does not originate here.
//   2. Exactly ONE `media.reader.completed` payload per request on those
//      paths (handle() returns normally; fetch() logs once), whose field
//      SET is exactly {event, requestId, status, outcome, durationMs,
//      service} (+ optional traceId from the active span, the sole
//      inlined-logger addition) — no tenant/user/grant/token/IP/provider
//      or object-key field can appear, and no captured console argument
//      (object or string) serializes any identity marker.
//   3. Garbage (non-empty) grant-context values emit the IDENTICAL field
//      set as a normal context (Slice 33 parity, extended to logs):
//      fp/uuid values are never read into the payload.
//   4. The bucket-get failure path must not log the raw object key
//      (storage-path leak; Reader logger contract: "NEVER log: R2 object
//      keys"). RED first: pre-fix `index.ts` logs
//      `console.error("[Media Reader] bucket get failed for key:", objectKey, …)`.
import { env, SELF } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ORIGINAL_KEY = "user/tenant-1/media-original.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const VALID_FP = "fp-test-00000000000000000000000000000000";
const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";
const IP_MARKER = "203.0.113.62";
const THRESHOLD_ENV = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

function gatewayContext(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "X-Gateway-Grant-Fingerprint": VALID_FP,
    "X-Gateway-Grant-Uuid": VALID_UUID,
    "X-Gateway-Client-Ip": IP_MARKER,
    ...extra,
  };
}

type Call = { method: "log" | "warn" | "error"; args: unknown[] };
type Payload = Record<string, unknown>;

/** Capture every console.* call (objects AND raw strings). */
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

/** Serialize every captured arg (strings verbatim; objects via JSON;
 *  Errors via String()) so identity markers in ANY console shape fail. */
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

function expectNoMarkers(serialized: string, markers: string[]): void {
  for (const m of markers) expect(serialized).not.toContain(m);
}

const IDENTITY_MARKERS = [
  ORIGINAL_KEY,
  encodeURIComponent(ORIGINAL_KEY),
  VALID_FP,
  VALID_UUID,
  IP_MARKER,
  "tenant-1",
] as const;

const COMPLETED_CORE_FIELDS = ["durationMs", "event", "outcome", "requestId", "service", "status"] as const;
/** traceId is the sole optional addition (active-span context). */
const COMPLETED_ALLOWED_FIELDS = new Set([...COMPLETED_CORE_FIELDS, "traceId"]);

describe("Slice 62 Reader cache_result audit — completed payload pins", () => {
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

  const scenarios: Array<{
    label: string;
    run: (requestId: string) => Promise<Response>;
    status: number;
    outcome: string;
  }> = [
    {
      label: "GET 200 cache-first",
      run: (rid) => SELF.fetch(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": rid }) }),
      status: 200,
      outcome: "READER_COMPLETED",
    },
    {
      label: "HEAD 200",
      run: (rid) =>
        SELF.fetch(OBJECT_URL, { method: "HEAD", headers: gatewayContext({ "X-Request-Id": rid }) }),
      status: 200,
      outcome: "READER_COMPLETED",
    },
    {
      label: "206 direct (R2_ONLY + Range)",
      run: (rid) =>
        SELF.fetch(OBJECT_URL, {
          headers: gatewayContext({ "X-Request-Id": rid, "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=0-9" }),
        }),
      status: 206,
      outcome: "READER_COMPLETED",
    },
    {
      label: "404 missing object",
      run: (rid) =>
        SELF.fetch(`https://reader.internal/objects/${encodeURIComponent("user/does-not-exist.mp4")}`, {
          headers: gatewayContext({ "X-Request-Id": rid }),
        }),
      status: 404,
      outcome: "READER_ERROR",
    },
    {
      label: "400 malformed versioned path",
      run: (rid) =>
        SELF.fetch(`https://reader.internal/objects/test-v1/extra/${encodeURIComponent(ORIGINAL_KEY)}`, {
          headers: gatewayContext({ "X-Request-Id": rid }),
        }),
      status: 400,
      outcome: "READER_ERROR",
    },
    {
      label: "403 context missing",
      run: (rid) => SELF.fetch(OBJECT_URL, { headers: { "X-Request-Id": rid } }),
      status: 403,
      outcome: "READER_ERROR",
    },
  ];

  for (const sc of scenarios) {
    it(`${sc.label}: zero cache_result, exactly one completed with exact clean field set`, async () => {
      const rid = `slice62-req-${sc.label.replace(/[^a-z0-9]+/gi, "-")}`;
      const cap = captureAll();
      let res: Response;
      try {
        res = await sc.run(rid);
        await res.arrayBuffer();
      } finally {
        cap.stop();
      }
      expect(res.status, sc.label).toBe(sc.status);

      // Premise pin: Reader emits NO cache_result on any path.
      expect(payloads(cap.calls, "media.reader.cache_result"), sc.label).toHaveLength(0);

      // Exactly one completed per request on every returning path.
      const completed = payloads(cap.calls, "media.reader.completed");
      expect(completed, sc.label).toHaveLength(1);
      const p = completed[0];
      expect(p.event).toBe("media.reader.completed");
      expect(p.requestId).toBe(rid);
      expect(p.status).toBe(sc.status);
      expect(p.outcome).toBe(sc.outcome);
      expect(p.service).toBe("viapost-media-reader");
      expect(typeof p.durationMs).toBe("number");
      expect(p.durationMs as number).toBeGreaterThanOrEqual(0);

      // Field-set pin: core fields present, nothing beyond core+traceId.
      const keys = Object.keys(p).sort();
      for (const core of COMPLETED_CORE_FIELDS) expect(keys, sc.label).toContain(core);
      for (const k of keys) expect(COMPLETED_ALLOWED_FIELDS.has(k), `${sc.label}: unexpected field ${k}`).toBe(true);
      if ("traceId" in p) expect(typeof p.traceId).toBe("string");

      // Single-object console shape only on these paths (no raw strings),
      // and no identity marker in ANY captured argument.
      for (const c of cap.calls) {
        expect(c.args, sc.label).toHaveLength(1);
        expect(typeof c.args[0], sc.label).toBe("object");
      }
      expectNoMarkers(serializeCalls(cap.calls), [
        ...IDENTITY_MARKERS,
        "user/does-not-exist.mp4",
        encodeURIComponent("user/does-not-exist.mp4"),
      ]);
    });
  }

  it("garbage grant context emits the IDENTICAL completed field set (no identity suddenly logged)", async () => {
    const rid = "slice62-req-garbage-parity";
    const garbageFp = "garbage-fp-SLICE62-MARKER";
    const garbageUuid = "garbage-uuid-SLICE62-MARKER";
    for (const method of ["GET", "HEAD"] as const) {
      const results: Array<{ status: number; payload: Payload; serialized: string }> = [];
      for (const headers of [
        gatewayContext({ "X-Request-Id": rid }),
        { "X-Gateway-Grant-Fingerprint": garbageFp, "X-Gateway-Grant-Uuid": garbageUuid, "X-Request-Id": rid, "X-Gateway-Client-Ip": IP_MARKER },
      ]) {
        const cap = captureAll();
        let res: Response;
        try {
          res = await SELF.fetch(OBJECT_URL, { method, headers });
          await res.arrayBuffer();
        } finally {
          cap.stop();
        }
        const completed = payloads(cap.calls, "media.reader.completed");
        expect(completed, method).toHaveLength(1);
        expect(payloads(cap.calls, "media.reader.cache_result"), method).toHaveLength(0);
        results.push({ status: res.status, payload: completed[0], serialized: serializeCalls(cap.calls) });
      }
      const [normal, garbage] = results;
      expect(garbage.status, method).toBe(200);
      expect(garbage.status, method).toBe(normal.status);
      expect(Object.keys(garbage.payload).sort(), method).toEqual(Object.keys(normal.payload).sort());
      expect(garbage.payload.outcome, method).toBe(normal.payload.outcome);
      expect(garbage.payload.status, method).toBe(normal.payload.status);
      // Neither run's logs carry its context values or the object key.
      expectNoMarkers(normal.serialized, [...IDENTITY_MARKERS]);
      expectNoMarkers(garbage.serialized, [garbageFp, garbageUuid, ...IDENTITY_MARKERS]);
    }
  });

  it("bucket-get failure: failure is logged but the raw object key never appears in any console call", async () => {
    const bucket = env.MEDIA_BUCKET as unknown as Record<string, unknown>;
    const originalGet = bucket.get;
    expect(typeof originalGet).toBe("function"); // anti-vacuity: wrap is live
    bucket.get = async () => {
      throw new Error("boom-slice62-generic");
    };
    const cap = captureAll();
    try {
      try {
        const res = await SELF.fetch(OBJECT_URL, { headers: gatewayContext({ "X-Request-Id": "slice62-req-bucket-fail" }) });
        await res.arrayBuffer().catch(() => undefined);
      } catch {
        // SELF may surface the worker throw as a rejection; the console
        // capture below is the surface under pin either way.
      }
    } finally {
      cap.stop();
      bucket.get = originalGet;
    }
    const serialized = serializeCalls(cap.calls);
    // Anti-vacuity: the failure path really logged (not a silent no-op).
    expect(serialized).toContain("bucket get failed");
    // The leak pin: storage-path key (raw or encoded) in NO console arg.
    expectNoMarkers(serialized, [...IDENTITY_MARKERS]);
  });
});
