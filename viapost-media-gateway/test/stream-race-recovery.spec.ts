// Slice 38 — P0-21-R02/R03 race + recovery gap pins against the real
// OwnerMediaDO store (env.OWNER_MEDIA.getByName, miniflare DO). Audit of
// slices 3a/3b/3c/4/14/15 found every pre-existing race test either
// Promise.all's settle-vs-recoverLease (2 sites) or runs sequential
// interleavings; the following cells had NO pin:
//
//   T02 (a) concurrent duplicate admit of the SAME streamId — P0-09-R01 /
//           P0-11-R03: a repeated internal RPC for an already-active stream
//           recovers the original admission (proof returned, no new
//           transfer, no enlarged reservation). Expected here: both calls
//           return ADMITTED with the SAME reservationId/revision, but
//           exactly ONE charge and ONE revision advance are committed.
//   T07 replay-reserve after a terminal outcome — P0-10-R07/T07 (inside the
//           marker window; the U-11 retention bound itself stays gated and
//           is NOT claimed here): replayed admit for a settled streamId
//           must be a no-op REJECTED with no new reservation/revision.
//   T02 per-media Dashboard slot release on settle / lease recovery
//           (concurrency accounting must free the slot it took).
//
// Characterization pins (pass on current code by design, labeled as such):
// concurrent duplicate settle, concurrent duplicate recoverLease, and the
// fresh-stub settle replay. The last simulates "restart" ONLY as stub
// recreation (a second getByName for the same DO name). OwnerMediaDO state
// is still in-memory mirrors pending P0-05 schema work (slice 3a), so true
// eviction persistence is NOT proven by that pin and is not claimed.
//
// Deterministic: no sleeps; clocks are explicit nowMs arguments.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type DOStub = {
  admit(args: {
    grantId: string; streamId: string; expectedBytes: number; fileSizeBytes: number;
    grantStatus: "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";
    includeQuotaInTx: boolean; utcDate: string; forceRollback: boolean; dailyLimitBytes?: number | null;
    accessType?: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH"; mediaId?: string;
    maxDashboardStreamsPerUser?: number; maxDashboardStreamsPerMedia?: number;
    nowMs?: number; leaseTtlMs?: number; maxStreamDurationMs?: number;
  }): Promise<{ status: "ADMITTED" | "REJECTED"; reason?: string; reservationId?: string; usageRevision?: number }>;
  snapshot(): Promise<{
    activeRows: number; settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
  settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }>;
  streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    name,
  ) as unknown as DOStub;
}

const DAY = "2026-12-08";
const T0 = 1_760_000_000_000;

function baseArgs(streamId: string, over: Partial<Parameters<DOStub["admit"]>[0]> = {}) {
  return {
    grantId: "grant-s38", streamId, expectedBytes: 100, fileSizeBytes: 1000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DAY,
    forceRollback: false, dailyLimitBytes: 10_000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-s38",
    maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    nowMs: T0, leaseTtlMs: 60_000, maxStreamDurationMs: 30_000,
    ...over,
  };
}

describe("Slice 38 — concurrent duplicate admit / reserve replay (P0-21-T02, P0-10-T07)", () => {
  it("(a) concurrent duplicate admit same streamId: one charge, one revision, original admission recovered", async () => {
    const o = owner("user:s38-dup-admit:owner");
    const args = baseArgs("s38-dup");
    const [r1, r2] = await Promise.all([o.admit(args), o.admit(args)]);
    // P0-11-R03: the repeated RPC recovers proof of the original admission.
    expect(r1.status).toBe("ADMITTED");
    expect(r2.status).toBe("ADMITTED");
    expect(r2.reservationId).toBe(r1.reservationId);
    expect(r2.usageRevision).toBe(r1.usageRevision);
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(1);
    expect(snap.settledMarkers).toBe(0);
    expect(snap.usageRow?.reservedBytes).toBe(100); // charged once, not twice
    expect(snap.usageRow?.revision).toBe(1); // one revision advance only
    // And the single reservation still settles cleanly to zero.
    expect((await o.settle("s38-dup", 30)).status).toBe("SETTLED");
    const after = await o.snapshot();
    expect(after.usageRow?.reservedBytes).toBe(0);
    expect(after.usageRow?.deliveredBytes).toBe(30);
    expect(after.usageRow?.revision).toBe(2);
  });

  it("replay reserve after normal settle is a no-op REJECTED (P0-10-T07, marker inside window)", async () => {
    const o = owner("user:s38-replay-settled:owner");
    const args = baseArgs("s38-replay-settle");
    expect((await o.admit(args)).status).toBe("ADMITTED");
    expect((await o.settle("s38-replay-settle", 40)).status).toBe("SETTLED");
    const mid = await o.snapshot();
    const replay = await o.admit(args);
    expect(replay.status).toBe("REJECTED");
    expect(replay.reason).toBe("ALREADY_SETTLED");
    const after = await o.snapshot();
    expect(after.usageRow?.revision).toBe(mid.usageRow?.revision);
    expect(after.usageRow?.reservedBytes).toBe(0);
    expect(after.usageRow?.deliveredBytes).toBe(40);
    expect(after.usageRow?.uncertainBytes).toBe(0);
    expect(after.activeRows).toBe(0);
    expect(after.settledMarkers).toBe(1);
  });

  it("replay reserve after lease recovery is a no-op REJECTED (P0-10-T07)", async () => {
    const o = owner("user:s38-replay-recovered:owner");
    const args = baseArgs("s38-replay-lease");
    expect((await o.admit(args)).status).toBe("ADMITTED");
    const rec = await o.recoverLease("s38-replay-lease", T0 + 60_000 + 1);
    expect(rec.status).toBe("UNCERTAIN");
    expect(rec.uncertainBytes).toBe(100);
    const mid = await o.snapshot();
    const replay = await o.admit(args);
    expect(replay.status).toBe("REJECTED");
    expect(replay.reason).toBe("ALREADY_SETTLED");
    const after = await o.snapshot();
    expect(after.usageRow?.revision).toBe(mid.usageRow?.revision);
    expect(after.usageRow?.uncertainBytes).toBe(100);
    expect(after.usageRow?.deliveredBytes).toBe(0);
    expect(after.activeRows).toBe(0);
    expect(after.settledMarkers).toBe(1);
  });
});

describe("Slice 38 — concurrent self-races (characterization pins)", () => {
  it("concurrent duplicate settle: exactly one SETTLED, delivered charged once", async () => {
    const o = owner("user:s38-dup-settle:owner");
    await o.admit(baseArgs("s38-dsettle"));
    const revBefore = (await o.snapshot()).usageRow?.revision ?? 0;
    const [a, b] = await Promise.all([o.settle("s38-dsettle", 25), o.settle("s38-dsettle", 25)]);
    expect([a.status, b.status].sort()).toEqual(["ALREADY_SETTLED", "SETTLED"]);
    const snap = await o.snapshot();
    expect(snap.usageRow?.deliveredBytes).toBe(25);
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.revision).toBe(revBefore + 1);
    expect(snap.settledMarkers).toBe(1);
    expect(snap.activeRows).toBe(0);
  });

  it("concurrent duplicate recoverLease past deadline: exactly one UNCERTAIN, uncertain charged once", async () => {
    const o = owner("user:s38-dup-recover:owner");
    await o.admit(baseArgs("s38-drec"));
    const revBefore = (await o.snapshot()).usageRow?.revision ?? 0;
    const [a, b] = await Promise.all([
      o.recoverLease("s38-drec", T0 + 60_001),
      o.recoverLease("s38-drec", T0 + 60_001),
    ]);
    expect([a.status, b.status].sort()).toEqual(["ALREADY_SETTLED", "UNCERTAIN"]);
    const snap = await o.snapshot();
    expect(snap.usageRow?.uncertainBytes).toBe(100);
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.revision).toBe(revBefore + 1);
    expect(snap.settledMarkers).toBe(1);
    expect(snap.activeRows).toBe(0);
  });
});

describe("Slice 38 — concurrent distinct-stream quota race (P0-09-T02 concurrent form)", () => {
  it("two concurrent admits that fit separately but not together: exactly one admitted, occupancy capped", async () => {
    // Sequential form pre-exists (slice 3b). This pins the concurrent
    // Promise.all form with an order-independent invariant: whichever
    // transaction commits first wins; the loser is rejected whole.
    const o = owner("user:s38-quota-race:owner");
    const a = (streamId: string) =>
      baseArgs(streamId, { expectedBytes: 700, fileSizeBytes: 5000, dailyLimitBytes: 1000 });
    const [r1, r2] = await Promise.all([o.admit(a("s38-q1")), o.admit(a("s38-q2"))]);
    expect([r1.status, r2.status].sort()).toEqual(["ADMITTED", "REJECTED"]);
    const snap = await o.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(700);
    expect(snap.usageRow?.revision).toBe(1);
    expect(snap.activeRows).toBe(1);
  });
});

describe("Slice 38 — stub-recreation replay (T03 simulation, characterization) + media slot release", () => {
  it("(c) settle replayed via a fresh stub (same DO name) after settle: no duplicate accounting", async () => {
    // Simulation honesty: a second getByName stub is stub recreation, NOT
    // Worker eviction. It proves same-store replay safety within the live
    // DO instance only; OwnerMediaDO mirrors are in-memory pending P0-05.
    const name = "user:s38-fresh-stub:owner";
    const first = owner(name);
    await first.admit(baseArgs("s38-fresh"));
    expect((await first.settle("s38-fresh", 70)).status).toBe("SETTLED");
    const mid = await first.snapshot();

    const fresh = owner(name); // new stub object, same DO identity
    expect((await fresh.settle("s38-fresh", 70)).status).toBe("ALREADY_SETTLED");
    expect(await fresh.streamDeadline("s38-fresh")).toBeNull();
    const after = await fresh.snapshot();
    expect(after.usageRow?.revision).toBe(mid.usageRow?.revision);
    expect(after.usageRow?.deliveredBytes).toBe(70);
    expect(after.settledMarkers).toBe(1);
    expect(after.activeRows).toBe(0);
  });

  it("per-media Dashboard slot is freed by settle and by lease recovery", async () => {
    const o = owner("user:s38-media-slot:owner");
    const dash = (streamId: string, mediaId: string) =>
      baseArgs(streamId, {
        accessType: "DASHBOARD_PREVIEW", mediaId,
        maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 1,
      });
    // Settle frees the per-media slot.
    expect((await o.admit(dash("s38-slot-1", "media-slot"))).status).toBe("ADMITTED");
    expect((await o.admit(dash("s38-slot-2", "media-slot"))).status).toBe("REJECTED"); // ceiling reached
    expect((await o.settle("s38-slot-1", 10)).status).toBe("SETTLED");
    expect((await o.admit(dash("s38-slot-3", "media-slot"))).status).toBe("ADMITTED");
    // Lease recovery frees the per-media slot too.
    expect((await o.recoverLease("s38-slot-3", T0 + 60_001)).status).toBe("UNCERTAIN");
    expect((await o.admit(dash("s38-slot-4", "media-slot"))).status).toBe("ADMITTED");
  });
});
