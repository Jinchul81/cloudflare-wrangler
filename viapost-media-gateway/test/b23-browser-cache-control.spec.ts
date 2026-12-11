// B23/B25/B27: Gateway outward public media responses emit
// `public, max-age=<BROWSER_CACHE_TTL_SECONDS>, immutable` + ETag so both the browser
// and Gateway Workers Caching (`cache.enabled: true`,
// `cross_version_cache: true`) can cache immutable media (`cf-cache-status:
// HIT` at the edge). Reader's internal `cf-cache-status` is never leaked
// directly from FORWARDED_HEADERS; errors / `/healthz` stay
// `private, no-store, max-age=0` so Workers Caching never caches them.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const UUID = "550e8400-e29b-41d4-a716-446655440001";
const ORIGINAL_KEY = "user/t/b23.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": idem,
    },
    body: rawBody,
  });
}

async function issueUrl(): Promise<string> {
  const body = JSON.stringify({
    idempotencyKey: UUID,
    uuid: UUID,
    mediaFileId: "media-b23",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "b23.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b23",
    generation: 1,
    ownerUserId: "00000000-0000-4000-8000-000000000001",
    tenantId: "tenant-b23",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", UUID, body));
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

function setEnv(name: string, value: string | undefined): string | undefined {
  const rec = env as unknown as Record<string, unknown>;
  const orig = rec[name] as string | undefined;
  if (value === undefined) delete rec[name];
  else rec[name] = value;
  return orig;
}
function restoreEnv(name: string, orig: string | undefined): void {
  const rec = env as unknown as Record<string, unknown>;
  if (orig === undefined) delete rec[name];
  else rec[name] = orig;
}

describe("B23 Gateway Browser Cache-Control", () => {
  let origTtl: string | undefined;
  let origMode: string | undefined;
  beforeEach(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
    origTtl = (env as unknown as Record<string, unknown>).BROWSER_CACHE_TTL_SECONDS as string | undefined;
  });
  afterEach(() => {
    restoreEnv("BROWSER_CACHE_TTL_SECONDS", origTtl);
    restoreEnv("MEDIA_READ_MODE", origMode);
    origMode = undefined;
  });

  it("public GET 200 emits public, max-age=300, immutable + ETag + content-length, no leaked cf-cache-status", async () => {
    const url = await issueUrl();
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, immutable");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(res.headers.get("cf-cache-status")).toBeNull();
    expect(res.headers.get("content-length")).toBe("32");
    expect((await res.arrayBuffer()).byteLength).toBe(32);
  });

  it("overridden BROWSER_CACHE_TTL_SECONDS=14400 is emitted on 200", async () => {
    setEnv("BROWSER_CACHE_TTL_SECONDS", "14400");
    const url = await issueUrl();
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=14400, immutable");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(res.headers.get("content-length")).toBe("32");
    expect((await res.arrayBuffer()).byteLength).toBe(32);
  });

  it("public GET 206 (R2_ONLY range) emits public, max-age=300, immutable + content-length", async () => {
    origMode = setEnv("MEDIA_READ_MODE", "R2_ONLY");
    const url = await issueUrl();
    const res = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, immutable");
    expect(res.headers.get("etag")).toBeTruthy();
    expect(res.headers.get("cf-cache-status")).toBeNull();
    expect(res.headers.get("content-length")).toBe("10");
    expect((await res.arrayBuffer()).byteLength).toBe(10);
  });

  it("public HEAD 200 emits public, max-age=300, immutable + content-length", async () => {
    const url = await issueUrl();
    const res = await SELF.fetch(url, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, immutable");
    expect(res.headers.get("content-length")).toBe("32");
  });

  it("zero-byte GET 200 emits content-length 0, immutable, empty body", async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put("user/t/b23-empty.mp4", new Uint8Array(0), { httpMetadata: { contentType: "video/mp4" } });
    const emptyUuid = "550e8400-e29b-41d4-a716-446655440002";
    const body = JSON.stringify({
      idempotencyKey: emptyUuid,
      uuid: emptyUuid,
      mediaFileId: "media-b23-empty",
      r2ObjectKey: "user/t/b23-empty.mp4",
      deliveryFileName: "b23-empty.mp4",
      fileSizeBytes: "0",
      contentType: "video/mp4",
      etag: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      accessMode: "PROVIDER_FETCH",
      methods: ["GET", "HEAD"],
      deliveryId: "delivery-b23-empty",
      generation: 1,
      ownerUserId: "00000000-0000-4000-8000-000000000001",
      tenantId: "tenant-b23",
        platformPolicyRevision: 1,
      tenantPolicyVersion: 1,
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    const issued = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", emptyUuid, body));
    expect(issued.status).toBe(200);
    const url = ((await issued.json()) as { url: string }).url;
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, immutable");
    expect(res.headers.get("content-length")).toBe("0");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("conditional GET 304 emits public, max-age=300, immutable + ETag", async () => {
    const url = await issueUrl();
    const first = await SELF.fetch(url);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    await first.arrayBuffer();
    const res = await SELF.fetch(url, { headers: { "If-None-Match": etag! } });
    expect(res.status).toBe(304);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, immutable");
    expect(res.headers.get("etag")).toBe(etag);
  });

  it("error responses remain private, no-store, max-age=0 (401/404/410)", async () => {
    const unauth = await SELF.fetch("https://media.viapost.net/nope");
    expect([401, 404]).toContain(unauth.status);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store, max-age=0");

    const legacy = await SELF.fetch("https://media.viapost.net/user/t/m1.mp4?exp=1893456000&sig=deadbeef");
    expect(legacy.status).toBe(410);
    expect(legacy.headers.get("cache-control")).toBe("private, no-store, max-age=0");

    // B25: /healthz must stay no-store so Workers Caching never caches it.
    const healthz = await SELF.fetch("https://media.viapost.net/healthz");
    expect(healthz.status).toBe(200);
    expect(healthz.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    await healthz.arrayBuffer();
  });
});
