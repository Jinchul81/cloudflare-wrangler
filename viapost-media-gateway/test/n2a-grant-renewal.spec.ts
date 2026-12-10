// N2-A (Media Delivery V2 normal path): SQLite DO in-place Grant renewal (D4)
// + expiry admission. Covers fresh V2 delivery-version issuance + admission,
// expiry denial, renewal preserving grantId/URL bytes/issuanceKid (incl. a
// VERIFY_ONLY issuance KID), and post-renewal admission with the original URL.
import { describe, it, expect, beforeAll } from "vitest";
import { env, SELF } from "cloudflare:test";
import { signingKeyring, pickFreshSigningKey } from "../src/crypto/keyring";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const SIGNING_KID = 7; // vitest.config.mts GRANT_URL_SIGNING_KEYRING id
const UUID_A = "550e8400-e29b-41d4-a716-4466554400a1";
const UUID_B = "550e8400-e29b-41d4-a716-4466554400a2";
const OBJECT_KEY = "user/t/n2a-renewal.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");

type GroupStub = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  recover(): Promise<void>;
  installDeletionFence(i: { mediaId: string; deletionId: string; fenceGeneration: number; nowMs?: number }): Promise<{ status: string }>;
  renewGrant(f: string, newExpiresAt: string, nowMs?: number): Promise<{ status: string; grant: GrantRecord | null }>;
};

function group(name: string): GroupStub {
  return env.GRANT_GROUP.getByName(name) as unknown as GroupStub;
}

function record(fp: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    requestFingerprint: "req-n2a",
    grantFingerprint: fp,
    uuid: UUID_A,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-n2a",
    mediaFileId: "media-n2a",
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-n2a",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    issuanceKid: SIGNING_KID,
    issuedUrl: "https://media.viapost.net/token/video.mp4",
    ...overrides,
  };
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

function grantBody(uuid: string, expiresAt: string): string {
  return JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: `media-${uuid.slice(-4)}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-n2a",
    generation: 1,
    tenantId: "tenant-n2a",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
}

async function ensure(uuid: string, expiresAt: string): Promise<{ url: string; deliveryVersion: number; shardId: number; groupId: number }> {
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, expiresAt)));
  expect(res.status).toBe(200);
  return (await res.json()) as { url: string; deliveryVersion: number; shardId: number; groupId: number };
}

describe("VERIFY_ONLY signing keys (keyring)", () => {
  it("marks VERIFY_ONLY ids and never picks one for fresh signing", () => {
    const e = {
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 7: "old-secret", 9: "new-secret" }),
      GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS: "7",
    };
    const keys = signingKeyring(e);
    expect(keys.find((k) => k.id === 7)?.verifyOnly).toBe(true);
    expect(keys.find((k) => k.id === 9)?.verifyOnly).toBe(false);
    expect(pickFreshSigningKey(e)?.id).toBe(9);
  });

  it("no fresh signing key when every retained key is VERIFY_ONLY", () => {
    const e = {
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 7: "old-secret" }),
      GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS: "7",
    };
    expect(pickFreshSigningKey(e)).toBeUndefined();
  });
});

describe("GrantGroupDO in-place renewal (D4)", () => {
  it("renews a naturally expired grant in place, preserving grantId/URL/issuanceKid, durable across recover()", async () => {
    const g = group("n2a-renew-expired");
    await g.initGroup(11, 2, 0, 64);
    const past = new Date(Date.now() - 1000).toISOString();
    const future = new Date(Date.now() + 3600_000).toISOString();
    await g.createGrant(record("n2a-fp-expired", { expiresAt: past }));
    expect((await g.resolveGrant("n2a-fp-expired"))?.status).toBe("EXPIRED");

    const renewed = await g.renewGrant("n2a-fp-expired", future);
    expect(renewed.status).toBe("RENEWED");
    expect(renewed.grant?.uuid).toBe(UUID_A);
    expect(renewed.grant?.issuedUrl).toBe("https://media.viapost.net/token/video.mp4");
    expect(renewed.grant?.issuanceKid).toBe(SIGNING_KID);
    expect(renewed.grant?.expiresAt).toBe(future);
    expect(renewed.grant?.status).toBe("ACTIVE");

    await g.recover();
    const after = await g.resolveGrant("n2a-fp-expired");
    expect(after?.status).toBe("ACTIVE");
    expect(after?.expiresAt).toBe(future);
    expect(after?.issuedUrl).toBe(renewed.grant?.issuedUrl);
    expect(after?.issuanceKid).toBe(SIGNING_KID);
  });

  it("refuses renewal to a non-future expiry and never shortens", async () => {
    const g = group("n2a-renew-refusals");
    await g.initGroup(12, 2, 0, 64);
    const future = new Date(Date.now() + 3600_000).toISOString();
    await g.createGrant(record("n2a-fp-refuse", { expiresAt: future, status: "REVOKED" }));
    expect((await g.renewGrant("n2a-fp-refuse", new Date(Date.now() + 7200_000).toISOString())).status).not.toBe("RENEWED");
    expect((await g.renewGrant("missing", future)).status).toBe("NOT_FOUND");
  });

  it("refuses renewal for a deletion-fenced media", async () => {
    const g = group("n2a-renew-fenced");
    await g.initGroup(13, 2, 0, 64);
    await g.createGrant(record("n2a-fp-fenced"));
    await g.installDeletionFence({ mediaId: "media-n2a", deletionId: "660e8400-e29b-41d4-a716-4466554400d1", fenceGeneration: 1 });
    const res = await g.renewGrant("n2a-fp-fenced", new Date(Date.now() + 7200_000).toISOString());
    expect(res.status).toBe("FENCED");
  });
});

describe("normal path over HTTP (fresh V2 issuance → expiry denial → renewal → admission)", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("fresh issuance admits; Ensure with a later expiry renews in place with byte-identical URL and stored kid/url", async () => {
    const exp1 = new Date(Date.now() + 600_000).toISOString();
    const exp2 = new Date(Date.now() + 3600_000).toISOString();
    const first = await ensure(UUID_A, exp1);
    expect(first.deliveryVersion).toBe(2);
    expect((await SELF.fetch(first.url)).status).toBe(200);

    const second = await ensure(UUID_A, exp2);
    expect(second.url).toBe(first.url); // exact URL bytes preserved, no re-signing

    const fp = await grantLookupFingerprint(LOOKUP_SECRET, UUID_A);
    const stored = await group(`v${first.deliveryVersion}:s${first.shardId}:g${first.groupId}`).resolveGrant(fp);
    expect(stored?.uuid).toBe(UUID_A);
    expect(stored?.expiresAt).toBe(exp2);
    expect(stored?.issuanceKid).toBe(SIGNING_KID);
    expect(stored?.issuedUrl).toBe(first.url);

    expect((await SELF.fetch(first.url)).status).toBe(200);
  });

  it("denies admission at expiry, then Ensure renewal re-admits the original URL", async () => {
    const url = (await ensure(UUID_B, new Date(Date.now() + 1500).toISOString())).url;
    expect((await SELF.fetch(url)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1700));
    const expired = await SELF.fetch(url);
    expect(expired.status).toBe(410);

    const renewed = await ensure(UUID_B, new Date(Date.now() + 3600_000).toISOString());
    expect(renewed.url).toBe(url);
    expect((await SELF.fetch(url)).status).toBe(200);
  });
});
