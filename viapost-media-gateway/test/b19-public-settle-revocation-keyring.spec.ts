// B19: F-02 handlePublic OwnerMediaDO settle leak, F-04 REVOCATION_STORE
// entry check at handlePublic, F-06 non-canonical KID keyring entries.
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";
import { signingKeyring } from "../src/crypto/keyring";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SECRET_19 = "test-signing-secret-b19-kid19-at-least-32bytes";
const SECRET_20 = "test-signing-secret-b19-kid20-at-least-32bytes";
const KEY_ID = "viapost-prod-2026-01";
const OBJECT_KEY = "user/t/b19.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-b19";

function fetchWithEnv(req: Request, overrides: Record<string, string> = {}): Promise<Response> {
  const envArg = { ...env, ...overrides } as unknown as GatewayEnv;
  return worker.fetch(req, envArg, createExecutionContext());
}

async function signEnsure(uuid: string, bodyOverrides: Record<string, unknown> = {}): Promise<Request> {
  const rawBody = JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: `media-${uuid.slice(-4)}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b19",
    generation: 1,
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...bodyOverrides,
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": uuid },
    body: rawBody,
  });
}

async function ensureOk(uuid: string, bodyOverrides: Record<string, unknown> = {}, envOverrides: Record<string, string> = {}): Promise<string> {
  const res = await fetchWithEnv(await signEnsure(uuid, bodyOverrides), envOverrides);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

afterEach(async () => {
  const envRecord = env as unknown as Record<string, unknown>;
  delete envRecord.GRANT_URL_SIGNING_KEYRING;
  delete envRecord.GRANT_TOKEN_FORMAT;
});

describe("B19 F-02: handlePublic settles OwnerMediaDO admission after completed GET", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("3 sequential dashboard GETs with per-media/per-user cap 1 all succeed and leave zero active rows", async () => {
    const uuid = "b1900000-0000-4000-8000-000000001901";
    const url = await ensureOk(uuid, {
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-b19",
      mediaFileId: "media-b19-f02",
    });
    const caps = { MAX_DASHBOARD_STREAMS_PER_MEDIA: "1", MAX_DASHBOARD_STREAMS_PER_USER: "1" };
    for (let i = 0; i < 3; i++) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(url), { ...env, ...caps } as unknown as GatewayEnv, ctx);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
      await waitOnExecutionContext(ctx);
    }
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): { snapshot(): Promise<{ activeRows: number }> } } })
      .OWNER_MEDIA.getByName(`grant:${uuid}:owner`);
    const snap = await owner.snapshot();
    expect(snap.activeRows).toBe(0);
  });
});

describe("B19 F-04: REVOCATION_STORE entry check before Reader dispatch", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("V1 (KID 19) and V2 (KID 20) GET+HEAD return 401 INVALID_GRANT with zero Reader calls once DO-revoked", async () => {
    const v1Url = await ensureOk("b1900000-0000-4000-8000-000000001902", {}, {
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 19: SECRET_19 }),
    });
    const v2Url = await ensureOk("b1900000-0000-4000-8000-000000001903", {}, {
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 20: SECRET_20 }),
      GRANT_TOKEN_FORMAT: "v2",
    });
    const ring = JSON.stringify({ 19: SECRET_19, 20: SECRET_20 });

    // Positive control: both serve before revocation.
    for (const [u, extra] of [[v1Url, {}], [v2Url, {}]] as const) {
      const ok = await fetchWithEnv(new Request(u), { GRANT_URL_SIGNING_KEYRING: ring, ...extra });
      expect(ok.status).toBe(200);
      expect(new Uint8Array(await ok.arrayBuffer())).toEqual(BODY);
    }

    const store = (env as unknown as { REVOCATION_STORE: { getByName(n: string): { revokeKey(k: number): Promise<unknown>; isKeyRevoked(k: number): Promise<boolean> } } })
      .REVOCATION_STORE.getByName("global");
    await store.revokeKey(19);
    await store.revokeKey(20);
    expect(await store.isKeyRevoked(19)).toBe(true);
    expect(await store.isKeyRevoked(20)).toBe(true);

    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    let readerCalls = 0;
    const boundFetch = (originalFetch as (...a: unknown[]) => Promise<Response>).bind(reader);
    (reader as Record<string, unknown>).fetch = async (...args: unknown[]) => {
      readerCalls += 1;
      return boundFetch(...args);
    };
    try {
      for (const url of [v1Url, v2Url]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await fetchWithEnv(new Request(url, { method }), { GRANT_URL_SIGNING_KEYRING: ring });
          expect(res.status).toBe(401);
          const text = await res.text();
          expect(text).toContain("INVALID_GRANT");
          expect(text).not.toContain("0123456789abcdef");
        }
      }
      expect(readerCalls).toBe(0);
    } finally {
      (reader as Record<string, unknown>).fetch = originalFetch;
    }
  });
});

describe("B19 F-06: non-canonical numeric KID entries canonicalized in signingKeyring", () => {
  const S1 = "signing-one-test-secret-at-least-32-bytes-00001";
  const S2 = "signing-two-test-secret-at-least-32-bytes-00002";

  it('REVOKED "01" excludes KID 1 and retains KID 2', () => {
    const keys = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: S1, 2: S2 }),
      GRANT_URL_SIGNING_REVOKED_KEY_IDS: "01",
    });
    expect(keys.map((k) => k.id)).toEqual([2]);
  });

  it('VERIFY_ONLY "02" marks KID 2 verifyOnly', () => {
    const keys = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: S1, 2: S2 }),
      GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS: "02",
    });
    expect(keys.map((k) => k.id)).toEqual([1, 2]);
    expect(keys.find((k) => k.id === 1)?.verifyOnly).toBe(false);
    expect(keys.find((k) => k.id === 2)?.verifyOnly).toBe(true);
  });
});
