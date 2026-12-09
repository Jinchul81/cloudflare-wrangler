// P0-10-T04 — controlled-clock maximum-duration abort timeline (P0-10-R04).
// Precondition from the spec Tests table: stream admitted shortly before
// grant expiry; lease later than maximum duration. Action: advance clock
// across grant expiry, max-duration deadline, lease deadline. Expected:
// admitted stream ends at its max-duration deadline as a measured
// settlement (delivered = enqueued only); lease expiry alone does not
// extend delivery; new request after grant expiry is rejected.
//
// Controlled clock: `nowMs` is threaded through OwnerMediaDO admit /
// settle / recoverLease so the timeline is deterministic without fake
// timers. The spec's harness style is "Controlled clock" — this file
// pins it as explicit timestamps, never real sleeps.
//
// Canonical values are P0-03 inputs and remain unset. The provisional
// constants exercised here are read from the DO's own exports: the
// timeline invariant (lease deadline AFTER max deadline, by at least the
// §7.11 5-minute margin) must hold for every admitted stream.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { STREAM_LEASE_TTL_MS, MAX_STREAM_DURATION_MS } from "../src/durable-objects/owner-media";

const LEASE_SAFETY_MARGIN_MS = 300_000; // §7.11: STREAM_LEASE_TTL >= MAX_STREAM_DURATION + 300s

type DOStub = {
  admit(args: {
    grantId: string; streamId: string; expectedBytes: number; fileSizeBytes: number;
    grantStatus: "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";
    includeQuotaInTx: boolean; utcDate: string; forceRollback: boolean; dailyLimitBytes?: number | null;
    accessType?: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH"; mediaId?: string;
    maxDashboardStreamsPerUser?: number; maxDashboardStreamsPerMedia?: number;
    nowMs?: number;
    leaseTtlMs?: number; maxStreamDurationMs?: number;
  }): Promise<{ status: "ADMITTED" | "REJECTED"; reason?: string }>;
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

// T04 timeline anchors. Grant TTL here is a fixture, not a canonical
// value: the example from REV-03 is grant 12:00→14:00, stream at 13:55,
// max deadline 14:55, lease 15:00. We model the same relative order with
// synthetic timestamps so nothing depends on wall clock.
const GRANT_EXPIRES_AT = 1_767_200_000_000; // 2026-01-01T02:00Z-ish fixture
const T_ADMIT = GRANT_EXPIRES_AT - 5 * 60_000; // admitted 5min before grant expiry

function baseArgs(streamId: string) {
  return {
    grantId: "grant-t04", streamId, expectedBytes: 100, fileSizeBytes: 100,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: "2026-12-08",
    forceRollback: false, dailyLimitBytes: 10_000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-t04",
    maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    nowMs: T_ADMIT,
  };
}

describe("P0-10-T04 controlled-clock max-duration abort timeline", () => {
  it("T04: lease deadline is after max-duration deadline (P0-03 provisional constants satisfy the safety margin)", () => {
    // P0-10-R04 precondition: "lease later than maximum duration".
    // §7.11 relation: STREAM_LEASE_TTL_SECONDS >= MAX_STREAM_DURATION_SECONDS + 300.
    // The DO's provisional constants are P0-03-unset placeholders; the
    // invariant must still hold so the T04 timeline is representable.
    expect(MAX_STREAM_DURATION_MS).toBeGreaterThan(0);
    expect(STREAM_LEASE_TTL_MS).toBeGreaterThanOrEqual(MAX_STREAM_DURATION_MS + LEASE_SAFETY_MARGIN_MS);
  });

  it("T04: admitted stream's recorded deadlines separate max from lease (max < lease)", async () => {
    const o = owner("user:test-t04-deadlines:owner");
    const admitted = await o.admit(baseArgs("t04-deadlines"));
    expect(admitted.status).toBe("ADMITTED");
    const dl = await o.streamDeadline("t04-deadlines");
    expect(dl).toBeTruthy();
    // Distinct clocks anchored at admission: max ends delivery, lease
    // arms recovery later. Lease must not extend delivery — ordering
    // proof at the DO level.
    expect(dl!.maxDeadlineMs).toBe(T_ADMIT + MAX_STREAM_DURATION_MS);
    expect(dl!.leaseDeadlineMs).toBe(T_ADMIT + STREAM_LEASE_TTL_MS);
    expect(dl!.leaseDeadlineMs!).toBeGreaterThan(dl!.maxDeadlineMs! + LEASE_SAFETY_MARGIN_MS - 1);
  });

  it("T04: admission before grant expiry stays active across grant expiry until its max deadline (no grant-expiry kill)", async () => {
    const o = owner("user:test-t04-grant-x:owner");
    const a = await o.admit(baseArgs("t04-grant-x"));
    expect(a.status).toBe("ADMITTED");
    const dl = (await o.streamDeadline("t04-grant-x"))!;
    // Advance past grant expiry but before max deadline: the stream
    // must still be active — grant expiry does not abort admission.
    const afterGrant = GRANT_EXPIRES_AT + 60_000;
    expect(afterGrant).toBeLessThan(dl.maxDeadlineMs!);
    expect(await o.recoverLease("t04-grant-x", afterGrant)).toMatchObject({ status: "TOO_EARLY" });
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(1);
    expect(snap.settledMarkers).toBe(0);
    expect(snap.usageRow?.uncertainBytes).toBe(0);
  });

  it("T04: new request after grant expiry is rejected at admission", async () => {
    const o = owner("user:test-t04-grant-y:owner");
    const rejected = await o.admit({
      ...baseArgs("t04-grant-y"), grantStatus: "EXPIRED", nowMs: GRANT_EXPIRES_AT + 60_000,
    });
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.reason).toBe("GRANT_NOT_ACTIVE");
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(0);
  });

  it("T04: max-duration abort is measured settlement (enqueued only), not uncertain", async () => {
    const o = owner("user:test-t04-measured:owner");
    await o.admit(baseArgs("t04-measured"));
    const dl = (await o.streamDeadline("t04-measured"))!;
    // Advance across the max deadline: Gateway aborts and settles the
    // measured enqueued bytes (30 of 100 reserved). Remainder returns.
    const settled = await o.settle("t04-measured", 30, dl.maxDeadlineMs!);
    expect(settled.status).toBe("SETTLED");
    expect(settled.deliveredBytes).toBe(30);
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(1);
    expect(snap.usageRow?.reservedBytes).toBe(0);
    expect(snap.usageRow?.deliveredBytes).toBe(30);
    expect(snap.usageRow?.uncertainBytes).toBe(0);
    // Lease recovery after a measured settlement is a no-op — it must
    // not convert measured delivery into an uncertain full charge.
    const rec = await o.recoverLease("t04-measured", dl.leaseDeadlineMs! + 1);
    expect(rec.status).toBe("ALREADY_SETTLED");
    const after = await o.snapshot();
    expect(after.usageRow?.uncertainBytes).toBe(0);
    expect(after.usageRow?.deliveredBytes).toBe(30);
  });

  it("T04: lease expiry alone does not extend delivery — recoverLease in (max, lease) window does not fire", async () => {
    const o = owner("user:test-t04-window:owner");
    await o.admit(baseArgs("t04-window"));
    const dl = (await o.streamDeadline("t04-window"))!;
    expect(dl.maxDeadlineMs!).toBeLessThan(dl.leaseDeadlineMs!);
    // Between max and lease: the delivery deadline passed but the lease
    // has not expired. recoverLease must stay TOO_EARLY — the lease
    // deadline must not extend delivery, and must not fire early either.
    const betweenMs = dl.maxDeadlineMs! + 1;
    expect(betweenMs).toBeLessThan(dl.leaseDeadlineMs!);
    const rec = await o.recoverLease("t04-window", betweenMs);
    expect(rec.status).toBe("TOO_EARLY");
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(1);
    expect(snap.usageRow?.uncertainBytes).toBe(0);
  });

  it("T04: max-duration measured settlement races recoverLease — single outcome holds", async () => {
    const o = owner("user:test-t04-race:owner");
    await o.admit(baseArgs("t04-race"));
    const dl = (await o.streamDeadline("t04-race"))!;
    const revBefore = (await o.snapshot()).usageRow?.revision ?? 0;
    // Race at the lease deadline: measured settle (30 enqueued) vs
    // lease recovery. Whichever commits first wins; the loser is a
    // no-op with no second revision/marker.
    const [s, r] = await Promise.all([
      o.settle("t04-race", 30, dl.leaseDeadlineMs! + 1),
      o.recoverLease("t04-race", dl.leaseDeadlineMs! + 1),
    ]);
    const statuses = [s.status, r.status].sort();
    expect(statuses).toEqual(["ALREADY_SETTLED", statuses[1]].sort() as unknown as never);
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(1);
    expect(snap.usageRow?.revision).toBe(revBefore + 1);
    const row = snap.usageRow!;
    expect(row.reservedBytes).toBe(0);
    expect(row.deliveredBytes + row.uncertainBytes).toBeLessThanOrEqual(100);
    // The winner's own accounting is internally consistent: measured
    // settle claims delivered=30, uncertain claims 100 — never both.
    expect(row.deliveredBytes === 30 || row.uncertainBytes === 100).toBe(true);
    expect(row.deliveredBytes === 0 || row.uncertainBytes === 0).toBe(true);
  });

  it("Slice 19: explicit leaseTtlMs/maxStreamDurationMs overrides record catalog deadlines", async () => {
    const o = owner("user:test-t04-override:owner");
    const admitted = await o.admit({
      ...baseArgs("t04-override"),
      leaseTtlMs: 1_200_000,
      maxStreamDurationMs: 800_000,
    });
    expect(admitted.status).toBe("ADMITTED");
    const dl = await o.streamDeadline("t04-override");
    expect(dl).toBeTruthy();
    // Provided values win over the provisional constants (900_000/600_000).
    expect(dl!.leaseDeadlineMs).toBe(T_ADMIT + 1_200_000);
    expect(dl!.maxDeadlineMs).toBe(T_ADMIT + 800_000);
  });

  it("Slice 19: admit without overrides still uses the provisional constants (direct-DO fallback pin)", async () => {
    const o = owner("user:test-t04-fallback:owner");
    const admitted = await o.admit(baseArgs("t04-fallback"));
    expect(admitted.status).toBe("ADMITTED");
    const dl = await o.streamDeadline("t04-fallback");
    expect(dl).toBeTruthy();
    expect(dl!.leaseDeadlineMs).toBe(T_ADMIT + STREAM_LEASE_TTL_MS);
    expect(dl!.maxDeadlineMs).toBe(T_ADMIT + MAX_STREAM_DURATION_MS);
  });
});
