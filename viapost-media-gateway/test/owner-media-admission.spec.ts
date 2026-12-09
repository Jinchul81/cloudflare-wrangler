// Slice 3a (OwnerMediaDO admission skeleton, P0-09-R01/T01 subset).
// One sync transaction: grant + metadata validation, expiry check, then
// reservation + active-row + usage-revision together. No quota math, no
// concurrency math, no Reader calls here (quota/concurrency are slices 4/5;
// Reader ordering is P0-11). Quota/concurrency inputs are accepted but not
// enforced in 3a — the skeleton proves atomicity; the arithmetic lands in
// slices 4-5 against the same store.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

interface AdmissionResult {
  status: "ADMITTED" | "REJECTED";
  reason?: string;
  reservationId?: string;
  usageRevision?: number;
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
  snapshot(): Promise<{
    activeRows: number;
    settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
  settle(streamId: string, enqueuedBytes: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }>;
  streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null>;
};

function doStub(): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(name: string): unknown } }).OWNER_MEDIA.getByName(
    "user:test-user-a:owner",
  ) as unknown as DOStub;
}

describe("OwnerMediaDO atomic admission skeleton (slice 3a)", () => {
  it("T01 success: reservation + active row + revision recorded together", async () => {
    const stub = doStub();
    const res = await stub.admit({
      grantId: "grant-a",
      streamId: "stream-a",
      expectedBytes: 100,
      fileSizeBytes: 100,
      grantStatus: "ACTIVE",
      includeQuotaInTx: false,
      utcDate: "2026-12-08",
      forceRollback: false,
      dailyLimitBytes: null,
      accessType: "PROVIDER_FETCH",
      mediaId: "media-a",
      maxDashboardStreamsPerUser: 2,
      maxDashboardStreamsPerMedia: 2,
    });
    expect(res.status).toBe("ADMITTED");
    expect(res.reservationId).toBe("stream-a");
    const snap = await stub.snapshot();
    expect(snap.activeRows).toBe(1);
    expect(snap.usageRow?.reservedBytes).toBe(100);
    expect(snap.usageRow?.revision).toBe(1);
  });

  it("T01 failure: forced store failure leaves no row, no delta, no revision", async () => {
    const stub = doStub();
    const before = await stub.snapshot();
    // The DO throws inside transactionSync, so the store rolls back; the RPC
    // rejects. The observable contract is: rejection + no state change.
    const failingAdmit = stub.admit({
        grantId: "grant-a",
        streamId: "stream-fail",
        expectedBytes: 100,
        fileSizeBytes: 200,
        grantStatus: "ACTIVE",
        includeQuotaInTx: false,
        utcDate: "2026-12-08",
        forceRollback: true,
        dailyLimitBytes: null,
        accessType: "PROVIDER_FETCH",
        mediaId: "media-a",
        maxDashboardStreamsPerUser: 2,
        maxDashboardStreamsPerMedia: 2,
    });
    // The stub returns a callable JsRpcPromise (typeof "function"), which
    // Vitest's .rejects matcher would invoke as a function and attach its
    // handler to a second invocation, leaving this rejection unhandled.
    // Capture via a directly attached .then instead; the DO still rejects
    // and the transaction still rolls back (asserted below via snapshot).
    const failure = await failingAdmit.then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("STORE_FAILURE");
    const after = await stub.snapshot();
    expect(after.activeRows).toBe(before.activeRows);
    expect(after.usageRow?.revision).toBe(before.usageRow?.revision ?? null);
    expect(after.usageRow?.reservedBytes).toBe(before.usageRow?.reservedBytes ?? 0);
  });

  it("expired grant is rejected with no row/delta/revision", async () => {
    const stub = doStub();
    const before = await stub.snapshot();
    const res = await stub.admit({
      grantId: "grant-expired",
      streamId: "stream-expired",
      expectedBytes: 100,
      fileSizeBytes: 100,
      grantStatus: "EXPIRED",
      includeQuotaInTx: false,
      utcDate: "2026-12-08",
      forceRollback: false,
      dailyLimitBytes: null,
      accessType: "PROVIDER_FETCH",
      mediaId: "media-a",
      maxDashboardStreamsPerUser: 2,
      maxDashboardStreamsPerMedia: 2,
    });
    expect(res.status).toBe("REJECTED");
    expect(res.reason).toBe("GRANT_NOT_ACTIVE");
    const after = await stub.snapshot();
    expect(after.activeRows).toBe(before.activeRows);
    expect(after.usageRow?.revision).toBe(before.usageRow?.revision ?? null);
  });
});

describe("OwnerMediaDO quota occupancy arithmetic (slice 3b, P0-09-R02)", () => {
  it("T02: exact limit admitted; excess rejected whole; occupancy stays at/below limit", async () => {
    const stub = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-c:owner",
    ) as unknown as DOStub;
    const limit = 1000;
    const base = { grantId: "grant-q", fileSizeBytes: 2000, grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: "2026-12-08", forceRollback: false, dailyLimitBytes: limit, accessType: "PROVIDER_FETCH" as const, mediaId: "media-q", maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0 };
    // Single huge request over the remaining limit → rejected whole.
    const big = await stub.admit({ ...base, streamId: "stream-too-big", expectedBytes: 1001 });
    expect(big.status).toBe("REJECTED");
    expect(big.reason).toBe("QUOTA_EXCEEDED");
    // Exact remaining capacity admitted (occupancy == limit).
    const exact = await stub.admit({ ...base, streamId: "stream-exact", expectedBytes: 1000 });
    expect(exact.status).toBe("ADMITTED");
    const snap = await stub.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(1000);
    // One more byte → rejected whole.
    const over = await stub.admit({ ...base, streamId: "stream-over", expectedBytes: 1 });
    expect(over.status).toBe("REJECTED");
    expect(over.reason).toBe("QUOTA_EXCEEDED");
    const snap2 = await stub.snapshot();
    expect(snap2.usageRow?.reservedBytes).toBe(1000);
  });

  it("T02: two requests that fit separately but not together reserve only the first", async () => {
    const stub = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-b:owner",
    ) as unknown as DOStub;
    const base = { grantId: "grant-q2", fileSizeBytes: 5000, grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: "2026-12-09", forceRollback: false, dailyLimitBytes: 1000, accessType: "PROVIDER_FETCH" as const, mediaId: "media-q2", maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0 };
    const first = await stub.admit({ ...base, streamId: "stream-first", expectedBytes: 700 });
    expect(first.status).toBe("ADMITTED");
    const second = await stub.admit({ ...base, streamId: "stream-second", expectedBytes: 700 });
    expect(second.status).toBe("REJECTED");
    const snap = await stub.snapshot();
    expect(snap.usageRow?.reservedBytes).toBe(700);
    expect(snap.activeRows).toBe(1);
  });
});

describe("OwnerMediaDO concurrency ceilings + day binding (slice 3c, P0-09-R03)", () => {
  it("T03: Dashboard ceilings at user and media level; Provider exempt; day binds usage", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-d:owner",
    ) as unknown as DOStub;
    const base = { grantId: "grant-c", fileSizeBytes: 10000, grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: "2026-12-08", forceRollback: false, dailyLimitBytes: 100000, maxDashboardStreamsPerUser: 2, maxDashboardStreamsPerMedia: 1 };
    const dash = (id: string, media = "media-cell") => owner.admit({ ...base, streamId: id, expectedBytes: 10, accessType: "DASHBOARD_PREVIEW" as const, mediaId: media });
    expect((await dash("d1")).status).toBe("ADMITTED");
    // Per-media ceiling 1: another Dashboard stream on the same media is rejected.
    expect((await dash("d2")).status).toBe("REJECTED");
    // Different media, still under user ceiling 2 → admitted.
    expect((await dash("d3", "media-cell-2")).status).toBe("ADMITTED");
    // User-level ceiling 2 reached → third Dashboard stream rejected even for a new media.
    const d4 = await dash("d4", "media-cell-3");
    expect(d4.status).toBe("REJECTED");
    expect(d4.reason).toBe("CONCURRENCY_LIMIT");
    // Provider is exempt from Dashboard ceilings (quota only).
    const prov = await owner.admit({ ...base, streamId: "p1", expectedBytes: 10, accessType: "PROVIDER_FETCH" as const, mediaId: "media-cell" });
    expect(prov.status).toBe("ADMITTED");
    // Day binding: usage booked against start day (the utcDate argument).
    const snap = await owner.snapshot();
    expect(snap.usageRow?.date).toBe("2026-12-08");
  });
});

describe("OwnerMediaDO single-outcome settlement (slice 4, P0-10-R01/R02/R06/R07)", () => {
  it("T01/T06: normal settle vs lease race — one winner, one charge, one revision, one marker", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-e:owner",
    ) as unknown as DOStub;
    await owner.admit({
      grantId: "grant-s", streamId: "s1", expectedBytes: 100, fileSizeBytes: 100,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-s",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    const before = await owner.snapshot();
    const revBefore = before.usageRow?.revision ?? 0;
    const [a, b] = await Promise.all([owner.settle("s1", 30), owner.recoverLease("s1")]);
    const statuses = [a.status, b.status].sort();
    // Exactly one of them settles/normalizes, the other is the loser no-op.
    expect(statuses).toEqual(["ALREADY_SETTLED", expect.anything() as never].sort() as never);
    const after = await owner.snapshot();
    expect(after.activeRows).toBe(0);
    expect(after.settledMarkers).toBe(1);
    expect(after.usageRow?.revision).toBe(revBefore + 1);
    const row = after.usageRow!;
    expect(row.reservedBytes).toBe(0);
    expect(row.deliveredBytes + row.uncertainBytes).toBeLessThanOrEqual(100);
  });

  it("T01: normal settle is idempotent — second settle is no-op with no new revision", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-f:owner",
    ) as unknown as DOStub;
    await owner.admit({
      grantId: "grant-s2", streamId: "s2", expectedBytes: 50, fileSizeBytes: 50,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-s2",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    const first = await owner.settle("s2", 20);
    expect(first.status).toBe("SETTLED");
    expect(first.deliveredBytes).toBe(20);
    const mid = await owner.snapshot();
    const second = await owner.settle("s2", 20);
    expect(second.status).toBe("ALREADY_SETTLED");
    const after = await owner.snapshot();
    expect(after.usageRow?.revision).toBe(mid.usageRow?.revision);
    expect(after.usageRow?.deliveredBytes).toBe(20);
    expect(after.settledMarkers).toBe(1);
  });

  it("T05: lease recovery moves full reservation to uncertain; late settle is no-op", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-g:owner",
    ) as unknown as DOStub;
    await owner.admit({
      grantId: "grant-s3", streamId: "s3", expectedBytes: 80, fileSizeBytes: 80,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-s3",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    // Deadline has passed (nowMs omitted → the lease is due): recovery fires.
    const rec = await owner.recoverLease("s3", Date.now() + Number.MAX_SAFE_INTEGER);
    expect(rec.status).toBe("UNCERTAIN");
    expect(rec.uncertainBytes).toBe(80);
    const late = await owner.settle("s3", 80);
    expect(late.status).toBe("ALREADY_SETTLED");
    const after = await owner.snapshot();
    expect(after.usageRow?.uncertainBytes).toBe(80);
    expect(after.usageRow?.deliveredBytes).toBe(0);
    expect(after.settledMarkers).toBe(1);
  });

  it("T05 lease timing: recoverLease before deadline is a no-op (TOO_EARLY); after deadline it recovers", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-lease-t:owner",
    ) as unknown as DOStub;
    const admittedAt = Date.now();
    await owner.admit({
      grantId: "grant-lease-t", streamId: "s-lease", expectedBytes: 60, fileSizeBytes: 60,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-lease",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    const dl = await owner.streamDeadline("s-lease");
    expect(dl).toBeTruthy();
    expect(dl!.leaseDeadlineMs).toBeGreaterThan(admittedAt);
    // T04 precondition: lease must come after max-duration, never before.
    expect(dl!.maxDeadlineMs).toBeGreaterThan(admittedAt);
    expect(dl!.leaseDeadlineMs).toBeGreaterThan(dl!.maxDeadlineMs ?? 0);

    // Before the lease deadline: recovery must NOT fire.
    const early = await owner.recoverLease("s-lease", admittedAt + 1);
    expect(early.status).toBe("TOO_EARLY");
    const mid = await owner.snapshot();
    expect(mid.activeRows).toBe(1);
    expect(mid.usageRow?.uncertainBytes).toBe(0);
    expect(mid.settledMarkers).toBe(0);

    // After the lease deadline: normal lease recovery fires.
    const late = await owner.recoverLease("s-lease", (dl!.leaseDeadlineMs ?? 0) + 1);
    expect(late.status).toBe("UNCERTAIN");
    expect(late.uncertainBytes).toBe(60);
    const after = await owner.snapshot();
    expect(after.activeRows).toBe(0);
    expect(after.usageRow?.uncertainBytes).toBe(60);
  });

  it("T04: lease TTL later than maximum duration (admission precondition)", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-t04pre:owner",
    ) as unknown as DOStub;
    await owner.admit({
      grantId: "grant-t04pre", streamId: "s-t04pre", expectedBytes: 10, fileSizeBytes: 10,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-t04pre",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    const dl = await owner.streamDeadline("s-t04pre");
    expect(dl).toBeTruthy();
    // P0-10-T04 precondition: the lease (recovery) deadline must be later
    // than the maximum-duration (delivery-end) deadline. A lease earlier
    // than max would trip uncertain recovery before delivery ever ends.
    expect(dl!.leaseDeadlineMs).toBeGreaterThan(dl!.maxDeadlineMs ?? 0);
  });

  it("deadline fields are recorded at admission (distinct from grant expiry)", async () => {
    const owner = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:test-user-deadline:owner",
    ) as unknown as DOStub;
    const before = Date.now();
    await owner.admit({
      grantId: "grant-dl", streamId: "s-dl", expectedBytes: 10, fileSizeBytes: 10,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 10000,
      accessType: "PROVIDER_FETCH", mediaId: "media-dl",
      maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    });
    const dl = await owner.streamDeadline("s-dl");
    expect(dl).toBeTruthy();
    // Default timing constants (P0-03 inputs, unset): lease and max are
    // derived from the admission time, never equal to grant expiry fields.
    expect(dl!.leaseDeadlineMs).toBeGreaterThan(before);
    expect(dl!.maxDeadlineMs).toBeGreaterThan(before);
  });
});
