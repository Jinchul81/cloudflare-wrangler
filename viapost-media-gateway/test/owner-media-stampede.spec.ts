// Slice 52 — N-way ceiling stampede pins against the real OwnerMediaDO
// store (env.OWNER_MEDIA.getByName, miniflare DO). Closes the Slice 48
// readiness-audit gap A (§2-A): concurrent N-way ceiling stampedes on one
// media / one user with DISTINCT streamIds were unpinned; only 2-wide
// same-stream duplicate admits and a 2-wide Provider quota race existed
// (slice 38), and the Dashboard ceilings themselves were pinned only
// sequentially at width <= 2 (slice 3c).
//
// Characterization pins: these assertions describe the invariant the
// current code is believed to uphold (ceiling checks inside the single
// transactionSync in admit(), owner-media.ts). They are labeled
// characterization-green if they pass on first run (slide-26 precedent):
// the value is pinning the N-way concurrent form, not a new behavior.
// Any RED is a defect candidate to diagnose test-vs-src, not to weaken.
//
// Invariants asserted order-independently (counts/sets only, never which
// specific streamIds win): exactly N admitted, rest REJECTED/
// CONCURRENCY_LIMIT, activeRows/reservedBytes/revision match exactly N
// admissions, and a sequential probe admit after the stampede still sees
// the saturated ceiling (per-media/per-user count never exceeds N).
// OwnerMediaDO exposes no activeByMedia accessor, so the per-media count
// is proven via activeRows (single-media stampede) plus the probe admit.
//
// Deterministic: no sleeps; Promise.all over DO RPCs (which serialize
// inside transactionSync); clocks are explicit nowMs arguments.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type AdmissionResult = {
  status: "ADMITTED" | "REJECTED";
  reason?: string;
  reservationId?: string;
  usageRevision?: number;
};

type DOStub = {
  admit(args: {
    grantId: string; streamId: string; expectedBytes: number; fileSizeBytes: number;
    grantStatus: "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";
    includeQuotaInTx: boolean; utcDate: string; forceRollback: boolean; dailyLimitBytes?: number | null;
    accessType?: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH"; mediaId?: string;
    maxDashboardStreamsPerUser?: number; maxDashboardStreamsPerMedia?: number;
    nowMs?: number; leaseTtlMs?: number; maxStreamDurationMs?: number;
  }): Promise<AdmissionResult>;
  snapshot(): Promise<{
    activeRows: number; settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
  settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    name,
  ) as unknown as DOStub;
}

const DAY = "2026-12-08";
const T0 = 1_760_000_000_000;
const EXPECTED = 100;

function dashArgs(streamId: string, mediaId: string, over: Partial<Parameters<DOStub["admit"]>[0]> = {}) {
  return {
    grantId: "grant-s52", streamId, expectedBytes: EXPECTED, fileSizeBytes: 1000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DAY,
    forceRollback: false, dailyLimitBytes: null,
    accessType: "DASHBOARD_PREVIEW" as const, mediaId,
    maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    nowMs: T0, leaseTtlMs: 60_000, maxStreamDurationMs: 30_000,
    ...over,
  };
}

/** Partition Promise.all results (input order preserved) by status. */
function partition(ids: string[], results: AdmissionResult[]) {
  const admitted: string[] = [];
  const rejected: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "ADMITTED") admitted.push(ids[i]);
    else rejected.push(ids[i]);
  });
  return { admitted, rejected };
}

describe("Slice 52 — per-media ceiling stampede (N-way, distinct streamIds)", () => {
  it("8 concurrent admits on one media with ceiling 3: exactly 3 admitted, 5 CONCURRENCY_LIMIT, no lost/duplicated reservations", async () => {
    const o = owner("user:s52-per-media:owner");
    const ids = Array.from({ length: 8 }, (_, i) => `s52-pm-${i}`);
    const results = await Promise.all(
      ids.map((id) =>
        o.admit(dashArgs(id, "media-s52-hot", { maxDashboardStreamsPerMedia: 3 })),
      ),
    );
    const { admitted, rejected } = partition(ids, results);
    expect(admitted).toHaveLength(3);
    expect(rejected).toHaveLength(5);
    for (const r of results) {
      if (r.status === "REJECTED") {
        expect(r.reason).toBe("CONCURRENCY_LIMIT");
        expect(r.reservationId).toBeUndefined();
      } else {
        // Admitted proof names its own stream; winners are a 3-subset, no duplicates.
        expect(admitted).toContain(r.reservationId);
      }
    }
    expect(new Set(admitted).size).toBe(3);
    expect(new Set(results.filter((r) => r.status === "ADMITTED").map((r) => r.reservationId)).size).toBe(3);

    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(3); // all on one media: per-media count == activeRows
    expect(snap.usageRow?.reservedBytes).toBe(3 * EXPECTED); // no lost/duplicated reservation
    expect(snap.usageRow?.revision).toBe(3); // rejects advance nothing
    expect(snap.settledMarkers).toBe(0);

    // Probe: the ceiling is still saturated after the stampede (count never exceeded/read as under N).
    const probe = await o.admit(
      dashArgs("s52-pm-probe", "media-s52-hot", { maxDashboardStreamsPerMedia: 3 }),
    );
    expect(probe.status).toBe("REJECTED");
    expect(probe.reason).toBe("CONCURRENCY_LIMIT");
    const after = await o.snapshot();
    expect(after.activeRows).toBe(3);
    expect(after.usageRow?.revision).toBe(3);
    expect(after.usageRow?.reservedBytes).toBe(3 * EXPECTED);
  });
});

describe("Slice 52 — per-user ceiling stampede (N-way, distinct streamIds/media)", () => {
  it("8 concurrent admits across distinct media with per-user ceiling 3: exactly 3 admitted, 5 CONCURRENCY_LIMIT", async () => {
    const o = owner("user:s52-per-user:owner");
    const ids = Array.from({ length: 8 }, (_, i) => `s52-pu-${i}`);
    const results = await Promise.all(
      ids.map((id, i) =>
        o.admit(
          dashArgs(id, `media-s52-pu-${i}`, {
            maxDashboardStreamsPerUser: 3,
            maxDashboardStreamsPerMedia: 10, // per-media never binds: one stream per media
          }),
        ),
      ),
    );
    const { admitted, rejected } = partition(ids, results);
    expect(admitted).toHaveLength(3);
    expect(rejected).toHaveLength(5);
    for (const r of results) {
      if (r.status === "REJECTED") {
        expect(r.reason).toBe("CONCURRENCY_LIMIT");
        expect(r.reservationId).toBeUndefined();
      }
    }
    expect(new Set(admitted).size).toBe(3);

    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(3);
    expect(snap.usageRow?.reservedBytes).toBe(3 * EXPECTED);
    expect(snap.usageRow?.revision).toBe(3);
    expect(snap.settledMarkers).toBe(0);

    // Probe on a brand-new media: the per-user ceiling (not per-media) still binds.
    const probe = await o.admit(
      dashArgs("s52-pu-probe", "media-s52-pu-new", {
        maxDashboardStreamsPerUser: 3,
        maxDashboardStreamsPerMedia: 10,
      }),
    );
    expect(probe.status).toBe("REJECTED");
    expect(probe.reason).toBe("CONCURRENCY_LIMIT");
    expect((await o.snapshot()).activeRows).toBe(3);
  });
});

describe("Slice 52 — mixed stampedes (cross-contamination checks)", () => {
  it("two media stampeded concurrently on one user: exactly 2 winners per media, freeing one media does not free the other", async () => {
    const o = owner("user:s52-mixed-media:owner");
    const mediaA = "media-s52-a";
    const mediaB = "media-s52-b";
    const idsA = Array.from({ length: 3 }, (_, i) => `s52-mix-a-${i}`);
    const idsB = Array.from({ length: 3 }, (_, i) => `s52-mix-b-${i}`);
    const ids = [...idsA, ...idsB];
    const results = await Promise.all(
      ids.map((id) =>
        o.admit(
          dashArgs(id, id.startsWith("s52-mix-a") ? mediaA : mediaB, {
            maxDashboardStreamsPerUser: 10,
            maxDashboardStreamsPerMedia: 2,
          }),
        ),
      ),
    );
    const { admitted, rejected } = partition(ids, results);
    expect(admitted).toHaveLength(4);
    expect(rejected).toHaveLength(2);
    expect(admitted.filter((id) => id.startsWith("s52-mix-a"))).toHaveLength(2);
    expect(admitted.filter((id) => id.startsWith("s52-mix-b"))).toHaveLength(2);
    expect(rejected.filter((id) => id.startsWith("s52-mix-a"))).toHaveLength(1);
    expect(rejected.filter((id) => id.startsWith("s52-mix-b"))).toHaveLength(1);
    for (const r of results) {
      if (r.status === "REJECTED") expect(r.reason).toBe("CONCURRENCY_LIMIT");
    }
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(4);
    expect(snap.usageRow?.reservedBytes).toBe(4 * EXPECTED);
    expect(snap.usageRow?.revision).toBe(4);

    // Freeing one media-A slot admits a new media-A stream but must not free media-B.
    const winnerA = admitted.find((id) => id.startsWith("s52-mix-a"))!;
    expect((await o.settle(winnerA, 10)).status).toBe("SETTLED");
    const admitA = await o.admit(
      dashArgs("s52-mix-a-new", mediaA, { maxDashboardStreamsPerMedia: 2 }),
    );
    expect(admitA.status).toBe("ADMITTED");
    const admitB = await o.admit(
      dashArgs("s52-mix-b-new", mediaB, { maxDashboardStreamsPerMedia: 2 }),
    );
    expect(admitB.status).toBe("REJECTED");
    expect(admitB.reason).toBe("CONCURRENCY_LIMIT");
  });

  it("same mediaId stampeded concurrently on two user DOs: each owner admits exactly its own ceiling", async () => {
    const o1 = owner("user:s52-xuser-a:owner");
    const o2 = owner("user:s52-xuser-b:owner");
    const ids1 = Array.from({ length: 4 }, (_, i) => `s52-xu-a-${i}`);
    const ids2 = Array.from({ length: 4 }, (_, i) => `s52-xu-b-${i}`);
    const args = (id: string) =>
      dashArgs(id, "media-s52-shared-name", { maxDashboardStreamsPerMedia: 2 });
    const [r1, r2] = await Promise.all([
      Promise.all(ids1.map((id) => o1.admit(args(id)))),
      Promise.all(ids2.map((id) => o2.admit(args(id)))),
    ]);
    const p1 = partition(ids1, r1);
    const p2 = partition(ids2, r2);
    expect(p1.admitted).toHaveLength(2);
    expect(p1.rejected).toHaveLength(2);
    expect(p2.admitted).toHaveLength(2);
    expect(p2.rejected).toHaveLength(2);
    for (const r of [...r1, ...r2]) {
      if (r.status === "REJECTED") expect(r.reason).toBe("CONCURRENCY_LIMIT");
    }
    const s1 = await o1.snapshot();
    const s2 = await o2.snapshot();
    expect(s1.activeRows).toBe(2);
    expect(s2.activeRows).toBe(2);
    expect(s1.usageRow?.reservedBytes).toBe(2 * EXPECTED);
    expect(s2.usageRow?.reservedBytes).toBe(2 * EXPECTED);
    expect(s1.usageRow?.revision).toBe(2);
    expect(s2.usageRow?.revision).toBe(2);
  });
});

describe("Slice 52 — post-stampede settle-all frees every slot (slice 38 release fix under width)", () => {
  it("concurrent settle/recover all winners -> active 0, bytes drained exactly once; rejected ids are not poisoned", async () => {
    const o = owner("user:s52-settle-all:owner");
    const ids = Array.from({ length: 8 }, (_, i) => `s52-sa-${i}`);
    const results = await Promise.all(
      ids.map((id) =>
        o.admit(dashArgs(id, "media-s52-sa", { maxDashboardStreamsPerMedia: 3 })),
      ),
    );
    const { admitted: winners, rejected: losers } = partition(ids, results);
    expect(winners).toHaveLength(3);
    expect(losers).toHaveLength(5);

    // Reject path must not leak/poison: settling a rejected streamId is a
    // no-op (no slot freed, no marker) and leaves the id re-admittable.
    expect((await o.settle(losers[0], 10)).status).toBe("ALREADY_SETTLED");
    const mid = await o.snapshot();
    expect(mid.activeRows).toBe(3);
    expect(mid.usageRow?.revision).toBe(3);
    expect(mid.usageRow?.reservedBytes).toBe(3 * EXPECTED);
    expect(mid.settledMarkers).toBe(0);

    // All winners terminate concurrently: one lease recovery (past deadline),
    // the rest normal settles. Which winner recovers is irrelevant.
    const terminals = await Promise.all(
      winners.map((id, i) =>
        i === 0 ? o.recoverLease(id, T0 + 60_001) : o.settle(id, 40),
      ),
    );
    expect(terminals.map((t) => t.status).sort()).toEqual([
      "SETTLED",
      "SETTLED",
      "UNCERTAIN",
    ]);

    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.deliveredBytes).toBe(80); // 2 settles x 40, exactly once each
    expect(snap.usageRow?.uncertainBytes).toBe(EXPECTED); // full reservation of the recovered stream
    expect(snap.usageRow?.revision).toBe(6); // 3 admits + 3 terminal outcomes
    expect(snap.settledMarkers).toBe(3);

    // Slots freed to zero: a previously rejected streamId (not marker-poisoned)
    // admits cleanly on the same saturated-then-drained media.
    const readmit = await o.admit(
      dashArgs(losers[0], "media-s52-sa", { maxDashboardStreamsPerMedia: 3 }),
    );
    expect(readmit.status).toBe("ADMITTED");
    expect(readmit.reservationId).toBe(losers[0]);
    const after = await o.snapshot();
    expect(after.activeRows).toBe(1);
    expect(after.usageRow?.reservedBytes).toBe(EXPECTED);
    expect(after.usageRow?.revision).toBe(7);
  });
});
