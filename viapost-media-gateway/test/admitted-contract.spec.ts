// Slice 5a (Admitted response contract validation, P0-13-R01/R02 subset).
// The contract carried from admission defines what may be delivered; the
// Gateway validates Reader responses against it BEFORE forwarding any bytes.
// Both Reader paths validate against the same contract (pure validator, no IO).
import { describe, it, expect } from "vitest";
import { validateReaderResponse } from "../src/services/admitted-contract";
import type { AdmittedContract, ReaderResponseMeta } from "../src/services/admitted-contract";

function contract(overrides: Partial<AdmittedContract> = {}): AdmittedContract {
  return {
    expectedStatus: 206,
    totalSize: 1000,
    rangeStart: 100,
    rangeEnd: 199,
    reservedBytes: 100,
    ...overrides,
  };
}

function meta(points: Partial<ReaderResponseMeta>): ReaderResponseMeta {
  return { status: 206, totalSize: 1000, contentRange: null, contentLength: null, ...points };
}

describe("admitted response contract validation (slice 5a)", () => {
  it("T02: unexpected 200 for a ranged admission is rejected pre-byte", () => {
    const res = validateReaderResponse(contract(), meta({ status: 200, contentLength: 1000 }));
    expect(res.ok).toBe(false);
  });

  it("T02: wrong interval is rejected", () => {
    const res = validateReaderResponse(contract(), meta({ contentRange: "bytes 200-299/1000", contentLength: 100 }));
    expect(res.ok).toBe(false);
  });

  it("T02: wrong total is rejected", () => {
    const res = validateReaderResponse(contract(), meta({ totalSize: 9999, contentRange: "bytes 100-199/9999", contentLength: 100 }));
    expect(res.ok).toBe(false);
  });

  it("T02: partial-as-full is rejected (full admission, partial range)", () => {
    const c = contract({ expectedStatus: 200, rangeStart: null, rangeEnd: null, reservedBytes: 1000 });
    const res = validateReaderResponse(c, meta({ status: 200, contentRange: "bytes 0-99/1000", contentLength: 100 }));
    expect(res.ok).toBe(false);
  });

  it("T02: disagreeing length is rejected", () => {
    const res = validateReaderResponse(contract(), meta({ contentRange: "bytes 100-199/1000", contentLength: 999 }));
    expect(res.ok).toBe(false);
  });

  it("T02: reserved bytes mismatch is rejected at the R02 level", () => {
    const c = contract({ reservedBytes: 999 }); // admission reserved 999 for a 100-byte interval
    const res = validateReaderResponse(c, meta({ contentRange: "bytes 100-199/1000", contentLength: 100 }));
    expect(res.ok).toBe(false);
  });

  it("T01: exact-interval + length match passes (both paths share the contract)", () => {
    const res = validateReaderResponse(contract(), meta({ contentRange: "bytes 100-199/1000", contentLength: 100 }));
    expect(res.ok).toBe(true);
  });

  it("T01: full-object admission with matching length passes", () => {
    const c = contract({ expectedStatus: 200, rangeStart: null, rangeEnd: null, reservedBytes: 1000 });
    const res = validateReaderResponse(c, meta({ status: 200, contentLength: 1000 }));
    expect(res.ok).toBe(true);
  });
});
