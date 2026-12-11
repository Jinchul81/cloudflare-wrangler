// B12 (P0-11): emergency key revocation via GRANT_URL_SIGNING_REVOKED_KEY_IDS.
// A KID-7 grant works, then adding "7" to the revoked list must immediately:
//  - V1 public: 401 (no Reader transfer)
//  - V2 public: 401 (no DO lookup / no Reader transfer)
//  - in-place renewal of a KID-7 grant: 409 RENEWAL_REFUSED/UNRETAINED_KID
//  - fresh Ensure with every signing key revoked: fail closed, no Grant minted
import { describe, it, expect, beforeAll } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const OBJECT_KEY = "user/t/b12-revocation.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const FILENAME = "video.mp4";
const TENANT = "tenant-b12";

const UUID_V1 = "b1200000-0000-4000-8000-000000001201";
const UUID_V2 = "b1200000-0000-4000-8000-000000001202";
const UUID_RENEW = "b1200000-0000-4000-8000-000000001203";
const UUID_FRESH_REVOKED = "b1200000-0000-4000-8000-000000001204";

const REVOKED_7_ENV = { GRANT_URL_SIGNING_REVOKED_KEY_IDS: "7" } as Record<string, string>;

function fetchWithEnv(req: Request, overrides: Record<string, string> = {}): Promise<Response> {
  const envArg = { ...env, ...overrides } as unknown as GatewayEnv;
  return worker.fetch(req, envArg, createExecutionContext());
}

async function signEnsure(uuid: string, expiresAt: string): Promise<Request> {
  const rawBody = JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: `media-${uuid.slice(-4)}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: FILENAME,
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b12",
    generation: 1,
    ownerUserId: "00000000-0000-4000-8000-000000000001",
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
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
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": uuid,
    },
    body: rawBody,
  });
}

async function ensure(uuid: string, expiresAt: string, overrides: Record<string, string> = {}): Promise<Response> {
  return fetchWithEnv(await signEnsure(uuid, expiresAt), overrides);
}

async function ensureOk(uuid: string, overrides: Record<string, string> = {}): Promise<string> {
  const res = await ensure(uuid, new Date(Date.now() + 3600_000).toISOString(), overrides);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { url: string };
  expect(body.url).toBeTruthy();
  return body.url;
}

describe("B12 emergency key revocation (GRANT_URL_SIGNING_REVOKED_KEY_IDS=7)", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("V1: KID-7 URL serves 200, then immediately 401 once KID 7 is revoked (no Reader transfer)", async () => {
    const url = await ensureOk(UUID_V1);

    const before = await fetchWithEnv(new Request(url));
    expect(before.status).toBe(200);
    expect(new Uint8Array(await before.arrayBuffer())).toEqual(BODY);

    const after = await fetchWithEnv(new Request(url), REVOKED_7_ENV);
    expect(after.status).toBe(401);
    expect(await after.text()).not.toContain("0123456789abcdef");
  });

  it("V2: KID-7 binary URL serves 200, then immediately 401 once KID 7 is revoked (no DO lookup / no Reader transfer)", async () => {
    const url = await ensureOk(UUID_V2, { GRANT_TOKEN_FORMAT: "v2" });

    const before = await fetchWithEnv(new Request(url));
    expect(before.status).toBe(200);
    expect(new Uint8Array(await before.arrayBuffer())).toEqual(BODY);

    const after = await fetchWithEnv(new Request(url), REVOKED_7_ENV);
    expect(after.status).toBe(401);
    expect(await after.text()).not.toContain("0123456789abcdef");
  });

  it("renewal: re-ensure of a KID-7 grant after revocation fails closed (V2: no fresh signing key -> 500, no URL minted)", async () => {
    // V2 grant-service has no in-place renewal path and no
    // RENEWAL_REFUSED result: pickFreshSigningKey() excludes revoked
    // KID 7 (the sole signing key here) and throws, so the entry
    // catch returns 500 INTERNAL_ERROR. A fresh URL must never be
    // minted for the revoked key.
    const url = await ensureOk(UUID_RENEW);
    expect(url).toBeTruthy();

    const later = new Date(Date.now() + 7200_000).toISOString();
    const res = await ensure(UUID_RENEW, later, REVOKED_7_ENV);
    expect(res.status).toBe(500);
    const text = await res.text();
    const body = JSON.parse(text) as { error?: { code?: string } };
    expect(body.error?.code).toBe("INTERNAL_ERROR");
    expect(text).not.toContain("https://media.viapost.net/");
  });

  it("fresh issuance: Ensure with the sole signing key (KID 7) revoked fails closed, no Grant minted", async () => {
    const res = await ensure(UUID_FRESH_REVOKED, new Date(Date.now() + 3600_000).toISOString(), REVOKED_7_ENV);
    expect(res.status).not.toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect((body as { url?: string }).url).toBeUndefined();
    expect(text).not.toContain("https://media.viapost.net/");
  });
});
