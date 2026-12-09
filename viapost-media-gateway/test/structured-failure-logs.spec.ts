// Slice 59 (Slice 50 G6 follow-up): structure the unstructured
// console.error failure sites in the Gateway SERVICE layer.
//   - byte-quota-service drainPendingIntents failure branch
//     (was: console.error("[Gateway] settlement dispatcher failed", id, e))
//   - stream-wrap BYTE_LIMIT_EXCEEDED overshoot
//     (was: console.error("[Gateway] BYTE_LIMIT_EXCEEDED", JSON.stringify(...)))
//   - reader-service proxyToReader Reader-5xx line
//     (was: console.error("[Gateway] Reader returned", status))
//
// Each trigger below is deterministic via existing harnesses:
// the Slice 35 drain stub-env (event-catalog.spec.ts pattern), the
// stream-wrap overshoot delayedSource (stream-wrap.spec.ts pattern),
// and the Slice 23 proxyToReader stub env (reader-service.spec.ts
// pattern). RED (pre-fix): the capture shows the raw console.error
// string and NO structured payload for the site. GREEN (post-fix):
// exactly one allowlisted structured payload per occurrence, no raw
// string call, and no secret marker in the serialized payload
// (logError's Slice 31 errorMessage scrub redacts wholesale).
//
// Document-only sites (no test here, by design — see the Slice 59
// report): src/index.ts byte-settlement + heartbeat failures
// (index.ts is out of scope this slice; slices 55/58 own it) and the
// GrantGroupDO-internal settlement-intent delivery failure
// (Slice 35 layering: DOs emit nothing; the Gateway dispatcher is
// the observation point structured here).
import { describe, it, expect, vi, afterEach } from "vitest";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import { wrapStream } from "../src/services/stream-wrap";
import { proxyToReader } from "../src/services/reader-service";
import type { GatewayEnv } from "../src/config";

const TENANT = "tenant-s59";
const SECRET_MARKER = "s59-secret-marker-value";

type Call = { method: "log" | "warn" | "error"; args: unknown[] };

/** Capture every console.* call (strings AND objects) — the raw-string
 *  shape is exactly what RED must expose and GREEN must eliminate. */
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

type Payload = Record<string, unknown>;
function payloads(calls: Call[], event: string): Payload[] {
  const out: Payload[] = [];
  for (const c of calls) {
    for (const a of c.args) {
      if (a && typeof a === "object" && (a as Payload).event === event) out.push(a as Payload);
    }
  }
  return out;
}

/** Any console call carrying a raw string argument (the unstructured
 *  pre-fix shape: "[Gateway] ..." text, JSON-string second arg, ...). */
function rawStringCalls(calls: Call[]): Call[] {
  return calls.filter((c) => c.args.some((a) => typeof a === "string"));
}

function expectClean(serialized: string): void {
  expect(serialized).not.toContain(SECRET_MARKER);
  expect(serialized).not.toContain("token=");
}

// ---------------------------------------------------------------------
// S3: byte-quota-service settlement dispatcher failure branch
// ---------------------------------------------------------------------

/**
 * Slice 35 drain stub-env pattern (event-catalog.spec.ts): only
 * v2:s0 lists the test group; every other version/shard reports no
 * groups/intents. `settleTenantBytes` behaviour is injectable so the
 * dispatcher failure branch (catch around settle+mark) is reachable
 * deterministically.
 */
function drainStubEnv(opts: {
  completion: string;
  reservationId: string;
  bytesForwarded: string;
  settleTenantBytes: () => Promise<unknown>;
  onMark?: () => void;
}): GatewayEnv {
  return {
    ACTIVE_DELIVERY_VERSION: "2",
    SHARD_ALLOCATOR: {
      getByName: (name: string) => ({
        listGroups: async () => (name === "v2:s0" ? [880035] : []),
      }),
    },
    GRANT_GROUP: {
      getByName: (name: string) => ({
        pendingSettlementIntents: async () =>
          name === "v2:s0:g880035"
            ? [{ reservationId: opts.reservationId, tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded: opts.bytesForwarded, completion: opts.completion, providerId: null }]
            : [],
        markTenantSettled: async () => {
          opts.onMark?.();
          return { decision: "MARKED" };
        },
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({
        settleTenantBytes: opts.settleTenantBytes,
      }),
    },
  } as unknown as GatewayEnv;
}

describe("Slice 59 structured failure logs — settlement dispatcher failure", () => {
  it("tenant-leg settle throws -> exactly one media.settlement.dispatcher_failed (logError, scrubbed), no raw console.error string, intent unmarked", async () => {
    let marked = 0;
    const env = drainStubEnv({
      completion: "UNCERTAIN",
      reservationId: "res-s59-dispatch-fail",
      bytesForwarded: "700",
      settleTenantBytes: async () => {
        throw new Error(`tenant settle failed token=${SECRET_MARKER}`);
      },
      onMark: () => {
        marked++;
      },
    });
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(env);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 0, failed: 1 });
    expect(marked).toBe(0); // failure leaves the intent pending (alarm re-delivery)
    // GREEN: exactly one allowlisted structured payload.
    const events = payloads(cap.calls, "media.settlement.dispatcher_failed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("SETTLEMENT_DISPATCHER_FAILED");
    expect(events[0].reservationId).toBe("res-s59-dispatch-fail");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].bytesForwarded).toBe("700");
    expect(events[0].completion).toBe("UNCERTAIN");
    // Slice 31 scrub via logError: secret-bearing message redacted wholesale.
    expect(events[0].errorMessage).toBe("[redacted]");
    expectClean(JSON.stringify(events[0]));
    // Delivered-only selectivity is preserved: a FAILED uncertain delivery
    // is dispatcher_failed, never settlement.uncertain.
    expect(payloads(cap.calls, "media.settlement.uncertain")).toHaveLength(0);
    // No unstructured string call of the pre-fix shape anywhere.
    expect(rawStringCalls(cap.calls)).toHaveLength(0);
  });

  it("selectivity: delivered COMPLETED intent -> zero dispatcher_failed / uncertain events", async () => {
    const env = drainStubEnv({
      completion: "COMPLETED",
      reservationId: "res-s59-dispatch-ok",
      bytesForwarded: "900",
      settleTenantBytes: async () => ({ decision: "SETTLED" }),
    });
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(env);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    expect(payloads(cap.calls, "media.settlement.dispatcher_failed")).toHaveLength(0);
    expect(payloads(cap.calls, "media.settlement.uncertain")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// S5: stream-wrap BYTE_LIMIT_EXCEEDED overshoot
// ---------------------------------------------------------------------

/** stream-wrap.spec.ts overshoot delayedSource pattern: chunk-by-chunk
 *  enqueue on timers so backpressure reads are deterministic. */
function delayedSource(chunks: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { ctrl!.close(); } catch { /* already closed/cancelled */ }
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      const step = () => {
        if (i >= chunks.length) {
          close();
          return;
        }
        try {
          ctrl!.enqueue(new TextEncoder().encode(chunks[i++]));
        } catch {
          closed = true; // reader was cancelled (wrapStream overshoot) — stop
          return;
        }
        setTimeout(step, 0);
      };
      step();
    },
    cancel() {
      closed = true;
    },
  });
}

function makeSource(messages: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const m of messages) c.enqueue(new TextEncoder().encode(m));
      c.close();
    },
  });
}

describe("Slice 59 structured failure logs — BYTE_LIMIT_EXCEEDED overshoot", () => {
  it("cap 100 with 60+60 chunks -> exactly one media.delivery.byte_limit_exceeded, finalize unchanged, no raw string", async () => {
    let result: { reservationId: string; bytesForwarded: string; completion: string } | null = null;
    const src = delayedSource(["a".repeat(60), "b".repeat(60)]);
    const { stream } = wrapStream(src, (r) => { result = r; }, undefined, { reservationId: "res-s59-byte-limit", byteCap: "100" });
    const cap = captureAll();
    try {
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(60);
      const second = await reader.read().catch(() => null);
      if (second !== null && !second.done) {
        expect(second.value!.byteLength).toBe(40); // trimmed to remaining cap
      }
      await reader.read().catch(() => null);
    } finally {
      cap.stop();
    }
    // Behaviour unchanged: settle classification + forwarded count.
    expect(result).not.toBeNull();
    expect(result!.completion).toBe("BYTE_LIMIT_EXCEEDED");
    expect(result!.bytesForwarded).toBe("100");
    expect(result!.reservationId).toBe("res-s59-byte-limit");
    // GREEN: exactly one allowlisted structured payload.
    const events = payloads(cap.calls, "media.delivery.byte_limit_exceeded");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("BYTE_LIMIT_EXCEEDED");
    expect(events[0].completion).toBe("BYTE_LIMIT_EXCEEDED");
    expect(events[0].reservationId).toBe("res-s59-byte-limit");
    expect(events[0].bytesForwarded).toBe("100");
    expect(events[0].bytesReserved).toBe("100");
    expectClean(JSON.stringify(events[0]));
    expect(rawStringCalls(cap.calls)).toHaveLength(0);
  });

  it("selectivity: stream ending exactly at cap -> COMPLETED, zero byte_limit events", async () => {
    let result: { bytesForwarded: string; completion: string } | null = null;
    const src = makeSource(["x".repeat(100)]);
    const { stream } = wrapStream(src, (x) => { result = x; }, undefined, { reservationId: "res-s59-exact", byteCap: "100" });
    const cap = captureAll();
    try {
      const text = await new Response(stream).arrayBuffer();
      expect(text.byteLength).toBe(100);
    } finally {
      cap.stop();
    }
    expect(result!.completion).toBe("COMPLETED");
    expect(payloads(cap.calls, "media.delivery.byte_limit_exceeded")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// S4: reader-service proxyToReader Reader-5xx line
// ---------------------------------------------------------------------

/** reader-service.spec.ts stub-env pattern (Slice 23). */
function readerStubEnv(status: number): GatewayEnv {
  const fetch = vi.fn(async () => new Response("reader status", { status }));
  return {
    MEDIA_READ_MODE: "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "test-v1",
    MEDIA_READER: { fetch },
  } as unknown as GatewayEnv;
}

function proxyRequest(): Request {
  return new Request("https://media.viapost.net/token/file.mp4", { method: "GET" });
}

const PROXY_CTX = {
  grantFingerprint: "fp-s59reader",
  uuid: "550e8400-e29b-41d4-a716-446655440059",
  requestId: "req-s59-reader",
};

describe("Slice 59 structured failure logs — Reader 5xx at proxy layer", () => {
  it("Reader 502 -> exactly one media.reader.proxy_5xx (status + requestId), response unchanged, no raw string", async () => {
    const env = readerStubEnv(502);
    const cap = captureAll();
    let res: Response;
    try {
      res = await proxyToReader(env, proxyRequest(), "user/t/m1.mp4", PROXY_CTX);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(502); // relay behaviour unchanged
    const events = payloads(cap.calls, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(502);
    expect(events[0].requestId).toBe("req-s59-reader");
    expectClean(JSON.stringify(events[0]));
    expect(rawStringCalls(cap.calls)).toHaveLength(0);
    // Known noise preserved by presence only (Slice 35 harness rule):
    // cache_result still reports the Reader status on every proxy.
    const cacheResults = payloads(cap.calls, "media.reader.cache_result");
    expect(cacheResults.some((p) => p.readerStatus === 502)).toBe(true);
  });

  it("selectivity: Reader 200 -> zero proxy_5xx events", async () => {
    const env = readerStubEnv(200);
    const cap = captureAll();
    let res: Response;
    try {
      res = await proxyToReader(env, proxyRequest(), "user/t/m1.mp4", PROXY_CTX);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    expect(payloads(cap.calls, "media.reader.proxy_5xx")).toHaveLength(0);
    expect(rawStringCalls(cap.calls)).toHaveLength(0);
  });
});
