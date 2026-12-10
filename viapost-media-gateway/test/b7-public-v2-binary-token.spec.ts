// B7: 68-byte binary U-02 (V2) token wired into handlePublic.
// - Authenticate with verifyTokenV2 FIRST (raw filename segment, hostname audience)
// - Then OwnerMediaDO grantId -> route lookup (404 GRANT_NOT_FOUND when absent)
// - Route issuanceKid/accessType must match payload (401 INVALID_GRANT otherwise)
// - Then the exact existing GrantGroupDO / Reader / settlement pipeline runs.
// - Non-V2 tokens keep the 100% existing V1 path.
import { describe, it, expect, beforeAll } from "vitest";
import { env, SELF } from "cloudflare:test";
import { signToken } from "../src/crypto/grant-token";
import {
  signTokenV2,
  encodeCanonicalFilenameSegment,
  V2_TOKEN_TEXT_LENGTH,
  V2_ACCESS_DASHBOARD_PREVIEW,
  V2_ACCESS_PROVIDER_FETCH,
  type V2TokenPayload,
} from "../src/crypto/grant-token-v2";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import type { GrantRecord } from "../src/types";

const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001"; // kid 7, vitest.config.mts
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const OBJECT_KEY = "user/t/b7-v2.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const AUDIENCE = "media.viapost.net";
const KID = 7;
const USER = "b7000000-0000-4000-8000-00000000bb01";
const FILENAME = "video.mp4";

type GroupStub = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
};
type RouteStub = {
  registerGrantRoute(route: { grantId: string; deliveryVersion: number; shardId: number; groupId: number; issuanceKid: number; accessType: number }): Promise<void>;
  lookupGrantRoute(grantId: string): Promise<{ grantId: string; deliveryVersion: number; shardId: number; groupId: number; issuanceKid: number; accessType: number } | null>;
};

let groupSeq = 92000;
async function plant(
  uuid: string,
  opts: { accessMode?: GrantRecord["accessMode"]; authenticatedUserId?: string } = {},
): Promise<{ deliveryVersion: number; shardId: number; groupId: number }> {
  const shardId = 4;
  const groupId = ++groupSeq;
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as GroupStub;
  await stub.initGroup(groupId, 2, shardId, 64);
  const created = await stub.createGrant({
    requestFingerprint: `req-${uuid}`,
    grantFingerprint: fingerprint,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-b7",
    mediaFileId: `media-b7-${groupId}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: FILENAME,
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    accessMode: opts.accessMode ?? "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: `delivery-b7-${groupId}`,
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    issuanceKid: KID,
    ...(opts.authenticatedUserId ? { authenticatedUserId: opts.authenticatedUserId } : {}),
  });
  expect(created.status).toBe("CREATED");
  return { deliveryVersion: 2, shardId, groupId };
}

async function registerRoute(grantId: string, routing: { deliveryVersion: number; shardId: number; groupId: number }, overrides: { issuanceKid?: number; accessType?: number } = {}): Promise<void> {
  const stub = env.OWNER_MEDIA.getByName(USER) as unknown as RouteStub;
  await stub.registerGrantRoute({
    grantId,
    deliveryVersion: routing.deliveryVersion,
    shardId: routing.shardId,
    groupId: routing.groupId,
    issuanceKid: overrides.issuanceKid ?? KID,
    accessType: overrides.accessType ?? V2_ACCESS_PROVIDER_FETCH,
  });
}

async function v2Url(grantId: string, overrides: Partial<V2TokenPayload> = {}, segment = encodeCanonicalFilenameSegment(FILENAME), audience = AUDIENCE): Promise<string> {
  const token = await signTokenV2(SIGNING_SECRET, KID, {
    userUuid: USER,
    grantId,
    filename: FILENAME,
    keyId: KID,
    accessType: V2_ACCESS_PROVIDER_FETCH,
    ...overrides,
  }, audience);
  expect(token.length).toBe(V2_TOKEN_TEXT_LENGTH);
  return `https://${AUDIENCE}/${token}/${segment}`;
}

describe("B7 public V2 binary token (handlePublic)", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("valid Provider V2 token with registered route -> 200 exact payload, usage settled", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000101";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing);
    const res = await SELF.fetch(await v2Url(uuid));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
    // Usage settled through the existing pipeline (GrantGroup -> TenantQuota).
    const quota = env.TENANT_QUOTA.getByName("tenant:tenant-b7:quota") as unknown as {
      tenantByteTotals(d: string): Promise<{ usedBytes: string; reservedBytes: string }>;
    };
    const day = new Date().toISOString().slice(0, 10);
    let totals = await quota.tenantByteTotals(day);
    for (let i = 0; i < 50 && totals.usedBytes !== "32"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      totals = await quota.tenantByteTotals(day);
    }
    expect(totals.usedBytes).toBe("32");
  });

  it("valid Dashboard V2 token with registered route -> 200 exact payload", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000102";
    const routing = await plant(uuid, { accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-b7" });
    await registerRoute(uuid, routing, { accessType: V2_ACCESS_DASHBOARD_PREVIEW });
    const res = await SELF.fetch(await v2Url(uuid, { accessType: V2_ACCESS_DASHBOARD_PREVIEW }));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
  });

  it("tampered V2 token -> 401 INVALID_GRANT", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000103";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing);
    const url = await v2Url(uuid);
    const tampered = url.replace(/\/([A-Za-z0-9_-]{91})\//, (_m, t: string) =>
      `/${t.slice(0, -1)}${t.endsWith("A") ? "B" : "A"}/`);
    const res = await SELF.fetch(tampered);
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("wrong filename -> 401 INVALID_GRANT", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000104";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing);
    const res = await SELF.fetch(await v2Url(uuid, {}, encodeCanonicalFilenameSegment("other.mp4")));
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("wrong audience -> 401 INVALID_GRANT", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000105";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing);
    const res = await SELF.fetch(await v2Url(uuid, {}, encodeCanonicalFilenameSegment(FILENAME), "other.viapost.net"));
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("mismatched accessType vs route -> 401 INVALID_GRANT", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000106";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing, { accessType: V2_ACCESS_PROVIDER_FETCH });
    const res = await SELF.fetch(await v2Url(uuid, { accessType: V2_ACCESS_DASHBOARD_PREVIEW }));
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("mismatched issuanceKid vs route -> 401 INVALID_GRANT", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000107";
    const routing = await plant(uuid);
    await registerRoute(uuid, routing, { issuanceKid: 8 });
    const res = await SELF.fetch(await v2Url(uuid));
    expect(res.status).toBe(401);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("INVALID_GRANT");
  });

  it("valid V2 token for unknown grantId (no route) -> 404 GRANT_NOT_FOUND", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000108";
    // Grant exists in GrantGroupDO but no route was registered.
    await plant(uuid);
    const res = await SELF.fetch(await v2Url(uuid));
    expect(res.status).toBe(404);
    expect(((await res.json()) as Record<string, unknown>).error).toBe("GRANT_NOT_FOUND");
  });

  it("existing V1 token still works unchanged", async () => {
    const uuid = "b7000000-0000-4000-8000-000000000109";
    const routing = await plant(uuid);
    const token = await signToken(SIGNING_SECRET, KID, { deliveryVersion: routing.deliveryVersion, shardId: routing.shardId, groupId: routing.groupId, uuid }, AUDIENCE, FILENAME);
    const res = await SELF.fetch(`https://${AUDIENCE}/${token}/${FILENAME}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BODY);
  });
});
