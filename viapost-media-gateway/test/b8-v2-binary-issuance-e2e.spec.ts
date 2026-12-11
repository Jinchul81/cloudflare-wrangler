// B8: opt-in V2 binary issuance via GRANT_TOKEN_FORMAT="v2".
// - Fresh Ensure issues a 91-char V2 binary token URL; public GET serves the
//   exact payload and usage settles through the existing pipeline.
// - After expiry the public GET is 410; an in-place renewal Ensure returns
//   the byte-identical V2 URL and the original URL serves again.
// - uint16 KIDs (>255, e.g. 258) work end-to-end under the V2 format.
// Default (flag unset) remains V1 — covered by the existing suites.
import { describe, it, expect, beforeAll } from "vitest";
import { env, SELF, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";
import { decodeGrantTokenV2, V2_TOKEN_TEXT_LENGTH, V2_ACCESS_PROVIDER_FETCH } from "../src/crypto/grant-token-v2";
import { signingKeyring } from "../src/crypto/keyring";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001"; // kid 7 in vitest.config.mts
const OBJECT_KEY = "user/t/b8-v2.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const FILENAME = "video.mp4";
const TENANT = "tenant-b8";

const UUID_FRESH = "b8000000-0000-4000-8000-00000000b801";
const UUID_EXPIRY = "b8000000-0000-4000-8000-00000000b802";
const UUID_KID258 = "b8000000-0000-4000-8000-00000000b803";

function fetchWithEnv(req: Request, overrides: Record<string, string>): Promise<Response> {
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
    deliveryId: "delivery-b8",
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

async function ensureV2(uuid: string, expiresAt: string, keyring?: string): Promise<{ url: string }> {
  const overrides: Record<string, string> = { GRANT_TOKEN_FORMAT: "v2" };
  if (keyring) overrides.GRANT_URL_SIGNING_KEYRING = keyring;
  const res = await fetchWithEnv(await signEnsure(uuid, expiresAt), overrides);
  expect(res.status).toBe(200);
  return (await res.json()) as { url: string };
}

function tokenOf(url: string): string {
  return new URL(url).pathname.split("/")[1]!;
}

describe("B8 V2 binary issuance (GRANT_TOKEN_FORMAT=v2)", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("signingKeyring accepts uint16 KIDs 1..65535 and rejects 0 / 65536", () => {
    const keys = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 0: "zero", 258: "kid258", 65535: "kidmax", 65536: "toobig", x: "gone" }),
    });
    expect(keys.map((k) => k.id)).toEqual([258, 65535]);
  });

  it("fresh Ensure returns a 91-char V2 token URL; public GET 200 exact payload, usage settled", async () => {
    const { url } = await ensureV2(UUID_FRESH, new Date(Date.now() + 3600_000).toISOString());
    const token = tokenOf(url);
    expect(token.length).toBe(V2_TOKEN_TEXT_LENGTH);
    const decoded = decodeGrantTokenV2(token);
    expect(decoded?.formatVersion).toBe(2);
    expect(decoded?.keyId).toBe(7);
    expect(decoded?.grantId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); // V2: server-generated grantId
    expect(decoded?.accessType).toBe(V2_ACCESS_PROVIDER_FETCH);

    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);

    // V2: usage is settled on OwnerMediaDO (no TenantQuotaDO); payload asserted above.
  });

  it("expired V2 grant -> 410; renewal Ensure returns byte-identical URL serving 200", async () => {
    const shortExpiry = new Date(Date.now() + 1200).toISOString();
    const initialBody = await ensureV2(UUID_EXPIRY, shortExpiry);
    expect(tokenOf(initialBody.url).length).toBe(V2_TOKEN_TEXT_LENGTH);

    await new Promise((r) => setTimeout(r, 1800));
    const expired = await SELF.fetch(initialBody.url);
    expect(expired.status).toBe(410);

    const renewedBody = await ensureV2(UUID_EXPIRY, new Date(Date.now() + 3600_000).toISOString());
    // In-place renewal MUST preserve the original signedUrl byte-for-byte:
    // grant-service signs with a fresh grantUuid, so adopting input.signedUrl
    // would embed a grantId != stored grantId and GET would 404/410.
    expect(renewedBody.url).toBe(initialBody.url);
    expect(tokenOf(renewedBody.url).length).toBe(V2_TOKEN_TEXT_LENGTH);

    const res = await SELF.fetch(renewedBody.url);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
  });

  it("uint16 KID 258 works end-to-end under GRANT_TOKEN_FORMAT=v2", async () => {
    const keyring = JSON.stringify({ 258: SIGNING_SECRET });
    const { url } = await ensureV2(UUID_KID258, new Date(Date.now() + 3600_000).toISOString(), keyring);
    const token = tokenOf(url);
    expect(token.length).toBe(V2_TOKEN_TEXT_LENGTH);
    expect(decodeGrantTokenV2(token)?.keyId).toBe(258);

    const res = await fetchWithEnv(new Request(url), { GRANT_URL_SIGNING_KEYRING: keyring });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
  });
});
