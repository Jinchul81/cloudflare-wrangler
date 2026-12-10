import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { resolveCacheThreshold, parseReaderObjectPath, resolveReaderCacheTtl } from "../src/index";

const ORIGINAL_KEY = "user/tenant-1/media-original.mp4";
const DERIVED_KEY = "internal/derived/auto-scale/tiktok-photo/artifact-1.jpg";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const DERIVED_BODY = new TextEncoder().encode("derived-image-bytes-0123456789");

function gatewayContext(): Record<string, string> {
  return {
    "X-Gateway-Grant-Fingerprint": "fp-test-00000000000000000000000000000000",
    "X-Gateway-Grant-Uuid": "550e8400-e29b-41d4-a716-446655440000",
  };
}

// P0-12-R06 / T06: cold-cache HEAD protection.
// R2 call counting: `env.MEDIA_BUCKET` in `cloudflare:test` is a shared
// binding object — SELF.fetch dispatches to the worker with the same env
// reference, so wrapping its get/head methods observes worker-internal R2
// calls. Each counting test wraps before the request and restores after.
type Bucket = typeof env.MEDIA_BUCKET;
function countR2Calls() {
  const bucket = env.MEDIA_BUCKET as Bucket & {
    get: Bucket["get"];
    head: Bucket["head"];
  };
  const originalGet = bucket.get;
  const originalHead = bucket.head;
  const counts = { get: 0, head: 0 };
  bucket.get = (function (...args: Parameters<Bucket["get"]>) {
    counts.get += 1;
    return (originalGet as (...a: unknown[]) => unknown).call(bucket, ...args);
  }) as Bucket["get"];
  bucket.head = (function (...args: Parameters<Bucket["head"]>) {
    counts.head += 1;
    return (originalHead as (...a: unknown[]) => unknown).call(bucket, ...args);
  }) as Bucket["head"];
  return {
    counts,
    restore() {
      bucket.get = originalGet;
      bucket.head = originalHead;
    },
  };
}

// staging-only: deployed cache not claimed
describe("P0-12-R05/T05 threshold decision", () => {
  it("undefined only → unset (today's behavior preserved; no invented default)", () => {
    expect(resolveCacheThreshold(undefined)).toEqual({ kind: "unset" });
  });

  it("present-but-empty/whitespace-only → invalid (catalog: malformed, never unset)", () => {
    expect(resolveCacheThreshold("")).toEqual({ kind: "invalid", raw: "" });
    expect(resolveCacheThreshold("   ")).toEqual({ kind: "invalid", raw: "   " });
  });

  it("valid decimal-MB → exact bytes (1 MB = 1,000,000, no float)", () => {
    expect(resolveCacheThreshold("1")).toEqual({ kind: "valid", maxBytes: 1_000_000 });
    expect(resolveCacheThreshold("0.00001")).toEqual({ kind: "valid", maxBytes: 10 });
    expect(resolveCacheThreshold("5.5")).toEqual({ kind: "valid", maxBytes: 5_500_000 });
    // leading zeros are accepted (unambiguous value)
    expect(resolveCacheThreshold("007")).toEqual({ kind: "valid", maxBytes: 7_000_000 });
    // trailing zeros beyond 6dp stay exact in bytes
    expect(resolveCacheThreshold("1.5000000")).toEqual({ kind: "valid", maxBytes: 1_500_000 });
    expect(resolveCacheThreshold("2.0000000000")).toEqual({ kind: "valid", maxBytes: 2_000_000 });
  });

  it("zero MB → valid maxBytes 0 (finite, never unlimited)", () => {
    expect(resolveCacheThreshold("0")).toEqual({ kind: "valid", maxBytes: 0 });
    expect(resolveCacheThreshold("0.000000")).toEqual({ kind: "valid", maxBytes: 0 });
  });

  it("boundary: largest MB value fitting MAX_SAFE_INTEGER bytes → valid", () => {
    expect(resolveCacheThreshold("9007199254.740991")).toEqual({
      kind: "valid",
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
  });

  it("invalid malformed forms → invalid (no trimming/exponent/hex/lenient float)", () => {
    for (const bad of [
      "abc",
      "NaN",
      "Infinity",
      "1e2",
      "0x10",
      ".5",
      "5.",
      " 1.5",
      "1.5 ",
      "+1.5",
      "1.2.3",
    ]) {
      expect(resolveCacheThreshold(bad), bad).toEqual({ kind: "invalid", raw: bad });
    }
  });

  it("invalid negative (incl. -0) → invalid (fail closed, never widest-cap)", () => {
    for (const bad of ["-1", "-0", "-0.5"]) {
      expect(resolveCacheThreshold(bad), bad).toEqual({ kind: "invalid", raw: bad });
    }
  });

  it("invalid inexact >6dp fraction → invalid (not exact in whole bytes)", () => {
    for (const bad of ["0.0000001", "1.0000001", "0.1234567"]) {
      expect(resolveCacheThreshold(bad), bad).toEqual({ kind: "invalid", raw: bad });
    }
  });

  it("invalid overflow past MAX_SAFE_INTEGER bytes → invalid (never float-wrapped)", () => {
    expect(resolveCacheThreshold("9007199254.740992")).toEqual({
      kind: "invalid",
      raw: "9007199254.740992",
    });
    expect(resolveCacheThreshold("9999999999999").kind).toBe("invalid");
  });
});

// staging-only: deployed cache not claimed
describe("Media Reader (Phase 3 R2 connection)", () => {
  beforeEach(async () => {
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
    await env.MEDIA_BUCKET.put(DERIVED_KEY, DERIVED_BODY, {
      httpMetadata: { contentType: "image/jpeg" },
    });
  });

  it("GET original object returns full body with correct headers", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("GET derived (auto-scale) object returns its own body and content type", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(DERIVED_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(DERIVED_BODY);
  });

  it("missing object → 404", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent("user/does-not-exist.mp4")}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(404);
  });

  it("HEAD returns headers only, no body", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { method: "HEAD", headers: gatewayContext() },
    );
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
  });

  it("P0-12-T06: HEAD on cold cache is metadata-only — correct headers, empty body, ZERO get() calls", async () => {
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { method: "HEAD", headers: gatewayContext() },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
      expect(res.headers.get("etag")).toBeTruthy();
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      // R06/T06 observability: HEAD must never issue a full-object get().
      expect(r2.counts.get).toBe(0);
      expect(r2.counts.head).toBeGreaterThan(0);
    } finally {
      r2.restore();
    }
  });

  it("P0-12-T06: HEAD + matching If-None-Match still returns 304, ZERO get() calls", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { method: "HEAD", headers: { ...gatewayContext(), "If-None-Match": etag! } },
      );
      expect(res.status).toBe(304);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      expect(r2.counts.get).toBe(0);
    } finally {
      r2.restore();
    }
  });

  it("P0-12-T06: HEAD on missing object returns 404 without get()", async () => {
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent("user/does-not-exist.mp4")}`,
        { method: "HEAD", headers: gatewayContext() },
      );
      expect(res.status).toBe(404);
      expect(r2.counts.get).toBe(0);
    } finally {
      r2.restore();
    }
  });

  it("P0-12-T06: GET control — still performs a full-object get()", async () => {
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: gatewayContext() },
      );
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
      // GET must still fill: exactly one full-object read.
      expect(r2.counts.get).toBeGreaterThan(0);
    } finally {
      r2.restore();
    }
  });

  it("Range + matching If-None-Match returns 304 (If-None-Match before Range)", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), Range: "bytes=0-9", "If-None-Match": etag! } },
    );
    expect(res.status).toBe(304);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("Range + non-matching If-None-Match returns 200 Full in CACHE_FIRST (staging-only: deployed cache not claimed)", async () => {
    // Default mode (no X-Gateway-Read-Mode) is CACHE_FIRST: Reader never
    // slices Range itself; the Full 200 is returned for Workers Cache.
    // staging-only: deployed cache not claimed.
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), Range: "bytes=0-9", "If-None-Match": '"no-match"' } },
    );
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("Range in R2_ONLY mode is sliced by Reader as 206", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=0-9" } },
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
  });

  it("Weak ETag (W/) match returns 304 (Weak comparison)", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": `W/${etag}` } },
    );
    expect(res.status).toBe(304);
  });

  it("ETag list with one match returns 304", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": `"unrelated", ${etag}` } },
    );
    expect(res.status).toBe(304);
  });

  it("ETag with comma inside quotes: only the outside-comma list is split", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    // `"opaque,tag"` must be treated as ONE candidate; the list is then
    // `"opaque,tag"` + `W/<real-etag>`. A naive split would break the first
    // candidate and still match the real etag, so assert the comma-tag alone
    // does NOT match when the real etag is absent.
    const onlyComma = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": '"opaque,tag"' } },
    );
    expect(onlyComma.status).toBe(200);
    const withReal = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": `"opaque,tag", W/${etag}` } },
    );
    expect(withReal.status).toBe(304);
  });

  it("Malformed If-None-Match list is treated as no match (200), not an error", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": "garbage-without-quotes" } },
    );
    expect(res.status).toBe(200);
  });

  it("If-None-Match: * with existing object returns 304", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": "*" } },
    );
    expect(res.status).toBe(304);
  });

  it("HEAD + matching If-None-Match returns 304", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { method: "HEAD", headers: { ...gatewayContext(), "If-None-Match": etag! } },
    );
    expect(res.status).toBe(304);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("If-None-Match matching etag returns 304 (head-based, no body)", async () => {
    const first = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "If-None-Match": etag! } },
    );
    expect(res.status).toBe(304);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    expect(res.headers.get("etag")).toBe(etag);
  });

  it("Range GET returns 200 Full in CACHE_FIRST (staging-only: deployed cache not claimed)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), Range: "bytes=0-9" } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("without gateway context → 403 (internal calls only)", async () => {
    const res = await SELF.fetch(`https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`);
    expect(res.status).toBe(403);
  });

  it("filename is never used to reconstruct the key (grant key is opaque)", async () => {
    // Delivering a grant that names a different filename still resolves the exact persisted key.
    // Here we prove Reader resolves only the full r2ObjectKey from the path, never a bare filename.
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent("video.mp4")}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(404);
    const exact = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(exact.status).toBe(200);
  });

  it("R05 unset: small object keeps cacheable full response (public, max-age=604800)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("R05 tiny threshold: oversize object bypasses cache-first (direct path, no cacheable response)", async () => {
    const r2 = countR2Calls();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const orig = (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
    (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = "0.00001";
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: gatewayContext() },
      );
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
      //irect-path indicator: never cacheable
      expect(res.headers.get("cache-control")).not.toContain("public, max-age=604800");
      // Size check via head() BEFORE get() when threshold is set
      expect(r2.counts.head).toBeGreaterThan(0);
    } finally {
      r2.restore();
      warn.mockRestore();
      if (orig === undefined) delete (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
      else (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = orig;
    }
  });

  it("R05 tiny threshold: oversize Range request reaches R2 range slicing (206), not full-200-cacheable", async () => {
    const orig = (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
    (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = "0.00001";
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: { ...gatewayContext(), Range: "bytes=0-9" } },
      );
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
      expect(res.headers.get("cache-control")).toContain("no-store");
    } finally {
      if (orig === undefined) delete (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
      else (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = orig;
    }
  });

  it("R05 large threshold: cache-first preserved (public, max-age=604800)", async () => {
    const orig = (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
    (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = "512";
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: gatewayContext() },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
      // Range on a within-threshold object still returns full 200 cache-first
      const rangeRes = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: { ...gatewayContext(), Range: "bytes=0-9" } },
      );
      expect(rangeRes.status).toBe(200);
      expect(rangeRes.headers.get("cache-control")).toBe("public, max-age=604800");
    } finally {
      if (orig === undefined) delete (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
      else (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = orig;
    }
  });

  it("R05 zero threshold: valid 0 bytes bypasses cache-first for any positive-size object", async () => {
    const r2 = countR2Calls();
    const orig = (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
    (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = "0";
    try {
      const res = await SELF.fetch(
        `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
        { headers: gatewayContext() },
      );
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
      // Valid-path bypass: direct/no-store, and size probed via head()
      // (the invalid fail-closed path issues no head probe on this GET).
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.get("cache-control")).not.toContain("public, max-age=604800");
      expect(r2.counts.head).toBeGreaterThan(0);
    } finally {
      r2.restore();
      if (orig === undefined) delete (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
      else (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = orig;
    }
  });

  it("R05 invalid var: fail closed — no cacheable response ever, never widest-cap", async () => {
    for (const bad of ["not-a-number", "-5"]) {
      const orig = (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
      (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = bad;
      try {
        const res = await SELF.fetch(
          `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
          { headers: gatewayContext() },
        );
        expect(res.status).toBe(200);
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
        expect(res.headers.get("cache-control")).not.toContain("public, max-age=604800");
        expect(res.headers.get("cache-control")).toContain("no-store");

        const rangeRes = await SELF.fetch(
          `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
          { headers: { ...gatewayContext(), Range: "bytes=0-9" } },
        );
        expect(rangeRes.status).toBe(206);
      } finally {
        if (orig === undefined) delete (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"];
        else (env as Record<string, unknown>)["WORKERS_CACHE_MAX_OBJECT_SIZE_MB"] = orig;
      }
    }
  });
});

// staging-only: deployed cache not claimed
describe("P0-12-R03 — Direct-path range contract (R2_ONLY)", () => {
  function r2Context(): Record<string, string> {
    return { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY" };
  }

  it("T03: If-Range matching current ETag → 206 exact interval", async () => {
    const etag = (await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: r2Context() },
    )).headers.get("etag");
    expect(etag).toBeTruthy();
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...r2Context(), Range: "bytes=0-9", "If-Range": etag! } },
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY.subarray(0, 10));
  });

  it("T03: If-Range mismatching → full 200 (range ignored)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...r2Context(), Range: "bytes=0-9", "If-Range": '"stale-etag"' } },
    );
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("T03: unsatisfiable Range on direct path → 416 (verified via R2)", async () => {
    // A range whose start is strictly beyond the object size is
    // unsatisfiable per RFC 9110 §14.3. R2 answers such ranges with an
    // explicit unsatisfiable response (10039 in this harness); the Reader
    // maps it to 416. A start exactly at the size may clip-to-full (200);
    // only start > size is strictly unsatisfiable.
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...r2Context(), Range: `bytes=${ORIGINAL_BODY.byteLength}-${ORIGINAL_BODY.byteLength + 100}` } },
    );
    expect(res.status).toBe(416);
  });

  it("T03: direct path without If-Range still slices 206 (no regression)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...r2Context(), Range: "bytes=0-9" } },
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
  });
});

// Slice 23 — P0-12-R07/T07 cache-key construction. The platform Workers
// Cache keys by the inner URL in production; locally (miniflare, no
// Workers Cache) these tests pin parser round-trips and key-construction
// equality only — NOT deployed sharing, NOT purge (U-09 gated).
// staging-only: deployed cache not claimed.
// Legacy single-segment form is retained (documented back-compat /
// test-only; the Gateway always sends the versioned form). Legacy and
// versioned cannot be confused: encodeURIComponent escapes "/" as
// %2F, so a legacy remainder has ZERO literal "/" (1 segment) while a
// versioned remainder has exactly ONE (2 segments); >2 segments or a
// malformed version segment fail closed (400 no-store) below.
describe("Slice 23 parseReaderObjectPath (P0-12-R07)", () => {
  const TRICKY_KEY = "tenant:1/media files/ünïcödé.final.v2.mp4";

  it("legacy single-segment form decodes to the exact key (slashes/colons/spaces/unicode/dots)", () => {
    expect(parseReaderObjectPath(`/objects/${encodeURIComponent(TRICKY_KEY)}`)).toEqual({
      kind: "legacy",
      objectKey: TRICKY_KEY,
    });
  });

  it("versioned form decodes to the exact key with its schema version", () => {
    expect(
      parseReaderObjectPath(`/objects/test-v1/${encodeURIComponent(TRICKY_KEY)}`),
    ).toEqual({ kind: "versioned", schemaVersion: "test-v1", objectKey: TRICKY_KEY });
  });

  it("a key that looks version-prefixed is never misdecoded (segment count decides)", () => {
    const lookalike = "test-v1/secret.mp4";
    // Legacy: one segment ("test-v1%2Fsecret.mp4") -> the whole key, NOT
    // version="test-v1" + key="secret.mp4".
    expect(parseReaderObjectPath(`/objects/${encodeURIComponent(lookalike)}`)).toEqual({
      kind: "legacy",
      objectKey: lookalike,
    });
    // Versioned for the same key: two segments, key segment still encoded.
    expect(
      parseReaderObjectPath(`/objects/test-v1/${encodeURIComponent(lookalike)}`),
    ).toEqual({ kind: "versioned", schemaVersion: "test-v1", objectKey: lookalike });
  });

  it("malformed version / segment counts -> invalid (never guess)", () => {
    const enc = encodeURIComponent(ORIGINAL_KEY);
    for (const bad of [
      `/objects/bad%20version/${enc}`, // whitespace in version segment
      `/objects/a%2Fb/${enc}`, // encoded slash in version segment
      `/objects//${enc}`, // empty version segment
      `/objects/test-v1/extra/${enc}`, // 3 segments after /objects/
      `/objects/test-v1/`, // empty key segment
      `/objects/`, // empty remainder
      `/objects/%zz`, // undecodable legacy segment
      `/other/${enc}`, // wrong prefix
    ]) {
      expect(parseReaderObjectPath(bad), bad).toEqual({ kind: "invalid" });
    }
  });
});

describe("Slice 23 P0-12-R07/T07 versioned serving", () => {
  const TRICKY_KEY = "tenant:1/media files/ünïcödé.final.v2.mp4";
  const TRICKY_BODY = new TextEncoder().encode("tricky-key-body-0123456789");
  const LOOKALIKE_KEY = "test-v1/secret.mp4";
  const LOOKALIKE_BODY = new TextEncoder().encode("lookalike-key-body");
  const PLAIN_SECRET_BODY = new TextEncoder().encode("plain-secret-body");

  beforeEach(async () => {
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
    await env.MEDIA_BUCKET.put(TRICKY_KEY, TRICKY_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
    await env.MEDIA_BUCKET.put(LOOKALIKE_KEY, LOOKALIKE_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
    await env.MEDIA_BUCKET.put("secret.mp4", PLAIN_SECRET_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  it("T07: versioned request serves the correct object (bytes/etag identical to legacy)", async () => {
    const legacy = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    const versioned = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(legacy.status).toBe(200);
    expect(versioned.status).toBe(200);
    expect(versioned.headers.get("etag")).toBe(legacy.headers.get("etag"));
    expect(new Uint8Array(await versioned.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("T07: colon/slash/space/unicode/dots key round-trips in versioned AND legacy forms", async () => {
    for (const path of [
      `/objects/${encodeURIComponent(TRICKY_KEY)}`,
      `/objects/test-v1/${encodeURIComponent(TRICKY_KEY)}`,
    ]) {
      const res = await SELF.fetch(`https://reader.internal${path}`, {
        headers: gatewayContext(),
      });
      expect(res.status, path).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(TRICKY_BODY);
    }
  });

  it("T07: lookalike key is not misdecoded as versioned+plain in either form", async () => {
    const legacyLookalike = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(LOOKALIKE_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(legacyLookalike.status).toBe(200);
    expect(new Uint8Array(await legacyLookalike.arrayBuffer())).toEqual(LOOKALIKE_BODY);

    const versionedLookalike = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(LOOKALIKE_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(versionedLookalike.status).toBe(200);
    expect(new Uint8Array(await versionedLookalike.arrayBuffer())).toEqual(LOOKALIKE_BODY);

    const versionedPlain = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent("secret.mp4")}`,
      { headers: gatewayContext() },
    );
    expect(versionedPlain.status).toBe(200);
    expect(new Uint8Array(await versionedPlain.arrayBuffer())).toEqual(PLAIN_SECRET_BODY);
  });

  it("T07: identity-varying gateway contexts resolve to one key construction (same URL -> same bytes/etag)", async () => {
    const ctxA = gatewayContext();
    const ctxB = {
      "X-Gateway-Grant-Fingerprint": "fp-other-111111111111111111111111111111",
      "X-Gateway-Grant-Uuid": "550e8400-e29b-41d4-a716-446655440099",
      "X-Request-Id": "req-other",
      "X-Gateway-Client-Ip": "203.0.113.9",
    };
    const url = `https://reader.internal/objects/test-v1/${encodeURIComponent(ORIGINAL_KEY)}`;
    const a = await SELF.fetch(url, { headers: ctxA });
    const b = await SELF.fetch(url, { headers: ctxB });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.headers.get("etag")).toBe(a.headers.get("etag"));
    expect(new Uint8Array(await b.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });

  it("malformed version segment / extra segments -> 400 no-store (fail closed)", async () => {
    const enc = encodeURIComponent(ORIGINAL_KEY);
    for (const path of [
      `/objects/bad%20version/${enc}`,
      `/objects//${enc}`,
      `/objects/test-v1/extra/${enc}`,
    ]) {
      const res = await SELF.fetch(`https://reader.internal${path}`, {
        headers: gatewayContext(),
      });
      expect(res.status, path).toBe(400);
      expect(res.headers.get("cache-control"), path).toContain("no-store");
    }
  });

  it("versioned request without gateway context -> 403 (auth behavior unchanged)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(ORIGINAL_KEY)}`,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("versioned HEAD and R2_ONLY range are unchanged (200 headers-only / 206 exact)", async () => {
    const head = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(ORIGINAL_KEY)}`,
      { method: "HEAD", headers: gatewayContext() },
    );
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    expect(head.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));

    const range = await SELF.fetch(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=0-9" } },
    );
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
  });
});

// Slice 26 — P0-12-R04/T04 two-path equivalence. Existing suites above pin
// each path in isolation (CACHE_FIRST full 200, R2_ONLY 206/If-Range/416,
// If-None-Match forms, HEAD metadata-only, oversize forceDirect); the tests
// below pin that the SAME object is described identically across both
// routings. Local scope only: CACHE_FIRST is asserted as the worker-visible
// full 200 (Workers Cache slicing in production is NOT claimed here — the
// slice-10 caveat stands), and U-16 client interpretation of the declared
// headers is gated/not claimed.
// staging-only: deployed cache not claimed.
describe("Slice 26 P0-12-R04/T04 two-path equivalence", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  function cacheFirstContext(): Record<string, string> {
    return { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" };
  }
  function directContext(): Record<string, string> {
    return { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY" };
  }

  it("T04 full-object equivalence: CACHE_FIRST full GET vs direct full GET — same bytes/etag/total/type, cacheability per mode contract", async () => {
    const cacheFirst = await SELF.fetch(OBJECT_URL, { headers: cacheFirstContext() });
    const direct = await SELF.fetch(OBJECT_URL, { headers: directContext() });
    expect(cacheFirst.status).toBe(200);
    expect(direct.status).toBe(200);
    const etag = cacheFirst.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(direct.headers.get("etag")).toBe(etag);
    expect(cacheFirst.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
    expect(direct.headers.get("content-length")).toBe(cacheFirst.headers.get("content-length"));
    expect(direct.headers.get("content-type")).toBe(cacheFirst.headers.get("content-type"));
    expect(cacheFirst.headers.get("accept-ranges")).toBe("bytes");
    expect(direct.headers.get("accept-ranges")).toBe("bytes");
    expect(cacheFirst.headers.get("content-range")).toBeNull();
    expect(direct.headers.get("content-range")).toBeNull();
    // Declared cacheability class per mode contract (not client behavior):
    // CACHE_FIRST full fill is cacheable; the direct path is never cacheable.
    expect(cacheFirst.headers.get("cache-control")).toBe("public, max-age=604800");
    expect(direct.headers.get("cache-control")).toBe("no-store");
    const cacheBody = new Uint8Array(await cacheFirst.arrayBuffer());
    const directBody = new Uint8Array(await direct.arrayBuffer());
    expect(directBody).toEqual(cacheBody);
    expect(cacheBody).toEqual(ORIGINAL_BODY);
  });

  it("T04 ranged equivalence: direct 206 interval/body equals the corresponding slice of the cache-first full body", async () => {
    const cacheFirst = await SELF.fetch(OBJECT_URL, { headers: cacheFirstContext() });
    expect(cacheFirst.status).toBe(200);
    const etag = cacheFirst.headers.get("etag");
    expect(etag).toBeTruthy();
    const cacheBody = new Uint8Array(await cacheFirst.arrayBuffer());
    for (const [start, end] of [[4, 11], [31, 31]] as const) {
      const label = `bytes=${start}-${end}`;
      const res = await SELF.fetch(OBJECT_URL, {
        headers: { ...directContext(), Range: label, "If-Range": etag! },
      });
      expect(res.status, label).toBe(206);
      expect(res.headers.get("content-range"), label).toBe(
        `bytes ${start}-${end}/${ORIGINAL_BODY.byteLength}`,
      );
      expect(res.headers.get("content-length"), label).toBe(String(end - start + 1));
      expect(res.headers.get("etag"), label).toBe(etag);
      expect(res.headers.get("content-type"), label).toBe(cacheFirst.headers.get("content-type"));
      expect(res.headers.get("accept-ranges"), label).toBe("bytes");
      expect(res.headers.get("cache-control"), label).toBe("no-store");
      expect(new Uint8Array(await res.arrayBuffer()), label).toEqual(
        cacheBody.subarray(start, end + 1),
      );
    }
  });

  it("T04 If-None-Match identical on both paths: matching validator (+Range) → 304 with equal validator outputs", async () => {
    const etag = (await SELF.fetch(OBJECT_URL, { headers: cacheFirstContext() })).headers.get("etag");
    expect(etag).toBeTruthy();
    const seen: Array<{ etag: string | null; cacheControl: string | null }> = [];
    for (const [label, ctx] of [["CACHE_FIRST", cacheFirstContext()], ["R2_ONLY", directContext()]] as const) {
      const res = await SELF.fetch(OBJECT_URL, {
        headers: { ...ctx, Range: "bytes=4-11", "If-None-Match": etag! },
      });
      expect(res.status, label).toBe(304);
      expect((await res.arrayBuffer()).byteLength, label).toBe(0);
      seen.push({ etag: res.headers.get("etag"), cacheControl: res.headers.get("cache-control") });
    }
    expect(seen[0].etag).toBe(etag);
    expect(seen[1].etag).toBe(seen[0].etag);
    expect(seen[1].cacheControl).toBe(seen[0].cacheControl);
  });

  it("T04 If-None-Match non-match identical on both paths: neither returns 304; both serve the same full object", async () => {
    const bodies: Uint8Array[] = [];
    for (const [label, ctx] of [["CACHE_FIRST", cacheFirstContext()], ["R2_ONLY", directContext()]] as const) {
      const res = await SELF.fetch(OBJECT_URL, {
        headers: { ...ctx, "If-None-Match": '"no-match-etag"' },
      });
      expect(res.status, label).toBe(200);
      expect(res.headers.get("content-length"), label).toBe(String(ORIGINAL_BODY.byteLength));
      bodies.push(new Uint8Array(await res.arrayBuffer()));
    }
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[0]).toEqual(ORIGINAL_BODY);
  });

  it("T04 HEAD equivalence: HEAD via CACHE_FIRST and via R2_ONLY returns the same metadata as the full GET, null body, zero get() calls", async () => {
    const full = await SELF.fetch(OBJECT_URL, { headers: cacheFirstContext() });
    expect(full.status).toBe(200);
    const fullEtag = full.headers.get("etag");
    expect(fullEtag).toBeTruthy();
    // Slice 30 (architect-approved expectation change): Cache-Control now
    // follows routing like GET — CACHE_FIRST public vs R2_ONLY no-store —
    // instead of the previous public-on-both pin replaced below. All other
    // HEAD metadata semantics (etag/length/type/accept-ranges/null body)
    // remain equal to the full GET.
    const directFull = await SELF.fetch(OBJECT_URL, { headers: directContext() });
    expect(directFull.status).toBe(200);
    const r2 = countR2Calls();
    try {
      const seen: Response[] = [];
      for (const ctx of [cacheFirstContext(), directContext()]) {
        const res = await SELF.fetch(OBJECT_URL, { method: "HEAD", headers: ctx });
        expect(res.status).toBe(200);
        expect((await res.arrayBuffer()).byteLength).toBe(0);
        seen.push(res);
      }
      for (const res of seen) {
        expect(res.headers.get("etag")).toBe(fullEtag);
        expect(res.headers.get("content-length")).toBe(full.headers.get("content-length"));
        expect(res.headers.get("content-type")).toBe(full.headers.get("content-type"));
        expect(res.headers.get("accept-ranges")).toBe("bytes");
      }
      expect(seen[0].headers.get("cache-control")).toBe(full.headers.get("cache-control"));
      expect(seen[0].headers.get("cache-control")).toBe("public, max-age=604800");
      expect(seen[1].headers.get("cache-control")).toBe(directFull.headers.get("cache-control"));
      expect(seen[1].headers.get("cache-control")).toBe("no-store");
      // Slice-12a semantics hold on either routing: metadata-only, no fill.
      expect(r2.counts.get).toBe(0);
      expect(r2.counts.head).toBeGreaterThanOrEqual(2);
    } finally {
      r2.restore();
    }
  });

  it("T04 wrong length at Reader level: HEAD mirrors head() storage size verbatim (no recomputed/fabricated total)", async () => {
    // Boundary: a wrong/inconsistent length is simulable only at the head()
    // metadata boundary (the real R2 binding always supplies a numeric
    // size, so a *missing* length is not simulable here). The Gateway byte
    // cap (P0-13 / slice 5a) — not this Reader test — governs forwarding
    // when declared lengths lie; no Gateway validator behavior is claimed.
    const etag = (await SELF.fetch(OBJECT_URL, { headers: cacheFirstContext() })).headers.get("etag");
    expect(etag).toBeTruthy();
    const simulatedSize = 999; // deliberately != ORIGINAL_BODY.byteLength (32)
    const bucket = env.MEDIA_BUCKET as Bucket & { head: Bucket["head"] };
    const originalHead = bucket.head;
    bucket.head = (async function (...args: Parameters<Bucket["head"]>) {
      const real = await (originalHead as (...a: unknown[]) => Promise<R2Object | null>).call(
        bucket,
        ...args,
      );
      if (!real) return real;
      return {
        size: simulatedSize,
        httpEtag: real.httpEtag,
        writeHttpMetadata(headers: Headers) {
          real.writeHttpMetadata(headers);
        },
      } as unknown as R2Object;
    }) as Bucket["head"];
    try {
      for (const [label, ctx] of [["CACHE_FIRST", cacheFirstContext()], ["R2_ONLY", directContext()]] as const) {
        const res = await SELF.fetch(OBJECT_URL, { method: "HEAD", headers: ctx });
        expect(res.status, label).toBe(200);
        // The declared total is exactly the storage metadata size — Reader
        // neither substitutes the real body length (32) nor drops the total.
        expect(res.headers.get("content-length"), label).toBe(String(simulatedSize));
        expect(res.headers.get("etag"), label).toBe(etag);
        expect((await res.arrayBuffer()).byteLength, label).toBe(0);
      }
    } finally {
      bucket.head = originalHead;
    }
  });
});

// Slice 30 — Reader HEAD Cache-Control alignment with forceDirect
// (slice-11 deferred follow-up). HEAD reuses the already-fetched head()
// metadata (no additional probe, zero get()) to derive Cache-Control with
// the same routing/threshold semantics as GET: R2_ONLY / invalid threshold
// (fail closed) / valid threshold with size > maxBytes -> no-store;
// otherwise -> public, max-age=604800. 304 Cache-Control, GET paths, and
// If-None-Match evaluation order are out of scope and unchanged here.
// staging-only: deployed cache not claimed.
describe("Slice 30 HEAD Cache-Control alignment with forceDirect", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  const THRESHOLD_ENV = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

  beforeEach(async () => {
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  it("Slice 30: HEAD R2_ONLY -> no-store (matches direct GET), zero get(), exactly one head()", async () => {
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(OBJECT_URL, {
        method: "HEAD",
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.get("etag")).toBeTruthy();
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      expect(r2.counts.get).toBe(0);
      expect(r2.counts.head).toBe(1);
    } finally {
      r2.restore();
    }
  });

  it("Slice 30: HEAD CACHE_FIRST + invalid threshold -> no-store fail closed + loud console.error, zero get()", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV];
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "not-a-number";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(OBJECT_URL, {
        method: "HEAD",
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      expect(r2.counts.get).toBe(0);
      expect(r2.counts.head).toBe(1);
      const logged = errSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      expect(logged).toContain(
        "[Media Reader] invalid WORKERS_CACHE_MAX_OBJECT_SIZE_MB (fail closed: cache-first disabled)",
      );
      expect(logged).toContain("not-a-number");
    } finally {
      r2.restore();
      errSpy.mockRestore();
      if (orig === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
      else (env as Record<string, unknown>)[THRESHOLD_ENV] = orig;
    }
  });

  it("Slice 30: HEAD CACHE_FIRST + valid threshold exceeded (10 bytes < 32-byte object) -> no-store, zero get()", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV];
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "0.00001";
    const r2 = countR2Calls();
    try {
      const res = await SELF.fetch(OBJECT_URL, {
        method: "HEAD",
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
      expect((await res.arrayBuffer()).byteLength).toBe(0);
      expect(r2.counts.get).toBe(0);
      expect(r2.counts.head).toBe(1);
    } finally {
      r2.restore();
      if (orig === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
      else (env as Record<string, unknown>)[THRESHOLD_ENV] = orig;
    }
  });

  it("Slice 30: HEAD CACHE_FIRST + valid threshold exactly equal (32 bytes == 32-byte object) -> public (strict > semantics)", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV];
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "0.000032";
    try {
      const res = await SELF.fetch(OBJECT_URL, {
        method: "HEAD",
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    } finally {
      if (orig === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
      else (env as Record<string, unknown>)[THRESHOLD_ENV] = orig;
    }
  });

  it("Slice 30: HEAD CACHE_FIRST + unset threshold -> public, max-age=604800 unchanged", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV];
    delete (env as Record<string, unknown>)[THRESHOLD_ENV];
    try {
      const res = await SELF.fetch(OBJECT_URL, {
        method: "HEAD",
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    } finally {
      if (orig === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
      else (env as Record<string, unknown>)[THRESHOLD_ENV] = orig;
    }
  });
});

// Slice 33 — P0-12-R08/T08 responsibility boundary (Reader tests only).
// Already pinned before this slice (NOT re-asserted here):
//   - both grant-context headers absent -> 403 (legacy path, "without
//     gateway context" above) and on the versioned path (Slice 23,
//     "versioned request without gateway context -> 403 no-store");
//   - identity-varying but normal-looking contexts resolve to the same
//     object (Slice 23 T07, status/etag/body only).
// This block pins the gaps: empty-string and single-header context
// forms, garbage (non-empty) context values being served identically
// (Reader performs NO grant validation — the Gateway owns
// authorization; this presence gate is only the trusted-binding caller
// check), zero storage mutation across representative invocations,
// and exact plain-text error bodies (no bucket/key/binding leakage).
// Local scope only: no deployed binding-privacy or platform claim.
describe("Slice 33 P0-12-R08/T08 responsibility boundary", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  const VALID_FP = "fp-test-00000000000000000000000000000000";
  const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";

  beforeEach(async () => {
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  function sortedHeaderEntries(headers: Headers): Array<[string, string]> {
    return [...headers.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  // Wrap only inside this block (shared harness untouched): count every
  // mutating R2 method that exists at runtime on the binding, plus get/
  // head as a positive control that worker-internal calls are observed.
  // `upload` does not exist on R2Bucket in the installed types (only
  // put/delete/createMultipartUpload/resumeMultipartUpload); it is
  // wrapped only if a runtime function is present.
  function countBucketMutations() {
    const bucket = env.MEDIA_BUCKET as unknown as Record<string, unknown>;
    const names = ["put", "delete", "createMultipartUpload", "resumeMultipartUpload", "upload", "get", "head"] as const;
    const originals = new Map<string, unknown>();
    const counts: Record<string, number> = {};
    const wrapped: string[] = [];
    for (const name of names) {
      counts[name] = 0;
      const original = bucket[name];
      originals.set(name, original);
      if (typeof original === "function") {
        wrapped.push(name);
        bucket[name] = (...args: unknown[]) => {
          counts[name] += 1;
          return (original as (...a: unknown[]) => unknown).apply(bucket, args);
        };
      }
    }
    return {
      counts,
      wrapped,
      reset() {
        for (const name of Object.keys(counts)) counts[name] = 0;
      },
      restore() {
        for (const name of names) {
          const original = originals.get(name);
          if (original === undefined) delete bucket[name];
          else bucket[name] = original;
        }
      },
    };
  }

  it("T08 context gate: empty-string fingerprint and/or uuid -> 403 no-store 'Forbidden'", async () => {
    for (const [label, headers] of [
      ["empty fingerprint, valid uuid", { "X-Gateway-Grant-Fingerprint": "", "X-Gateway-Grant-Uuid": VALID_UUID }],
      ["valid fingerprint, empty uuid", { "X-Gateway-Grant-Fingerprint": VALID_FP, "X-Gateway-Grant-Uuid": "" }],
      ["both empty", { "X-Gateway-Grant-Fingerprint": "", "X-Gateway-Grant-Uuid": "" }],
    ] as const) {
      const res = await SELF.fetch(OBJECT_URL, { headers });
      expect(res.status, label).toBe(403);
      expect(res.headers.get("cache-control"), label).toBe("no-store");
      expect(await res.text(), label).toBe("Forbidden");
    }
  });

  it("T08 context gate: only one grant-context header present -> 403 no-store 'Forbidden'", async () => {
    for (const [label, headers] of [
      ["only fingerprint", { "X-Gateway-Grant-Fingerprint": VALID_FP }],
      ["only uuid", { "X-Gateway-Grant-Uuid": VALID_UUID }],
    ] as const) {
      const res = await SELF.fetch(OBJECT_URL, { headers });
      expect(res.status, label).toBe(403);
      expect(res.headers.get("cache-control"), label).toBe("no-store");
      expect(await res.text(), label).toBe("Forbidden");
    }
  });

  it("T08 no grant validation at Reader: garbage non-empty context values serve identically (status/headers/body) to normal context", async () => {
    const garbageContext: Record<string, string> = {
      "X-Gateway-Grant-Fingerprint": "not-a-real-fingerprint !!! $$$",
      "X-Gateway-Grant-Uuid": "definitely-not-a-uuid",
    };
    for (const method of ["GET", "HEAD"] as const) {
      const normal = await SELF.fetch(OBJECT_URL, { method, headers: gatewayContext() });
      const garbage = await SELF.fetch(OBJECT_URL, { method, headers: garbageContext });
      expect(garbage.status, method).toBe(200);
      expect(normal.status, method).toBe(200);
      expect(sortedHeaderEntries(garbage.headers), method).toEqual(sortedHeaderEntries(normal.headers));
      const garbageBody = new Uint8Array(await garbage.arrayBuffer());
      const normalBody = new Uint8Array(await normal.arrayBuffer());
      expect(garbageBody, method).toEqual(normalBody);
      if (method === "GET") expect(garbageBody, method).toEqual(ORIGINAL_BODY);
    }
  });

  it("T08 no storage mutation: put/delete/upload-family never called across GET, HEAD, 206, 404, 400, and 403 invocations", async () => {
    const CONTROL_KEY = "slice33-mutation-control.tmp";
    const mutations = countBucketMutations();
    try {
      // Positive control (test-side, through the wrapped binding): the
      // counter must observe a real put, proving a zero below is not a
      // silently unwrapped binding. Then reset before worker calls.
      expect(mutations.wrapped).toContain("put");
      expect(mutations.wrapped).toContain("delete");
      await env.MEDIA_BUCKET.put(CONTROL_KEY, new TextEncoder().encode("control"));
      expect(mutations.counts.put).toBe(1);
      mutations.reset();

      const missingKey = "user/does-not-exist.mp4";
      const scenarios: Array<[string, () => Promise<Response>, number]> = [
        ["full GET", () => SELF.fetch(OBJECT_URL, { headers: gatewayContext() }), 200],
        ["HEAD", () => SELF.fetch(OBJECT_URL, { method: "HEAD", headers: gatewayContext() }), 200],
        ["ranged 206 (R2_ONLY)", () => SELF.fetch(OBJECT_URL, { headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "R2_ONLY", Range: "bytes=0-9" } }), 206],
        ["404 missing object", () => SELF.fetch(`https://reader.internal/objects/${encodeURIComponent(missingKey)}`, { headers: gatewayContext() }), 404],
        ["400 malformed versioned path", () => SELF.fetch(`https://reader.internal/objects/test-v1/extra/${encodeURIComponent(ORIGINAL_KEY)}`, { headers: gatewayContext() }), 400],
        ["403 context missing", () => SELF.fetch(OBJECT_URL), 403],
      ];
      for (const [label, run, expectedStatus] of scenarios) {
        const res = await run();
        expect(res.status, label).toBe(expectedStatus);
        await res.arrayBuffer();
      }
      for (const name of ["put", "delete", "createMultipartUpload", "resumeMultipartUpload", "upload"]) {
        if (mutations.wrapped.includes(name)) {
          expect(mutations.counts[name], `${name} must never be called by Reader`).toBe(0);
        }
      }
      // Positive control: the worker really did read through the same
      // wrapped binding during the GET/HEAD/206/404 scenarios above.
      expect(mutations.counts.get).toBeGreaterThan(0);
      expect(mutations.counts.head).toBeGreaterThan(0);
    } finally {
      mutations.restore();
      await env.MEDIA_BUCKET.delete(CONTROL_KEY).catch(() => {});
    }
  });

  it("T08 error leakage: 404 missing-object body is exactly 'Not Found' (no key/bucket/binding strings)", async () => {
    const missingKey = "user/does-not-exist.mp4";
    const res = await SELF.fetch(
      `https://reader.internal/objects/${encodeURIComponent(missingKey)}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toBe("Not Found");
    expect(body).not.toContain(missingKey);
    expect(body).not.toContain("MEDIA_BUCKET");
    expect(body).not.toContain("viapost-media");
  });

  it("T08 error leakage: 400 malformed versioned path body is exactly 'Invalid Object Key' (no key/bucket/binding strings)", async () => {
    const res = await SELF.fetch(
      `https://reader.internal/objects/test-v1/extra/${encodeURIComponent(ORIGINAL_KEY)}`,
      { headers: gatewayContext() },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(body).toBe("Invalid Object Key");
    expect(body).not.toContain(ORIGINAL_KEY);
    expect(body).not.toContain(encodeURIComponent(ORIGINAL_KEY));
    expect(body).not.toContain("MEDIA_BUCKET");
    expect(body).not.toContain("viapost-media");
  });
});

// Slice 37 — P0-21-T04 gap-fills (Reader-local only).
// staging-only: deployed cache not claimed
// Three cells had spec-defined local behavior but no Reader test:
// (a) GET at-threshold equality (P0-12-T05 "at, just below, just above";
//     HEAD equality was pinned by Slice 30, GET equality was not);
// (b) If-Range on pure CACHE_FIRST (full 200 fill for match AND mismatch —
//     Range is never forwarded on the fill path; deployed cache-layer
//     slicing / If-Range handling is NOT claimed here);
// (c) If-Range on oversize-forced-direct (Slice 13 defines oversize /
//     invalid forceDirect as the direct path; only the no-If-Range
//     forced-direct case was pinned before).
// Characterization tests pinning current src to the spec'd local contract
// (Slice 26/33 precedent); a failure here is a src defect to report, not
// to fix in this slice (Reader src frozen). Env mutation follows the
// capture-before-assign idiom (Slice 26 lesson).
describe("Slice 37 P0-21-T04 honesty gap-fills", () => {
  const OBJECT_URL = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;
  const THRESHOLD_ENV = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

  beforeEach(async () => {
    await env.MEDIA_BUCKET.put(ORIGINAL_KEY, ORIGINAL_BODY, {
      httpMetadata: { contentType: "video/mp4" },
    });
  });

  function restoreThreshold(orig: unknown) {
    if (orig === undefined) delete (env as Record<string, unknown>)[THRESHOLD_ENV];
    else (env as Record<string, unknown>)[THRESHOLD_ENV] = orig;
  }

  it("T04/T05 limit: GET at exactly threshold (32B == 32-byte object) stays cache-first public (strict >)", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV]; // capture BEFORE assign
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "0.000032"; // 32 bytes exactly
    try {
      const res = await SELF.fetch(OBJECT_URL, { headers: gatewayContext() });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=604800");
      expect(res.headers.get("content-length")).toBe(String(ORIGINAL_BODY.byteLength));
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
    } finally {
      restoreThreshold(orig);
    }
  });

  it("T04 If-Range on CACHE_FIRST: match and mismatch both return the full 200 fill (Range never forwarded)", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV]; // capture BEFORE assign
    delete (env as Record<string, unknown>)[THRESHOLD_ENV]; // unset = pure CACHE_FIRST
    try {
      const etag = (await SELF.fetch(OBJECT_URL, {
        headers: { ...gatewayContext(), "X-Gateway-Read-Mode": "CACHE_FIRST" },
      })).headers.get("etag");
      expect(etag).toBeTruthy();
      for (const [label, ifRange] of [["match", etag!], ["mismatch", '"stale-etag"']] as const) {
        const res = await SELF.fetch(OBJECT_URL, {
          headers: {
            ...gatewayContext(),
            "X-Gateway-Read-Mode": "CACHE_FIRST",
            Range: "bytes=0-9",
            "If-Range": ifRange,
          },
        });
        expect(res.status, label).toBe(200);
        expect(res.headers.get("content-length"), label).toBe(String(ORIGINAL_BODY.byteLength));
        expect(res.headers.get("content-range"), label).toBeNull();
        expect(res.headers.get("cache-control"), label).toBe("public, max-age=604800");
        expect(new Uint8Array(await res.arrayBuffer()), label).toEqual(ORIGINAL_BODY);
      }
    } finally {
      restoreThreshold(orig);
    }
  });

  it("T04 If-Range on oversize-forced-direct: mismatch -> full 200 no-store, match -> 206 exact (direct contract via bypass)", async () => {
    const orig = (env as Record<string, unknown>)[THRESHOLD_ENV]; // capture BEFORE assign
    (env as Record<string, unknown>)[THRESHOLD_ENV] = "0.00001"; // 10 bytes < 32-byte object
    try {
      const etag = (await SELF.fetch(OBJECT_URL, { headers: gatewayContext() })).headers.get("etag");
      expect(etag).toBeTruthy();
      const mismatch = await SELF.fetch(OBJECT_URL, {
        headers: { ...gatewayContext(), Range: "bytes=0-9", "If-Range": '"stale-etag"' },
      });
      expect(mismatch.status).toBe(200);
      expect(mismatch.headers.get("cache-control")).toBe("no-store");
      expect(new Uint8Array(await mismatch.arrayBuffer())).toEqual(ORIGINAL_BODY);
      const match = await SELF.fetch(OBJECT_URL, {
        headers: { ...gatewayContext(), Range: "bytes=0-9", "If-Range": etag! },
      });
      expect(match.status).toBe(206);
      expect(match.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
      expect(match.headers.get("cache-control")).toBe("no-store");
      expect(new Uint8Array(await match.arrayBuffer())).toEqual(ORIGINAL_BODY.subarray(0, 10));
    } finally {
      restoreThreshold(orig);
    }
  });
});

// B23: V2 Reader Cache — `public, max-age=<READER_CACHE_TTL_SECONDS>`
// (default 604800, 7 days); invalid values fail closed to `no-store`.
describe("B23 READER_CACHE_TTL_SECONDS", () => {
  const TTL_ENV = "READER_CACHE_TTL_SECONDS";
  function setTtl(value: string | undefined) {
    const orig = (env as Record<string, unknown>)[TTL_ENV];
    if (value === undefined) delete (env as Record<string, unknown>)[TTL_ENV];
    else (env as Record<string, unknown>)[TTL_ENV] = value;
    return orig;
  }
  function restoreTtl(orig: unknown) {
    if (orig === undefined) delete (env as Record<string, unknown>)[TTL_ENV];
    else (env as Record<string, unknown>)[TTL_ENV] = orig;
  }
  const url = `https://reader.internal/objects/${encodeURIComponent(ORIGINAL_KEY)}`;

  it("resolveReaderCacheTtl: undefined/empty -> 604800; strict positive int; invalid -> not ok", () => {
    expect(resolveReaderCacheTtl(undefined)).toEqual({ ok: true, seconds: 604800 });
    expect(resolveReaderCacheTtl("")).toEqual({ ok: true, seconds: 604800 });
    expect(resolveReaderCacheTtl("   ")).toEqual({ ok: true, seconds: 604800 });
    expect(resolveReaderCacheTtl("3600")).toEqual({ ok: true, seconds: 3600 });
    expect(resolveReaderCacheTtl("604800")).toEqual({ ok: true, seconds: 604800 });
    for (const bad of ["0", "abc", "-1", "1.5", " 3600", "3600 ", "+3600"]) {
      expect(resolveReaderCacheTtl(bad), bad).toEqual({ ok: false, raw: bad });
    }
  });

  it('custom READER_CACHE_TTL_SECONDS="3600" emits public, max-age=3600 on GET/HEAD/304', async () => {
    const orig = setTtl("3600");
    try {
      const res = await SELF.fetch(url, { headers: gatewayContext() });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      const etag = res.headers.get("etag");
      await res.arrayBuffer();

      const head = await SELF.fetch(url, { method: "HEAD", headers: gatewayContext() });
      expect(head.status).toBe(200);
      expect(head.headers.get("cache-control")).toBe("public, max-age=3600");

      const notModified = await SELF.fetch(url, { headers: { ...gatewayContext(), "If-None-Match": etag! } });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("cache-control")).toBe("public, max-age=3600");
    } finally {
      restoreTtl(orig);
    }
  });

  it('invalid READER_CACHE_TTL_SECONDS ("0"/"abc") fails closed to no-store on GET/HEAD/304', async () => {
    for (const bad of ["0", "abc"]) {
      const orig = setTtl(bad);
      try {
        const res = await SELF.fetch(url, { headers: gatewayContext() });
        expect(res.status, bad).toBe(200);
        expect(res.headers.get("cache-control"), bad).toBe("no-store");
        const etag = res.headers.get("etag");
        await res.arrayBuffer();

        const head = await SELF.fetch(url, { method: "HEAD", headers: gatewayContext() });
        expect(head.status, bad).toBe(200);
        expect(head.headers.get("cache-control"), bad).toBe("no-store");

        const notModified = await SELF.fetch(url, { headers: { ...gatewayContext(), "If-None-Match": etag! } });
        expect(notModified.status, bad).toBe(304);
        expect(notModified.headers.get("cache-control"), bad).toBe("no-store");
      } finally {
        restoreTtl(orig);
      }
    }
  });
});
