// Admitted response contract validation (P0-13-R01/R02).
// The contract carried from admission (expected status, total size, admitted
// interval, reserved byte count) is the ONLY authority for what may be
// delivered. Both Reader paths validate against it before downstream headers
// are committed. Pure validator — no IO, no buffering, no reader fetch; the
// caller decides rejection vs forwarding.
export interface AdmittedContract {
  /** 200 for a full-object (or approved If-Range fallback) response; 206 for an admitted single range. */
  expectedStatus: 200 | 206;
  /** Total object size in bytes. */
  totalSize: number;
  /** Admitted interval start (inclusive) for ranges, null for full-object. */
  rangeStart: number | null;
  /** Admitted interval end (inclusive) for ranges, null for full-object. */
  rangeEnd: number | null;
  /** Reserved byte count from admission—the only byte authority downstream. */
  reservedBytes: number;
}

export interface ReaderResponseMeta {
  /** Reader response status. */
  status: number;
  /** Reader's declared total object size, if any. */
  totalSize: number | null;
  /** Reader's Content-Range header value, e.g. "bytes 100-199/1000", if any. */
  contentRange: string | null;
  /** Reader's Content-Length, if any. */
  contentLength: number | null;
}

export type ValidationResult = { ok: true } | { ok: false; reason: string };

function parseContentRange(value: string): { start: number; end: number; total: number } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) };
}

/**
 * Validate a Reader response against the admitted contract.
 * MUST be called before any byte is forwarded and before downstream headers
 * are committed. Any mismatch → pre-byte rejection; the caller returns the
 * full reservation per P0-10.
 */
export function validateReaderResponse(contract: AdmittedContract, meta: ReaderResponseMeta): ValidationResult {
  // Unexpected status: a 200 must not answer a 206 admission (and vice versa).
  if (meta.status !== contract.expectedStatus) {
    return { ok: false, reason: `unexpected status ${meta.status} for admission ${contract.expectedStatus}` };
  }
  if (contract.expectedStatus === 206) {
    // A ranged response must describe exactly the admitted interval and total.
    if (!meta.contentRange) return { ok: false, reason: "missing content-range for ranged admission" };
    const cr = parseContentRange(meta.contentRange);
    if (!cr) return { ok: false, reason: "unparseable content-range" };
    if (cr.start !== contract.rangeStart || cr.end !== contract.rangeEnd) {
      return { ok: false, reason: "interval mismatch" };
    }
    if (cr.total !== contract.totalSize) return { ok: false, reason: "total mismatch" };
    const expectedLen = (contract.rangeEnd ?? 0) - (contract.rangeStart ?? 0) + 1;
    if (meta.contentLength !== null && meta.contentLength !== expectedLen) {
      return { ok: false, reason: "length mismatch" };
    }
    if (expectedLen !== contract.reservedBytes) return { ok: false, reason: "reserved bytes mismatch" };
    return { ok: true as const };
  }
  // Full-object admission: must not describe a partial range (partial-as-full).
  if (meta.contentRange) return { ok: false, reason: "partial-as-full" };
  if (meta.totalSize !== null && meta.totalSize !== contract.totalSize) {
    return { ok: false, reason: "total mismatch" };
  }
  if (meta.contentLength !== null && meta.contentLength !== contract.totalSize) {
    return { ok: false, reason: "length mismatch" };
  }
  return { ok: true };
}
