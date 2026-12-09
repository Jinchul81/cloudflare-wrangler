// Slice 214 — REV-05 lazy-issuance order, STORAGE-surface characterization.
//
// Scope (honest surface map; see cross-repo audit report slice214):
// - In THIS repo there is no Ensure operation, no media row pairing the two
//   access types, and no NOT_YET_ISSUED state value. Issuance order, stable
//   Grant-ID derivation/reuse, and the media row live in the Backend
//   (ensureDashboard/ensureProvider -> issueGrantUrlOnce, one accessMode per
//   Gateway POST /_internal/v1/grants/ensure). GrantGroupDO.createGrant is the
//   storage surface the Gateway's issueGrant (src/services/grant-service.ts)
//   writes through: keyed by grantFingerprint, same-fingerprint+same-
//   requestFingerprint duplicates answer EXISTS, never a second record.
// - These pins therefore characterize ONLY the storage half of the five
//   REV-05 order fixtures: creating one access type creates no counterpart
//   record (counterpart fingerprint resolves null — the storage absence that
//   stands in for NOT_YET_ISSUED here), the second type later stores under
//   its own fingerprint without altering the first, concurrent same-type
//   first creates collapse to one CREATED (rest EXISTS), and concurrent
//   different-type creates coexist under the same mediaFileId in one group.
//   They do NOT prove Ensure-level REV-05 (valid URL per type, stable Grant
//   ID minting, one-media-row transaction, revoked-no-replacement across
//   fingerprints, expired renew-in-place) — those semantics have no surface
//   in this repo and are not claimed here.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import type { GrantRecord } from "../src/types";

type GrantGroupStub = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
};

function groupStub(name: string): GrantGroupStub {
  return env.GRANT_GROUP.getByName(name) as unknown as GrantGroupStub;
}

function grant(args: {
  grantFingerprint: string;
  accessMode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH";
  uuid: string;
  mediaFileId?: string;
  requestFingerprint?: string;
}): GrantRecord {
  return {
    requestFingerprint: args.requestFingerprint ?? `req-${args.grantFingerprint}`,
    grantFingerprint: args.grantFingerprint,
    uuid: args.uuid,
    expiresAt: new Date(Date.now() + 7200_000).toISOString(),
    tenantId: "tenant-rev05",
    mediaFileId: args.mediaFileId ?? "media-rev05",
    r2ObjectKey: "user/t/m1.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: args.accessMode,
    methods: ["GET"],
    deliveryId: "d-rev05",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
  };
}

describe("REV-05 lazy issuance — GrantGroupDO storage surface", () => {
  it("(1) Dashboard-first: dashboard grant stores resolvable; provider fingerprint absent (no counterpart created)", async () => {
    const stub = groupStub("rev05-dash-first");
    await stub.initGroup(2141, 2, 0, 64);
    const dash = grant({
      grantFingerprint: "rev05-dash-fp",
      accessMode: "DASHBOARD_PREVIEW",
      uuid: "550e8400-e29b-41d4-a716-446655440001",
    });
    expect((await stub.createGrant(dash)).status).toBe("CREATED");
    const found = await stub.resolveGrant("rev05-dash-fp");
    expect(found?.grantFingerprint).toBe("rev05-dash-fp");
    expect(found?.accessMode).toBe("DASHBOARD_PREVIEW");
    expect(found?.mediaFileId).toBe("media-rev05");
    expect(found?.status).toBe("ACTIVE");
    // Storage absence of the other type: no provider record was created by
    // the dashboard create (there is no NOT_YET_ISSUED value in this repo).
    expect(await stub.resolveGrant("rev05-prov-fp")).toBeNull();
  });

  it("(2) Provider-first: provider grant stores resolvable; dashboard fingerprint absent (no counterpart created)", async () => {
    const stub = groupStub("rev05-prov-first");
    await stub.initGroup(2142, 2, 0, 64);
    const prov = grant({
      grantFingerprint: "rev05-prov-fp",
      accessMode: "PROVIDER_FETCH",
      uuid: "550e8400-e29b-41d4-a716-446655440002",
    });
    expect((await stub.createGrant(prov)).status).toBe("CREATED");
    const found = await stub.resolveGrant("rev05-prov-fp");
    expect(found?.grantFingerprint).toBe("rev05-prov-fp");
    expect(found?.accessMode).toBe("PROVIDER_FETCH");
    expect(found?.mediaFileId).toBe("media-rev05");
    expect(found?.status).toBe("ACTIVE");
    expect(await stub.resolveGrant("rev05-dash-fp")).toBeNull();
  });

  it("(3) second type later stores under its own fingerprint/uuid without changing the first", async () => {
    const stub = groupStub("rev05-second-type");
    await stub.initGroup(2143, 2, 0, 64);
    const dash = grant({
      grantFingerprint: "rev05-dash-fp",
      accessMode: "DASHBOARD_PREVIEW",
      uuid: "550e8400-e29b-41d4-a716-446655440001",
    });
    expect((await stub.createGrant(dash)).status).toBe("CREATED");
    const before = await stub.resolveGrant("rev05-dash-fp");
    const pick = (g: GrantRecord | null) => ({
      grantFingerprint: g?.grantFingerprint,
      uuid: g?.uuid,
      requestFingerprint: g?.requestFingerprint,
      accessMode: g?.accessMode,
      mediaFileId: g?.mediaFileId,
      expiresAt: g?.expiresAt,
      status: g?.status,
    });
    expect(pick(before)).toEqual({
      grantFingerprint: "rev05-dash-fp",
      uuid: "550e8400-e29b-41d4-a716-446655440001",
      requestFingerprint: "req-rev05-dash-fp",
      accessMode: "DASHBOARD_PREVIEW",
      mediaFileId: "media-rev05",
      expiresAt: dash.expiresAt,
      status: "ACTIVE",
    });

    const prov = grant({
      grantFingerprint: "rev05-prov-fp",
      accessMode: "PROVIDER_FETCH",
      uuid: "550e8400-e29b-41d4-a716-446655440002",
    });
    expect((await stub.createGrant(prov)).status).toBe("CREATED");
    const provFound = await stub.resolveGrant("rev05-prov-fp");
    expect(provFound?.grantFingerprint).toBe("rev05-prov-fp");
    expect(provFound?.uuid).toBe("550e8400-e29b-41d4-a716-446655440002");
    expect(provFound?.accessMode).toBe("PROVIDER_FETCH");
    // First type unchanged by the second type's creation.
    expect(pick(await stub.resolveGrant("rev05-dash-fp"))).toEqual(pick(before));
  });

  it("(4) concurrent first creates for the same type/fingerprint collapse to one CREATED, rest EXISTS, same stored identity", async () => {
    const stub = groupStub("rev05-concurrent-same");
    await stub.initGroup(2144, 2, 0, 64);
    const dash = grant({
      grantFingerprint: "rev05-dash-fp",
      accessMode: "DASHBOARD_PREVIEW",
      uuid: "550e8400-e29b-41d4-a716-446655440001",
    });
    const results = await Promise.all([
      stub.createGrant(dash),
      stub.createGrant(dash),
      stub.createGrant(dash),
      stub.createGrant(dash),
      stub.createGrant(dash),
    ]);
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === "CREATED")).toHaveLength(1);
    expect(statuses.filter((s) => s === "EXISTS")).toHaveLength(4);
    expect(statuses.filter((s) => s === "CONFLICT")).toHaveLength(0);
    const found = await stub.resolveGrant("rev05-dash-fp");
    expect(found?.grantFingerprint).toBe("rev05-dash-fp");
    expect(found?.uuid).toBe("550e8400-e29b-41d4-a716-446655440001");
  });

  it("(5) concurrent creates for different types coexist in one group under the same mediaFileId", async () => {
    const stub = groupStub("rev05-concurrent-diff");
    await stub.initGroup(2145, 2, 0, 64);
    const dash = grant({
      grantFingerprint: "rev05-dash-fp",
      accessMode: "DASHBOARD_PREVIEW",
      uuid: "550e8400-e29b-41d4-a716-446655440001",
    });
    const prov = grant({
      grantFingerprint: "rev05-prov-fp",
      accessMode: "PROVIDER_FETCH",
      uuid: "550e8400-e29b-41d4-a716-446655440002",
    });
    const [dashRes, provRes] = await Promise.all([stub.createGrant(dash), stub.createGrant(prov)]);
    expect(dashRes.status).toBe("CREATED");
    expect(provRes.status).toBe("CREATED");
    const dashFound = await stub.resolveGrant("rev05-dash-fp");
    const provFound = await stub.resolveGrant("rev05-prov-fp");
    expect(dashFound?.mediaFileId).toBe("media-rev05");
    expect(provFound?.mediaFileId).toBe("media-rev05");
    expect(dashFound?.accessMode).toBe("DASHBOARD_PREVIEW");
    expect(provFound?.accessMode).toBe("PROVIDER_FETCH");
    expect(dashFound?.grantFingerprint).not.toBe(provFound?.grantFingerprint);
  });
});
