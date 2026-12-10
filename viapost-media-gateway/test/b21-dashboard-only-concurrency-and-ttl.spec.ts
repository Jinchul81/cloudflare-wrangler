// B21 — Dashboard-only concurrency counting + 4h Provider Grant TTL policy.
//
// Policy (user-approved production/staging values):
//   * Provider active streams are EXCLUDED from Dashboard concurrency
//     ceilings (per-user and per-media); Dashboard streams still
//     enforce both ceilings with CONCURRENCY_LIMIT.
//   * Daily quota remains SHARED across both access types.
//   * MAX_GRANT_TTL_SECONDS=14400 so a 4-hour Provider Grant is not
//     rejected with 400 GRANT_TTL_TOO_LONG (src/index.ts predicate:
//     expSeconds > nowSeconds + maxGrantTtlSeconds(env)).
//   * snapshot().activeRows / alarm() lease recovery still see ALL
//     active rows (activeCount() unchanged).
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { maxGrantTtlSeconds, type GatewayEnv } from "../src/config";

type AdmitArgs = {
  grantId: string; streamId: string; expectedBytes: number; fileSizeBytes: number;
  grantStatus: "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";
  includeQuotaInTx: boolean; utcDate: string; forceRollback: boolean;
  dailyLimitBytes?: number | null;
  accessType?: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH"; mediaId?: string;
  maxDashboardStreamsPerUser?: number; maxDashboardStreamsPerMedia?: number;
  nowMs?: number; leaseTtlMs?: number; maxStreamDurationMs?: number;
};

type AdmitResult = { status: "ADMITTED" | "REJECTED"; reason?: string; reservationId?: string; usageRevision?: number };

type DOStub = {
  admit(args: AdmitArgs): Promise<AdmitResult>;
  snapshot(): Promise<{
    activeRows: number; settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name) as unknown as DOStub;
}

const DAY = "2026-12-08";
const T0 = 1_760_000_000_000;

function args(streamId: string, over: Partial<AdmitArgs> = {}): AdmitArgs {
  return {
    grantId: "grant-b21", streamId, expectedBytes: 100, fileSizeBytes: 1_000_000,
    grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: DAY,
    forceRollback: false, dailyLimitBytes: 1_000_000,
    accessType: "PROVIDER_FETCH", mediaId: "media-b21",
    maxDashboardStreamsPerUser: 2, maxDashboardStreamsPerMedia: 2,
    nowMs: T0, leaseTtlMs: 60_000, maxStreamDurationMs: 30_000,
    ...over,
  };
}

describe("B21 — dashboard-only concurrency counting", () => {
  it("providers exceeding both dashboard caps do not block dashboards up to cap; next dashboard rejected, providers still admitted", async () => {
    const o = owner("user:b21-mixed-caps:owner");
    const prov = (id: string) =>
      args(id, { accessType: "PROVIDER_FETCH", mediaId: "media-b21", expectedBytes: 10, maxDashboardStreamsPerUser: 2, maxDashboardStreamsPerMedia: 2 });
    // 3 providers: exceeds per-user cap (2) and per-media cap (2 for media-b21).
    for (const id of ["b21-p1", "b21-p2", "b21-p3"]) {
      expect((await o.admit(prov(id))).status).toBe("ADMITTED");
    }
    const dash = (id: string) =>
      args(id, { accessType: "DASHBOARD_PREVIEW", mediaId: "media-b21", expectedBytes: 10, maxDashboardStreamsPerUser: 2, maxDashboardStreamsPerMedia: 2 });
    // Dashboard admits up to the cap (2) despite 3 active providers.
    expect((await o.admit(dash("b21-d1"))).status).toBe("ADMITTED");
    expect((await o.admit(dash("b21-d2"))).status).toBe("ADMITTED");
    // Next dashboard exceeds both dashboard ceilings -> CONCURRENCY_LIMIT.
    const over = await o.admit(dash("b21-d3"));
    expect(over.status).toBe("REJECTED");
    expect(over.reason).toBe("CONCURRENCY_LIMIT");
    // Providers are never rejected by dashboard ceilings.
    expect((await o.admit(prov("b21-p4"))).status).toBe("ADMITTED");
    // Total active rows still include providers (lease recovery surface).
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(6); // 4 providers + 2 dashboards
    expect(snap.usageRow?.reservedBytes).toBe(60);
  });

  it("per-user and per-media dashboard ceilings are independent of provider counts on other media", async () => {
    const o = owner("user:b21-axes:owner");
    // Providers on another media fill neither dashboard axis for media-b21a.
    for (const id of ["b21x-p1", "b21x-p2", "b21x-p3"]) {
      expect((await o.admit(args(id, { accessType: "PROVIDER_FETCH", mediaId: "media-b21-other", expectedBytes: 10 }))).status).toBe("ADMITTED");
    }
    expect((await o.admit(args("b21x-d1", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-b21a", expectedBytes: 10 }))).status).toBe("ADMITTED");
    expect((await o.admit(args("b21x-d2", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-b21a", expectedBytes: 10 }))).status).toBe("ADMITTED");
    const third = await o.admit(args("b21x-d3", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-b21a", expectedBytes: 10 }));
    expect(third.status).toBe("REJECTED");
    expect(third.reason).toBe("CONCURRENCY_LIMIT");
    expect((await o.snapshot()).activeRows).toBe(5);
  });
});

describe("B21 — shared daily quota still accounts for both access types", () => {
  it("provider reservations consume quota that rejects a later dashboard admit (and vice versa)", async () => {
    const o = owner("user:b21-shared-quota:owner");
    const limit = 600;
    // High dashboard caps so only the shared quota can reject here.
    const caps = { maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10 };
    expect((await o.admit(args("b21-q-p1", { ...caps, accessType: "PROVIDER_FETCH", expectedBytes: 300, dailyLimitBytes: limit }))).status).toBe("ADMITTED");
    expect((await o.admit(args("b21-q-d1", { ...caps, accessType: "DASHBOARD_PREVIEW", expectedBytes: 300, dailyLimitBytes: limit }))).status).toBe("ADMITTED");
    const dashExtra = await o.admit(args("b21-q-d2", { ...caps, accessType: "DASHBOARD_PREVIEW", expectedBytes: 100, dailyLimitBytes: limit }));
    expect(dashExtra.status).toBe("REJECTED");
    expect(dashExtra.reason).toBe("QUOTA_EXCEEDED");
    const provExtra = await o.admit(args("b21-q-p2", { ...caps, accessType: "PROVIDER_FETCH", expectedBytes: 100, dailyLimitBytes: limit }));
    expect(provExtra.status).toBe("REJECTED");
    expect(provExtra.reason).toBe("QUOTA_EXCEEDED");
    const snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(600);
    expect(snap.activeRows).toBe(2);
  });
});

describe("B21 — 4-hour provider grant TTL", () => {
  it("MAX_GRANT_TTL_SECONDS in the test/production wrangler vars admits a 14400s grant expiry", () => {
    const gatewayEnv = env as unknown as GatewayEnv;
    const maxTtl = maxGrantTtlSeconds(gatewayEnv);
    expect(maxTtl).toBeGreaterThanOrEqual(14400);
    // The exact issuance predicate in src/index.ts:
    //   expSeconds > nowSeconds + maxGrantTtlSeconds(env) -> GRANT_TTL_TOO_LONG
    const nowSeconds = Math.floor(T0 / 1000);
    const expSeconds = nowSeconds + 14400;
    expect(expSeconds > nowSeconds + maxTtl).toBe(false);
    // And the configured value itself is the approved 14400, not a larger drift.
    expect(maxTtl).toBe(14400);
  });
});
