// B1: strict binding between the public URL token's kid and the stored
// Grant's issuanceKid during public admission (handlePublic).
// - token.kid === stored issuanceKid -> admitted (incl. VERIFY_ONLY-retained kid)
// - token validly signed under a DIFFERENT active ring key -> denied
// - legacy grant record without issuanceKid -> admitted (V1 compat)
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { signToken } from "../src/crypto/grant-token";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import type { GrantRecord } from "../src/types";

const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001"; // kid 7, vitest.config.mts
const ROTATED_SECRET = "test-signing-secret-rotated-at-least-32-bytes-02"; // kid 8
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const OBJECT_KEY = "user/t/b1-kid-binding.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const AUDIENCE = "media.viapost.net";

const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_RING: unknown = envRecord.GRANT_URL_SIGNING_KEYRING;
const ORIGINAL_VERIFY_ONLY: unknown = envRecord.GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS;
function restoreEnv(): void {
  if (ORIGINAL_RING === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
  else envRecord.GRANT_URL_SIGNING_KEYRING = ORIGINAL_RING;
  if (ORIGINAL_VERIFY_ONLY === undefined) delete envRecord.GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS;
  else envRecord.GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS = ORIGINAL_VERIFY_ONLY;
}
afterEach(() => restoreEnv());

type GroupStub = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
};

async function plant(uuid: string, groupId: number, issuanceKid: number | undefined): Promise<{ shardId: number; groupId: number }> {
  const shardId = 4;
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as GroupStub;
  await stub.initGroup(groupId, 2, shardId, 64);
  const created = await stub.createGrant({
    requestFingerprint: "req-b1",
    grantFingerprint: fingerprint,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-b1",
    mediaFileId: `media-b1-${groupId}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b1",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    ...(issuanceKid !== undefined ? { issuanceKid } : {}),
  });
  expect(created.status).toBe("CREATED");
  return { shardId, groupId };
}

async function urlFor(secret: string, kid: number, routing: { shardId: number; groupId: number }, uuid: string): Promise<string> {
  const token = await signToken(secret, kid, { deliveryVersion: 2, shardId: routing.shardId, groupId: routing.groupId, uuid }, AUDIENCE, "video.mp4");
  return `https://${AUDIENCE}/${token}/video.mp4`;
}

describe("B1 issuanceKid binding (handlePublic)", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("admits when token kid matches stored issuanceKid, incl. a VERIFY_ONLY-retained kid", async () => {
    // Ring retains kid 7 as VERIFY_ONLY (post-rotation renewal scenario):
    // verification must still admit the originally-issued kid-7 token.
    envRecord.GRANT_URL_SIGNING_KEYRING = JSON.stringify({ 7: SIGNING_SECRET, 8: ROTATED_SECRET });
    envRecord.GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS = "7";
    const uuid = "b1000000-0000-4000-8000-000000000001";
    const routing = await plant(uuid, 91001, 7);
    const res = await SELF.fetch(await urlFor(SIGNING_SECRET, 7, routing, uuid));
    expect(res.status).toBe(200);
  });

  it("denies a token validly signed under a different active ring key than the stored issuanceKid", async () => {
    envRecord.GRANT_URL_SIGNING_KEYRING = JSON.stringify({ 7: SIGNING_SECRET, 8: ROTATED_SECRET });
    const uuid = "b1000000-0000-4000-8000-000000000002";
    const routing = await plant(uuid, 91002, 7);
    // Control: the correctly-bound kid-7 token is admitted...
    expect((await SELF.fetch(await urlFor(SIGNING_SECRET, 7, routing, uuid))).status).toBe(200);
    // ...but the same routing/filename validly signed under kid 8 is not the
    // issuance binding for this grant and must never be admitted.
    const res = await SELF.fetch(await urlFor(ROTATED_SECRET, 8, routing, uuid));
    expect(res.status).not.toBe(200);
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("admits a legacy grant record without issuanceKid (V1 backward compatibility)", async () => {
    const uuid = "b1000000-0000-4000-8000-000000000003";
    const routing = await plant(uuid, 91003, undefined);
    const res = await SELF.fetch(await urlFor(SIGNING_SECRET, 7, routing, uuid));
    expect(res.status).toBe(200);
  });
});
