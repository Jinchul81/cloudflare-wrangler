// Slice 62 — `media.reader.cache_result` payload audit + identity pins.
// Slice 87 — emit migrated from raw `console.log` to `logEvent("info")`
// (logger allowlist additions); payload values unchanged, except the
// sanitizer now omits `requestId` when undefined (see no-context pin).
//
// PREMISE CORRECTION (verified by grep this slice): this event is emitted
// HERE, in the Gateway proxy (`src/services/reader-service.ts`) — NOT
// by the Reader worker (grep: zero hits in viapost-media-reader/src; the
// Reader's own event is `media.reader.completed`, pinned in the Reader
// repo's `test/cache-result-event.spec.ts`). Slice 50 §1.4/§2.4 recorded
// this bypass site correctly; the Slice 62 dispatch premise mislocated it.
//
// Audit verdict pinned below (per proxyToReader call):
//   payload = { event, requestId, readMode, readerStatus, cacheStatus }
//   - event:        constant string                       pseudonymous-ok
//   - requestId:    verifiedContext.requestId (allowlisted name in the
//                   Gateway logger)                       pseudonymous-ok
//   - readMode:     CACHE_FIRST | R2_ONLY enum            pseudonymous-ok
//   - readerStatus: Reader HTTP status number             pseudonymous-ok
//   - cacheStatus:  `cf-cache-status` header verbatim, else "MISSING"
//                                                           pseudonymous-ok
// readMode/readerStatus/cacheStatus were excess fields vs. the logger
// allowlist at Slice 62; Slice 87 allowlisted them (typed string /
// number / string in logger.ts). They remain provably non-identity
// operational values: no tenant/user/grant fingerprint/uuid/token/IP/
// provider or R2 object key reaches the payload, even though fp/uuid/IP
// are in scope at the emit site (headers) and the key forms the URL.
// Object-key presence would have been a defect (Slice 23 identity-free
// intent + logger "NEVER log R2 object keys"); it is absent — Slice 62
// made no emit-site fix (Slice 87 migrated the emit, above). Counts:
// exactly ONE cache_result per proxyToReader
// call that returns (any status); ZERO when the Reader fetch throws or
// the version/mode validation throws before fetch. (Per PUBLIC request
// the Gateway handler may call proxyToReader twice — dashboard
// If-None-Match preflight falling through to the main fetch,
// src/index.ts — code-inspected, not pinned here.)
import { describe, it, expect, vi, afterEach } from "vitest";
import { proxyToReader } from "../src/services/reader-service";
import type { GatewayEnv } from "../src/config";

const KEY = "user/tenant-slice62/media-original.mp4";
const FP_MARKER = "fp-SLICE62-MARKER";
const UUID_MARKER = "550e8400-e29b-41d4-a716-446655440062";
const IP_MARKER = "203.0.113.62";
const REQ_MARKER = "req-slice62";

type Call = { method: "log" | "warn" | "error"; args: unknown[] };
type Payload = Record<string, unknown>;

function captureAll(): { calls: Call[]; stop: () => void } {
  const calls: Call[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
    }),
  );
  return { calls, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

function payloads(calls: Call[], event: string): Payload[] {
  const out: Payload[] = [];
  for (const c of calls) {
    for (const a of c.args) {
      if (a && typeof a === "object" && (a as Payload).event === event) out.push(a as Payload);
    }
  }
  return out;
}

function stubEnv(opts: {
  status?: number;
  mode?: string;
  cacheStatusHeader?: string;
  fetchImpl?: () => Promise<Response>;
}): { env: GatewayEnv; fetch: ReturnType<typeof vi.fn> } {
  const status = opts.status ?? 200;
  const fetch = vi.fn(
    opts.fetchImpl ??
      (async () =>
        new Response("reader-body", {
          status,
          headers: opts.cacheStatusHeader ? { "cf-cache-status": opts.cacheStatusHeader } : {},
        })),
  );
  const env = {
    MEDIA_READ_MODE: opts.mode ?? "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "test-v1",
    MEDIA_READER: { fetch },
  } as unknown as GatewayEnv;
  return { env, fetch };
}

function proxyRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://media.viapost.net/token/file.mp4", { method: "GET", headers });
}

const CTX = { grantFingerprint: FP_MARKER, uuid: UUID_MARKER, requestId: REQ_MARKER };

const IDENTITY_MARKERS = [KEY, encodeURIComponent(KEY), FP_MARKER, UUID_MARKER, IP_MARKER, "tenant-slice62"] as const;

function expectCleanPayload(p: Payload): void {
  const serialized = JSON.stringify(p);
  for (const m of IDENTITY_MARKERS) expect(serialized).not.toContain(m);
}

describe("Slice 62 cache_result payload audit (Gateway emit site)", () => {
  const scenarios: Array<{
    label: string;
    status: number;
    mode: string;
    method?: string;
    cacheStatusHeader?: string;
    expectedCacheStatus: string;
  }> = [
    { label: "GET 200 cache-first (cf-cache-status HIT passthrough)", status: 200, mode: "CACHE_FIRST", cacheStatusHeader: "HIT", expectedCacheStatus: "HIT" },
    { label: "HEAD 200", status: 200, mode: "CACHE_FIRST", method: "HEAD", expectedCacheStatus: "MISSING" },
    { label: "206 direct (R2_ONLY)", status: 206, mode: "R2_ONLY", expectedCacheStatus: "MISSING" },
    { label: "404", status: 404, mode: "CACHE_FIRST", expectedCacheStatus: "MISSING" },
    { label: "400 malformed (Reader-relayed)", status: 400, mode: "CACHE_FIRST", expectedCacheStatus: "MISSING" },
    { label: "403 context (Reader-relayed)", status: 403, mode: "CACHE_FIRST", expectedCacheStatus: "MISSING" },
  ];

  for (const sc of scenarios) {
    it(`${sc.label}: exactly one cache_result, exact 5-field set, no identity`, async () => {
      const { env, fetch } = stubEnv({ status: sc.status, mode: sc.mode, cacheStatusHeader: sc.cacheStatusHeader });
      const cap = captureAll();
      let res: Response;
      try {
        res = await proxyToReader(
          env,
          new Request("https://media.viapost.net/token/file.mp4", { method: sc.method ?? "GET", headers: { "CF-Connecting-IP": IP_MARKER } }),
          KEY,
          CTX,
        );
      } finally {
        cap.stop();
      }
      expect(res.status).toBe(sc.status);
      expect(fetch).toHaveBeenCalledTimes(1);

      const results = payloads(cap.calls, "media.reader.cache_result");
      expect(results).toHaveLength(1);
      // Slice 87: emit via logEvent("info") -> console.log sink (level pin).
      const methods = cap.calls
        .filter((c) => c.args.some((a) => a && typeof a === "object" && (a as Payload).event === "media.reader.cache_result"))
        .map((c) => c.method);
      expect(methods).toEqual(["log"]);
      const p = results[0];
      expect(Object.keys(p).sort()).toEqual(["cacheStatus", "event", "readMode", "readerStatus", "requestId"]);
      expect(p.event).toBe("media.reader.cache_result");
      expect(p.requestId).toBe(REQ_MARKER);
      expect(p.readMode).toBe(sc.mode);
      expect(p.readerStatus).toBe(sc.status);
      expect(typeof p.readerStatus).toBe("number");
      expect(p.cacheStatus).toBe(sc.expectedCacheStatus);
      expectCleanPayload(p);
    });
  }

  // Slice 87 field-set change (justified): routing through logEvent means
  // the Slice 31 sanitizer drops `requestId: undefined` (typeof check), so
  // the key is ABSENT here — unlike the Slice 62 raw-console pin
  // (key-present-undefined, 5 keys). With a requestId the field set is the
  // exact same 5 keys as Slice 62 (scenario pins above).
  it("no verifiedContext: requestId key absent (sanitizer drops undefined — Slice 87); other fields identical", async () => {
    const { env } = stubEnv({ status: 200 });
    const cap = captureAll();
    try {
      await proxyToReader(env, proxyRequest({ "CF-Connecting-IP": IP_MARKER }), KEY);
    } finally {
      cap.stop();
    }
    const results = payloads(cap.calls, "media.reader.cache_result");
    expect(results).toHaveLength(1);
    expect(Object.keys(results[0]).sort()).toEqual(["cacheStatus", "event", "readMode", "readerStatus"]);
    expect(results[0]).not.toHaveProperty("requestId");
    expect(results[0].requestId).toBeUndefined();
    expectCleanPayload(results[0]);
  });

  it("identity-varying context/IP: identical field set and operational values, no identity in payload", async () => {
    const { env } = stubEnv({ status: 200 });
    const ctxA = { grantFingerprint: FP_MARKER, uuid: UUID_MARKER, requestId: "req-slice62-a" };
    const ctxB = { grantFingerprint: "fp-OTHER-SLICE62", uuid: "550e8400-e29b-41d4-a716-446655440063", requestId: "req-slice62-b" };
    const cap = captureAll();
    try {
      await proxyToReader(env, proxyRequest({ "CF-Connecting-IP": IP_MARKER }), KEY, ctxA);
      await proxyToReader(env, proxyRequest({ "CF-Connecting-IP": "198.51.100.7" }), KEY, ctxB);
    } finally {
      cap.stop();
    }
    const results = payloads(cap.calls, "media.reader.cache_result");
    expect(results).toHaveLength(2);
    expect(Object.keys(results[1]).sort()).toEqual(Object.keys(results[0]).sort());
    const strip = (p: Payload) => ({ ...p, requestId: "<stripped>" });
    expect(strip(results[1])).toEqual(strip(results[0]));
    for (const p of results) {
      expectCleanPayload(p);
      expect(JSON.stringify(p)).not.toContain("198.51.100.7");
      expect(JSON.stringify(p)).not.toContain(ctxB.grantFingerprint);
      expect(JSON.stringify(p)).not.toContain(ctxB.uuid);
    }
  });

  it("Reader fetch throws: zero cache_result (emit is after the await), error propagates unchanged", async () => {
    const { env, fetch } = stubEnv({
      fetchImpl: async () => {
        throw new Error("reader-boom-slice62");
      },
    });
    const cap = captureAll();
    try {
      await expect(proxyToReader(env, proxyRequest(), KEY, CTX)).rejects.toThrow("reader-boom-slice62");
    } finally {
      cap.stop();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(payloads(cap.calls, "media.reader.cache_result")).toHaveLength(0);
  });
});
