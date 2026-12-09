// Slice 190 — ShardAllocatorDO reservations (status, updated_at) index +
// MINOR-183-2 edge pins (combined-review NIT-183-1 / MINOR-183-2).
//
// Slice 187 (confirmed) made nextAlarmDue() issue, per seed/alarm, an
// earliest-future PENDING query and an earliest-future FAILED query, both
// ordered by updated_at. COMMITTED rows are never purged, so without an
// index on (status, updated_at) those scans degrade as the table grows.
// This slice adds idx_reservations_status_updated in the constructor schema
// block (CREATE INDEX IF NOT EXISTS, GrantGroupDO precedent — existing DO
// storage builds it on creation; no migration/backfill) and pins the two
// MINOR-183-2 edges Slice 187 left unpinned. Slice 187 SQL-filter semantics
// are confirmed and not revisited here: earliest future candidate per
// status, keep-earlier seed guard and the alarm() upfront DELETE unchanged.
//
// Harness: slice 175/183/187 idiom — real DO via env namespace, getAlarm
// peek via runInDurableObject, firing via runDurableObjectAlarm, test-only
// SQL backdating of reservations.updated_at; no production test hooks.
//
// Honesty caveats (why these pins are shaped the way they are):
// - (190a) is a post-187 characterization + purge pin. The intermediate
//   getAlarm()===null assertion alone is NOT discriminating in this harness:
//   pre-187 seedAlarm() would arm the past FAILED due, but miniflare
//   collapses a past setAlarm() to null (Slice 187 S5/I1 caveat, Slice 182
//   R1), so (190a) would also pass the pre-187 code where miniflare collapses.
//   The production-reachable discriminator is the second half: the row
//   survives the seed (seeding never purges) and is removed by the upfront
//   DELETE when an alarm later fires. Its value is pinning the confirmed
//   future-only seed semantics against regression.
// - (190b) pins ordering among multiple live FAILED candidates (Slice 183
//   F1's remaining set after purge was a singleton). Mutation-verified in
//   the slice report: flipping the FAILED ORDER BY to DESC makes the seed
//   assertion RED (younger due instead of earlier due).
// - (190c) is the index discriminator: written test-first against the
//   pre-index tree, where the named index is absent from sqlite_master.
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ShardAllocatorDO, ReserveResult } from "../src/durable-objects/shard-allocator";
import type { GrantRecord } from "../src/types";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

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
    tenantId: "tenant-slice190",
    mediaFileId: "media-190",
    r2ObjectKey: "user/t/slice190.mp4",
    deliveryFileName: "slice190.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-190",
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

describe("Slice 190 — ShardAllocatorDO (status, updated_at) index + MINOR-183-2 edges", () => {
  it("(190a) seed-time past-arm cell: FAILED row already >7d old + lost alarm -> abort re-seed arms nothing, row survives, later firing purges it via the upfront DELETE", async () => {
    const { raw, stub } = allocator("s190-seed-past-failed");
    const base = Date.now();
    await stub.reserveGrant("s190-a", "s190-a", grant("s190-a"), 64);
    expect((await stub.abortGrant("s190-a")).status).toBe("ABORTED");
    expect((await stub.getReservation("s190-a"))?.status).toBe("FAILED");
    // Already past the 7d purge cutoff (due base-1d, in the past) at seed time.
    await backdate(raw, "s190-a", base - 8 * DAY_MS);
    await deleteAlarm(raw); // lost alarm
    expect(await getAlarm(raw)).toBeNull();

    // Production mutator path (Slice 187 S4 / Slice 183 F2 idiom): the
    // idempotent re-abort mutates nothing but runs seedAlarm() post-tx.
    expect((await stub.abortGrant("s190-a")).status).toBe("ABORTED");
    // Future-only seed arms NOTHING for a past FAILED due. Caveat (header):
    // in miniflare this null is also what a collapsed past setAlarm() reads
    // as, so this assertion alone does not discriminate pre/post-187 here.
    expect(await getAlarm(raw)).toBeNull();
    // Seeding never purges: the >7d row survives until an alarm firing.
    expect((await stub.getReservation("s190-a"))?.status).toBe("FAILED");

    // Later alarm firing purges it via the upfront DELETE in alarm(). The
    // alarm is armed test-only (Slice 183 F8 idiom) precisely because the
    // confirmed seed semantics armed nothing above; in production any later
    // firing (next FAILED row / mutating op re-seed) reaches the same DELETE.
    await runInDurableObject(raw, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true); // real alarm() ran
    expect(await stub.getReservation("s190-a")).toBeNull(); // purged by the upfront DELETE
    expect(await getAlarm(raw)).toBeNull(); // no PENDING/FAILED candidate remains
  });

  it("(190b) earliest-of-multiple-young-FAILED: seed due equals the earlier row's updated_at+7d exactly; firing at that due purges only past-cutoff rows and reschedules at the younger row's due", async () => {
    const { raw, stub } = allocator("s190-earliest-failed");
    const base = Date.now();
    await stub.reserveGrant("s190-b-earlier", "s190-b-earlier", grant("s190-b-earlier"), 64);
    await stub.reserveGrant("s190-b-younger", "s190-b-younger", grant("s190-b-younger"), 64);
    expect((await stub.abortGrant("s190-b-earlier")).status).toBe("ABORTED");
    expect((await stub.abortGrant("s190-b-younger")).status).toBe("ABORTED");
    expect((await stub.getReservation("s190-b-earlier"))?.status).toBe("FAILED");
    expect((await stub.getReservation("s190-b-younger"))?.status).toBe("FAILED");
    // No PENDING rows. Both FAILED rows are future-due: earlier due base+1d,
    // younger due base+4d.
    await backdate(raw, "s190-b-earlier", base - 6 * DAY_MS);
    await backdate(raw, "s190-b-younger", base - 3 * DAY_MS);
    await deleteAlarm(raw); // lost alarm: the due below must come from seedAlarm()
    expect(await getAlarm(raw)).toBeNull();

    // Idempotent re-abort runs seedAlarm() post-tx. Ordering pin: the armed
    // due is the EARLIER row's purge instant exactly. (Mutation check: with
    // the FAILED query ORDER BY updated_at DESC this reads the younger row
    // first and arms base+4d instead — RED, see slice report.)
    expect((await stub.abortGrant("s190-b-earlier")).status).toBe("ABORTED");
    expect(await getAlarm(raw)).toBe(base - 6 * DAY_MS + WEEK_MS);

    // Firing at/after the earlier due: miniflare fires immediately and cannot
    // wait a day, so age the earlier row past the 7d cutoff (Slice 183 F1
    // idiom) to simulate arrival at its due; the younger row stays
    // future-due and unpurgeable.
    await backdate(raw, "s190-b-earlier", base - 8 * DAY_MS);
    expect(await runDurableObjectAlarm(raw as unknown as DurableObjectStub)).toBe(true); // real alarm() ran
    expect(await stub.getReservation("s190-b-earlier")).toBeNull(); // past cutoff: purged
    expect((await stub.getReservation("s190-b-younger"))?.status).toBe("FAILED"); // not past cutoff: kept
    // Reschedule at the younger (now earliest remaining) row's due exactly.
    expect(await getAlarm(raw)).toBe(base - 3 * DAY_MS + WEEK_MS);
  });

  it("(190c) index presence: sqlite_master carries idx_reservations_status_updated ON reservations (status, updated_at)", async () => {
    const { raw, stub } = allocator("s190-index-presence");
    // Any RPC constructs the DO (constructor schema block runs the CREATE
    // INDEX); reserve one row so the instance demonstrably exists.
    expect((await stub.reserveGrant("s190-c", "s190-c", grant("s190-c"), 64)).status).toBe("RESERVED");

    const rows = await runInDurableObject(raw, (_instance, state) => {
      return state.storage.sql
        .exec("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'reservations'")
        .toArray() as unknown as { name: string; sql: string | null }[];
    });
    // Pre-index tree (TDD RED): the named index is absent — only the TEXT
    // PRIMARY KEY autoindex (sql NULL) appears for this table.
    const index = rows.find((r) => r.name === "idx_reservations_status_updated");
    expect(index).toBeDefined();
    const sql = (index?.sql ?? "").toLowerCase().replace(/\s+/g, " ");
    expect(sql).toContain("reservations");
    expect(sql).toContain("(status, updated_at)");
    expect(sql.indexOf("status")).toBeLessThan(sql.indexOf("updated_at"));
  });
});
