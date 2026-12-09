// Slice 23 — P0-12-R07/T07 cache-key construction (schema-versioned,
// identity-free). Pure builder + proxyToReader URL construction with a
// stub MEDIA_READER.fetch (no SELF / no Workers Cache claim: local
// miniflare has no platform cache, so these tests pin key-construction
// equality only, never deployed sharing or purge — U-09 gated).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildReaderObjectPath,
  proxyToReader,
} from "../src/services/reader-service";
import type { GatewayEnv } from "../src/config";

const KEY = "user/tenant-1/media-original.mp4";
// Slash + colon + space + unicode + dots in one immutable key.
const TRICKY_KEY = "tenant:1/media files/ünïcödé.final.v2.mp4";

type FetchStub = ReturnType<typeof vi.fn>;

function stubEnv(
  overrides: Record<string, string | undefined> = {},
): { env: GatewayEnv; fetch: FetchStub } {
  const fetch = vi.fn(async () => new Response("ok", { status: 200 }));
  const env = {
    MEDIA_READ_MODE: "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "test-v1",
    MEDIA_READER: { fetch },
    ...overrides,
  } as unknown as GatewayEnv;
  // An explicit undefined override means "missing var" (deleted-equivalent).
  if (overrides.READER_CACHE_SCHEMA_VERSION === undefined && "READER_CACHE_SCHEMA_VERSION" in overrides) {
    delete (env as Record<string, unknown>).READER_CACHE_SCHEMA_VERSION;
  }
  return { env, fetch };
}

function proxyRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://media.viapost.net/token/file.mp4", {
    method: "GET",
    headers,
  });
}

function capturedInner(fetch: FetchStub, call = 0): Request {
  return fetch.mock.calls[call][0] as Request;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slice 23 buildReaderObjectPath (P0-12-R07)", () => {
  it("same key+version -> exact versioned path with encoded key", () => {
    expect(buildReaderObjectPath(KEY, "test-v1")).toBe(
      `/objects/test-v1/${encodeURIComponent(KEY)}`,
    );
  });

  it("different version -> different path (version isolates cache keys)", () => {
    const a = buildReaderObjectPath(KEY, "test-v1");
    const b = buildReaderObjectPath(KEY, "test-v2");
    expect(a).not.toBe(b);
    expect(a.split("/")[2]).toBe("test-v1");
    expect(b.split("/")[2]).toBe("test-v2");
  });

  it("different key -> different path", () => {
    expect(buildReaderObjectPath(KEY, "test-v1")).not.toBe(
      buildReaderObjectPath("user/tenant-1/other.mp4", "test-v1"),
    );
  });

  it("tricky key (slash/colon/space/unicode/dots) round-trips via segment decode", () => {
    const path = buildReaderObjectPath(TRICKY_KEY, "v2026.12-1");
    const segments = path.split("/");
    // ["", "objects", version, encodedKey] — encodedKey has no literal "/".
    expect(segments).toHaveLength(4);
    expect(segments[1]).toBe("objects");
    expect(segments[2]).toBe("v2026.12-1");
    expect(segments[3]).not.toContain("/");
    expect(decodeURIComponent(segments[3])).toBe(TRICKY_KEY);
  });

  it("missing/empty/slash/whitespace/dot-segment version -> throws naming the setting", () => {
    for (const bad of [undefined, "", " ", "a b", "a/b", "a\tb", "a%2Fb", ".", ".."]) {
      expect(() => buildReaderObjectPath(KEY, bad), String(bad)).toThrow(
        /READER_CACHE_SCHEMA_VERSION/,
      );
    }
  });
});

describe("Slice 23 proxyToReader key construction (P0-12-T07)", () => {
  it("identity-varying verifiedContext/IP -> identical inner URL (identity in headers only)", async () => {
    const { env, fetch } = stubEnv();
    const ctxA = { grantFingerprint: "fp-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", uuid: "550e8400-e29b-41d4-a716-446655440000", requestId: "req-a" };
    const ctxB = { grantFingerprint: "fp-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", uuid: "550e8400-e29b-41d4-a716-446655440001", requestId: "req-b" };

    await proxyToReader(env, proxyRequest({ "CF-Connecting-IP": "203.0.113.1" }), KEY, ctxA);
    await proxyToReader(env, proxyRequest({ "CF-Connecting-IP": "203.0.113.2" }), KEY, ctxB);

    const urlA = capturedInner(fetch, 0).url;
    const urlB = capturedInner(fetch, 1).url;
    expect(urlA).toBe(urlB);
    expect(urlA).toBe(`https://reader.internal/objects/test-v1/${encodeURIComponent(KEY)}`);
    // No identity material anywhere in the cache-key URL.
    for (const identity of [ctxA.grantFingerprint, ctxA.uuid, ctxA.requestId, ctxB.grantFingerprint, ctxB.uuid, ctxB.requestId, "203.0.113.1", "203.0.113.2"]) {
      expect(urlA).not.toContain(identity);
    }
    // Identity still reaches Reader — as headers only, unchanged.
    expect(capturedInner(fetch, 0).headers.get("X-Gateway-Grant-Fingerprint")).toBe(ctxA.grantFingerprint);
    expect(capturedInner(fetch, 1).headers.get("X-Gateway-Grant-Fingerprint")).toBe(ctxB.grantFingerprint);
    expect(capturedInner(fetch, 0).headers.get("X-Gateway-Grant-Uuid")).toBe(ctxA.uuid);
    expect(capturedInner(fetch, 1).headers.get("X-Gateway-Grant-Uuid")).toBe(ctxB.uuid);
    expect(capturedInner(fetch, 0).headers.get("X-Gateway-Client-Ip")).toBe("203.0.113.1");
    expect(capturedInner(fetch, 1).headers.get("X-Gateway-Client-Ip")).toBe("203.0.113.2");
  });

  it("different READER_CACHE_SCHEMA_VERSION env -> different inner URL", async () => {
    const first = stubEnv({ READER_CACHE_SCHEMA_VERSION: "test-v1" });
    const second = stubEnv({ READER_CACHE_SCHEMA_VERSION: "test-v2" });
    await proxyToReader(first.env, proxyRequest(), KEY, { grantFingerprint: "fp-x", uuid: "uuid-x" });
    await proxyToReader(second.env, proxyRequest(), KEY, { grantFingerprint: "fp-x", uuid: "uuid-x" });
    expect(capturedInner(first.fetch).url).not.toBe(capturedInner(second.fetch).url);
    expect(capturedInner(second.fetch).url).toContain("/objects/test-v2/");
  });

  it("missing/invalid version -> rejects BEFORE any fetch (fail closed, no unversioned fallback)", async () => {
    for (const bad of [undefined, "", "a b", "a/b", " "]) {
      const { env, fetch } = stubEnv({ READER_CACHE_SCHEMA_VERSION: bad });
      await expect(
        proxyToReader(env, proxyRequest(), KEY, { grantFingerprint: "fp-x", uuid: "uuid-x" }),
        String(bad),
      ).rejects.toThrow(/READER_CACHE_SCHEMA_VERSION/);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("R2_ONLY keeps the same versioned key and the no-store fetch init", async () => {
    const { env, fetch } = stubEnv({ MEDIA_READ_MODE: "R2_ONLY" });
    await proxyToReader(env, proxyRequest(), KEY, { grantFingerprint: "fp-x", uuid: "uuid-x" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(capturedInner(fetch).url).toBe(
      `https://reader.internal/objects/test-v1/${encodeURIComponent(KEY)}`,
    );
    expect(fetch.mock.calls[0][1]).toEqual({ cache: "no-store" });
    expect(capturedInner(fetch).headers.get("X-Gateway-Read-Mode")).toBe("R2_ONLY");
  });
});
