// Slice 63 — OwnerMediaDO day-rollover CHARACTERIZATION pins (test-only).
//
// These tests pin the CURRENT actual behavior of OwnerMediaDO across a UTC
// day rollover as evidence for Slice 57 OD-6 (day-rollover booking
// semantics, still pending). They deliberately do NOT assert the spec'd
// behavior where actual behavior diverges, and they must be rewritten when
// OD-6 lands. Do not "fix" src to make spec-shaped versions of these pass
// inside this slice.
//
// Spec expectations that the actual behavior contradicts (quoted):
//
//   P0-09-R03 (docs/specs/P0-09-atomic-admission-and-quota.md:59-60):
//   "The quota day is the start UTC date and the whole usage is booked
//   against that day." / "Booking usage against a day other than the
//   start UTC date also violates it."
//
//   P0-05-R02 (docs/specs/P0-05-owner-storage.md:51): usage state is a
//   "per-UTC-day usage row" with uniqueness on "UTC day" — i.e. each
//   day's row is retained under its own date key.
//
//   P0-18-R03 (docs/specs/P0-18-usage-sender-and-alarm.md:35-36): capture
//   returns the exact "(date, revision)" pairs for every date with
//   usage_revision > synced_revision; P0-18-R02 (:30) expects the
//   "latest cumulative snapshot per unsynced date".
//
//   P0-09-R02/T02 (:52-54, :80): committed occupancy
//   (delivered + reserved + uncertain) stays at/below the daily limit.
//
// Actual mechanism being characterized (src/durable-objects/owner-media.ts):
//   - `usageFor(date)` (:345-350) keeps ONE in-memory `lastDay` row; when
//     the admit date differs it REPLACES the row with revision 0 and zeroed
//     counters — the previous day's row is discarded, not keyed by date.
//   - `settle` (:180-182) and `recoverLease` UNCERTAIN (:214-216) book
//     against `lastDay` whatever its date is; neither receives a date, and
//     settle's nowMs is voided (:168). Booking day = date of the most
//     recent admit (the last `usageFor` call), not the stream's admission
//     date and not the settlement clock's date.
//   - `snapshot()` / `capturePendingSubmissions()` / `syncWatermark()`
//     only ever surface `lastDay` (:229, :258-262, :293-294).
//   - `syncedRevisions` / `pendingCapture` are per-date Maps (:342-343)
//     that usageFor does NOT clear, so watermarks/captures survive a
//     row discard while revisions restart at 1 — the collision pinned in
//     the revision/watermark cells below.
//   - Active rows and settled markers are NOT cleared by rollover, so a
//     D1 stream remains settleable/recoverable after a D2 admit — which
//     is exactly what triggers the cross-day mis-booking.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type AdmissionResult = {
  status: "ADMITTED" | "REJECTED";
  reason?: string;
  reservationId?: string;
  usageRevision?: number;
};

type UsageRow = {
  date: string;
  revision: number;
  reservedBytes: number;
  deliveredBytes: number;
  uncertainBytes: number;
};

type DOStub = {
  admit(args: {
    grantId: string;
    streamId: string;
    expectedBytes: number;
    fileSizeBytes: number;
    grantStatus: "ACTIVE";
    includeQuotaInTx: boolean;
    utcDate: string;
    forceRollback: boolean;
    dailyLimitBytes: number | null;
    accessType: "PROVIDER_FETCH";
    mediaId: string;
    maxDashboardStreamsPerUser: number;
    maxDashboardStreamsPerMedia: number;
    nowMs?: number;
    leaseTtlMs?: number;
    maxStreamDurationMs?: number;
  }): Promise<AdmissionResult>;
  snapshot(): Promise<{ activeRows: number; settledMarkers: number; usageRow: UsageRow | null }>;
  settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: string; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: string; uncertainBytes?: number }>;
  capturePendingSubmissions(): Promise<{ date: string; revision: number; deliveredBytes: number; reservedBytes: number; uncertainBytes: number }[]>;
  ackSubmissions(acks: { date: string; revision: number }[]): Promise<{ acked: number; watermark: number }>;
  syncWatermark(): Promise<number>;
};

const D1 = "2026-12-08";
const D2 = "2026-12-09";
// Deterministic controlled clocks: D1 23:59:00Z, then D2 00:01:00Z.
const T_D1_LATE = Date.UTC(2026, 11, 8, 23, 59, 0);
const T_D2_EARLY = Date.UTC(2026, 11, 9, 0, 1, 0);
const LIMIT = 1000;

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    name,
  ) as unknown as DOStub;
}

function admit(
  o: DOStub,
  streamId: string,
  utcDate: string,
  expectedBytes: number,
  nowMs: number,
  extra?: { leaseTtlMs?: number; maxStreamDurationMs?: number },
): Promise<AdmissionResult> {
  return o.admit({
    grantId: "grant-roll63",
    streamId,
    expectedBytes,
    fileSizeBytes: 100_000,
    grantStatus: "ACTIVE",
    includeQuotaInTx: true,
    utcDate,
    forceRollback: false,
    dailyLimitBytes: LIMIT,
    accessType: "PROVIDER_FETCH",
    mediaId: "media-roll63",
    maxDashboardStreamsPerUser: 0,
    maxDashboardStreamsPerMedia: 0,
    nowMs,
    ...extra,
  });
}

describe("OwnerMediaDO day-rollover characterization (slice 63, OD-6 evidence)", () => {
  it("characterization/day-rollover: settle of a D1 stream after an intervening D2 admit books deliveredBytes AND the reservation subtraction to the D2 lastDay row (D1 row already discarded), driving D2 reservedBytes negative and D2 occupancy negative", async () => {
    const o = owner("user:roll63-settle:owner");

    const a = await admit(o, "roll63-a", D1, 100, T_D1_LATE);
    expect(a.status).toBe("ADMITTED");
    expect(a.usageRevision).toBe(1);
    let snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 1, reservedBytes: 100, deliveredBytes: 0, uncertainBytes: 0 });

    // First D2 admit replaces lastDay wholesale: D1 reserved=100/rev=1 vanish
    // from every surface, but the D1 stream stays active (activeRows=2).
    const b = await admit(o, "roll63-b", D2, 50, T_D2_EARLY);
    expect(b.status).toBe("ADMITTED");
    expect(b.usageRevision).toBe(1); // revision reset, not continued
    snap = await o.snapshot();
    expect(snap.activeRows).toBe(2);
    expect(snap.usageRow).toEqual({ date: D2, revision: 1, reservedBytes: 50, deliveredBytes: 0, uncertainBytes: 0 });
    // Capture surface only ever offers lastDay: the D1 (D1,1) pair is gone.
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D2, revision: 1, deliveredBytes: 0, reservedBytes: 50, uncertainBytes: 0 }]);

    // Settle the D1 stream on D2 (nowMs on D2; settle has no date input).
    const settled = await o.settle("roll63-a", 30, T_D2_EARLY + 60_000);
    expect(settled.status).toBe("SETTLED");
    expect(settled.deliveredBytes).toBe(30);

    // ACTUAL: delivered +30 and reserved -100 both land on the D2 row.
    // reservedBytes = 50 (D2 stream) - 100 (D1 reservation) = -50.
    // SPEC (P0-09-R03) would book both against D1; D1 is unobservable here.
    snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D2, revision: 2, reservedBytes: -50, deliveredBytes: 30, uncertainBytes: 0 });
    expect(snap.activeRows).toBe(1); // only the D2 stream remains active
    expect(snap.settledMarkers).toBe(1);

    // Quota consequence (P0-09-R02 occupancy = delivered+reserved+uncertain):
    // D2 occupancy is now 30 + (-50) + 0 = -20, so a full-limit D2 admit fits.
    const c = await admit(o, "roll63-c", D2, 1000, T_D2_EARLY + 120_000);
    expect(c.status).toBe("ADMITTED");
    snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D2, revision: 3, reservedBytes: 950, deliveredBytes: 30, uncertainBytes: 0 });
    // Occupancy is now exactly 980: 21 more bytes is rejected whole, 20 fits.
    const over = await admit(o, "roll63-over", D2, 21, T_D2_EARLY + 180_000);
    expect(over.status).toBe("REJECTED");
    expect(over.reason).toBe("QUOTA_EXCEEDED");
    const exact = await admit(o, "roll63-exact", D2, 20, T_D2_EARLY + 180_000);
    expect(exact.status).toBe("ADMITTED");
  });

  it("characterization/day-rollover: settle on D2 WITHOUT an intervening D2 admit books to D1 — booking day is lastDay (most recent admit date), not the settle clock date", async () => {
    const o = owner("user:roll63-settle-norollover:owner");

    const a = await admit(o, "roll63-nr-a", D1, 100, T_D1_LATE);
    expect(a.status).toBe("ADMITTED");

    // Settlement clock is on D2, but no D2 admit ran usageFor, so lastDay
    // is still the D1 row and the booking lands on D1. This outcome matches
    // P0-09-R03 only coincidentally: the mechanism is lastDay, not the
    // stream's admission date (which the DO does not store per-stream).
    const settled = await o.settle("roll63-nr-a", 30, T_D2_EARLY);
    expect(settled.status).toBe("SETTLED");

    const snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 2, reservedBytes: 0, deliveredBytes: 30, uncertainBytes: 0 });
  });

  it("characterization/day-rollover: recoverLease UNCERTAIN across midnight after an intervening D2 admit books the full D1 reservation as uncertain on the D2 row (and subtracts it from D2 reservedBytes)", async () => {
    const o = owner("user:roll63-recover:owner");
    const leaseTtlMs = 120_000; // D1 23:59:00Z admission -> lease deadline D2 00:01:00Z

    const a = await admit(o, "roll63-r-a", D1, 100, T_D1_LATE, { leaseTtlMs, maxStreamDurationMs: 60_000 });
    expect(a.status).toBe("ADMITTED");
    expect(a.usageRevision).toBe(1);

    const b = await admit(o, "roll63-r-b", D2, 50, T_D2_EARLY);
    expect(b.status).toBe("ADMITTED");
    expect(b.usageRevision).toBe(1);

    // Lease recovery fires on D2, one millisecond past the D1 stream's deadline.
    const rec = await o.recoverLease("roll63-r-a", T_D1_LATE + leaseTtlMs + 1);
    expect(rec.status).toBe("UNCERTAIN");
    expect(rec.uncertainBytes).toBe(100);

    // ACTUAL: uncertain +100 and reserved -100 land on D2 (reserved 50-100=-50).
    // SPEC (P0-09-R03) would book uncertain against the D1 start day.
    const snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D2, revision: 2, reservedBytes: -50, deliveredBytes: 0, uncertainBytes: 100 });
    expect(snap.activeRows).toBe(1);
    expect(snap.settledMarkers).toBe(1);

    // Quota consequence: D2 occupancy = -50 + 0 + 100 = 50, so 950 fits exactly.
    const probe = await admit(o, "roll63-r-probe", D2, 950, T_D2_EARLY + 60_000);
    expect(probe.status).toBe("ADMITTED");
    const after = await o.snapshot();
    expect(after.usageRow?.reservedBytes).toBe(900);
    expect(after.usageRow?.uncertainBytes).toBe(100);
  });

  it("characterization/day-rollover: recoverLease UNCERTAIN across midnight WITHOUT an intervening D2 admit books uncertain to D1 (lastDay unchanged)", async () => {
    const o = owner("user:roll63-recover-norollover:owner");
    const leaseTtlMs = 120_000;

    const a = await admit(o, "roll63-rnr-a", D1, 100, T_D1_LATE, { leaseTtlMs, maxStreamDurationMs: 60_000 });
    expect(a.status).toBe("ADMITTED");

    const rec = await o.recoverLease("roll63-rnr-a", T_D1_LATE + leaseTtlMs + 1);
    expect(rec.status).toBe("UNCERTAIN");
    expect(rec.uncertainBytes).toBe(100);

    const snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 2, reservedBytes: 0, deliveredBytes: 0, uncertainBytes: 100 });
  });

  it("characterization/day-rollover: day-switch discard — D1 delivered+uncertain counters and the unsynced D1 revision vanish from snapshot/capture/watermark at the first D2 admit, and switching back to D1 resurrects a fresh zeroed D1 row that re-admits the full daily limit", async () => {
    const o = owner("user:roll63-discard:owner");
    const t0 = T_D1_LATE;

    // Build D1 occupancy 700/1000: delivered 400 (admit+settle), uncertain 300
    // (admit + lease recovery). Revisions: admit1, settle2, admit3, recover4.
    expect((await admit(o, "roll63-d-a", D1, 400, t0)).status).toBe("ADMITTED");
    expect((await o.settle("roll63-d-a", 400, t0 + 1_000)).status).toBe("SETTLED");
    expect((await admit(o, "roll63-d-b", D1, 300, t0, { leaseTtlMs: 1_000, maxStreamDurationMs: 500 })).status).toBe("ADMITTED");
    expect((await o.recoverLease("roll63-d-b", t0 + 2_000)).status).toBe("UNCERTAIN");
    let snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 4, reservedBytes: 0, deliveredBytes: 400, uncertainBytes: 300 });
    // NOTE: deliberately no capturePendingSubmissions() on D1 before rollover.

    // First D2 admit: a full-limit D2 admit succeeds (its own fresh day row),
    // and every trace of the D1 row leaves the observable surfaces.
    const c = await admit(o, "roll63-d-c", D2, 1000, T_D2_EARLY);
    expect(c.status).toBe("ADMITTED");
    expect(c.usageRevision).toBe(1);
    snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D2, revision: 1, reservedBytes: 1000, deliveredBytes: 0, uncertainBytes: 0 });
    expect(snap.settledMarkers).toBe(2); // markers survive; usage row does not
    // The never-captured D1 revision 4 is not offered for sync, ever, from
    // this surface — SPEC (P0-05-R02 per-day rows, P0-18-R02/R03 per-date
    // snapshots) would retain (D1, 4) as pending.
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D2, revision: 1, deliveredBytes: 0, reservedBytes: 1000, uncertainBytes: 0 }]);
    expect(await o.syncWatermark()).toBe(0);

    // Switch BACK to D1: usageFor replaces the D2 row with a fresh zeroed D1
    // row, so the earlier D1 occupancy (700) no longer constrains D1 admits.
    // ACTUAL: another full-limit D1 admit succeeds on the same calendar day.
    // With retained per-day rows this would be 700 + 1000 > 1000 -> rejected.
    const back = await admit(o, "roll63-d-back", D1, 1000, t0 + 3_000);
    expect(back.status).toBe("ADMITTED");
    expect(back.usageRevision).toBe(1);
    snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 1, reservedBytes: 1000, deliveredBytes: 0, uncertainBytes: 0 });
    expect(snap.activeRows).toBe(2); // the D2 stream plus this switched-back stream
  });

  it("characterization/day-rollover: revision resets to 1 on day switch (not monotonic per user) and syncWatermark follows lastDay, while the per-date synced map retains the old D1 watermark above the restarted D1 revision", async () => {
    const o = owner("user:roll63-revision:owner");

    expect((await admit(o, "roll63-v-a", D1, 10, T_D1_LATE)).usageRevision).toBe(1);
    expect((await admit(o, "roll63-v-b", D1, 10, T_D1_LATE)).usageRevision).toBe(2);
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D1, revision: 2, deliveredBytes: 0, reservedBytes: 20, uncertainBytes: 0 }]);
    const acked = await o.ackSubmissions([{ date: D1, revision: 2 }]);
    expect(acked.acked).toBe(1);
    expect(await o.syncWatermark()).toBe(2);
    expect(await o.capturePendingSubmissions()).toEqual([]);

    // Day switch: revision restarts at 1 (a per-day counter would also
    // restart — but here the D1 row itself is gone, see discard cell), and
    // the watermark surface now reports the D2 date's watermark (0), hiding
    // D1's synced=2.
    const c = await admit(o, "roll63-v-c", D2, 10, T_D2_EARLY);
    expect(c.usageRevision).toBe(1);
    expect(await o.syncWatermark()).toBe(0);
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D2, revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 }]);
    expect((await admit(o, "roll63-v-d", D2, 10, T_D2_EARLY)).usageRevision).toBe(2);

    // Switch back to D1: the fresh D1 row restarts at revision 1, but
    // syncedRevisions[D1] still holds 2 (usageFor does not clear the map).
    // ACTUAL consequence: syncWatermark() (2) exceeds the current row
    // revision (1), and capturePendingSubmissions() reports nothing pending
    // even though this brand-new D1 mutation was never captured.
    const e = await admit(o, "roll63-v-e", D1, 10, T_D1_LATE + 5_000);
    expect(e.usageRevision).toBe(1);
    const snap = await o.snapshot();
    expect(snap.usageRow).toEqual({ date: D1, revision: 1, reservedBytes: 10, deliveredBytes: 0, uncertainBytes: 0 });
    expect(await o.syncWatermark()).toBe(2);
    expect(await o.capturePendingSubmissions()).toEqual([]);
  });

  it("characterization/day-rollover: a D1 capture orphaned by rollover still acks via the retained pendingCapture map, but the ack's returned watermark is lastDay's (D2=0) and the D1 pair is never re-offered by capture", async () => {
    const o = owner("user:roll63-orphan-capture:owner");

    expect((await admit(o, "roll63-o-a", D1, 10, T_D1_LATE)).usageRevision).toBe(1);
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D1, revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 }]);

    // Rollover: capture now offers only the D2 pair; the captured-but-unsent
    // D1 boundary is no longer reachable from the capture surface.
    expect((await admit(o, "roll63-o-b", D2, 10, T_D2_EARLY)).usageRevision).toBe(1);
    expect(await o.capturePendingSubmissions()).toEqual([{ date: D2, revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 }]);

    // ACTUAL: acking the orphaned D1 pair still advances syncedRevisions[D1]
    // (pendingCapture map survives rollover), yet the returned watermark is
    // lastDay's — D2's 0 — and syncWatermark() likewise reports 0.
    const res = await o.ackSubmissions([{ date: D1, revision: 1 }]);
    expect(res.acked).toBe(1);
    expect(res.watermark).toBe(0);
    expect(await o.syncWatermark()).toBe(0);

    // Switch back to D1: fresh row at revision 1 collides with the retained
    // D1 watermark 1, so the new mutation is invisible to capture.
    const c = await admit(o, "roll63-o-c", D1, 10, T_D1_LATE + 5_000);
    expect(c.usageRevision).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
    expect(await o.capturePendingSubmissions()).toEqual([]);
  });
});
