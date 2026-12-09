// Slice 185 — UserAccessDO seedAlarm() future-only alignment (Slice 182 follow-up).
//
// Background: Slice 182 fixed doAlarm()'s reschedule to future-only
// (`released_at IS NULL AND expires_at > ?`). seedAlarm() in the same file
// still queried the earliest unreleased lease WITHOUT the future filter
// and then bailed if that earliest due was past
// (`if (due <= Date.now()) return;`). In mixed state (expired-unreleased
// earliest + future unreleased later), seedAlarm armed nothing while
// doAlarm would arm the future due — seeding and reschedule disagreed,
// and the seedAlarm doc comment ("due mirrors doAlarm()'s own computation
// exactly") was imprecise.
//
// Fix under test: seedAlarm() computes its due from the same future-only
// query as doAlarm() — earliest unreleased lease with expires_at > now —
// so the shared due is stated exactly. No other semantics change:
// keep-earlier guard, best-effort try/catch, deletion, and the token
// bucket are untouched.
//
// Harness: existing miniflare idiom from test/slice175-alarm-seeding.spec.ts
// and test/user-access-alarm-reschedule.spec.ts — real DO via env namespace,
// alarm peek via runInDurableObject storage.getAlarm(), test-only SQL
// backdating of expires_at (no public API can create an already-expired
// lease), and deleteAlarm() to isolate seedAlarm() from any earlier arm.
// The triggering mutating op is always the real public API, which calls
// the real seedAlarm() post-transaction.
//
// RED expectation on pre-fix code: the mixed-state discriminator fails
// with getAlarm() === null (seedAlarm bails on the past-due earliest
// lease instead of arming the future due). The expired-only and
// future-only controls are characterization and pass before and after.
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
  heartbeat(id: string, now: number, c: UserAccessConfig): Promise<{ expiresAt: number } | null>;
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

describe("Slice 185 — UserAccessDO seedAlarm() future-only alignment", () => {
  it("(A1) [RED] mixed state: expired-unreleased earliest + future unreleased — acquireLease seed arms the future expiry, not nothing", async () => {
    const { raw, stub } = userAccess("user:s185-a1:access");
    const now = Date.now();
    expect((await stub.acquireLease("s185-a1-past", now, CFG)).status).toBe("ACQUIRED");

    // Test-only: make the first lease already expired but still unreleased.
    const past = Date.now() - 1_000;
    await backdateExpiry(raw, "s185-a1-past", past);
    // Isolate seedAlarm() in the triggering acquire from any earlier arm.
    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Triggering mutating op: acquiring the future lease calls seedAlarm()
    // post-transaction. Pre-fix seedAlarm sees the past-due earliest lease,
    // bails, and arms nothing; post-fix it must arm the future due — the
    // same due doAlarm()'s Slice 182 future-only reschedule computes.
    const future = await stub.acquireLease("s185-a1-future", now + 5_000, CFG);
    expect(future.status).toBe("ACQUIRED");
    expect(future.lease?.expiresAt).toBe(now + 5_000 + CFG.streamLeaseTtlMs);

    const alarm = await getAlarm(raw);
    expect(alarm).not.toBe(past);
    expect(alarm).toBe(future.lease?.expiresAt);
    expect(alarm as number).toBeGreaterThan(Date.now());
    // Both rows remain; only the future lease counts as active.
    expect(await leaseCount(raw, "s185-a1-past")).toBe(1);
    expect(await leaseCount(raw, "s185-a1-future")).toBe(1);
    expect((await stub.getState(Date.now(), CFG)).activeStreams).toBe(1);
  });

  it("(A2) [negative control] expired-unreleased only: seedAlarm arms nothing", async () => {
    const { raw, stub } = userAccess("user:s185-a2:access");
    const now = Date.now();
    expect((await stub.acquireLease("s185-a2", now, CFG)).status).toBe("ACQUIRED");

    const past = Date.now() - 1_000;
    await backdateExpiry(raw, "s185-a2", past);
    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Trigger seedAlarm via a mutating op on the expired lease: heartbeat
    // refuses to resurrect it (returns null) but still runs seedAlarm().
    expect(await stub.heartbeat("s185-a2", Date.now(), CFG)).toBeNull();

    const alarm = await getAlarm(raw);
    expect(alarm).not.toBe(past);
    expect(alarm).toBeNull();
    expect(await leaseCount(raw, "s185-a2")).toBe(1);
    expect((await stub.getState(Date.now(), CFG)).activeStreams).toBe(0);
  });

  it("(A3) [positive control] future unreleased only: seedAlarm arms exactly that future expires_at", async () => {
    const { raw, stub } = userAccess("user:s185-a3:access");
    const now = Date.now();
    const acq = await stub.acquireLease("s185-a3", now, CFG);
    expect(acq.status).toBe("ACQUIRED");
    expect(acq.lease?.expiresAt).toBe(now + CFG.streamLeaseTtlMs);

    await clearAlarm(raw);
    expect(await getAlarm(raw)).toBeNull();

    // Re-acquiring the same active lease is idempotent (EXISTS) and still
    // runs seedAlarm() post-transaction, re-arming the future due.
    const again = await stub.acquireLease("s185-a3", now, CFG);
    expect(again.status).toBe("EXISTS");
    expect(again.lease?.expiresAt).toBe(acq.lease?.expiresAt);

    expect(await getAlarm(raw)).toBe(acq.lease?.expiresAt);
    expect(await leaseCount(raw, "s185-a3")).toBe(1);
  });
});
