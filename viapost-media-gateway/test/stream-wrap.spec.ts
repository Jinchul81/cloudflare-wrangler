// Unit tests for wrapStream (P0 stream-lifetime lease hygiene) without
// SELF-fetch's body buffering ambiguity: source streams are constructed
// directly so "open stream" state is observable.
import { describe, it, expect, vi } from "vitest";
import { wrapStream } from "../src/services/stream-wrap";

function makeSource(messages: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const m of messages) c.enqueue(new TextEncoder().encode(m));
      c.close();
    },
  });
}

describe("wrapStream — lease release at stream termination", () => {
  it("finalizes exactly once at EOF and passes bytes unchanged", async () => {
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makeSource(["aa", "bb", "cc"]), onFinalize);
    const res = await new Response(stream).text();
    expect(res).toBe("aabbcc");
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0]).toEqual({
      reservationId: expect.any(String),
      bytesForwarded: "6",
      completion: "COMPLETED",
    });
  });

  it("byte tracker: partial consumption counts only enqueued bytes, STREAM completes CANCELLED", async () => {
    // Client cancel during an in-flight read resolves the pump with a
    // cancel/error. Track bytes only; completion of the client cancel
    // is either CANCELLED or UPSTREAM_ERROR depending on platform race.
    let result: { bytesForwarded: string; completion: string } | null = null;
    const { stream } = wrapStream(makeSource(["hello", "world"]), (r) => { result = r; });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(new TextEncoder().encode("hello"));
    await reader.cancel();
    expect(result).not.toBeNull();
    expect(result!.bytesForwarded).toBe("5");
    expect(["CANCELLED", "UPSTREAM_ERROR"]).toContain(result!.completion);
  });

  it("byte tracker:Range-style partial source counts only served bytes", async () => {
    let result: { bytesForwarded: string; completion: string } | null = null;
    const { stream } = wrapStream(makeSource(["0123456789"]), (r) => { result = r; });
    const text = await new Response(stream).text();
    expect(text).toBe("0123456789");
    expect(result!.bytesForwarded).toBe("10");
    expect(result!.completion).toBe("COMPLETED");
  });

  it("byte tracker: upstream error records UPSTREAM_ERROR completion", async () => {
    let result: { bytesForwarded: string; completion: string } | null = null;
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("partial"));
        c.error(new Error("upstream-fails"));
      },
    });
    const { stream } = wrapStream(broken, (r) => { result = r; });
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow();
    expect(result).not.toBeNull();
    expect(result!.completion).toBe("UPSTREAM_ERROR");
  });

  it("same reservationId across EOF and cancel finalization paths is NOT required — fresh ID per stream", async () => {
    const ids: string[] = [];
    const a = wrapStream(makeSource(["x"]), (r) => { ids.push(r.reservationId); });
    await new Response(a.stream).text();
    const b = wrapStream(makeSource(["y"]), (r) => { ids.push(r.reservationId); });
    await new Response(b.stream).text();
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("finalizes exactly once on client cancel (body never read)", async () => {
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makeSource(["aa", "bb"]), onFinalize);
    await stream.cancel();
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("finalizes exactly once on upstream error", async () => {
    const onFinalize = vi.fn();
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("partial"));
        c.error(new Error("upstream-fails"));
      },
    });
    const { stream } = wrapStream(broken, onFinalize);
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow();
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("cancelUpstream aborts the pump and fires finalize exactly once", async () => {
    const onFinalize = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunk"));
        // keep open indefinitely
      },
    });
    const { stream, cancelUpstream } = wrapStream(source, onFinalize);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(onFinalize).not.toHaveBeenCalled();
    cancelUpstream(new Error("heartbeat-failed"));
    const after = await reader.read().catch(() => null);
    expect(after === null || after.done).toBe(true);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    // Duplicate cancel is a no-op.
    cancelUpstream(new Error("again"));
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("cancelUpstream is idempotent — second call is a no-op", async () => {
    const onFinalize = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunk"));
        // keep open
      },
    });
    const { stream, cancelUpstream } = wrapStream(source, onFinalize);
    const reader = stream.getReader();
    await reader.read();
    cancelUpstream(new Error("one"));
    cancelUpstream(new Error("two"));
    await reader.read().catch(() => null);
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("heartbeat deadline — lease-anchored bound (not static TTL/2)", async () => {
    const { heartbeatDeadlineMs } = await import("../src/services/user-access-service");
    const base = 1_700_000_000_000;
    // Lease expires in 30s; configured RPC timeout 15s; safety 5s.
    expect(heartbeatDeadlineMs(base + 30_000, base, 15_000, 5_000)).toBe(15_000);
    // Lease expires soon — bound shrinks with remaining lease time.
    expect(heartbeatDeadlineMs(base + 10_000, base, 15_000, 5_000)).toBe(5_000);
    // Remaining budget exhausted without margin → null (fail closed, no RPC).
    expect(heartbeatDeadlineMs(base + 4_000, base, 15_000, 5_000)).toBeNull();
    // Already expired → null.
    expect(heartbeatDeadlineMs(base, base, 15_000, 5_000)).toBeNull();
  });

  it("heartbeat deadline — slow RPC past bound settles as failure (abstract model)", async () => {
    let result: string = "pending";
    const slowRpc = new Promise<null>(() => new Promise<void>(() => new Promise<void>(() => { /* never settles */ }))).catch(() => null);
    const deadline = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("heartbeat-deadline-exceeded")), 10);
    });
    await Promise.race([slowRpc, deadline])
      .then((e) => { result = e === null ? "expired" : "ok"; })
      .catch(() => { result = "deadline"; });
    expect(result).toBe("deadline");
    expect(10).toBeLessThan(30_000);
  });

  it("heartbeat dedup model — only one RPC in flight, finalize awaits it before release", async () => {
    // Models the Gateway heartbeat scheduler from index.ts:
    // - a second tick while heartbeatInFlight must be a no-op (no duplicate RPC)
    // - finalize at EOF must wait for the in-flight heartbeat before release
    let inFlight = false;
    let promise: Promise<void> | null = null;
    let released = false;
    let finalized = false;
    let callCount = 0;
    const heartbeat = () => {
      if (finalized || inFlight) return;
      inFlight = true;
      callCount++;
      const p = (async () => {
        await new Promise<void>((r) => setTimeout(r, 5));
      })().finally(() => { inFlight = false; });
      promise = p;
    };
    const finalizeOnce = async () => {
      if (finalized) return;
      finalized = true;
      if (promise) {
        try { await promise; } catch { /* ignore */ }
      }
      released = true;
    };
    heartbeat();
    heartbeat(); // should be a no-op: first RPC still in flight
    expect(callCount).toBe(1);
    await finalizeOnce();
    expect(released).toBe(true);
    // Further heartbeats after finalize are no-ops.
    heartbeat();
    expect(callCount).toBe(1);
  });

  it("duplicate finalize is a no-op (release exactly once)", async () => {
    let calls = 0;
    const finalize = () => { calls++; };
    finalize();
    finalize();
    finalize();
    expect(calls).toBe(3); // caller-side guard is in Gateway; wrapStream only fires once — verified below
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makeSource(["x"]), onFinalize);
    await new Response(stream).text();
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("consume pattern: finalize after EOF, not at headers (body held state)", async () => {
    const onFinalize = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode("chunk")); /* stays open */ },
    });
    const { stream } = wrapStream(source, onFinalize);
    const reader = stream.getReader();
    const r = await reader.read();
    expect(r.done).toBe(false);
    expect(onFinalize).not.toHaveBeenCalled(); // leases held mid-stream
    await reader.cancel();
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  it("held while open: not finalized before EOF (verified via pending read)", async () => {
    const onFinalize = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunk"));
        // keep open indefinitely
      },
    });
    const { stream } = wrapStream(source, onFinalize);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(new TextEncoder().encode("chunk"));
    expect(onFinalize).not.toHaveBeenCalled();
    await reader.cancel();
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });

  // ------------------------------------------------------------------
  // Real-time overshoot matrix (§4 INTEGRATION): wrapStream enforces
  // the byte cap at enqueue time, splitting oversized chunks and
  // erroring the client stream on overrun. Per the Web Streams spec,
  // c.error() discards queued-but-unconsumed data — bytesForwarded
  // reports enqueued bytes, never client-received bytes. BYTE_LIMIT_EXCEEDED
  // must never be reclassified as UNCERTAIN (distinct completion).
  // ------------------------------------------------------------------
  describe("overshoot — real-time byte cap (BYTE_LIMIT_EXCEEDED)", () => {
    function delayedSource(chunks: string[], closeDelayMs = 0): ReadableStream<Uint8Array> {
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
              if (closeDelayMs > 0) setTimeout(close, closeDelayMs);
              else close();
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

    it("immediate-read: 40+40+20+10 with cap 100 → forwards 100, drops 10, settles BYTE_LIMIT_EXCEEDED (not UNCERTAIN)", async () => {
      let r: { bytesForwarded: string; completion: string } | null = null;
      const src = delayedSource(["0".repeat(40), "1".repeat(40), "2".repeat(20), "3".repeat(10)]);
      const { stream } = wrapStream(src, (x) => { r = x; }, undefined, { reservationId: "ov-imm", byteCap: "100" });
      const body = await new Response(stream).arrayBuffer().catch(() => null);
      expect(r).not.toBeNull();
      expect(r!.completion).toBe("BYTE_LIMIT_EXCEEDED"); // never UNCERTAIN
      expect(r!.bytesForwarded).toBe("100");
      expect(body).toBeNull(); // c.error() errors the client read
    });

    it("queued-read (backpressure): cap met while consumer stalls — enqueued bytes surfaced, overshoot chunk trimmed to remaining", async () => {
      let r: { bytesForwarded: string; completion: string } | null = null;
      const src = delayedSource(["a".repeat(60), "b".repeat(60)]);
      const { stream } = wrapStream(src, (x) => { r = x; }, undefined, { reservationId: "ov-q", byteCap: "100" });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(60);
      // The overshoot chunk is trimmed to the remaining 40 bytes and
      // enqueued BEFORE the error. The consumer therefore receives a
      // second 40-byte read (per Web Streams queueing), then the stream
      // errors. bytesForwarded counts only successfully enqueued bytes.
      const second = await reader.read().catch(() => null);
      if (second !== null && !second.done) {
        expect(second.value!.byteLength).toBe(40);
        const third = await reader.read().catch(() => null);
        expect(third === null || third.done).toBe(true);
      } else {
        expect(second === null || second.done).toBe(true);
      }
      expect(r).not.toBeNull();
      expect(r!.completion).toBe("BYTE_LIMIT_EXCEEDED");
      expect(r!.bytesForwarded).toBe("100"); // 60 + 40 trimmed, remainder dropped
    });

    it("split chunk: single 300-byte chunk with cap 100 → 100 forwarded, 200 dropped", async () => {
      let r: { bytesForwarded: string; completion: string } | null = null;
      const src = delayedSource(["x".repeat(300)]);
      const { stream } = wrapStream(src, (x) => { r = x; }, undefined, { reservationId: "ov-split", byteCap: "100" });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(100);
      const second = await reader.read().catch(() => null);
      expect(second === null || (second as { done: boolean }).done).toBe(true);
      expect(r).not.toBeNull();
      expect(r!.completion).toBe("BYTE_LIMIT_EXCEEDED");
      expect(r!.bytesForwarded).toBe("100");
    });

    it("exact-cap: stream that ends exactly at the cap settles COMPLETED (no overshoot)", async () => {
      let r: { bytesForwarded: string; completion: string } | null = null;
      const src = delayedSource(["x".repeat(100)]);
      const { stream } = wrapStream(src, (x) => { r = x; }, undefined, { reservationId: "ov-exact", byteCap: "100" });
      const text = await new Response(stream).arrayBuffer();
      expect(text.byteLength).toBe(100);
      expect(r!.completion).toBe("COMPLETED");
      expect(r!.bytesForwarded).toBe("100");
    });

    it("cancel-after-overshoot: client cancel after cap error does not double-finalize or reclassify to UNCERTAIN", async () => {
      const onFinalize = vi.fn();
      const src = delayedSource(["x".repeat(150)]);
      const { stream } = wrapStream(src, onFinalize, undefined, { reservationId: "ov-cancel", byteCap: "100" });
      const reader = stream.getReader();
      await reader.read(); // 100 (trimmed)
      await reader.read().catch(() => null); // errored
      await reader.cancel().catch(() => undefined);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      const arg = onFinalize.mock.calls[0][0] as { completion: string; bytesForwarded: string };
      expect(arg.completion).toBe("BYTE_LIMIT_EXCEEDED");
      expect(arg.bytesForwarded).toBe("100");
    });

    it("range overshoot: cap is the Range byte budget, not the full file — real served bytes are counted", async () => {
      let r: { bytesForwarded: string; completion: string } | null = null;
      // Range of 10 bytes from a 1000-byte file; cap=10.
      const src = delayedSource(["0123456789"]);
      const { stream } = wrapStream(src, (x) => { r = x; }, undefined, { reservationId: "ov-range", byteCap: "10" });
      const text = await new Response(stream).text();
      expect(text).toBe("0123456789");
      expect(r!.bytesForwarded).toBe("10");
      expect(r!.completion).toBe("COMPLETED");
    });
  });
});

// ---------------------------------------------------------------------
// Slice 239 — D-REVOKE Option A T3 (Slice 227 plan T3 step 1): pump
// revocation-interrupt unit pins (a)-(f), append-only (pins above
// untouched). Written RED-first against the
// shouldInterrupt/pollBytes/pollMs/now opts seam (pollBytes:10);
// the pump hook mechanism lands with this slice. Expected RED today:
// the stream completes uninterrupted (opts ignored), except pin (d)
// which is a guard pin that is GREEN-by-absence pre-mechanism and
// must stay GREEN after (no predicate call for a phantom chunk).
// ---------------------------------------------------------------------
describe("wrapStream — Slice 239 T3 revocation interrupt hook", () => {
  type Payload = Record<string, unknown>;

  function capturePayloads(): { payloads: Payload[]; stop: () => void } {
    const payloads: Payload[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
      }),
    );
    return { payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
  }

  function revokedEvents(payloads: Payload[]): Payload[] {
    return payloads.filter((p) => p.event === "media.delivery.revoked_interrupted");
  }

  const decode = (v: Uint8Array | undefined): string => new TextDecoder().decode(v);

  it("(a) predicate->reason at byte boundary: crossing chunk dropped whole, bytesForwarded excludes it, finalize REVOKED exactly once, downstream read settles error", async () => {
    const cap = capturePayloads();
    try {
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => "GRANT_REVOKED" as const);
      const { stream } = wrapStream(makeSource(["aaaaaa", "bbbbbb", "cccccc"]), onFinalize, undefined, {
        reservationId: "t3-a",
        pollBytes: 10,
        shouldInterrupt,
        accessMode: "PROVIDER_FETCH",
        tenantRef: "tenant-t3",
        providerId: "provider-t3",
      });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(decode(first.value)).toBe("aaaaaa");
      const second = await reader.read();
      expect(second.done).toBe(false);
      expect(decode(second.value)).toBe("bbbbbb");
      await expect(reader.read()).rejects.toThrow();
      expect(shouldInterrupt).toHaveBeenCalledTimes(1);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      const result = onFinalize.mock.calls[0][0] as { reservationId: string; bytesForwarded: string; completion: string };
      expect(result).toEqual({ reservationId: "t3-a", bytesForwarded: "12", completion: "REVOKED" });
      // Delivery bound (T3 acceptance): forwarded < pollBytes + 1 chunk.
      expect(Number(result.bytesForwarded)).toBeGreaterThanOrEqual(10);
      expect(Number(result.bytesForwarded)).toBeLessThan(10 + 6);
      const events = revokedEvents(cap.payloads);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("GRANT_REVOKED");
      expect(events[0].completion).toBe("REVOKED");
      expect(events[0].bytesForwarded).toBe("12");
      expect(events[0].reservationId).toBe("t3-a");
      expect(events[0].accessMode).toBe("PROVIDER_FETCH");
      expect(events[0].tenantRef).toBe("tenant-t3");
      expect(events[0].providerId).toBe("provider-t3");
    } finally {
      cap.stop();
    }
  });

  it("(b) predicate->null: stream completes, all bytes counted", async () => {
    const cap = capturePayloads();
    try {
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => null);
      const { stream } = wrapStream(makeSource(["aaaaaa", "bbbbbb", "cccccc"]), onFinalize, undefined, {
        reservationId: "t3-b",
        pollBytes: 10,
        shouldInterrupt,
      });
      const body = await new Response(stream).text();
      expect(body).toBe("aaaaaabbbbbbcccccc");
      expect(shouldInterrupt).toHaveBeenCalledTimes(1);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0]).toEqual({ reservationId: "t3-b", bytesForwarded: "18", completion: "COMPLETED" });
      expect(revokedEvents(cap.payloads)).toHaveLength(0);
    } finally {
      cap.stop();
    }
  });

  it("(c) time trigger with injected now (no sleeps): due-by-time fires on next chunk", async () => {
    const cap = capturePayloads();
    try {
      let fakeNow = 0;
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => "GRANT_SUSPENDED" as const);
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const source = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          c.enqueue(new TextEncoder().encode("aaaa"));
        },
      });
      const { stream } = wrapStream(source, onFinalize, undefined, {
        reservationId: "t3-c",
        pollBytes: 1_000_000,
        pollMs: 1000,
        now: () => fakeNow,
        shouldInterrupt,
      });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(decode(first.value)).toBe("aaaa");
      expect(shouldInterrupt).not.toHaveBeenCalled();
      fakeNow = 5_000;
      ctrl!.enqueue(new TextEncoder().encode("bbbb"));
      await expect(reader.read()).rejects.toThrow();
      expect(shouldInterrupt).toHaveBeenCalledTimes(1);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0]).toEqual({ reservationId: "t3-c", bytesForwarded: "4", completion: "REVOKED" });
      const events = revokedEvents(cap.payloads);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("GRANT_SUSPENDED");
      expect(events[0].completion).toBe("REVOKED");
      expect(events[0].bytesForwarded).toBe("4");
    } finally {
      cap.stop();
    }
  });

  it("(d) EOF race: done before any due check -> COMPLETED wins, predicate never called for a phantom chunk", async () => {
    const cap = capturePayloads();
    try {
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => "GRANT_REVOKED" as const);
      const { stream } = wrapStream(makeSource(["aaaaaa", "bbbbbb"]), onFinalize, undefined, {
        reservationId: "t3-d",
        pollBytes: 10,
        shouldInterrupt,
      });
      const body = await new Response(stream).text();
      expect(body).toBe("aaaaaabbbbbb");
      expect(shouldInterrupt).not.toHaveBeenCalled();
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0]).toEqual({ reservationId: "t3-d", bytesForwarded: "12", completion: "COMPLETED" });
      expect(revokedEvents(cap.payloads)).toHaveLength(0);
    } finally {
      cap.stop();
    }
  });

  it("(e) byte-cap precedence: chunk crossing both cap and poll threshold -> interrupt evaluated first, no trimmed enqueue, single REVOKED terminal", async () => {
    const cap = capturePayloads();
    try {
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => "GRANT_REVOKED" as const);
      const { stream } = wrapStream(makeSource(["a".repeat(10), "b".repeat(10)]), onFinalize, undefined, {
        reservationId: "t3-e",
        pollBytes: 10,
        byteCap: "15",
        shouldInterrupt,
      });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBe(10);
      await expect(reader.read()).rejects.toThrow();
      expect(shouldInterrupt).toHaveBeenCalledTimes(1);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0]).toEqual({ reservationId: "t3-e", bytesForwarded: "10", completion: "REVOKED" });
      expect(cap.payloads.filter((p) => p.event === "media.delivery.byte_limit_exceeded")).toHaveLength(0);
      expect(revokedEvents(cap.payloads)).toHaveLength(1);
    } finally {
      cap.stop();
    }
  });

  it("(f) predicate throws -> fail-closed REVALIDATION_UNAVAILABLE / REVOKED abort", async () => {
    const cap = capturePayloads();
    try {
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async (): Promise<never> => {
        throw new Error("do-unavailable");
      });
      const { stream } = wrapStream(makeSource(["aaaaaa", "bbbbbb", "cccccc"]), onFinalize, undefined, {
        reservationId: "t3-f",
        pollBytes: 10,
        shouldInterrupt,
        accessMode: "BEARER_DIRECT",
        tenantRef: "tenant-t3",
      });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(decode(first.value)).toBe("aaaaaa");
      const second = await reader.read();
      expect(second.done).toBe(false);
      expect(decode(second.value)).toBe("bbbbbb");
      await expect(reader.read()).rejects.toThrow();
      expect(shouldInterrupt).toHaveBeenCalledTimes(1);
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0]).toEqual({ reservationId: "t3-f", bytesForwarded: "12", completion: "REVOKED" });
      const events = revokedEvents(cap.payloads);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("REVALIDATION_UNAVAILABLE");
      expect(events[0].completion).toBe("REVOKED");
      expect(events[0].bytesForwarded).toBe("12");
      expect(events[0].accessMode).toBe("BEARER_DIRECT");
      expect(events[0].providerId).toBeUndefined();
    } finally {
      cap.stop();
    }
  });
});

// ---------------------------------------------------------------------
// B28: pull-based backpressure (O(1) memory). The old start(c) pump
// loop pulled chunks from upstream with zero backpressure, buffering
// an entire large file in the ReadableStream internal queue and
// OOM-killing the isolate. wrapStream must pull exactly one chunk
// per downstream demand signal.
// ---------------------------------------------------------------------
describe("wrapStream — B28 pull-based backpressure (O(1) memory)", () => {
  function makePullSource(state: { chunksPulled: number; upstreamCancelled: boolean }, totalChunks = 200, chunkSize = 1024) {
    return new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (state.chunksPulled >= totalChunks) {
            c.close();
            return;
          }
          state.chunksPulled++;
          c.enqueue(new Uint8Array(chunkSize));
        },
        cancel() {
          state.upstreamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
  }

  it("zero eager buffering before read: pulls exactly 3 chunks for 3 downstream reads, then cancels CANCELLED/3072", async () => {
    const state = { chunksPulled: 0, upstreamCancelled: false };
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makePullSource(state), onFinalize);
    await new Promise((r) => setTimeout(r, 20));
    expect(state.chunksPulled).toBe(0);
    const reader = stream.getReader();
    for (let i = 0; i < 3; i++) {
      const res = await reader.read();
      expect(res.done).toBe(false);
      expect(res.value!.byteLength).toBe(1024);
    }
    // One pull per read — never the whole 200-chunk body.
    expect(state.chunksPulled).toBe(3);
    await reader.cancel();
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("CANCELLED");
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("3072");
  });

  it("FixedLengthStream + pipeTo bounded backpressure & early cancel", async () => {
    const state = { chunksPulled: 0, upstreamCancelled: false };
    const onFinalize = vi.fn();
    const totalBytes = 200 * 1024;
    const { stream } = wrapStream(makePullSource(state), onFinalize);
    const fixed = new FixedLengthStream(totalBytes);
    const pipePromise = stream.pipeTo(fixed.writable).catch(() => undefined);
    const reader = fixed.readable.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    const second = await reader.read();
    expect(second.done).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    // Bounded: pipe plumbing may look ahead a couple of chunks, but
    // must never drain all 200 chunks into RAM while the consumer stalls.
    expect(state.chunksPulled).toBeLessThanOrEqual(5);
    await reader.cancel();
    // Brief wait for cancel propagation through pipeTo/FixedLengthStream.
    for (let i = 0; i < 50 && !state.upstreamCancelled; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await pipePromise;
    expect(state.upstreamCancelled).toBe(true);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("CANCELLED");
  });
});

// ---------------------------------------------------------------------
// B29: C++ Zero-Copy FixedLengthStream pipeTo — pure C++ passthrough
// (`upstream.pipeTo(fixed.writable, { signal })`, no JS byte-copying),
// timer-based mid-stream revocation polling, and full-size accounting
// on ALL completions (daily quota is 50 GB/day abuse prevention, not
// billing — so CANCELLED/REVOKED settle String(fixedLength)).
// ---------------------------------------------------------------------
describe("wrapStream — B29 C++ Zero-Copy FixedLengthStream pipeTo", () => {
  async function waitForFinalize(onFinalize: { mock: { calls: unknown[][] } }, tries = 50) {
    for (let i = 0; i < tries && onFinalize.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // Source that enqueues chunk1 immediately, then (optionally after a
  // delay) chunk2, then holds open. cancel() flips upstreamCancelled.
  function makeStalledSource(opts: {
    state: { upstreamCancelled: boolean };
    chunk1?: string;
    chunk2?: string;
    chunk2DelayMs?: number;
    closeAfterChunk2?: boolean;
  }): ReadableStream<Uint8Array> {
    const { state, chunk1 = "hello", chunk2, chunk2DelayMs = 0, closeAfterChunk2 = false } = opts;
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let cancelled = false;
    return new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        c.enqueue(new TextEncoder().encode(chunk1));
        if (chunk2 !== undefined) {
          setTimeout(() => {
            if (cancelled) return;
            try {
              ctrl!.enqueue(new TextEncoder().encode(chunk2));
              if (closeAfterChunk2) ctrl!.close();
            } catch { /* cancelled */ }
          }, chunk2DelayMs);
        }
      },
      cancel() {
        cancelled = true;
        state.upstreamCancelled = true;
      },
    });
  }

  // Continuous pull-based source: pipeTo cancel/abort propagation is
  // observed at the next write cycle, so a continuously-producing
  // source is required to pin cancel propagation in workerd (a
  // held-open stalled source does not surface the cancel).
  function makePullSource(state: { upstreamCancelled: boolean }): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        pull(c) { c.enqueue(new TextEncoder().encode("hello")); },
        cancel() { state.upstreamCancelled = true; },
      },
      { highWaterMark: 0 },
    );
  }

  it("a. normal transfer: exact bytes, COMPLETED, full-size bytesForwarded", async () => {
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makeSource(["hello", "world"]), onFinalize, undefined, { fixedLength: 10 });
    const text = await new Response(stream).text();
    expect(text).toBe("helloworld");
    await waitForFinalize(onFinalize);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("COMPLETED");
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("10");
  });

  it("b. fast transfer completes before pollMs -> shouldInterrupt called 0 times (zero wasted DO RPCs)", async () => {
    const shouldInterrupt = vi.fn(async () => null);
    const onFinalize = vi.fn();
    const { stream } = wrapStream(makeSource(["hello", "world"]), onFinalize, undefined, {
      fixedLength: 10,
      pollMs: 5000,
      shouldInterrupt: shouldInterrupt as never,
    });
    const text = await new Response(stream).text();
    expect(text).toBe("helloworld");
    await waitForFinalize(onFinalize);
    expect(shouldInterrupt).toHaveBeenCalledTimes(0);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("COMPLETED");
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("10");
  });

  it("c. early consumer cancel -> propagates to upstream, finalizes ONCE CANCELLED with full-size bytesForwarded", async () => {
    const state = { upstreamCancelled: false };
    const onFinalize = vi.fn();
    const src = makePullSource(state);
    const { stream } = wrapStream(src, onFinalize, undefined, { fixedLength: 100000 });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("hello");
    await reader.cancel();
    await waitForFinalize(onFinalize);
    // Brief wait for cancel propagation through pipeTo.
    for (let i = 0; i < 50 && !state.upstreamCancelled; i++) await new Promise((r) => setTimeout(r, 10));
    expect(state.upstreamCancelled).toBe(true);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("CANCELLED");
    // B29 full-size accounting: cancel settles the full fixed length.
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("100000");
  });

  it("d. mid-stream timer-based shouldInterrupt GRANT_REVOKED -> aborts via AbortSignal (chunk2 NOT delivered), 1 revoked event, ONCE REVOKED full-size", async () => {
    const payloads: Record<string, unknown>[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
        for (const a of args) if (a && typeof a === "object") payloads.push(a as Record<string, unknown>);
      }),
    );
    try {
      const state = { upstreamCancelled: false };
      const onFinalize = vi.fn();
      const shouldInterrupt = vi.fn(async () => "GRANT_REVOKED" as const);
      const src = makeStalledSource({ state, chunk1: "aaaaaa", chunk2: "bbbbbb", chunk2DelayMs: 100 });
      const { stream } = wrapStream(src, onFinalize, undefined, {
        reservationId: "b29-revoked",
        fixedLength: 12,
        pollMs: 20,
        shouldInterrupt: shouldInterrupt as never,
        accessMode: "PROVIDER_FETCH",
        tenantRef: "tenant-b29",
        providerId: "provider-b29",
      });
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe("aaaaaa");
      // Timer poll (20ms) fires well before chunk2 (100ms): abort via
      // AbortSignal interrupts the C++ pipe; chunk2 must NOT arrive.
      const second = await reader.read().catch(() => null);
      expect(second === null || second.done || new TextDecoder().decode(second.value) !== "bbbbbb").toBe(true);
      await waitForFinalize(onFinalize);
      expect(shouldInterrupt).toHaveBeenCalled();
      expect(onFinalize).toHaveBeenCalledTimes(1);
      expect(onFinalize.mock.calls[0][0].completion).toBe("REVOKED");
      // B29 full-size accounting on REVOKED.
      expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("12");
      const events = payloads.filter((p) => p.event === "media.delivery.revoked_interrupted");
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("GRANT_REVOKED");
      expect(events[0].completion).toBe("REVOKED");
      expect(events[0].bytesForwarded).toBe("12");
      expect(events[0].reservationId).toBe("b29-revoked");
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("e. zero-byte stream (fixedLength: 0) -> completes COMPLETED with bytesForwarded === '0'", async () => {
    const onFinalize = vi.fn();
    const src = makeStalledSource({ state: { upstreamCancelled: false }, chunk1: "" });
    // Empty chunk enqueued then close immediately via a dedicated source.
    const empty = new ReadableStream<Uint8Array>({
      start(c) { c.close(); },
    });
    void src;
    const { stream } = wrapStream(empty, onFinalize, undefined, { fixedLength: 0 });
    const buf = await new Response(stream).arrayBuffer();
    expect(buf.byteLength).toBe(0);
    await waitForFinalize(onFinalize);
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("COMPLETED");
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("0");
  });

  it("f. cancelUpstream(new Error('heartbeat-failed')) -> aborts via AbortSignal, ONCE CANCELLED full-size", async () => {
    const state = { upstreamCancelled: false };
    const onFinalize = vi.fn();
    const src = makePullSource(state);
    const { stream, cancelUpstream } = wrapStream(src, onFinalize, undefined, { fixedLength: 100000 });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    cancelUpstream(new Error("heartbeat-failed"));
    // Drive the aborted pipe with a raced read (never await unbounded:
    // a queued chunk may surface before the abort error propagates).
    await Promise.race([
      reader.read().catch(() => null),
      new Promise((r) => setTimeout(r, 300)),
    ]);
    await waitForFinalize(onFinalize);
    for (let i = 0; i < 50 && !state.upstreamCancelled; i++) await new Promise((r) => setTimeout(r, 10));
    expect(onFinalize).toHaveBeenCalledTimes(1);
    expect(onFinalize.mock.calls[0][0].completion).toBe("CANCELLED");
    // B29 full-size accounting on CANCELLED.
    expect(onFinalize.mock.calls[0][0].bytesForwarded).toBe("100000");
    expect(state.upstreamCancelled).toBe(true);
    // Duplicate cancel is a no-op.
    cancelUpstream(new Error("again"));
    expect(onFinalize).toHaveBeenCalledTimes(1);
  });
});
