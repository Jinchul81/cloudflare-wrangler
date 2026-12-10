// B3: explicit fail-closed 409 RENEWAL_REFUSED on a renewal attempt (later
// expiresAt) against an ineligible grant, while normal idempotent V1 replay
// (same/earlier expiresAt) keeps returning the stored URL untouched.
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";
import { grantLookupFingerprint, requestFingerprint, canonicalJson, hashEffectivePolicy } from "../src/crypto/fingerprint";
import { idempotencyStub } from "../src/durable-objects/idempotency-index";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const SIGNING_KID = 7; // vitest.config.mts GRANT_URL_SIGNING_KEYRING id
const OBJECT_KEY = "user/t/b3-renewal.mp4";
const EFFECTIVE_POLICY = { providerGrantTtlSeconds: 7200 };

type GroupStub = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  installDeletionFence(i: { mediaId: string; deletionId: string; fenceGeneration: number; nowMs?: number }): Promise<{ status: string }>;
};

let groupSeq = 0;

function mediaIdFor(uuid: string): string {
  return `media-b3-${uuid.slice(-4)}`;
}

function grantBody(uuid: string, expiresAt: string): string {
  return JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: mediaIdFor(uuid),
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b3",
    generation: 1,
    tenantId: "tenant-b3",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: EFFECTIVE_POLICY,
  });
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

async function ensureRaw(uuid: string, expiresAt: string): Promise<Response> {
  return SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, expiresAt)));
}

/** Seed a COMPLETED idempotency row + stored grant exactly as a prior
 *  issuance would, so the Ensure replay path (renewCompleted) is exercised. */
async function seedCompleted(
  uuid: string,
  opts: { status?: GrantRecord["status"]; issuanceKid?: number; fenced?: boolean } = {},
): Promise<{ url: string; expiresAt: string; fingerprint: string; groupId: number }> {
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const url = `https://media.viapost.net/b3-token-${uuid.slice(-4)}/video.mp4`;
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const fp = await requestFingerprint({
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    tenantId: "tenant-b3",
    providerId: null,
    providerByteBudget: null,
    authenticatedUserId: null,
    mediaFileId: mediaIdFor(uuid),
    deliveryId: "delivery-b3",
    generation: 1,
    policySnapshotCanonical: canonicalJson(EFFECTIVE_POLICY),
    platformPolicyRevision: 1,
    // validateGrantBody drops tenantPolicyVersion (not forwarded to
    // GrantBody), so grant-service fingerprints it as null.
    tenantPolicyVersion: null,
    effectivePolicyHash: await hashEffectivePolicy(EFFECTIVE_POLICY),
  });
  const groupId = 310 + (groupSeq++ % 50);
  const index = idempotencyStub(env.IDEMPOTENCY_INDEX as unknown as Parameters<typeof idempotencyStub>[0], fingerprint, 32) as unknown as {
    claim(f: string, r: string, u: string, e: number): Promise<{ status: string }>;
    complete(f: string, r: { deliveryVersion: number; shardId: number; groupId: number; url: string }): Promise<void>;
  };
  expect((await index.claim(fingerprint, fp, uuid, Date.parse(expiresAt))).status).toBe("CLAIMED");
  const group = env.GRANT_GROUP.getByName(`v2:s0:g${groupId}`) as unknown as GroupStub;
  await group.initGroup(groupId, 2, 0, 64);
  const created = await group.createGrant({
    requestFingerprint: fp,
    grantFingerprint: fingerprint,
    uuid,
    expiresAt,
    tenantId: "tenant-b3",
    mediaFileId: mediaIdFor(uuid),
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b3",
    generation: 1,
    policySnapshotCanonical: canonicalJson(EFFECTIVE_POLICY),
    status: opts.status ?? "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    issuanceKid: opts.issuanceKid ?? SIGNING_KID,
    issuedUrl: url,
  });
  expect(created.status).toBe("CREATED");
  if (opts.fenced) {
    await group.installDeletionFence({ mediaId: mediaIdFor(uuid), deletionId: `b3-del-${uuid.slice(-4)}`, fenceGeneration: 1 });
  }
  await index.complete(fingerprint, { deliveryVersion: 2, shardId: 0, groupId, url });
  return { url, expiresAt, fingerprint, groupId };
}

function laterThan(iso: string): string {
  return new Date(Date.parse(iso) + 3600_000).toISOString();
}

async function expectRefused(res: Response, reason: string): Promise<void> {
  expect(res.status).toBe(409);
  const body = (await res.json()) as { error: { code: string; reason?: string } };
  expect(body.error.code).toBe("RENEWAL_REFUSED");
  expect(body.error.reason).toBe(reason);
}

describe("B3 renewal refusal (fail-closed 409 RENEWAL_REFUSED)", () => {
  it("renewal attempt on a fenced grant -> 409 RENEWAL_REFUSED/FENCED", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655b30101";
    const seeded = await seedCompleted(uuid, { fenced: true });
    await expectRefused(await ensureRaw(uuid, laterThan(seeded.expiresAt)), "FENCED");
  });

  it("renewal attempt on a revoked grant -> 409 RENEWAL_REFUSED/NOT_ELIGIBLE", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655b30202";
    const seeded = await seedCompleted(uuid, { status: "REVOKED" });
    await expectRefused(await ensureRaw(uuid, laterThan(seeded.expiresAt)), "NOT_ELIGIBLE");
  });

  it("renewal attempt with unretained issuanceKid -> 409 RENEWAL_REFUSED/UNRETAINED_KID", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655b30303";
    const seeded = await seedCompleted(uuid, { issuanceKid: 999 });
    await expectRefused(await ensureRaw(uuid, laterThan(seeded.expiresAt)), "UNRETAINED_KID");
  });

  it("normal idempotent replay (same expiresAt) -> still 200 with stored URL", async () => {
    const uuid = "550e8400-e29b-41d4-a716-446655b30404";
    const seeded = await seedCompleted(uuid);
    const res = await ensureRaw(uuid, seeded.expiresAt);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string };
    expect(body.url).toBe(seeded.url);
  });
});
