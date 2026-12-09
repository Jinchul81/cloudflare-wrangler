// Slice 187 — ShardAllocatorDO + IdempotencyIndexDO nextAlarmDue future-only
// filters (review MINOR-183-1 class sweep; GrantGroupDO future-only discipline).
//
// Bug class: nextAlarmDue() took min() over candidates without filtering to
// future dues. ShardAllocatorDO.alarm() leaves PENDING rows intact, so an
// abandoned PENDING row (>24h old, Slice 183-era reschedule at
// updated_at+24h) re-armed a past instant forever. The same class existed in
// IdempotencyIndexDO (FAILED updated_at+7d / COMPLETED expires_at+7d; FAILED
// past-due is normally auto-removed by alarm()'s upfront DELETE, but
// seedAlarm() could arm a past FAILED due when no alarm had fired yet, and a
// past COMPLETED due poisons the min() in both paths since COMPLETED rows
// are never deleted).
//
// Fix under test: each candidate is included only if its due is in the
// future relative to a single `now` captured once per computation. No daily
// backstop is added to either DO (candidate sets are purge-driven; if no
// future candidate exists, arm nothing — Slice 183 F8 characterization).
//
// Harness: slice 175/183 idiom — real DOs via env namespaces, alarm peek via
// runInDurableObject storage.getAlarm(), firing via runDurableObjectAlarm,
// backdating via test-only SQL writes (no public API can backdate). The
// alarm body under test is always the real one.
//
// RED expectations on pre-fix code (empirically captured, first run:
// 6 failed | 6 passed):
// - TRUE discriminators (fail pre-fix regardless of how miniflare handles a
//   past setAlarm, because the expected future due differs from both a past
//   instant and a collapsed null; observed pre-fix value was null):
//   S2 (shard mixed alarm), S4 (shard mixed seed), I2 (idem mixed seed),
//   I3 (idem mixed alarm, past COMPLETED).
// - Past-only cells S1/S3 were RED pre-fix with the past instant preserved
//   by getAlarm() (expected null, received the past due). S5/I1 (seed path
//   via re-abort / re-markFailed) were GREEN pre-fix: miniflare collapsed
//   the seed-time setAlarm(past) to null (Slice 182 R1 caveat), so those
//   two cells are characterization-only in this harness; the mixed seed
//   cells S4/I2 are their discriminating counterparts.
// - Positive controls P1/P2/I4/I5 stay green before/after (future candidates
//   arm exactly as before; expectations reuse Slice 175 S1 / Slice 106 a1-a2).
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ShardAllocatorDO, ReserveResult } from "../src/durable-objects/shard-allocator";
import type {
  ClaimResult,
  IdempotencyIndexDO,
  IndexRow,
} from "../src/durable-objects/idempotency-index";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = 12 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

// ---- ShardAllocatorDO harness (slice 175/183 idiom) ------------------------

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
    tenantId: "tenant-slice187",
    mediaFileId: "media-187",
    r2ObjectKey: "user/t/slice187.mp4",
    deliveryFileName: "slice187.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-187",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
}

async function shardAlarm(raw: DurableObjectStub<ShardAllocatorDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function shardBackdate(raw: DurableObjectStub<ShardAllocatorDO>, fingerprint: string, updatedAt: number): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec("UPDATE reservations SET updated_at = ? WHERE grant_fingerprint = ?", updatedAt, fingerprint);
  });
}

async function shardDeleteAlarm(raw: DurableObjectStub<ShardAllocatorDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
}

describe("Slice 187 — ShardAllocatorDO future-only nextAlarmDue", () => {
  it("(S1) [past-only cell] abandoned PENDING only (>24h old): firing the alarm arms nothing, PENDING left intact", async () => {
    const { raw, stub } = allocator("s187-shard-past-only-alarm");
    const base = Date.now();
    await stub.reserveGrant("s187-s1", "s187-s1", grant("s187-s1"), 64);
    await shardBackdate(raw, "s187-s1", base - 2 * DAY_MS); // due base-1d (past)
    expect(await shardAlarm(raw)).not.toBeNull(); // seeded by the reserve; fireable

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s187-s1"))?.status).toBe("PENDING"); // left intact by design
    // Pre-fix: re-arms the past instant (or miniflare collapses it to null).
    expect(await shardAlarm(raw)).toBeNull();
  });

  it("(S2) [RED discriminator] mixed alarm: past-due PENDING (>24h) + younger FAILED (due future) reschedules at the FAILED due, not the past PENDING due", async () => {
    const { raw, stub } = allocator("s187-shard-mixed-alarm");
    const base = Date.now();
    await stub.reserveGrant("s187-s2-pending", "s187-s2-pending", grant("s187-s2-pending"), 64);
    await stub.reserveGrant("s187-s2-failed", "s187-s2-failed", grant("s187-s2-failed"), 64);
    expect((await stub.abortGrant("s187-s2-failed")).status).toBe("ABORTED");
    await shardBackdate(raw, "s187-s2-pending", base - 2 * DAY_MS); // PENDING due base-1d (past)
    await shardBackdate(raw, "s187-s2-failed", base - 6 * DAY_MS); // FAILED due base+1d (future, not purgeable)
    expect(await shardAlarm(raw)).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s187-s2-pending"))?.status).toBe("PENDING");
    expect((await stub.getReservation("s187-s2-failed"))?.status).toBe("FAILED"); // 6d old: not purged
    // Pre-fix: min(past PENDING due, future FAILED due) = past instant.
    expect(await shardAlarm(raw)).toBe(base - 6 * DAY_MS + WEEK_MS);
  });

  it("(S3) [past-only cell] seed path: past-due PENDING only + lost alarm -> seedAlarm arms nothing", async () => {
    const { raw, stub } = allocator("s187-shard-past-only-seed");
    const base = Date.now();
    await stub.reserveGrant("s187-s3-old", "s187-s3-old", grant("s187-s3-old"), 64);
    await stub.reserveGrant("s187-s3-trigger", "s187-s3-trigger", grant("s187-s3-trigger"), 64);
    await shardBackdate(raw, "s187-s3-old", base - 2 * DAY_MS); // due base-1d (past), sole PENDING candidate after trigger commits
    await shardDeleteAlarm(raw);
    expect(await shardAlarm(raw)).toBeNull();

    // Commit of the trigger row mutates state and runs seedAlarm post-tx.
    expect((await stub.commitGrant("s187-s3-trigger", "s187-s3-trigger")).status).toBe("COMMITTED");
    expect((await stub.getReservation("s187-s3-old"))?.status).toBe("PENDING");
    // Pre-fix: seedAlarm arms a past instant (or miniflare collapses it to null).
    expect(await shardAlarm(raw)).toBeNull();
  });

  it("(S4) [RED discriminator] seed path mixed: past-due PENDING + younger FAILED + lost alarm arms the FAILED due (re-abort seed presence)", async () => {
    const { raw, stub } = allocator("s187-shard-mixed-seed");
    const base = Date.now();
    await stub.reserveGrant("s187-s4-pending", "s187-s4-pending", grant("s187-s4-pending"), 64);
    await stub.reserveGrant("s187-s4-failed", "s187-s4-failed", grant("s187-s4-failed"), 64);
    expect((await stub.abortGrant("s187-s4-failed")).status).toBe("ABORTED");
    await shardBackdate(raw, "s187-s4-pending", base - 2 * DAY_MS); // PENDING due base-1d (past)
    await shardBackdate(raw, "s187-s4-failed", base - 6 * DAY_MS); // FAILED due base+1d (future)
    await shardDeleteAlarm(raw);
    expect(await shardAlarm(raw)).toBeNull();

    // Idempotent re-abort mutates nothing but runs seedAlarm post-tx.
    expect((await stub.abortGrant("s187-s4-failed")).status).toBe("ABORTED");
    // Pre-fix: min(past PENDING due, future FAILED due) armed via seed.
    expect(await shardAlarm(raw)).toBe(base - 6 * DAY_MS + WEEK_MS);
  });

  it("(S5) [past-only cell] seed path: FAILED row already >7d old + lost alarm -> seedAlarm arms nothing (no past FAILED arm)", async () => {
    const { raw, stub } = allocator("s187-shard-past-failed-seed");
    const base = Date.now();
    await stub.reserveGrant("s187-s5", "s187-s5", grant("s187-s5"), 64);
    expect((await stub.abortGrant("s187-s5")).status).toBe("ABORTED");
    await shardBackdate(raw, "s187-s5", base - 8 * DAY_MS); // FAILED due base-1d (past)
    await shardDeleteAlarm(raw);
    expect(await shardAlarm(raw)).toBeNull();

    expect((await stub.abortGrant("s187-s5")).status).toBe("ABORTED"); // idempotent; runs seedAlarm post-tx
    expect((await stub.getReservation("s187-s5"))?.status).toBe("FAILED"); // seed does not purge
    // Pre-fix: seedAlarm arms a past instant (or miniflare collapses it to null).
    expect(await shardAlarm(raw)).toBeNull();
  });

  it("(P1) [positive control] future PENDING still seeds at updated_at+24h (Slice 175 S1 expectation)", async () => {
    const { raw, stub } = allocator("s187-shard-positive-seed");
    const before = Date.now();
    expect((await stub.reserveGrant("s187-p1", "s187-p1", grant("s187-p1"), 64)).status).toBe("RESERVED");

    const alarm = await shardAlarm(raw);
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeGreaterThanOrEqual(before + DAY_MS);
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + DAY_MS);
  });

  it("(P2) [positive control] future PENDING still reschedules alarm() at updated_at+24h", async () => {
    const { raw, stub } = allocator("s187-shard-positive-alarm");
    const base = Date.now();
    await stub.reserveGrant("s187-p2", "s187-p2", grant("s187-p2"), 64);
    await shardBackdate(raw, "s187-p2", base - HALF_DAY_MS); // due base+12h (future)
    expect(await shardAlarm(raw)).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s187-p2"))?.status).toBe("PENDING");
    expect(await shardAlarm(raw)).toBe(base - HALF_DAY_MS + DAY_MS);
  });
});

// ---- IdempotencyIndexDO harness (slice 106 idiom) --------------------------

type Routing = { deliveryVersion: number; shardId: number; groupId: number; url: string };
type IdemStub = {
  claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult>;
  complete(grantFingerprint: string, routing: Routing): Promise<void>;
  markFailed(grantFingerprint: string): Promise<void>;
  get(grantFingerprint: string): Promise<IndexRow | null>;
};

const ROUTE: Routing = { deliveryVersion: 2, shardId: 3, groupId: 7, url: "https://media.viapost.net/tok-s187/file.mp4" };

function idem(name: string): { raw: DurableObjectStub<IdempotencyIndexDO>; stub: IdemStub } {
  const e = env as unknown as GatewayEnv;
  const raw = e.IDEMPOTENCY_INDEX.getByName(name) as unknown as DurableObjectStub<IdempotencyIndexDO>;
  return { raw, stub: raw as unknown as IdemStub };
}

async function idemAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function idemBackdateUpdatedAt(raw: DurableObjectStub<IdempotencyIndexDO>, grantFingerprint: string, updatedAt: number): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec("UPDATE idempotency_index SET updated_at = ? WHERE grant_fingerprint = ?", updatedAt, grantFingerprint);
  });
}

async function idemDeleteAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
}

describe("Slice 187 — IdempotencyIndexDO future-only nextAlarmDue", () => {
  it("(I1) [past-only cell] seed path: FAILED row already >7d old + lost alarm -> seedAlarm arms nothing", async () => {
    const { raw, stub } = idem("s187-idem-past-failed-seed");
    const base = Date.now();
    const fp = "fp-s187-i1";
    expect((await stub.claim(fp, "req-s187-i1", "uuid-s187-i1", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(fp);
    await idemBackdateUpdatedAt(raw, fp, base - 8 * DAY_MS); // FAILED due base-1d (past)
    await idemDeleteAlarm(raw);
    expect(await idemAlarm(raw)).toBeNull();

    await stub.markFailed(fp); // PENDING-only update is a no-op on a FAILED row; still runs seedAlarm post-tx
    expect((await stub.get(fp))?.state).toBe("FAILED"); // seed does not purge
    // Pre-fix: seedAlarm arms a past instant (or miniflare collapses it to null).
    expect(await idemAlarm(raw)).toBeNull();
  });

  it("(I2) [RED discriminator] seed path mixed: past-due FAILED (>7d) + future COMPLETED arms the COMPLETED candidate (expires_at+7d)", async () => {
    const { raw, stub } = idem("s187-idem-mixed-seed");
    const base = Date.now();
    const completedFp = "fp-s187-i2-completed";
    const failedFp = "fp-s187-i2-failed";
    const completedExpiresAt = base + DAY_MS; // COMPLETED due base+8d (future)

    expect((await stub.claim(completedFp, "req-s187-i2-c", "uuid-s187-i2-c", completedExpiresAt)).status).toBe("CLAIMED");
    await stub.complete(completedFp, ROUTE);
    expect((await stub.claim(failedFp, "req-s187-i2-f", "uuid-s187-i2-f", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(failedFp);
    await idemBackdateUpdatedAt(raw, failedFp, base - 8 * DAY_MS); // FAILED due base-1d (past)
    await idemDeleteAlarm(raw);
    expect(await idemAlarm(raw)).toBeNull();

    await stub.markFailed(failedFp); // no-op update on FAILED row; runs seedAlarm post-tx
    // Pre-fix: min(past FAILED due, future COMPLETED due) armed via seed.
    expect(await idemAlarm(raw)).toBe(completedExpiresAt + WEEK_MS);
  });

  it("(I3) [RED discriminator] alarm path mixed: past COMPLETED due (expires_at+7d past) + younger FAILED (due future) reschedules at the FAILED due", async () => {
    const { raw, stub } = idem("s187-idem-mixed-alarm");
    const base = Date.now();
    const completedFp = "fp-s187-i3-completed";
    const failedFp = "fp-s187-i3-failed";

    // COMPLETED due base-1d (past); COMPLETED rows are never deleted by alarm().
    expect((await stub.claim(completedFp, "req-s187-i3-c", "uuid-s187-i3-c", base - 8 * DAY_MS)).status).toBe("CLAIMED");
    await stub.complete(completedFp, ROUTE);
    expect((await stub.claim(failedFp, "req-s187-i3-f", "uuid-s187-i3-f", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(failedFp);
    await idemBackdateUpdatedAt(raw, failedFp, base - 6 * DAY_MS); // FAILED due base+1d (future, not purgeable)
    // Test-only arm so the real alarm() is fireable regardless of any
    // miniflare collapse of the seed-time past COMPLETED due (Slice 183 F8 idiom).
    await runInDurableObject(raw, async (_instance, state) => { await state.storage.setAlarm(Date.now() + 60_000); });

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.get(completedFp))?.state).toBe("COMPLETED");
    expect((await stub.get(failedFp))?.state).toBe("FAILED"); // 6d old: not purged
    // Pre-fix: min(past COMPLETED due, future FAILED due) = past instant.
    expect(await idemAlarm(raw)).toBe(base - 6 * DAY_MS + WEEK_MS);
  });

  it("(I4) [positive control] future FAILED still seeds at updated_at+7d (Slice 106 a1 expectation)", async () => {
    const { raw, stub } = idem("s187-idem-positive-failed");
    const fp = "fp-s187-i4";
    expect((await stub.claim(fp, "req-s187-i4", "uuid-s187-i4", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");

    const before = Date.now();
    await stub.markFailed(fp);
    const row = await stub.get(fp);
    expect(row?.state).toBe("FAILED");

    const alarm = await idemAlarm(raw);
    expect(alarm).toBe((row as IndexRow).updatedAt + WEEK_MS);
    expect(alarm as number).toBeGreaterThan(before);
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + WEEK_MS);
  });

  it("(I5) [positive control] future COMPLETED still seeds at expires_at+7d (Slice 106 a2 expectation)", async () => {
    const { raw, stub } = idem("s187-idem-positive-completed");
    const fp = "fp-s187-i5";
    const expiresAt = Date.now() + 60_000;
    expect((await stub.claim(fp, "req-s187-i5", "uuid-s187-i5", expiresAt)).status).toBe("CLAIMED");
    expect(await idemAlarm(raw)).toBeNull(); // PENDING-only: no candidate

    await stub.complete(fp, ROUTE);
    expect((await stub.get(fp))?.state).toBe("COMPLETED");
    expect(await idemAlarm(raw)).toBe(expiresAt + WEEK_MS);
  });
});
