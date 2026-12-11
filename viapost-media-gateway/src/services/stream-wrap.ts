// Response body stream wrapper: `onFinalize` fires exactly once at EOF,
// upstream error, or client cancel — the moment the concurrent-stream
// slot (UserAccessDO lease) should be freed. Service-binding fetch()
// resolves at headers, so releasing there would free the slot while
// bytes are still in flight. Bytes are piped through without buffering.
//
// Cancellation direction: `onUpstreamCancel` is the ONLY way an external
// controller (heartbeat fail-closed) may abort the stream. It cancels the
// upstream reader, which makes the pump abort and triggers the wrapper's
// own cancel/finalize path. The doomed caller NEVER waits on finalize,
// avoiding the heartbeat↔finalize circular wait.
//
// RPC CANCELLATION LIMITATIONS (Cloudflare RPC lifecycle): Promise.race
// only stops the CALLER from waiting — it does not cancel DO-side work
// unless the stub promise is disposed under compatibility flag
// `rpc_dispose_cancels_call` (DO-internal method code still runs to
// completion regardless). Gateway does NOT rely on RPC cancellation;
// DO.heartbeat re-validates expiry at execution time so late RPCs
// cannot resurrect an expired lease, and fail-closed (cancelUpstream)
// is the guaranteed path when a heartbeat misses its deadline.
//
// BYTE MEASUREMENT CONTRACT (infra prompt §14):
//   - bytesForwarded = bytes successfully *pulled from upstream* and
//     *enqueued* toward the client (Gateway→client, not client-received).
//   - Counted AFTER enqueue succeeds — an upstream chunk counts iff it
//     reached the downstream controller (client side of the pipe).
//   - Range bodies count only the served range (Reader already serves
//     partial content); full GET counts the body. HEAD/304 bypass the
//     wrapper entirely (helpers never created) → always 0 bytes.
//   - Decimal string (bigint) — no JS number for unbounded counts.
//   - Completion: EOF=COMPLETED, client cancel=CANCELLED, upstream
//     error=UPSTREAM_ERROR, worker-terminated-without-finalize=UNCERTAIN
//     (DO alarm + conservative reservation settlement per §14).
//   - `reservationId` is the cross-DO idempotency key shared by
//     GrantGroupDO (Grant budget) and TenantQuotaDO (daily transfer) so
//     partial failures and retries reconcile to one logical request.
//     Generated ONCE at Gateway entry per external HTTP request.

import { logEvent } from "../observability/logger";

export type StreamCompletion =
  | "COMPLETED"
  | "CANCELLED"
  | "UPSTREAM_ERROR"
  | "BYTE_LIMIT_EXCEEDED"
  | "UNCERTAIN"
  | "REVOKED";

/**
 * Mid-stream revocation interrupt reason (Slice 239 / Slice 227 T3).
 * Observability only: any non-null reason maps to completion
 * "REVOKED" in the pump; the reason rides the allowlisted `outcome`
 * field of the media.delivery.revoked_interrupted event.
 */
export type RevocationInterruptReason =
  | "GRANT_REVOKED"
  | "GRANT_SUSPENDED"
  | "KID_REVOKED"
  | "REVALIDATION_UNAVAILABLE";

export interface StreamFinalizeResult {
  reservationId: string;
  bytesForwarded: string;
  completion: StreamCompletion;
}

type StreamForwardSpan = {
  setAttribute: (key: string, value: boolean | number | string) => unknown;
  end: () => void;
} | null | undefined;

export function wrapStream(
  upstream: ReadableStream<Uint8Array>,
  onFinalize: (result: StreamFinalizeResult) => void | Promise<unknown>,
  onUpstreamCancel?: (reason: unknown) => void,
  opts: {
    reservationId?: string;
    completedPrefix?: string;
    /** Byte cap: cumulative bytesForwarded must never exceed this (decimal string). */
    byteCap?: string | null;
    /**
     * Long-lived span for media.stream.forward. Started by the caller via
     * startStreamForwardSpan() (startActiveSpan semantics live in the
     * caller); ended here exactly once at EOF/cancel/error with terminal
     * attributes. Null/undefined = tracing unavailable, no-op.
     */
    streamSpan?: StreamForwardSpan;
    /**
     * Slice 239 (Slice 227 T3): mid-stream revocation predicate,
     * evaluated at chunk boundaries only when due (bytes-since-check
     * >= pollBytes OR now() - lastCheckAt >= pollMs, and only before
     * a real chunk — never for a phantom chunk after EOF). A null
     * return resets both counters; a non-null reason (or a throw,
     * fail-closed as REVALIDATION_UNAVAILABLE) aborts BEFORE the
     * byte-cap block: the crossing chunk is dropped whole and
     * uncounted, completion is "REVOKED", and exactly one
     * media.delivery.revoked_interrupted event is emitted.
     */
    shouldInterrupt?: () => Promise<RevocationInterruptReason | null>;
    pollBytes?: number;
    pollMs?: number;
    /** Clock seam for the time trigger (default Date.now). */
    now?: () => number;
    /** Mode-correct fields plumbed into the revoked_interrupted event. */
    accessMode?: string;
    tenantRef?: string;
    providerId?: string;
    /**
     * B29: when a valid non-negative safe integer (and FixedLengthStream
     * exists), pure C++ Zero-Copy passthrough via
     * `upstream.pipeTo(fixed.writable, { signal: abortController.signal })`
     * — no JS byte-copying. Mid-stream revocation is timer-based
     * (`shouldInterrupt` polled every `pollMs`, cleared on settle;
     * fast transfers completing before `pollMs` incur 0 polls) and a
     * non-null reason aborts the pipe with `Error("REVOKED")`.
     * Full-size accounting on ALL completions (COMPLETED / CANCELLED /
     * REVOKED / UPSTREAM_ERROR): `bytesForwarded = String(fixedLength)`
     * (daily quota is 50 GB/day abuse prevention, not billing).
     */
    fixedLength?: number;
    /** Registers the internal pump promise with ExecutionContext.waitUntil. */
    waitUntil?: (p: Promise<unknown>) => void;
    /**
     * V2: hard streaming deadline (ms). On expiry the stream is aborted
     * locally (no DO RPCs during streaming) and onFinalize fires exactly
     * once with completion "CANCELLED". Applies to both paths.
     */
    maxStreamDurationMs?: number;
  } = {},
): {
  stream: ReadableStream<Uint8Array>;
  cancelUpstream: (reason: unknown) => void;
  bytesForwardedSoFar: () => string;
  byteTracker: { bytesForwarded: string };
} {
  const reservationId = opts.reservationId ?? crypto.randomUUID();
  const byteCap = opts.byteCap ? BigInt(opts.byteCap) : null;
  const streamSpan = opts.streamSpan ?? null;
  const shouldInterrupt = opts.shouldInterrupt;
  const pollBytes = opts.pollBytes ?? 1024 * 1024;
  const pollMs = opts.pollMs ?? 1000;
  const nowFn = opts.now ?? Date.now;
  let bytesSinceLastCheck = 0;
  let lastCheckAt = nowFn();
  const fixedLength = opts.fixedLength;
  const useFixedLength =
    fixedLength !== undefined &&
    Number.isSafeInteger(fixedLength) &&
    fixedLength >= 0 &&
    typeof FixedLengthStream === "function";
  // Null at runtime on the fixed path (C++ pipeTo there, no reader);
  // fallback path always has a real reader.
  const reader = (useFixedLength ? null : upstream.getReader()) as ReadableStreamDefaultReader<Uint8Array>;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const controller = {
    finalized: false,
    cancelCalled: false,
    bytesForwarded: 0n,
    finalizeOnce(completion: StreamCompletion) {
      if (this.finalized) return;
      this.finalized = true;
      if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      try {
        streamSpan?.setAttribute("media.bytes_forwarded", this.bytesForwarded.toString());
        streamSpan?.setAttribute("media.completion", completion);
      } catch {
        /* ignore */
      }
      try {
        streamSpan?.end();
      } catch {
        /* ignore */
      }
      onFinalize({
        reservationId,
        bytesForwarded: this.bytesForwarded.toString(),
        completion,
      });
    },
    ctrl: null as ReadableStreamDefaultController<Uint8Array> | null,
  };
  // ------------------------------------------------------------------
  // B29: C++ Zero-Copy passthrough. `upstream.pipeTo(fixed.writable,
  // { signal })` runs entirely in C++ — no JS byte-copying, ~0 ms JS
  // CPU for fast transfers. Mid-stream revocation is timer-based
  // (recursive setTimeout(pollMs), cleared on settle); a non-null
  // reason aborts the pipe via AbortController. Full-size accounting
  // on ALL completions: bytesForwarded = String(fixedLength) (daily
  // quota is 50 GB/day abuse prevention, not billing).
  // ------------------------------------------------------------------
  if (useFixedLength) {
    const fixed = new FixedLengthStream(fixedLength!);
    const abortController = new AbortController();
    const fullBytes = String(fixedLength!);
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let interruptedCompletion: StreamCompletion | null = null;
    const clearPollTimer = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => { resolveDone = r; });
    const finalizeZeroCopy = (completion: StreamCompletion) => {
      if (controller.finalized) return;
      controller.finalized = true;
      clearPollTimer();
      if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      try { streamSpan?.end(); } catch { /* ignore */ }
      const res = onFinalize({
        reservationId,
        bytesForwarded: fullBytes,
        completion,
      });
      Promise.resolve(res).finally(() => resolveDone()).catch(() => undefined);
    };
    const schedulePoll = () => {
      if (!shouldInterrupt || controller.finalized) return;
      pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (controller.finalized) return;
        let reason: RevocationInterruptReason | null;
        try {
          reason = await shouldInterrupt();
        } catch {
          reason = "REVALIDATION_UNAVAILABLE";
        }
        if (controller.finalized) return;
        if (reason !== null) {
          logEvent("error", {
            event: "media.delivery.revoked_interrupted",
            outcome: reason,
            completion: "REVOKED",
            reservationId,
            bytesForwarded: fullBytes,
            accessMode: opts.accessMode,
            tenantRef: opts.tenantRef,
            providerId: opts.providerId,
          });
          interruptedCompletion = "REVOKED";
          finalizeZeroCopy("REVOKED");
          abortController.abort(new Error("REVOKED"));
          return;
        }
        schedulePoll();
      }, pollMs);
    };
    schedulePoll();
    const cancelUpstreamZeroCopy = (reason: unknown) => {
      if (controller.cancelCalled) return;
      controller.cancelCalled = true;
      if (onUpstreamCancel) onUpstreamCancel(reason);
      interruptedCompletion = "CANCELLED";
      finalizeZeroCopy("CANCELLED");
      const err = reason instanceof Error ? reason : new Error(String(reason ?? "CANCELLED"));
      abortController.abort(err);
    };
    // V2 deadline abort: local timer only, zero DO RPCs while streaming.
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    if (opts.maxStreamDurationMs !== undefined && Number.isFinite(opts.maxStreamDurationMs) && opts.maxStreamDurationMs >= 0) {
      deadlineTimer = setTimeout(() => {
        if (controller.finalized) return;
        interruptedCompletion = "CANCELLED";
        finalizeZeroCopy("CANCELLED");
        abortController.abort(new Error("MAX_STREAM_DURATION_EXCEEDED"));
      }, opts.maxStreamDurationMs);
    }
    upstream
      .pipeTo(fixed.writable, { signal: abortController.signal })
      .then(() => { finalizeZeroCopy("COMPLETED"); }, () => { finalizeZeroCopy(interruptedCompletion ?? "CANCELLED"); })
      .catch(() => undefined);
    opts.waitUntil?.(donePromise);
    return {
      stream: fixed.readable,
      cancelUpstream: cancelUpstreamZeroCopy,
      bytesForwardedSoFar: () => fullBytes,
      byteTracker: { bytesForwarded: fullBytes },
    };
  }
  const cancelUpstream = (reason: unknown) => {
    if (controller.cancelCalled) return;
    controller.cancelCalled = true;
    if (onUpstreamCancel) onUpstreamCancel(reason);
    controller.finalizeOnce("CANCELLED");
    try {
      controller.ctrl?.error(reason instanceof Error ? reason : new Error(String(reason ?? "CANCELLED")));
    } catch {
      /* ignore */
    }
    // Aborts the pending reader.read() → pull guard returns without
    // enqueue/close/error (finalized already). Fire-and-forget: DO NOT await here.
    reader.cancel(reason as string).catch(() => undefined);
  };
  // V2 deadline abort (fallback path): same local timer as the fixed-length
  // path, zero DO RPCs while streaming; cleared in finalizeOnce above.
  if (opts.maxStreamDurationMs !== undefined && Number.isFinite(opts.maxStreamDurationMs) && opts.maxStreamDurationMs >= 0) {
    deadlineTimer = setTimeout(() => {
      if (controller.finalized) return;
      cancelUpstream(new Error("MAX_STREAM_DURATION_EXCEEDED"));
    }, opts.maxStreamDurationMs);
  }
  // Note: `cancelUpstream` must be returned so heartbeat fail-closed can
  // call `reader.cancel()` exactly once, which routes through the wrapper's
  // own cancel/error path. `onUpstreamCancel` is invoked by cancelUpstream.
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller.ctrl = c;
        // B28: do NOT start reading here. pull() is invoked by the
        // Streams engine only when downstream demand exists
        // (highWaterMark: 0 → exactly one chunk in flight), giving
        // O(1) memory regardless of body size.
      },
      async pull(c) {
        try {
          for (;;) {
            if (controller.finalized) return;
            const { value, done } = await reader.read();
            if (controller.finalized) {
              reader.cancel().catch(() => undefined);
              return;
            }
            if (done) {
              controller.finalizeOnce("COMPLETED");
              c.close();
              return;
            }
            if (!value || value.byteLength === 0) continue;
            // REVOCATION INTERRUPT (Slice 239 / Slice 227 T3): evaluated
            // at chunk boundaries only — after read()/done, BEFORE the
            // byte-cap block, so a revoked chunk is never trimmed-
            // enqueued. Due iff bytes-since-check >= pollBytes OR
            // elapsed >= pollMs. Counters reset only after a
            // successful (null) predicate run. A predicate throw is
            // fail-closed: REVALIDATION_UNAVAILABLE (last resort —
            // the production closure never throws).
            if (shouldInterrupt) {
              const due = bytesSinceLastCheck >= pollBytes || nowFn() - lastCheckAt >= pollMs;
              if (due) {
                let reason: RevocationInterruptReason | null;
                try {
                  reason = await shouldInterrupt();
                } catch {
                  reason = "REVALIDATION_UNAVAILABLE";
                }
                if (controller.finalized) {
                  reader.cancel().catch(() => undefined);
                  return;
                }
                if (reason !== null) {
                  // Abort path (byte-limit emit precedent): the
                  // crossing chunk is dropped whole — never enqueued,
                  // never counted in bytesForwarded. Allowlisted
                  // MediaLogEvent fields only; reason rides `outcome`.
                  logEvent("error", {
                    event: "media.delivery.revoked_interrupted",
                    outcome: reason,
                    completion: "REVOKED",
                    reservationId,
                    bytesForwarded: controller.bytesForwarded.toString(),
                    accessMode: opts.accessMode,
                    tenantRef: opts.tenantRef,
                    providerId: opts.providerId,
                  });
                  controller.finalizeOnce("REVOKED");
                  try { await reader.cancel(); } catch { /* ignore */ }
                  c.error(new Error("REVOKED"));
                  return;
                }
                bytesSinceLastCheck = 0;
                lastCheckAt = nowFn();
              }
            }
            // BYTE OVERSHOOT CAP (P0 §4): enforce the reservation ceiling
            // IN REAL TIME, not at settle.
            if (byteCap !== null) {
              const pending = controller.bytesForwarded + BigInt(value.byteLength);
              if (pending > byteCap) {
                const remaining = byteCap - controller.bytesForwarded;
                if (remaining > 0n) {
                  c.enqueue(value.subarray(0, Number(remaining)));
                  controller.bytesForwarded += remaining;
                }
                try {
                  streamSpan?.setAttribute("media.byte_cap_exceeded", true);
                } catch {
                  /* ignore */
                }
                // Slice 59 (Slice 50 G6): structured byte-limit event.
                // Same position as the former unstructured log: after
                // the trimmed enqueue, before finalizeOnce. Allowlisted
                // fields only (reservation + byte counters); no free text.
                logEvent("error", {
                  event: "media.delivery.byte_limit_exceeded",
                  outcome: "BYTE_LIMIT_EXCEEDED",
                  completion: "BYTE_LIMIT_EXCEEDED",
                  reservationId,
                  bytesForwarded: controller.bytesForwarded.toString(),
                  bytesReserved: byteCap.toString(),
                });
                controller.finalizeOnce("BYTE_LIMIT_EXCEEDED");
                try { await reader.cancel(); } catch { /* ignore */ }
                c.error(new Error("BYTE_LIMIT_EXCEEDED"));
                return;
              }
            }
            c.enqueue(value);
            // Count only after enqueue succeeded — the chunk is now on
            // its way to the client through this pipe.
            controller.bytesForwarded += BigInt(value.byteLength);
            // Slice 239: poll counter increments only after a
            // successful enqueue (mirrors the counting above).
            bytesSinceLastCheck += value.byteLength;
            // B28: return after exactly one non-empty chunk so the
            // Streams engine enforces true downstream backpressure.
            return;
          }
        } catch (e) {
          if (!controller.finalized) {
            controller.finalizeOnce("UPSTREAM_ERROR");
            try { c.error(e); } catch { /* ignore */ }
          }
        }
      },
      async cancel() {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        controller.finalizeOnce("CANCELLED");
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    cancelUpstream,
    bytesForwardedSoFar: () => controller.bytesForwarded.toString(),
    byteTracker: { bytesForwarded: "0" },
  };
}
