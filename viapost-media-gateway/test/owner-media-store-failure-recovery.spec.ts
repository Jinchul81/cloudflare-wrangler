// Slice 53 — Repeated STORE_FAILURE + recovery pins at OwnerMediaDO
// (Slice 48 local gap B; P0-09-R01/T01 atomicity, P0-25-R03 local cell).
//
// Scope: characterization pins over the CURRENT admit() forceRollback seam
// (owner-media.ts:99-103 — throw inside transactionSync BEFORE any
// reservation/active/revision mutation). The seam is admit-only: settle()
// and recoverLease() take no forceRollback parameter, so there is no
// settle/recover failure path to pin here (probe coverage of those paths
// after failures is included via neighbor settle/recover in the interleave
// cell).
//
// Failure capture replicates the Slice 28 pattern from
// owner-media-admission.spec.ts:81-110: the DO stub returns a callable
// JsRpcPromise, so Vitest's .rejects matcher must NOT be used on stub calls
// (it invokes the promise as a function and leaves the original rejection
// unhandled). Capture via a directly attached .then instead, then assert
// Error + STORE_FAILURE message. Residual workerd console noise for the
// simulated DO throw is expected (Slice 28 report).
//
// Semantics pinned (no poisoned marker): a force-failed admission commits
// nothing — no active row, no reservation bytes, no usage revision, no
// settled marker, no deadline — per P0-09-R01 ("On any check failure: no
// new active row, no reservation, no usage-revision entry") and P0-09-T01
// ("failure leaves no new row, reservation delta or revision"). A streamId
// that was never admitted therefore has no marker (P0-10-R07 blocks only
// SETTLED ids) and may be admitted cleanly on retry at the store-contract
// level. HTTP same-live-execution replay vs takeover scoping (P0-11-R03/R04)
// is Gateway-execution semantics and is NOT claimed by these direct-DO pins.
//
// Scope honesty: real OwnerMediaDO in miniflare (in-memory mirrors pending
// P0-05). Deployed DO eviction/restart/failure behavior is not claimed.
// Alarm-less lease recovery (Slice 48 gap C) is unimplemented and untouched.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

interface AdmissionResult {
  status: "ADMITTED" | "REJECTED";
  reason?: string;
  reservationId?: string;
  usageRevision?: number;
}

interface UsageRow {
  date: string;
  revision: number;
  reservedBytes: number;
  deliveredBytes: number;
  uncertainBytes: number;
}

interface Snapshot {
  activeRows: number;
  settledMarkers: number;
  usageRow: UsageRow | null;
}

type DOStub = {
  admit(args: {
    grantId: string;
    streamId: string;
    expectedBytes: number;
    fileSizeBytes: number;
    grantStatus: "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";
    includeQuotaInTx: boolean;
    utcDate: string;
    forceRollback: boolean;
    dailyLimitBytes?: number | null;
    accessType?: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH";
    mediaId?: string;
    maxDashboardStreamsPerUser?: number;
    maxDashboardStreamsPerMedia?: number;
  }): Promise<AdmissionResult>;
  snapshot(): Promise<Snapshot>;
  settle(streamId: string, enqueuedBytes: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }>;
  streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null>;
};

function stubFor(ownerName: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(name: string): unknown } }).OWNER_MEDIA.getByName(
    ownerName,
  ) as unknown as DOStub;
}

function admitArgs(overrides: {
  streamId: string;
  expectedBytes?: number;
  forceRollback?: boolean;
  utcDate?: string;
  dailyLimitBytes?: number | null;
}) {
  return {
    grantId: "grant-slice53",
    streamId: overrides.streamId,
    expectedBytes: overrides.expectedBytes ?? 100,
    fileSizeBytes: 100_000,
    grantStatus: "ACTIVE" as const,
    includeQuotaInTx: true,
    utcDate: overrides.utcDate ?? "2026-12-08",
    forceRollback: overrides.forceRollback ?? false,
    dailyLimitBytes: overrides.dailyLimitBytes === undefined ? 1000 : overrides.dailyLimitBytes,
    accessType: "PROVIDER_FETCH" as const,
    mediaId: "media-slice53",
    maxDashboardStreamsPerUser: 10,
    maxDashboardStreamsPerMedia: 10,
  };
}

/**
 * Slice 28 capture pattern: attach .then directly (synchronously, before
 * any await of the stub promise) and assert on the captured rejection.
 * Never use .rejects on a DO stub call.
 */
async function captureStoreFailure(pending: Promise<unknown>): Promise<Error> {
  const failure: unknown = await pending.then(
    () => null,
    (err: unknown) => err,
  );
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("STORE_FAILURE");
  return failure as Error;
}

describe("OwnerMediaDO repeated STORE_FAILURE + recovery (slice 53, gap B)", () => {
  it("repeated failures from an empty store leave zero partial state after EACH failure; clean exact-limit admit then succeeds once", async () => {
    const stub = stubFor("user:slice53-repeat-empty:owner");
    const baseline = await stub.snapshot();
    expect(baseline).toEqual({ activeRows: 0, settledMarkers: 0, usageRow: null });

    // K=3 consecutive forceRollback admits, distinct streamIds. Each must
    // surface STORE_FAILURE and leave the store byte-identical to baseline:
    // no active row, no reservation delta, no revision, no day row, no
    // deadline residue for the failed streamId.
    for (let i = 1; i <= 3; i++) {
      const streamId = `rep-fail-${i}`;
      await captureStoreFailure(
        stub.admit(admitArgs({ streamId, expectedBytes: 300, forceRollback: true, dailyLimitBytes: 1000 })),
      );
      expect(await stub.snapshot()).toEqual(baseline);
      expect(await stub.streamDeadline(streamId)).toBeNull();
    }

    // Quota headroom intact behaviorally: if any of the 3x300 failure bytes
    // had leaked into reservedBytes, this exact-limit (1000) clean admit
    // would be QUOTA_EXCEEDED. It must succeed exactly once, revision 1.
    const clean = await stub.admit(
      admitArgs({ streamId: "rep-clean", expectedBytes: 1000, forceRollback: false, dailyLimitBytes: 1000 }),
    );
    expect(clean.status).toBe("ADMITTED");
    expect(clean.reservationId).toBe("rep-clean");
    expect(clean.usageRevision).toBe(1);
    expect(await stub.snapshot()).toEqual({
      activeRows: 1,
      settledMarkers: 0,
      usageRow: { date: "2026-12-08", revision: 1, reservedBytes: 1000, deliveredBytes: 0, uncertainBytes: 0 },
    });

    // Headroom is now exactly consumed by the clean admit alone: one more
    // byte is rejected whole (P0-09-R02), proving failures charged nothing.
    const over = await stub.admit(
      admitArgs({ streamId: "rep-over", expectedBytes: 1, forceRollback: false, dailyLimitBytes: 1000 }),
    );
    expect(over.status).toBe("REJECTED");
    expect(over.reason).toBe("QUOTA_EXCEEDED");
  });

  it("repeated failures against a non-empty store (incl. a different utcDate) leave rows, revision and day state unchanged", async () => {
    const stub = stubFor("user:slice53-repeat-nonempty:owner");

    const admitted = await stub.admit(
      admitArgs({ streamId: "base-stream", expectedBytes: 100, dailyLimitBytes: 1000 }),
    );
    expect(admitted.status).toBe("ADMITTED");
    expect(admitted.usageRevision).toBe(1);
    const baseline = await stub.snapshot();
    expect(baseline).toEqual({
      activeRows: 1,
      settledMarkers: 0,
      usageRow: { date: "2026-12-08", revision: 1, reservedBytes: 100, deliveredBytes: 0, uncertainBytes: 0 },
    });

    // Same-day repeated failures: snapshot identical after each.
    for (let i = 1; i <= 3; i++) {
      await captureStoreFailure(
        stub.admit(
          admitArgs({ streamId: `nonempty-fail-${i}`, expectedBytes: 200, forceRollback: true, dailyLimitBytes: 1000 }),
        ),
      );
      expect(await stub.snapshot()).toEqual(baseline);
    }

    // A failed admit addressed to a different day must not create/switch
    // the usage day (the throw precedes usageFor in current code): the
    // snapshot still shows the original day at revision 1.
    await captureStoreFailure(
      stub.admit(
        admitArgs({
          streamId: "other-day-fail",
          expectedBytes: 200,
          forceRollback: true,
          utcDate: "2026-12-23",
          dailyLimitBytes: 1000,
        }),
      ),
    );
    expect(await stub.snapshot()).toEqual(baseline);

    // The DO keeps serving normally: settle the baseline stream exactly
    // once, then a clean admit of the exact remaining headroom
    // (100 delivered + 900 reserved = 1000 limit) succeeds.
    const settled = await stub.settle("base-stream", 100);
    expect(settled.status).toBe("SETTLED");
    const clean = await stub.admit(
      admitArgs({ streamId: "nonempty-clean", expectedBytes: 900, dailyLimitBytes: 1000 }),
    );
    expect(clean.status).toBe("ADMITTED");
    expect(clean.usageRevision).toBe(3);
    expect(await stub.snapshot()).toEqual({
      activeRows: 1,
      settledMarkers: 1,
      usageRow: { date: "2026-12-08", revision: 3, reservedBytes: 900, deliveredBytes: 100, uncertainBytes: 0 },
    });
  });

  it("failure-then-success on the SAME streamId: no poisoned marker or residue blocks a clean retry + exactly-once settle", async () => {
    const stub = stubFor("user:slice53-retry-same:owner");
    const baseline = await stub.snapshot();
    expect(baseline.usageRow).toBeNull();

    // Two consecutive failures for the same streamId (identical params):
    // each surfaces STORE_FAILURE with zero state change.
    for (let attempt = 1; attempt <= 2; attempt++) {
      await captureStoreFailure(
        stub.admit(admitArgs({ streamId: "retry-me", expectedBytes: 250, forceRollback: true, dailyLimitBytes: 1000 })),
      );
      expect(await stub.snapshot()).toEqual(baseline);
      expect(await stub.streamDeadline("retry-me")).toBeNull();
    }

    // Residue probe: settling the never-admitted id is a no-op that writes
    // no marker and advances no revision (no phantom reservation exists).
    const phantom = await stub.settle("retry-me", 250);
    expect(phantom.status).toBe("ALREADY_SETTLED");
    expect(await stub.snapshot()).toEqual(baseline);

    // Clean retry of the SAME streamId succeeds as a fresh admission:
    // the failures wrote no settled marker (P0-10-R07 blocks settled ids
    // only) and no active row, so nothing poisons the retry.
    const clean = await stub.admit(
      admitArgs({ streamId: "retry-me", expectedBytes: 250, forceRollback: false, dailyLimitBytes: 1000 }),
    );
    expect(clean.status).toBe("ADMITTED");
    expect(clean.reservationId).toBe("retry-me");
    expect(clean.usageRevision).toBe(1);
    expect(await stub.streamDeadline("retry-me")).not.toBeNull();
    expect(await stub.snapshot()).toEqual({
      activeRows: 1,
      settledMarkers: 0,
      usageRow: { date: "2026-12-08", revision: 1, reservedBytes: 250, deliveredBytes: 0, uncertainBytes: 0 },
    });

    // And it settles exactly once afterwards (one charge, one revision).
    const settled = await stub.settle("retry-me", 200);
    expect(settled.status).toBe("SETTLED");
    expect(settled.deliveredBytes).toBe(200);
    const afterSettle = await stub.snapshot();
    expect(afterSettle).toEqual({
      activeRows: 0,
      settledMarkers: 1,
      usageRow: { date: "2026-12-08", revision: 2, reservedBytes: 0, deliveredBytes: 200, uncertainBytes: 0 },
    });
    const replay = await stub.settle("retry-me", 200);
    expect(replay.status).toBe("ALREADY_SETTLED");
    expect(await stub.snapshot()).toEqual(afterSettle);
  });

  it("failures interleaved with successes on OTHER streamIds corrupt no neighbor: each success charged exactly once, settle/recover unaffected", async () => {
    const stub = stubFor("user:slice53-interleave:owner");
    const limit = 10_000;

    const a = await stub.admit(admitArgs({ streamId: "neigh-a", expectedBytes: 200, dailyLimitBytes: limit }));
    expect(a.status).toBe("ADMITTED");
    expect(a.usageRevision).toBe(1);

    // Failure between neighbor admits: no revision/reservation drift.
    await captureStoreFailure(
      stub.admit(admitArgs({ streamId: "fail-b", expectedBytes: 150, forceRollback: true, dailyLimitBytes: limit })),
    );
    expect(await stub.snapshot()).toEqual({
      activeRows: 1,
      settledMarkers: 0,
      usageRow: { date: "2026-12-08", revision: 1, reservedBytes: 200, deliveredBytes: 0, uncertainBytes: 0 },
    });

    const c = await stub.admit(admitArgs({ streamId: "neigh-c", expectedBytes: 300, dailyLimitBytes: limit }));
    expect(c.status).toBe("ADMITTED");
    expect(c.usageRevision).toBe(2);

    await captureStoreFailure(
      stub.admit(admitArgs({ streamId: "fail-d", expectedBytes: 150, forceRollback: true, dailyLimitBytes: limit })),
    );
    expect((await stub.snapshot()).usageRow?.revision).toBe(2);
    expect((await stub.snapshot()).usageRow?.reservedBytes).toBe(500);

    // Neighbor A settles normally after the failures (delivered 120 of its
    // 200 reservation; more than nothing, less than the reservation).
    const settledA = await stub.settle("neigh-a", 120);
    expect(settledA.status).toBe("SETTLED");
    expect(settledA.deliveredBytes).toBe(120);
    expect(await stub.snapshot()).toEqual({
      activeRows: 1,
      settledMarkers: 1,
      usageRow: { date: "2026-12-08", revision: 3, reservedBytes: 300, deliveredBytes: 120, uncertainBytes: 0 },
    });

    await captureStoreFailure(
      stub.admit(admitArgs({ streamId: "fail-e", expectedBytes: 150, forceRollback: true, dailyLimitBytes: limit })),
    );
    expect((await stub.snapshot()).usageRow?.revision).toBe(3);

    // Neighbor C lease-recovers normally after its deadline: full original
    // reservation to uncertain, exactly one revision advance.
    const dl = await stub.streamDeadline("neigh-c");
    expect(dl).not.toBeNull();
    const recoveredC = await stub.recoverLease("neigh-c", (dl!.leaseDeadlineMs ?? 0) + 1);
    expect(recoveredC.status).toBe("UNCERTAIN");
    expect(recoveredC.uncertainBytes).toBe(300);

    const finalSnap = await stub.snapshot();
    expect(finalSnap).toEqual({
      activeRows: 0,
      settledMarkers: 2,
      usageRow: { date: "2026-12-08", revision: 4, reservedBytes: 0, deliveredBytes: 120, uncertainBytes: 300 },
    });
    // Exactly-once total: delivered (120 from A) + uncertain (300 from C),
    // reserved fully released, no failure byte ever booked.
    const row = finalSnap.usageRow!;
    expect(row.deliveredBytes + row.uncertainBytes).toBe(420);

    // Failed ids left no deadline/marker residue and cannot be settled
    // into existence after the neighbors finished.
    for (const failedId of ["fail-b", "fail-d", "fail-e"]) {
      expect(await stub.streamDeadline(failedId)).toBeNull();
    }
    const phantom = await stub.settle("fail-b", 150);
    expect(phantom.status).toBe("ALREADY_SETTLED");
    expect(await stub.snapshot()).toEqual(finalSnap);
  });
});
