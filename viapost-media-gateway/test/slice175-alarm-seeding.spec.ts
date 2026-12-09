// Slice 175 — Durable Object alarm-seeding audit + pins (slice 106 class sweep).
//
// Audit (all 6 files in src/durable-objects/, re-read this slice; grep for
// setAlarm/getAlarm/seedAlarm/alarm() over the whole src/ tree):
// - grant-group.ts (control): alarm() exists (grant expiry flip + orphan
//   reclaim + UNCERTAIN sweep + reschedule via shared nextAlarmDue()).
//   Every mutating op seeds post-tx via seedAlarm(): reserveGrantBytes,
//   settleGrantBytesAndRecordIntent (settleGrantBytes delegates),
//   releaseGrantReservation, recordSettlementIntent, markStreamStarted,
//   reclaimOrphanedReservations, markTenantSettled, sweepStaleStreamStarted,
//   createGrant, revokeGrant, setGrantStatus, drainSettlementIntents
//   (conditional + via markTenantSettled). initGroup creates only
//   group_meta (no alarm-dependent state) and resolveGrant is a lazy
//   in-memory expiry mask — neither needs a seed. NO GAP; existing pins:
//   test/grant-group-alarm.spec.ts (slice 132), drain-failure spec alarm peek.
// - idempotency-index.ts: alarm() exists (purge FAILED >7d, reschedule via
//   nextAlarmDue FAILED.updated_at+7d / COMPLETED.expires_at+7d). All three
//   mutators seed post-tx: claim, complete, markFailed (PENDING-only claim
//   correctly offers no due). NO GAP; existing pins:
//   test/idempotency-index-alarm.spec.ts (slice 106).
// - shard-allocator.ts: alarm() exists (purge FAILED >7d; reschedule ONLY
//   when a PENDING row exists, at earliest PENDING.updated_at+24h).
//   reserveGrant creates PENDING rows, commitGrant/abortGrant transition
//   them — NONE of the three seeded the alarm, so the first alarm (and
//   therefore alarm()'s own reschedule) was unreachable chicken-and-egg:
//   GAP-1 (discriminators S1-S4 below). Residual: alarm()'s reschedule
//   never considers FAILED-only state, so a FAILED purge is only reached
//   while a PENDING row keeps the alarm alive; aborting the last PENDING
//   leaves FAILED rows unpurged until a future reserve re-seeds. Fixing
//   that requires a reschedule change (FAILED due candidate) — out of
//   this slice's seeding-only mandate; reported to the architect.
// - user-access.ts: alarm()/doAlarm() exists (delete released+expired
//   lease rows; reschedule at earliest unreleased expires_at).
//   acquireLease / acquireDashboardStreamLease / authorizeDashboardAccess
//   CREATE lease rows, heartbeat/releaseLease mutate them — NONE seeded:
//   GAP-2 (discriminators U1-U3, U5 below). consumeSessionToken only
//   mutates the token bucket, which alarm() never reads (refill is lazy
//   math on read) — correctly unseeded, pinned by U4. Residual (reported,
//   untouched): doAlarm() reschedules at the earliest unreleased
//   expires_at even when that instant is already past (expired-but-
//   unreleased leases are never deleted), i.e. setAlarm(past) — the
//   reschedule logic itself is out of scope here; seeding therefore
//   mirrors grant-group's future-only due filtering so a seed can never
//   arm a past-due alarm.
// FINISH strengthening (additive, re-verification): S5/S6 pin abortGrant/
// commitGrant seed PRESENCE via lost-alarm reseed (S3/S4 pass on the
// reserve seed alone), S7 pins keep-earlier deterministically (mutation:
// removing the guard leaves S2 green because the recomputed earliest-
// PENDING due is identical, while S7 goes RED), U6/U7 pin heartbeat/
// releaseLease seed presence, U8 pins the delegating
// acquireDashboardStreamLease creator path.
// - tenant-quota.ts: NO alarm(), NO setAlarm anywhere in src/ (grep).
//   Reservations carry expires_at/stream_started_at, but reaping is
//   externally driven by design: index.ts scheduled handler ->
//   runReclaimSweep -> reclaimOrphanedBoth -> tenant leg
//   reclaimOrphanedTenantReservations(nowMs) (byte-quota-service.ts:320).
//   No alarm exists, so there is no seeding obligation in the slice-106
//   class; adding one would be new alarm semantics (forbidden here).
//   Written proof stands in for a pin (a getAlarm-non-null pin is
//   impossible against a DO with no alarm); behaviour of the reclaim
//   itself is pinned by test/tenant-quota-reclaim.spec.ts (slice 113).
// - owner-media.ts: NO alarm(), in-memory mirrors only (ensureSchema is a
//   no-op placeholder; persisted P0-05 tables have not landed). admit()
//   records per-stream lease/max deadlines in memory;
//   recoverLease(nowMs) is caller-clock-driven. Persistence/alarm/sync is
//   Slice 57A-gated (U-05): READ-ONLY inventory. 57A input: when durable
//   tables land, admit() (deadline creation) is the seed site and
//   settle()/recoverLease() are the terminal transitions the alarm must
//   stop depending on.
//
// Harness: real DOs via env namespaces (slice 101/106 idiom); alarm peek
// via runInDurableObject storage.getAlarm(); firing via
// runDurableObjectAlarm (runs a scheduled alarm immediately). Backdating
// updated_at/expires_at uses test-only SQL writes inside
// runInDurableObject (no public API can backdate); the alarm body under
// test is always the real one.
//
// RED expectation on pre-fix code: S1-S4 and U1-U3/U5 fail with
// getAlarm() === null after the state-creating op (U3 additionally:
// runDurableObjectAlarm returns false and the released lease row is
// never purged). U4 is characterization and stays green before/after.
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ShardAllocatorDO, ReserveResult } from "../src/durable-objects/shard-allocator";
import type { UserAccessDO, UserAccessConfig } from "../src/durable-objects/user-access";
import type { GrantRecord } from "../src/types";

const DAY_MS = 24 * 60 * 60 * 1000;

// ---- ShardAllocatorDO harness (slice 101 idiom) ---------------------------

interface AllocatorStub {
  reserveGrant(f: string, r: string, g: GrantRecord, m: number): Promise<ReserveResult>;
  commitGrant(f: string, r: string): Promise<{ status: string; groupId: number | null }>;
  abortGrant(f: string): Promise<{ status: string }>;
  getReservation(f: string): Promise<{ status: string; groupId: number | null; grant: GrantRecord | null } | null>;
}

function allocator(name: string): { raw: DurableObjectStub<ShardAllocatorDO>; stub: AllocatorStub } {
  const raw = env.SHARD_ALLOCATOR.getByName(name) as unknown as DurableObjectStub<ShardAllocatorDO>;
  return { raw, stub: raw as unknown as AllocatorStub };
}

function grant(fingerprint: string): GrantRecord {
  return {
    requestFingerprint: fingerprint,
    grantFingerprint: fingerprint,
    uuid: "550e8400-e29b-41d4-a716-446655441011",
    expiresAt: "2099-01-01T00:00:00.000Z",
    tenantId: "tenant-slice175",
    mediaFileId: "media-175",
    r2ObjectKey: "user/t/slice175.mp4",
    deliveryFileName: "slice175.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-175",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
}

describe("Slice 175 — ShardAllocatorDO alarm seeding (GAP-1)", () => {
  it("(S1) reserveGrant creating a PENDING row seeds the alarm at earliest PENDING.updated_at+24h (alarm()'s own due)", async () => {
    const { raw, stub } = allocator("s175-shard-reserve-seeds");
    const before = Date.now();
    expect((await stub.reserveGrant("s175-s1", "s175-s1", grant("s175-s1"), 64)).status).toBe("RESERVED");
    expect((await stub.getReservation("s175-s1"))?.status).toBe("PENDING");

    const alarm = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    // updated_at is stamped Date.now() inside the reserve tx; bracket it.
    expect(alarm as number).toBeGreaterThanOrEqual(before + DAY_MS);
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + DAY_MS);
  });

  it("(S2) a second reserve never postpones the earlier seeded alarm", async () => {
    const { raw, stub } = allocator("s175-shard-no-postpone");
    await stub.reserveGrant("s175-s2a", "s175-s2a", grant("s175-s2a"), 64);
    const first = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(first).not.toBeNull();

    await stub.reserveGrant("s175-s2b", "s175-s2b", grant("s175-s2b"), 64);
    const second = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(second).toBe(first); // keep-earlier guard: existing <= due keeps
  });

  it("(S3) the seeded alarm actually fires: stale FAILED purged, PENDING intact, alarm rescheduled", async () => {
    const { raw, stub } = allocator("s175-shard-fires");
    await stub.reserveGrant("s175-s3-pending", "s175-s3-pending", grant("s175-s3-pending"), 64);
    await stub.reserveGrant("s175-s3-failed", "s175-s3-failed", grant("s175-s3-failed"), 64);
    expect((await stub.abortGrant("s175-s3-failed")).status).toBe("ABORTED");
    expect((await stub.getReservation("s175-s3-failed"))?.status).toBe("FAILED");
    // Test-only: make the FAILED row purgeable (no public API backdates).
    await runInDurableObject(raw, (_instance, state) => {
      state.storage.sql.exec("UPDATE reservations SET updated_at = ? WHERE grant_fingerprint = ?", Date.now() - 8 * DAY_MS, "s175-s3-failed");
    });
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true); // real alarm() ran
    expect(await stub.getReservation("s175-s3-failed")).toBeNull(); // purged by alarm()
    expect((await stub.getReservation("s175-s3-pending"))?.status).toBe("PENDING"); // left intact by design
    const rescheduled = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(rescheduled).not.toBeNull(); // PENDING still exists -> alarm() re-arms
  });

  it("(S4) commitGrant keeps the seeded alarm (removal never deletes/postpones)", async () => {
    const { raw, stub } = allocator("s175-shard-commit-keeps");
    await stub.reserveGrant("s175-s4", "s175-s4", grant("s175-s4"), 64);
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();

    expect((await stub.commitGrant("s175-s4", "s175-s4")).status).toBe("COMMITTED");
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(seeded);
  });

  it("(S5) abortGrant re-seeds a lost alarm from the remaining PENDING row (abort seed presence)", async () => {
    const { raw, stub } = allocator("s175-shard-abort-reseeds");
    await stub.reserveGrant("s175-s5a", "s175-s5a", grant("s175-s5a"), 64);
    await stub.reserveGrant("s175-s5b", "s175-s5b", grant("s175-s5b"), 64);
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();
    // Test-only alarm loss: without abortGrant's own seedAlarm() the alarm
    // would stay null (the remaining PENDING row is ts5a at the seeded due).
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
    expect(await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm())).toBeNull();

    expect((await stub.abortGrant("s175-s5b")).status).toBe("ABORTED");
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(seeded);
  });

  it("(S6) commitGrant re-seeds a lost alarm from the remaining PENDING row (commit seed presence)", async () => {
    const { raw, stub } = allocator("s175-shard-commit-reseeds");
    await stub.reserveGrant("s175-s6a", "s175-s6a", grant("s175-s6a"), 64);
    await stub.reserveGrant("s175-s6b", "s175-s6b", grant("s175-s6b"), 64);
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
    expect(await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm())).toBeNull();

    expect((await stub.commitGrant("s175-s6b", "s175-s6b")).status).toBe("COMMITTED");
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(seeded);
  });

  it("(S7) [deterministic keep-earlier] a second reserve keeps an already-earlier alarm (guard presence)", async () => {
    const { raw, stub } = allocator("s175-shard-no-postpone-det");
    await stub.reserveGrant("s175-s7a", "s175-s7a", grant("s175-s7a"), 64);
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();
    // Test-only earlier alarm (60s before any PENDING due): an unconditional
    // setAlarm(due) overwrite would move it to the later PENDING due.
    const earlier = (seeded as number) - 60_000;
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.setAlarm(earlier); });

    await stub.reserveGrant("s175-s7b", "s175-s7b", grant("s175-s7b"), 64);
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(earlier);
  });
});

// ---- UserAccessDO harness -------------------------------------------------

const CFG: UserAccessConfig = {
  sessionTokenBurst: 20,
  sessionRefillPerSecond: 5,
  maxConcurrentStreams: 10,
  streamLeaseTtlMs: 60_000,
  maxStreamDurationMs: 600_000,
};

interface UserAccessStub {
  consumeSessionToken(now: number, c: UserAccessConfig): Promise<string>;
  acquireLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{ status: string; lease: { expiresAt: number } | null }>;
  acquireDashboardStreamLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{ status: string; lease: { expiresAt: number } | null }>;
  authorizeDashboardAccess(
    leaseId: string | null,
    now: number,
    c: UserAccessConfig,
    fp?: string,
  ): Promise<{ decision: string; lease: { leaseId: string; expiresAt: number } | null }>;
  heartbeat(id: string, now: number, c: UserAccessConfig): Promise<{ expiresAt: number } | null>;
  releaseLease(id: string, now: number): Promise<boolean>;
}

function userAccess(name: string): { raw: DurableObjectStub<UserAccessDO>; stub: UserAccessStub } {
  const raw = env.USER_ACCESS.getByName(name) as unknown as DurableObjectStub<UserAccessDO>;
  return { raw, stub: raw as unknown as UserAccessStub };
}

describe("Slice 175 — UserAccessDO alarm seeding (GAP-2)", () => {
  it("(U1) acquireLease creating a lease seeds the alarm at exactly lease.expiresAt", async () => {
    const { raw, stub } = userAccess("user:s175-u1:access");
    const now = Date.now();
    const res = await stub.acquireLease("s175-u1", now, CFG);
    expect(res.status).toBe("ACQUIRED");
    expect(res.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    const alarm = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(alarm).toBe(res.lease?.expiresAt); // doAlarm()'s own next-due computation
  });

  it("(U2) authorizeDashboardAccess creating a lease seeds the alarm at exactly lease.expiresAt", async () => {
    const { raw, stub } = userAccess("user:s175-u2:access");
    const now = Date.now();
    const res = await stub.authorizeDashboardAccess("s175-u2", now, CFG);
    expect(res.decision).toBe("ALLOW");
    expect(res.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    const alarm = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(alarm).toBe(res.lease?.expiresAt);
  });

  it("(U3) the seeded alarm actually fires: released+expired lease row purged (same leaseId re-acquires as ACQUIRED, not RELEASED)", async () => {
    const { raw, stub } = userAccess("user:s175-u3:access");
    const now = Date.now();
    expect((await stub.acquireLease("s175-u3", now, CFG)).status).toBe("ACQUIRED");
    expect(await stub.releaseLease("s175-u3", now + 1)).toBe(true);
    // Test-only: make the released row alarm-deletable (expires_at < alarm now).
    await runInDurableObject(raw, (_instance, state) => {
      state.storage.sql.exec("UPDATE stream_leases SET expires_at = ? WHERE lease_id = ?", now - 1_000, "s175-u3");
    });
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true); // real alarm() ran
    // Purged row -> the id is free again. An unpurged released row would
    // make this re-acquire return RELEASED instead.
    expect((await stub.acquireLease("s175-u3", now + 2, CFG)).status).toBe("ACQUIRED");
  });

  it("(U4) [CHARACTERIZATION] consumeSessionToken alone seeds nothing (token bucket is not alarm-dependent state)", async () => {
    const { raw, stub } = userAccess("user:s175-u4:access");
    expect(await stub.consumeSessionToken(Date.now(), CFG)).toBe("ALLOW");
    const alarm = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("(U5) heartbeat extending a lease never postpones the earlier seeded alarm", async () => {
    const { raw, stub } = userAccess("user:s175-u5:access");
    const now = Date.now();
    const acq = await stub.acquireLease("s175-u5", now, CFG);
    expect(acq.status).toBe("ACQUIRED");
    const seeded = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(seeded).toBe(acq.lease?.expiresAt);

    const hb = await stub.heartbeat("s175-u5", now + 1_000, CFG);
    expect(hb?.expiresAt).toBe(now + 1_000 + CFG.streamLeaseTtlMs); // clamped by maxDuration, still later than seeded due
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(seeded); // keep-earlier guard: existing <= due keeps
  });

  it("(U6) heartbeat re-seeds a lost alarm at the extended expiry (heartbeat seed presence)", async () => {
    const { raw, stub } = userAccess("user:s175-u6:access");
    const now = Date.now();
    const acq = await stub.acquireLease("s175-u6", now, CFG);
    expect(acq.status).toBe("ACQUIRED");
    expect(await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm())).toBe(acq.lease?.expiresAt);
    // Test-only alarm loss: without heartbeat's own seedAlarm() it stays null.
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
    expect(await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm())).toBeNull();

    const hb = await stub.heartbeat("s175-u6", now + 1_000, CFG);
    expect(hb?.expiresAt).toBe(now + 1_000 + CFG.streamLeaseTtlMs);
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(hb?.expiresAt);
  });

  it("(U7) releaseLease re-seeds a lost alarm from the remaining unreleased lease (release seed presence)", async () => {
    const { raw, stub } = userAccess("user:s175-u7:access");
    const now = Date.now();
    expect((await stub.acquireLease("s175-u7a", now, CFG)).status).toBe("ACQUIRED");
    const b = await stub.acquireLease("s175-u7b", now + 5_000, CFG);
    expect(b.status).toBe("ACQUIRED");
    expect(b.lease?.expiresAt).toBe(now + 5_000 + CFG.streamLeaseTtlMs);
    // Test-only alarm loss: without releaseLease's own seedAlarm() it stays null.
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
    expect(await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm())).toBeNull();

    expect(await stub.releaseLease("s175-u7a", now + 1)).toBe(true);
    const after = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(after).toBe(b.lease?.expiresAt);
  });

  it("(U8) acquireDashboardStreamLease (delegating creator) seeds the alarm at exactly lease.expiresAt", async () => {
    const { raw, stub } = userAccess("user:s175-u8:access");
    const now = Date.now();
    const res = await stub.acquireDashboardStreamLease("s175-u8", now, CFG);
    expect(res.status).toBe("ACQUIRED");
    expect(res.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    const alarm = await runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
    expect(alarm).toBe(res.lease?.expiresAt);
  });
});
