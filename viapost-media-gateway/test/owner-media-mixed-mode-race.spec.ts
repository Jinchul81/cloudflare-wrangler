// Slice 54 — concurrent mixed Dashboard+Provider quota race at OwnerMediaDO
// (Slice 48 local gap D: concurrent mixed form was UNPINNED; sequential
// mixed existed only in slice 3c, concurrent quota race was Provider-only
// in slice 38).
//
// ACTUAL semantics verified in src/durable-objects/owner-media.ts before
// writing these pins (admit(), lines cited at time of writing):
//   * Dashboard ceilings (per-user via active.size, per-media via
//     activeByMedia) are checked ONLY for DASHBOARD_PREVIEW
//     (owner-media.ts:108-119). Provider admits are never rejected by
//     those ceilings.
//   * The daily quota check (delivered+reserved+uncertain vs limit,
//     whole rejection) applies to BOTH access types with no accessType
//     branch (owner-media.ts:124-129). Comment at :105-107 states the
//     design: providers "share only the daily quota".
//   * includeQuotaInTx is declared (owner-media.ts:30) but never read
//     in admit(); the Gateway always passes true (src/index.ts:486).
//
// SPEC DIVERGENCE FROM THE SLICE BRIEF (pinned ACTUAL, flagged):
//   The brief's premise "provider admits do not consume dashboard daily
//   quota / still succeed when dashboard quota is exhausted" does NOT
//   match spec or code. P0-09-R03 (docs/specs/P0-09-...md:59): "Provider
//   requests share the daily quota but are exempt from the Dashboard
//   concurrency ceilings"; P0-16 (:54-55): provider bytes count against
//   the shared daily quota and exempting them violates the requirement.
//   T4 below therefore pins the ACTUAL shared-quota behavior.
//
// DASHBOARD-ONLY CONCURRENCY COUNTING (settled policy, B21):
//   The open question from Slices 52/54 is now settled: Provider active
//   streams are EXCLUDED from Dashboard concurrency ceilings, while
//   daily quota remains shared. T5 pins that provider streams do NOT
//   block Dashboard admissions on either axis, while Dashboard streams
//   themselves still enforce both ceilings. See also
//   b21-dashboard-only-concurrency-and-ttl.spec.ts.
//
// All tests are characterization-green on current code by design
// (no src change); they are labeled as such. Deterministic: Promise.all
// concurrency, fixed nowMs, no sleeps. Owner names are s54-unique.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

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
  settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name) as unknown as DOStub;
}

const DAY = "2026-12-08";
const T0 = 1_760_000_000_000;

function args(streamId: string, over: Partial<AdmitArgs> = {}): AdmitArgs {
  return {
    grantId: "grant-s54", streamId, expectedBytes: 100, fileSizeBytes: 100_000,
    grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: DAY,
    forceRollback: false, dailyLimitBytes: 100_000,
    accessType: "PROVIDER_FETCH", mediaId: "media-s54",
    maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    nowMs: T0, leaseTtlMs: 60_000, maxStreamDurationMs: 30_000,
    ...over,
  };
}

describe("Slice 54 — concurrent mixed Dashboard+Provider quota race (gap D)", () => {
  it("T1 equal-size mixed burst under finite daily limit: exactly 3 admitted, 1 QUOTA_EXCEEDED, reserved exactly 900", async () => {
    const o = owner("user:s54-mixed-equal:owner");
    const reqs: AdmitArgs[] = [
      args("s54-d1", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 300, dailyLimitBytes: 1000 }),
      args("s54-p1", { accessType: "PROVIDER_FETCH", expectedBytes: 300, dailyLimitBytes: 1000 }),
      args("s54-d2", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 300, dailyLimitBytes: 1000 }),
      args("s54-p2", { accessType: "PROVIDER_FETCH", expectedBytes: 300, dailyLimitBytes: 1000 }),
    ];
    const results = await Promise.all(reqs.map((r) => o.admit(r)));
    const admitted = results.filter((r) => r.status === "ADMITTED");
    const rejected = results.filter((r) => r.status === "REJECTED");
    expect(admitted.length).toBe(3);
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toBe("QUOTA_EXCEEDED");
    // Order-independent composition: 3 of (2 dash + 2 prov) must include both types.
    const dashAdmitted = results.filter((r, i) => r.status === "ADMITTED" && reqs[i].accessType === "DASHBOARD_PREVIEW").length;
    const provAdmitted = results.filter((r, i) => r.status === "ADMITTED" && reqs[i].accessType === "PROVIDER_FETCH").length;
    expect(dashAdmitted + provAdmitted).toBe(3);
    expect(dashAdmitted).toBeGreaterThanOrEqual(1);
    expect(provAdmitted).toBeGreaterThanOrEqual(1);
    const snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(900); // exactly 300 per admitted stream, both types
    expect(snap.usageRow?.deliveredBytes).toBe(0);
    expect(snap.usageRow?.uncertainBytes).toBe(0);
    expect(snap.usageRow?.revision).toBe(3);
    expect(snap.activeRows).toBe(3);
    expect(snap.settledMarkers).toBe(0);
  });

  it("T2 distinct-size mixed burst: reserved equals the exact sum of admitted expectedBytes and never exceeds the limit", async () => {
    const o = owner("user:s54-mixed-distinct:owner");
    const reqs: AdmitArgs[] = [
      args("s54x-d1", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 200, dailyLimitBytes: 700 }),
      args("s54x-p1", { accessType: "PROVIDER_FETCH", expectedBytes: 300, dailyLimitBytes: 700 }),
      args("s54x-d2", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 200, dailyLimitBytes: 700 }),
      args("s54x-p2", { accessType: "PROVIDER_FETCH", expectedBytes: 300, dailyLimitBytes: 700 }),
    ];
    const results = await Promise.all(reqs.map((r) => o.admit(r)));
    // Promise.all preserves request indexing; execution order inside the
    // DO tx race is unspecified, so assert the order-independent tally.
    const admittedSum = results.reduce((sum, r, i) => sum + (r.status === "ADMITTED" ? reqs[i].expectedBytes : 0), 0);
    const admittedCount = results.filter((r) => r.status === "ADMITTED").length;
    const rejected = results.filter((r) => r.status === "REJECTED");
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    for (const r of rejected) expect(r.reason).toBe("QUOTA_EXCEEDED");
    expect(admittedSum).toBeLessThanOrEqual(700);
    const snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(admittedSum); // exact per-stream charging, both types
    expect(snap.usageRow?.revision).toBe(admittedCount);
    expect(snap.activeRows).toBe(admittedCount);
  });

  it("T3 provider ceiling exemption under concurrency: providers admitted despite full dashboard ceilings, late dashboard rejected", async () => {
    const o = owner("user:s54-ceiling-exempt:owner");
    const hot = {
      accessType: "DASHBOARD_PREVIEW" as const, mediaId: "media-s54-hot",
      expectedBytes: 10, dailyLimitBytes: 100_000,
      maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 1,
    };
    // Sequentially fill the dashboard ceiling (per-user 1, per-media 1).
    expect((await o.admit(args("s54-fill", hot))).status).toBe("ADMITTED");
    const prov = (id: string) =>
      args(id, { accessType: "PROVIDER_FETCH", mediaId: "media-s54-hot", expectedBytes: 10, dailyLimitBytes: 100_000, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 1 });
    const results = await Promise.all([
      o.admit(prov("s54-ep1")),
      o.admit(args("s54-late-dash", hot)),
      o.admit(prov("s54-ep2")),
      o.admit(prov("s54-ep3")),
    ]);
    // Providers are NOT blocked by the already-full dashboard ceilings.
    expect(results[0].status).toBe("ADMITTED");
    expect(results[2].status).toBe("ADMITTED");
    expect(results[3].status).toBe("ADMITTED");
    expect(results[1].status).toBe("REJECTED");
    expect(results[1].reason).toBe("CONCURRENCY_LIMIT");
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(4); // 1 dashboard fill + 3 providers
    expect(snap.usageRow?.reservedBytes).toBe(40);
    expect(snap.usageRow?.revision).toBe(4);
  });

  it("T4 CHARACTERIZATION (actual shared quota): quota exhausted by dashboards also rejects the provider admit — provider is exempt from ceilings only, not from daily quota", async () => {
    const o = owner("user:s54-quota-exhausted:owner");
    const dash = (id: string, bytes: number) =>
      args(id, { accessType: "DASHBOARD_PREVIEW", expectedBytes: bytes, dailyLimitBytes: 600 });
    const prefill = await Promise.all([o.admit(dash("s54-qd1", 300)), o.admit(dash("s54-qd2", 300))]);
    expect(prefill.map((r) => r.status)).toEqual(["ADMITTED", "ADMITTED"]);
    let snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(600);
    // Brief premise was "provider still succeeds here"; ACTUAL code
    // (owner-media.ts:124-129, no accessType branch) and spec
    // (P0-09-R03:59 shares daily quota) reject BOTH. Pin actual.
    const [dashExtra, provExtra] = await Promise.all([
      o.admit(dash("s54-qd3", 100)),
      o.admit(args("s54-qp1", { accessType: "PROVIDER_FETCH", expectedBytes: 100, dailyLimitBytes: 600 })),
    ]);
    expect(dashExtra.status).toBe("REJECTED");
    expect(dashExtra.reason).toBe("QUOTA_EXCEEDED");
    expect(provExtra.status).toBe("REJECTED");
    expect(provExtra.reason).toBe("QUOTA_EXCEEDED");
    snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(600);
    expect(snap.usageRow?.revision).toBe(2);
    expect(snap.activeRows).toBe(2);
  });

  it("T5 dashboard-only counting: provider active rows do NOT count toward dashboard ceilings, dashboard streams still enforce both", async () => {
    // Per-user axis: 2 provider streams active (above per-user cap 1),
    // 0 dashboard streams -> first dashboard admitted; the NEXT
    // dashboard is rejected by the per-user ceiling (dashboard count 1).
    const o1 = owner("user:s54-prov-counts-user:owner");
    const provUser = { accessType: "PROVIDER_FETCH" as const, expectedBytes: 10, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 10 };
    expect((await o1.admit(args("s54-pc-p1", provUser))).status).toBe("ADMITTED");
    expect((await o1.admit(args("s54-pc-p2", provUser))).status).toBe("ADMITTED");
    const d1 = await o1.admit(args("s54-pc-d1", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-other", expectedBytes: 10, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 10 }));
    expect(d1.status).toBe("ADMITTED");
    const d1b = await o1.admit(args("s54-pc-d1b", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-other2", expectedBytes: 10, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 10 }));
    expect(d1b.status).toBe("REJECTED");
    expect(d1b.reason).toBe("CONCURRENCY_LIMIT");
    // snapshot().activeRows still counts ALL rows (both access types)
    // for lease recovery: 2 providers + 1 dashboard.
    expect((await o1.snapshot()).activeRows).toBe(3);
    // Per-media axis: providers on the media exceed the per-media cap,
    // dashboard on same media still admitted up to the dashboard cap,
    // next dashboard on that media rejected per-media.
    const o2 = owner("user:s54-prov-counts-media:owner");
    const provMedia = { accessType: "PROVIDER_FETCH" as const, mediaId: "media-s54-x", expectedBytes: 10, maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 1 };
    expect((await o2.admit(args("s54-pc-p3", provMedia))).status).toBe("ADMITTED");
    expect((await o2.admit(args("s54-pc-p4", provMedia))).status).toBe("ADMITTED");
    const d2 = await o2.admit(args("s54-pc-d2", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-s54-x", expectedBytes: 10, maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 1 }));
    expect(d2.status).toBe("ADMITTED");
    const d2b = await o2.admit(args("s54-pc-d2b", { accessType: "DASHBOARD_PREVIEW", mediaId: "media-s54-x", expectedBytes: 10, maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 1 }));
    expect(d2b.status).toBe("REJECTED");
    expect(d2b.reason).toBe("CONCURRENCY_LIMIT");
    expect((await o2.snapshot()).activeRows).toBe(3); // 2 providers + 1 dashboard
  });

  it("T6 mixed settle interleaving (concurrent): provider full settle + dashboard partial settle land exactly once, final tallies order-independent", async () => {
    const o = owner("user:s54-mixed-settle:owner");
    const admitted = await Promise.all([
      o.admit(args("s54-ms-dash", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 200 })),
      o.admit(args("s54-ms-prov", { accessType: "PROVIDER_FETCH", expectedBytes: 300 })),
    ]);
    expect(admitted.map((r) => r.status)).toEqual(["ADMITTED", "ADMITTED"]);
    const before = await o.snapshot();
    expect(before.usageRow?.reservedBytes).toBe(500);
    expect(before.usageRow?.revision).toBe(2);
    const [sd, sp] = await Promise.all([
      o.settle("s54-ms-dash", 50),
      o.settle("s54-ms-prov", 300),
    ]);
    expect(sd.status).toBe("SETTLED");
    expect(sp.status).toBe("SETTLED");
    const snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.deliveredBytes).toBe(350); // 50 dashboard + 300 provider, each once
    expect(snap.usageRow?.uncertainBytes).toBe(0);
    expect(snap.usageRow?.revision).toBe(4); // 2 admits + 2 settles
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(2);
  });

  it("T6b mixed settle provider-first (sequential intermediate): provider settle leaves dashboard reservation intact; dashboard settle frees exactly its reserved 200", async () => {
    const o = owner("user:s54-mixed-settle-seq:owner");
    await o.admit(args("s54-ss-dash", { accessType: "DASHBOARD_PREVIEW", expectedBytes: 200 }));
    await o.admit(args("s54-ss-prov", { accessType: "PROVIDER_FETCH", expectedBytes: 300 }));
    // Provider settles in full: reserved drops by exactly the provider's
    // 300; occupied (delivered+reserved) stays 500 — the dashboard
    // reservation is untouched.
    expect((await o.settle("s54-ss-prov", 300)).status).toBe("SETTLED");
    let snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(200);
    expect(snap.usageRow?.deliveredBytes).toBe(300);
    expect((snap.usageRow!.deliveredBytes + snap.usageRow!.reservedBytes + snap.usageRow!.uncertainBytes)).toBe(500);
    expect(snap.activeRows).toBe(1);
    expect(snap.usageRow?.revision).toBe(3);
    // Dashboard settles partially (50 of 200): reserved frees exactly
    // its 200 reservation; delivered grows by the enqueued 50 only.
    expect((await o.settle("s54-ss-dash", 50)).status).toBe("SETTLED");
    snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.deliveredBytes).toBe(350);
    expect(snap.usageRow?.revision).toBe(4);
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(2);
  });
});
