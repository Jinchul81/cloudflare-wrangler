// Slice 178 — `media.reader.proxy_5xx` tenantRef + providerId attribution
// (Slice 177 audit split ruling).
//
// `media.reader.proxy_5xx` (src/services/reader-service.ts) fires on every
// Reader 5xx inside proxyToReader and is the ONLY structured signal on the
// dashboard conditional-GET preflight path (src/index.ts preflight 5xx
// branch returns a bare 503 READER_UNAVAILABLE with no tenant-bearing
// sibling event to join via requestId). Before this slice it carried no
// tenantRef/providerId. Its sibling `media.reader.unavailable` (main path)
// already carries both (`tenantRef: grant.tenantId || undefined`,
// `providerId: providerIdFor(grant)`), and `media.delivery.not_modified`
// carries tenantRef the same way. This slice threads the same
// pre-normalized pair through verifiedContext at BOTH proxyToReader call
// sites and adds a defense-in-depth `|| undefined` at the emit site.
// cache_result stays identity-free (Slice 62 design stands).
//
// Pins:
//   (a) main-path Reader 5xx (PROVIDER_FETCH grant carrying providerId,
//       MEDIA_READER stubbed 503) -> exactly one proxy_5xx WITH tenantRef
//       + providerId; HTTP 503 READER_UNAVAILABLE shape unchanged.
//   (b) dashboard conditional-GET preflight Reader 5xx (the orphan cell:
//       bare 503, zero reader.unavailable) -> proxy_5xx carries
//       tenantRef + providerId. The dashboard grant here carries a
//       providerId so BOTH fields are discriminators; a provider-less
//       dashboard grant simply drops providerId (cell (c) class).
//   (c) stored-"" grant (manufactured at the DO layer with tenantId:""
//       and providerId:"", policy snapshot without providerId) ->
//       proxy_5xx still emitted exactly once with tenantRef AND
//       providerId ABSENT (normalization), HTTP 503 unchanged.
//   (d) cache_result unchanged is pinned by the existing exactness suites
//       (test/event-payload-exactness.spec.ts direct-call 4-field
//       proxy_5xx pin threads no tenant and must stay green unmodified;
//       test/cache-result-event.spec.ts exact pins) — deliberately not
//       duplicated here beyond the identity-absence sanity asserts below.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { calculateShard, grantLookupFingerprint } from "../src/crypto/fingerprint";
import { signToken } from "../src/crypto/grant-token";
import { signingKeyring } from "../src/crypto/keyring";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-slice178";
const PROVIDER_ID = "provider-slice178";

type Payload = Record<string, unknown>;
function captureAll(): { payloads: Payload[]; stop: () => void } {
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

/** Serialized payload must carry no marker secret / signed URL / R2 key. */
function expectClean(payload: Payload, extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, LOOKUP_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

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
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
    body: rawBody,
  });
}
function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-slice178", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-slice178",
    generation: 1, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}
async function issueUrl(uuid: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}
async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/** Swap MEDIA_READER.fetch for a deterministic stub for the duration of run(). */
async function withReaderStub<T>(stub: () => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const originalFetch = reader.fetch;
  (reader as Record<string, unknown>).fetch = stub;
  try {
    return await run();
  } finally {
    (reader as Record<string, unknown>).fetch = originalFetch;
  }
}

/**
 * Manufacture a stored grant record carrying tenantId:"" AND
 * providerId:"" at the DO layer (Slice 74/116/167 manufacture pattern:
 * createGrant persists verbatim, bypassing validateGrantBody) with a
 * provider-less policy snapshot, and return its signed URL.
 */
async function manufactureEmptyIdentityUrl(
  uuid: string,
  groupId: number,
  overrides: Partial<GrantRecord>,
): Promise<string> {
  const shardId = await calculateShard(uuid, 32);
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const record: GrantRecord = {
    requestFingerprint: fp,
    grantFingerprint: fp,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "",
    providerId: "",
    mediaFileId: "media-slice178",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice178",
    generation: 1,
    policySnapshotCanonical: JSON.stringify({ providerGrantTtlSeconds: 7200 }),
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    ...overrides,
  };
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    initGroup(g: number, v: number, s: number, m: number): Promise<void>;
    createGrant(g: GrantRecord): Promise<{ status: string }>;
  };
  await stub.initGroup(groupId, 2, shardId, 64);
  expect((await stub.createGrant(record)).status).toBe("CREATED");
  const [activeKey] = signingKeyring(env as unknown as GatewayEnv);
  const token = await signToken(activeKey.secret, activeKey.id, { deliveryVersion: 2, shardId, groupId, uuid }, "media.viapost.net", "video.mp4");
  return `https://media.viapost.net/${token}/video.mp4`;
}

describe("Slice 178 proxy_5xx tenantRef + providerId attribution", () => {
  it("(a) main path: provider Reader 503 -> exactly one proxy_5xx WITH tenantRef + providerId, HTTP 503 READER_UNAVAILABLE unchanged", async () => {
    await putOriginal();
    const url = await issueUrl("f1788400-e29b-41d4-a716-446655440001", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
    });
    const cap = captureAll();
    let res: Response;
    let text = "";
    let readerHeaderNames: string[] = [];
    let readerHeaderValues = "";
    try {
      res = await withReaderStub(
        async (req?: Request) => {
          if (req) {
            req.headers.forEach((v, k) => { readerHeaderNames.push(k); readerHeaderValues += `${v}\n`; });
          }
          return new Response("reader down", { status: 503 });
        },
        async () => {
          const r = await SELF.fetch(url);
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(503);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_UNAVAILABLE" });
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(503);
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(typeof events[0].requestId).toBe("string");
    expect(events[0].requestId).not.toBe("");
    expectClean(events[0], [url]);
    // Slice 178 finish (additive): exact field set on the threaded path,
    // and tenant/provider are log-only — never forwarded to Reader as headers.
    expect(Object.keys(events[0]).sort()).toEqual(["event", "outcome", "providerId", "requestId", "status", "tenantRef"]);
    expect(readerHeaderNames.join("\n")).not.toMatch(/tenant|provider/i);
    expect(readerHeaderValues).not.toContain(TENANT);
    expect(readerHeaderValues).not.toContain(PROVIDER_ID);
    // Sanity: the tenant-bearing sibling still fires exactly once on the
    // main path, and cache_result stays identity-free (Slice 62).
    const unavailable = byEvent(cap.payloads, "media.reader.unavailable");
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0].tenantRef).toBe(TENANT);
    expect(unavailable[0].providerId).toBe(PROVIDER_ID);
    const cacheResults = byEvent(cap.payloads, "media.reader.cache_result");
    expect(cacheResults).toHaveLength(1);
    expect(cacheResults[0]).not.toHaveProperty("tenantRef");
    expect(cacheResults[0]).not.toHaveProperty("providerId");
  });

  it("(b) preflight orphan: dashboard conditional-GET Reader 503 -> proxy_5xx WITH tenantRef + providerId, bare HTTP 503 unchanged, zero reader.unavailable", async () => {
    await putOriginal();
    const url = await issueUrl("f1788400-e29b-41d4-a716-446655440002", {
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-slice178-preflight",
      providerId: PROVIDER_ID,
    });
    const cap = captureAll();
    let res: Response;
    let text = "";
    let readerHeaderNames: string[] = [];
    let readerHeaderValues = "";
    try {
      res = await withReaderStub(
        async (req?: Request) => {
          if (req) {
            req.headers.forEach((v, k) => { readerHeaderNames.push(k); readerHeaderValues += `${v}\n`; });
          }
          return new Response("reader down", { status: 503 });
        },
        async () => {
          const r = await SELF.fetch(url, { headers: { "If-None-Match": '"slice178-etag"' } });
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(503);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_UNAVAILABLE" });
    // Orphan-cell proof: no tenant-bearing sibling on this path.
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(503);
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(typeof events[0].requestId).toBe("string");
    expect(events[0].requestId).not.toBe("");
    expectClean(events[0], [url]);
    // Slice 178 finish (additive): exact field set on the threaded path,
    // and tenant/provider are log-only — never forwarded to Reader as headers.
    expect(Object.keys(events[0]).sort()).toEqual(["event", "outcome", "providerId", "requestId", "status", "tenantRef"]);
    expect(readerHeaderNames.join("\n")).not.toMatch(/tenant|provider/i);
    expect(readerHeaderValues).not.toContain(TENANT);
    expect(readerHeaderValues).not.toContain(PROVIDER_ID);
    // cache_result stays identity-free on the preflight path too.
    const cacheResults = byEvent(cap.payloads, "media.reader.cache_result");
    expect(cacheResults).toHaveLength(1);
    expect(cacheResults[0]).not.toHaveProperty("tenantRef");
    expect(cacheResults[0]).not.toHaveProperty("providerId");
  });

  it("(c) stored-\"\" grant: proxy_5xx tenantRef + providerId ABSENT (normalization) with the event still emitted, HTTP 503 unchanged", async () => {
    await putOriginal();
    const url = await manufactureEmptyIdentityUrl("f1788400-e29b-41d4-a716-446655440003", 881781, { status: "ACTIVE" });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await withReaderStub(
        async () => new Response("reader down", { status: 503 }),
        async () => {
          const r = await SELF.fetch(url);
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(503);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_UNAVAILABLE" });
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(503);
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expect(JSON.stringify(events[0])).not.toContain('"tenantRef":""');
    expect(JSON.stringify(events[0])).not.toContain('"providerId":""');
    expectClean(events[0], [url]);
    // Slice 178 finish (additive): exact field set when both are absent.
    expect(Object.keys(events[0]).sort()).toEqual(["event", "outcome", "requestId", "status"]);
  });
});
