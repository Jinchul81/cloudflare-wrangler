// Slice 183 — ShardAllocatorDO FAILED-row purge reachability (Slice 175 residual #1).
//
// Slice 175 seeded the first alarm but alarm()'s reschedule (and the
// seedAlarm mirror) considered only PENDING rows. If the last PENDING row
// resolves (commit/abort) and only FAILED rows remain, no next alarm was
// armed, so FAILED rows (>7d purge) could sit unpurged until a future
// reserve re-seeded an alarm. Required invariant (architect ruling):
// after alarm() runs, if any FAILED row not yet older than 7 days exists,
// an alarm must be armed no later than that row's purge instant
// (earliest FAILED updated_at + 7d), unless an earlier PENDING-derived
// due (earliest PENDING updated_at + 24h) exists. A FAILED row already
// past the cutoff at alarm time is removed by the upfront DELETE in that
// same alarm; reschedule then considers whatever remains. seedAlarm()
// mirrors the same candidate so a FAILED-only state can arm the first
// alarm when none exists (keep-earlier behavior unchanged).
//
// Harness: slice 175 idiom (real DO via env namespace, getAlarm peek via
// runInDurableObject, firing via runDurableObjectAlarm, test-only SQL
// backdating of reservations.updated_at; no production test hooks).
// All backdated dues below are in the future relative to the captured
// `base`, so exact-equality assertions are deterministic.
//
// RED expectation on pre-fix code: F1, F2, F3, F4 and F6 fail (FAILED
// purge due ignored by alarm() reschedule and/or seedAlarm()). F5, F7
// and F8 are characterization pins and stay green before/after.
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ShardAllocatorDO, ReserveResult } from "../src/durable-objects/shard-allocator";
import type { GrantRecord } from "../src/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_DAY_MS = 12 * 60 * 60 * 1000;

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
    tenantId: "tenant-slice183",
    mediaFileId: "media-183",
    r2ObjectKey: "user/t/slice183.mp4",
    deliveryFileName: "slice183.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-183",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
}

async function getAlarm(raw: DurableObjectStub<ShardAllocatorDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function backdate(raw: DurableObjectStub<ShardAllocatorDO>, fingerprint: string, updatedAt: number): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec("UPDATE reservations SET updated_at = ? WHERE grant_fingerprint = ?", updatedAt, fingerprint);
  });
}

async function deleteAlarm(raw: DurableObjectStub<ShardAllocatorDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => {
    await state.storage.deleteAlarm();
  });
}

describe("Slice 183 — ShardAllocatorDO FAILED purge reachability", () => {
  it("(F1) [RED] FAILED-only: firing the alarm purges >7d rows and reschedules at the remaining younger FAILED row's updated_at+7d", async () => {
    const { raw, stub } = allocator("s183-failed-only-alarm");
    const base = Date.now();
    await stub.reserveGrant("s183-f1-old", "s183-f1-old", grant("s183-f1-old"), 64);
    await stub.reserveGrant("s183-f1-young", "s183-f1-young", grant("s183-f1-young"), 64);
    expect((await stub.abortGrant("s183-f1-old")).status).toBe("ABORTED");
    expect((await stub.abortGrant("s183-f1-young")).status).toBe("ABORTED");
    expect((await stub.getReservation("s183-f1-old"))?.status).toBe("FAILED");
    expect((await stub.getReservation("s183-f1-young"))?.status).toBe("FAILED");
    // No PENDING rows remain. Old row is past the 7d cutoff (purged by the
    // upfront DELETE in the same alarm); young row's purge instant is base+1d.
    await backdate(raw, "s183-f1-old", base - 8 * DAY_MS);
    await backdate(raw, "s183-f1-young", base - 6 * DAY_MS);
    expect(await getAlarm(raw)).not.toBeNull(); // seeded by the reserves

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true); // real alarm() ran
    expect(await stub.getReservation("s183-f1-old")).toBeNull(); // purged in that same alarm
    expect((await stub.getReservation("s183-f1-young"))?.status).toBe("FAILED");
    // Pre-fix: no PENDING -> no reschedule -> null. Fixed: earliest FAILED+7d.
    expect(await getAlarm(raw)).toBe(base - 6 * DAY_MS + 7 * DAY_MS);
  });

  it("(F2) [RED] FAILED-only: seedAlarm arms the FAILED purge due when no alarm exists (lost-alarm reseed via abort path)", async () => {
    const { raw, stub } = allocator("s183-failed-only-seed");
    const base = Date.now();
    await stub.reserveGrant("s183-f2", "s183-f2", grant("s183-f2"), 64);
    expect((await stub.abortGrant("s183-f2")).status).toBe("ABORTED");
    expect((await stub.getReservation("s183-f2"))?.status).toBe("FAILED");
    // Test-only alarm loss: without the FAILED candidate in seedAlarm()
    // the abort below (idempotent, still calls seedAlarm post-tx) arms nothing.
    await deleteAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();
    await backdate(raw, "s183-f2", base - 6 * DAY_MS);

    expect((await stub.abortGrant("s183-f2")).status).toBe("ABORTED");
    expect(await getAlarm(raw)).toBe(base - 6 * DAY_MS + 7 * DAY_MS);
  });

  it("(F3) [RED] FAILED-only via commit of the last PENDING: seedAlarm moves the alarm to the earlier FAILED purge due", async () => {
    const { raw, stub } = allocator("s183-failed-after-commit");
    const base = Date.now();
    await stub.reserveGrant("s183-f3-failed", "s183-f3-failed", grant("s183-f3-failed"), 64);
    await stub.reserveGrant("s183-f3-commit", "s183-f3-commit", grant("s183-f3-commit"), 64);
    expect((await stub.abortGrant("s183-f3-failed")).status).toBe("ABORTED");
    // FAILED purge due base+12h is earlier than the reserve-seeded PENDING
    // due (~base+24h). Committing the last PENDING leaves FAILED-only state.
    await backdate(raw, "s183-f3-failed", base - 6 * DAY_MS - HALF_DAY_MS);
    const failedDue = base - 6 * DAY_MS - HALF_DAY_MS + 7 * DAY_MS;

    expect((await stub.commitGrant("s183-f3-commit", "s183-f3-commit")).status).toBe("COMMITTED");
    expect((await stub.getReservation("s183-f3-failed"))?.status).toBe("FAILED");
    // Pre-fix: seedAlarm sees no PENDING and keeps the later PENDING due.
    expect(await getAlarm(raw)).toBe(failedDue);
  });

  it("(F4) [RED] mixed PENDING+FAILED, FAILED due earlier: alarm() reschedules at earliest FAILED updated_at+7d", async () => {
    const { raw, stub } = allocator("s183-mixed-failed-earlier-alarm");
    const base = Date.now();
    await stub.reserveGrant("s183-f4-pending", "s183-f4-pending", grant("s183-f4-pending"), 64);
    await stub.reserveGrant("s183-f4-failed", "s183-f4-failed", grant("s183-f4-failed"), 64);
    expect((await stub.abortGrant("s183-f4-failed")).status).toBe("ABORTED");
    // PENDING due: base+24h. FAILED due: base+12h (earlier). FAILED is only
    // 6.5d old, so the alarm must not purge it.
    await backdate(raw, "s183-f4-pending", base);
    await backdate(raw, "s183-f4-failed", base - 6 * DAY_MS - HALF_DAY_MS);
    expect(await getAlarm(raw)).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s183-f4-failed"))?.status).toBe("FAILED");
    expect((await stub.getReservation("s183-f4-pending"))?.status).toBe("PENDING");
    // Pre-fix: reschedule considers only PENDING -> base+24h.
    expect(await getAlarm(raw)).toBe(base - 6 * DAY_MS - HALF_DAY_MS + 7 * DAY_MS);
  });

  it("(F5) [CHARACTERIZATION] mixed PENDING+FAILED, PENDING due earlier: alarm() reschedules at earliest PENDING updated_at+24h", async () => {
    const { raw, stub } = allocator("s183-mixed-pending-earlier-alarm");
    const base = Date.now();
    await stub.reserveGrant("s183-f5-pending", "s183-f5-pending", grant("s183-f5-pending"), 64);
    await stub.reserveGrant("s183-f5-failed", "s183-f5-failed", grant("s183-f5-failed"), 64);
    expect((await stub.abortGrant("s183-f5-failed")).status).toBe("ABORTED");
    // PENDING due: base+12h (earlier). FAILED due: base+6d.
    await backdate(raw, "s183-f5-pending", base - HALF_DAY_MS);
    await backdate(raw, "s183-f5-failed", base - DAY_MS);
    expect(await getAlarm(raw)).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s183-f5-failed"))?.status).toBe("FAILED");
    expect((await stub.getReservation("s183-f5-pending"))?.status).toBe("PENDING");
    expect(await getAlarm(raw)).toBe(base - HALF_DAY_MS + DAY_MS);
  });

  it("(F6) [RED] mixed PENDING+FAILED, FAILED due earlier: seedAlarm arms the earlier FAILED purge due when no alarm exists", async () => {
    const { raw, stub } = allocator("s183-mixed-failed-earlier-seed");
    const base = Date.now();
    await stub.reserveGrant("s183-f6-pending", "s183-f6-pending", grant("s183-f6-pending"), 64);
    await stub.reserveGrant("s183-f6-failed", "s183-f6-failed", grant("s183-f6-failed"), 64);
    expect((await stub.abortGrant("s183-f6-failed")).status).toBe("ABORTED");
    // PENDING due: base+24h. FAILED due: base+12h (earlier).
    await backdate(raw, "s183-f6-pending", base);
    await backdate(raw, "s183-f6-failed", base - 6 * DAY_MS - HALF_DAY_MS);
    await deleteAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Idempotent re-abort mutates nothing but runs seedAlarm post-tx.
    expect((await stub.abortGrant("s183-f6-failed")).status).toBe("ABORTED");
    // Pre-fix: seedAlarm considers only PENDING -> base+24h.
    expect(await getAlarm(raw)).toBe(base - 6 * DAY_MS - HALF_DAY_MS + 7 * DAY_MS);
  });

  it("(F7) [CHARACTERIZATION] PENDING-only: seed and alarm reschedule unchanged at earliest PENDING updated_at+24h", async () => {
    const { raw, stub } = allocator("s183-pending-only");
    const base = Date.now();
    await stub.reserveGrant("s183-f7-early", "s183-f7-early", grant("s183-f7-early"), 64);
    await stub.reserveGrant("s183-f7-late", "s183-f7-late", grant("s183-f7-late"), 64);
    await backdate(raw, "s183-f7-early", base - HALF_DAY_MS);
    await backdate(raw, "s183-f7-late", base - 60_000);
    await deleteAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Commit of the late row triggers seedAlarm from the remaining PENDING.
    expect((await stub.commitGrant("s183-f7-late", "s183-f7-late")).status).toBe("COMMITTED");
    expect(await getAlarm(raw)).toBe(base - HALF_DAY_MS + DAY_MS);

    // alarm() reschedule with only that PENDING candidate is identical.
    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s183-f7-early"))?.status).toBe("PENDING");
    expect(await getAlarm(raw)).toBe(base - HALF_DAY_MS + DAY_MS);
  });

  it("(F8) [CHARACTERIZATION] no PENDING and no FAILED (COMMITTED-only): seed arms nothing and a fired alarm reschedules nothing", async () => {
    const { raw, stub } = allocator("s183-committed-only");
    await stub.reserveGrant("s183-f8", "s183-f8", grant("s183-f8"), 64);
    expect((await stub.commitGrant("s183-f8", "s183-f8")).status).toBe("COMMITTED");
    await deleteAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Idempotent re-commit runs seedAlarm post-tx; COMMITTED offers no due.
    expect((await stub.commitGrant("s183-f8", "s183-f8")).status).toBe("COMMITTED");
    expect(await getAlarm(raw)).toBeNull();

    // A fired alarm (armed again only via a test-only setAlarm) with no
    // PENDING/FAILED candidate left behind leaves no alarm armed.
    await runInDurableObject(raw, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect((await stub.getReservation("s183-f8"))?.status).toBe("COMMITTED");
    expect(await getAlarm(raw)).toBeNull();
  });

  it("(F9) [CHARACTERIZATION] FAILED-only past cutoff: the same alarm purges the row and arms nothing further", async () => {
    const { raw, stub } = allocator("s183-failed-past-cutoff");
    const base = Date.now();
    await stub.reserveGrant("s183-f9", "s183-f9", grant("s183-f9"), 64);
    expect((await stub.abortGrant("s183-f9")).status).toBe("ABORTED");
    await backdate(raw, "s183-f9", base - 8 * DAY_MS);
    expect(await getAlarm(raw)).not.toBeNull();

    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true);
    expect(await stub.getReservation("s183-f9")).toBeNull();
    expect(await getAlarm(raw)).toBeNull();
  });
});
