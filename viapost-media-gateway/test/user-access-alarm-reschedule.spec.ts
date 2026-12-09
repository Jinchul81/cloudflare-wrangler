// Slice 182 — UserAccessDO doAlarm() past-due reschedule spin fix
// (Slice 175 residual #2).
//
// Background: doAlarm() deletes released+expired leases, then armed the
// next alarm at the earliest UNRELEASED lease expires_at even if already
// past. Expired-but-unreleased leases are never deleted by doAlarm(), so
// setAlarm(past) re-fires immediately and can spin. Slice 175 seedAlarm()
// deliberately has a future-only guard for exactly this reason, but
// doAlarm()'s own reschedule did not.
//
// Fix under test: doAlarm() computes the next due from unreleased leases
// with expires_at > now (future-only, mirroring seedAlarm's guard). If
// none exists, it arms nothing. Deletion semantics are unchanged:
// released+expired rows are deleted; expired-but-unreleased rows remain
// (lazy-masked on read via activeCount).
//
// Harness: existing miniflare idiom from test/slice175-alarm-seeding.spec.ts
// and test/user-access.spec.ts — real DO via env namespace, alarm peek via
// runInDurableObject storage.getAlarm(), firing via the public
// reclaimExpired() test/debug hook (runs the same doAlarm() path as
// alarm()). Backdating expires_at uses test-only SQL writes inside
// runInDurableObject (no public API can create an already-expired lease);
// the alarm body under test is always the real one. The seeded alarm is
// cleared (deleteAlarm) before each firing so only doAlarm()'s own
// reschedule is observed.
//
// RED expectation on pre-fix code: R1 fails with getAlarm() === past
// expires_at (spinning past-due arm instead of null); R2/R4 fail with
// getAlarm() === past expires_at instead of the future lease expiry.
// R3 (positive control) passes before and after.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { UserAccessDO, UserAccessConfig } from "../src/durable-objects/user-access";

const CFG: UserAccessConfig = {
  sessionTokenBurst: 20,
  sessionRefillPerSecond: 5,
  maxConcurrentStreams: 10,
  streamLeaseTtlMs: 60_000,
  maxStreamDurationMs: 600_000,
};

interface UserAccessStub {
  acquireLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{ status: string; lease: { expiresAt: number } | null }>;
  releaseLease(id: string, now: number): Promise<boolean>;
  reclaimExpired(): Promise<void>;
  getState(now: number, c: UserAccessConfig): Promise<{ tokens: number; activeStreams: number }>;
}

function userAccess(name: string): { raw: DurableObjectStub<UserAccessDO>; stub: UserAccessStub } {
  const raw = env.USER_ACCESS.getByName(name) as unknown as DurableObjectStub<UserAccessDO>;
  return { raw, stub: raw as unknown as UserAccessStub };
}

async function getAlarm(raw: DurableObjectStub<UserAccessDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function clearAlarm(raw: DurableObjectStub<UserAccessDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => { await state.storage.deleteAlarm(); });
}

async function backdateExpiry(raw: DurableObjectStub<UserAccessDO>, leaseId: string, expiresAt: number): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec("UPDATE stream_leases SET expires_at = ? WHERE lease_id = ?", expiresAt, leaseId);
  });
}

async function leaseCount(raw: DurableObjectStub<UserAccessDO>, leaseId: string): Promise<number> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql.exec("SELECT COUNT(*) AS n FROM stream_leases WHERE lease_id = ?", leaseId).toArray() as { n: number }[];
    return Number(rows[0]?.n ?? 0);
  });
}

describe("Slice 182 — UserAccessDO doAlarm() past-due reschedule", () => {
  it("(R1) expired-but-unreleased only: doAlarm arms nothing (no spinning past-due arm) and the lease row remains", async () => {
    const { raw, stub } = userAccess("user:s182-r1:access");
    const now = Date.now();
    const acq = await stub.acquireLease("s182-r1", now, CFG);
    expect(acq.status).toBe("ACQUIRED");
    expect(acq.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    // Test-only: make the (still unreleased) lease already expired.
    const past = Date.now() - 1_000;
    await backdateExpiry(raw, "s182-r1", past);
    // Isolate doAlarm()'s reschedule from the seedAlarm() arm.
    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    await stub.reclaimExpired();

    const alarm = await getAlarm(raw);
    expect(alarm).not.toBe(past);
    expect(alarm).toBeNull();
    // The expired-but-unreleased row itself is NOT deleted (lazy-masked).
    expect(await leaseCount(raw, "s182-r1")).toBe(1);
    expect((await stub.getState(Date.now(), CFG)).activeStreams).toBe(0);
  });

  it("(R2) expired-unreleased earliest + future unreleased: doAlarm arms the future expiry, not the past one", async () => {
    const { raw, stub } = userAccess("user:s182-r2:access");
    const now = Date.now();
    expect((await stub.acquireLease("s182-r2-past", now, CFG)).status).toBe("ACQUIRED");
    const future = await stub.acquireLease("s182-r2-future", now + 5_000, CFG);
    expect(future.status).toBe("ACQUIRED");
    expect(future.lease?.expiresAt).toBe(now + 5_000 + CFG.streamLeaseTtlMs);

    const past = Date.now() - 1_000;
    await backdateExpiry(raw, "s182-r2-past", past);
    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    await stub.reclaimExpired();

    const alarm = await getAlarm(raw);
    expect(alarm).not.toBe(past);
    expect(alarm).toBe(future.lease?.expiresAt);
    expect(alarm as number).toBeGreaterThan(Date.now());
    // Both rows remain; only the future lease counts as active.
    expect(await leaseCount(raw, "s182-r2-past")).toBe(1);
    expect(await leaseCount(raw, "s182-r2-future")).toBe(1);
    expect((await stub.getState(Date.now(), CFG)).activeStreams).toBe(1);
  });

  it("(R3) [positive control] future unreleased only: doAlarm arms exactly that future expires_at", async () => {
    const { raw, stub } = userAccess("user:s182-r3:access");
    const now = Date.now();
    const acq = await stub.acquireLease("s182-r3", now, CFG);
    expect(acq.status).toBe("ACQUIRED");
    expect(acq.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    await stub.reclaimExpired();

    expect(await getAlarm(raw)).toBe(acq.lease?.expiresAt);
    expect(await leaseCount(raw, "s182-r3")).toBe(1);
  });

  it("(R4) released+expired cleanup unchanged: released+expired row deleted, expired-unreleased remains, alarm arms the future lease", async () => {
    const { raw, stub } = userAccess("user:s182-r4:access");
    const now = Date.now();
    expect((await stub.acquireLease("s182-r4-released", now, CFG)).status).toBe("ACQUIRED");
    expect((await stub.acquireLease("s182-r4-past", now, CFG)).status).toBe("ACQUIRED");
    const future = await stub.acquireLease("s182-r4-future", now + 5_000, CFG);
    expect(future.status).toBe("ACQUIRED");
    expect(future.lease?.expiresAt).toBe(now + 5_000 + CFG.streamLeaseTtlMs);
    expect(await stub.releaseLease("s182-r4-released", now + 1)).toBe(true);

    const past = Date.now() - 1_000;
    await backdateExpiry(raw, "s182-r4-released", past);
    await backdateExpiry(raw, "s182-r4-past", past);
    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    await stub.reclaimExpired();

    const alarm = await getAlarm(raw);
    expect(alarm).not.toBe(past);
    expect(alarm).toBe(future.lease?.expiresAt);
    // Released+expired purged by doAlarm (unchanged); others remain.
    expect(await leaseCount(raw, "s182-r4-released")).toBe(0);
    expect(await leaseCount(raw, "s182-r4-past")).toBe(1);
    expect(await leaseCount(raw, "s182-r4-future")).toBe(1);
    expect((await stub.getState(Date.now(), CFG)).activeStreams).toBe(1);
  });
});
