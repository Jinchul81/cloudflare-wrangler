// Slice 132 — GrantGroupDO alarm() expiry characterization (audit-first).
//
// Audit summary (grant-group.ts re-read this slice; alarm() at :841,
// setAlarm only at :883 inside alarm() itself and :916 in the caller-less
// drainSettlementIntents — grep over src/ + test/):
// - NO mutation path seeds the first alarm: createGrant (grant expiry),
//   reserveGrantBytes (reservation expires_at = created+60s),
//   markStreamStarted (UNCERTAIN sweep due stream_started_at+600s+60s),
//   settleGrantBytesAndRecordIntent / recordSettlementIntent /
//   sweepStaleStreamStarted (pending settlement_intents), revoke/setStatus,
//   release/reclaim/markTenantSettled all run transactionSync only.
//   drainSettlementIntents (the one seeding caller path, :916) has zero
//   callers in src/ and test/ (worker drain is byte-quota-service
//   drainPendingIntents, which never calls it). Until this slice's fix an
//   alarm could therefore never be scheduled from any production path;
//   alarm() is unreachable chicken-and-egg (slice 106 defect class).
// - alarm() body: (1) ACTIVE grants past expiresAt -> EXPIRED via
//   mutate("grant_expired") (journaled — unlike resolveGrant's lazy flip);
//   (2) reclaimOrphanedReservations(now) — PENDING no-stream rows past
//   expires_at -> released=1, reserved freed, never billed;
//   (3) sweepStaleStreamStarted(now, 10m, 60s, alarmDay, null) — stream-
//   started rows past due -> settled UNCERTAIN at full expectedBytes +
//   pending intent when tenant_id present; (4) pending intents are NOT
//   delivered inside the DO (no TenantQuotaDO binding) — alarm only
//   re-arms while the durable queue is non-empty; (5) next alarm =
//   min(next ACTIVE grant expiry, now+60s if pending, now+24h ALWAYS).
//   The unconditional +24h candidate means alarm() NEVER deletes/idles
//   after firing — it perpetually re-arms daily (pinned as such in (c)).
//   Reservation expires_at and stream-sweep dues were NOT candidates
//   pre-fix (orphan/stream work waited for grant expiry / pending / daily).
// - Clock: alarm() uses Date.now() at fire time; reclaim/sweep predicates
//   compare against STORED expires_at / stream_started_at. Tests seed
//   times via stored timestamps (SQL/map backdating inside
//   runInDurableObject, slice-106 idiom) and fire with the real
//   runDurableObjectAlarm — no wall-clock sleeps.
//
// Expected RED on pre-fix code: every seeding assertion observes
// getAlarm() === null after the state-changing op (runDurableObjectAlarm
// would also return false). Characterization-only cells that must not
// change: (c) daily re-arm (never deleted), (e7) resolveGrant lazy flip
// stays unjournaled (slice 84/96e — alarm persistence across eviction is
// storage-level, constructor recover() does not seed).
//
// Harness: real DO via env.GRANT_GROUP.getByName (slice-96 idiom), alarm
// peek via runInDurableObject storage.getAlarm() (slice-106 idiom),
// firing via runDurableObjectAlarm, eviction via evictDurableObject
// (slice-96). Exact alarm values are asserted wherever the due derives
// from a stored timestamp (grant expiresAt, reservation expires_at,
// stream_started_at+660s); now-relative dues (pending+60s, daily+24h)
// assert a [before, after] bracket around the firing/seeding RPC.
import { describe, it, expect } from "vitest";
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * 3600_000;
const RESERVATION_TTL_MS = 60_000; // grant-group.ts RESERVATION_TTL_MS
const SWEEP_MS = 10 * 60_000 + 60_000; // alarm(): 10m maxStream + 60s margin
const PENDING_RETRY_MS = 60_000;
const PAST_ISO = "2000-01-01T00:00:00.000Z";
const PAST_MS = Date.parse(PAST_ISO);
const TENANT = "tenant-s132";

interface GroupApi {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  revokeGrant(f: string): Promise<boolean>;
  setGrantStatus(f: string, status: string): Promise<boolean>;
  reserveGrantBytes(i: {
    reservationId: string;
    grantFingerprint: string;
    expectedBytes: string;
    byteLimit: string | null;
    accessMode: string;
    tenantId?: string;
  }): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  settleGrantBytesAndRecordIntent(
    i: { reservationId: string; bytesForwarded: string; completion: string },
    intent: { tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId?: string | null } | null,
  ): Promise<{ decision: string }>;
  releaseGrantReservation(id: string): Promise<{ decision: string }>;
  recordSettlementIntent(args: {
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: string;
    providerId?: string | null;
  }): Promise<{ decision: string }>;
  markStreamStarted(id: string): Promise<{ decision: string }>;
  reclaimOrphanedReservations(nowMs: number): Promise<{ released: string[] }>;
  sweepStaleStreamStarted(nowMs: number, maxMs: number, marginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }>;
  markTenantSettled(id: string): Promise<{ decision: string }>;
  pendingSettlementIntents(): Promise<
    { reservationId: string; tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId: string | null }[]
  >;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
}

let groupCounter = 913200;
function nextGroupId(): number {
  groupCounter += 1;
  return groupCounter;
}

function grant(fp: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    requestFingerprint: `req-${fp}`,
    grantFingerprint: fp,
    uuid: "550e8400-e29b-41d4-a716-446655449609",
    expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
    tenantId: TENANT,
    mediaFileId: "m1",
    r2ObjectKey: "user/t/s132.mp4",
    deliveryFileName: "s132.mp4",
    fileSizeBytes: "1048576",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d132",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

async function fresh(name: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi }> {
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = raw as unknown as GroupApi;
  await stub.initGroup(nextGroupId(), 2, 0, 64);
  return { raw, stub };
}

async function peekAlarm(raw: DurableObjectStub<GrantGroupDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function fireAlarm(raw: DurableObjectStub<GrantGroupDO>): Promise<boolean> {
  return runDurableObjectAlarm(raw as unknown as DurableObjectStub);
}

/** Test-only lost-seed simulation: delete the scheduled alarm, then prove
 * the next mutating op re-seeds it (slice-106 self-heal property). */
async function deleteAlarm(raw: DurableObjectStub<GrantGroupDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => await state.storage.deleteAlarm());
}

/** Stored (pre-resolveGrant) status peek — slice-96e idiom. */
async function peekGrantStatus(raw: DurableObjectStub<GrantGroupDO>, fp: string): Promise<string | null> {
  return runInDurableObject(raw, (instance) => {
    const grants = (instance as unknown as { grants: Map<string, GrantRecord> }).grants;
    return grants.get(fp)?.status ?? null;
  });
}

interface ReservationSqlRow {
  expires_at: number | null;
  stream_started_at: number | null;
  settled_bytes: string | null;
  released: number;
  completion: string | null;
}

async function reservationRow(raw: DurableObjectStub<GrantGroupDO>, reservationId: string): Promise<ReservationSqlRow> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql
      .exec(
        "SELECT expires_at, stream_started_at, settled_bytes, released, completion FROM grant_byte_reservations WHERE reservation_id = ?",
        reservationId,
      )
      .toArray() as unknown as ReservationSqlRow[];
    return rows[0];
  });
}

/** Test-only backdating (no public API) — slice-106 idiom. */
async function sqlUpdate(raw: DurableObjectStub<GrantGroupDO>, sql: string, ...binds: unknown[]): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec(sql, ...(binds as never[]));
  });
}

/** Test-only: move a grant's in-memory expiresAt into the past (alarm reads the map). */
async function backdateGrantExpiry(raw: DurableObjectStub<GrantGroupDO>, fp: string, iso: string): Promise<void> {
  await runInDurableObject(raw, (instance) => {
    const grants = (instance as unknown as { grants: Map<string, GrantRecord> }).grants;
    const g = grants.get(fp);
    if (g) g.expiresAt = iso;
  });
}

async function evictAndReacquire(name: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi }> {
  const rawBefore = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  await evictDurableObject(rawBefore);
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  return { raw, stub: raw as unknown as GroupApi };
}

/** Assert alarm equals a now+offset due bracketed by the seeding/firing RPC window. */
function expectAlarmBracket(alarm: number | null, before: number, after: number, offsetMs: number): void {
  expect(alarm).not.toBeNull();
  expect(alarm as number).toBeGreaterThanOrEqual(before + offsetMs);
  expect(alarm as number).toBeLessThanOrEqual(after + offsetMs);
}

describe("Slice 132 (a) — alarm firing transitions expiry-bearing state", () => {
  it("(a1) grant past expiresAt: createGrant seeds at exact expiry; real alarm fires -> durable EXPIRED flip (journaled), reschedules to daily backstop", async () => {
    const { raw, stub } = await fresh("slice132-a1-grant-expiry");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-a1";
    expect((await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }))).status).toBe("CREATED");
    expect(await peekAlarm(raw)).toBe(expMs); // seeded exactly at grant expiry (earliest candidate)

    await backdateGrantExpiry(raw, fp, PAST_ISO);
    expect(await peekGrantStatus(raw, fp)).toBe("ACTIVE"); // stored pre-fire

    const before = Date.now();
    expect(await fireAlarm(raw)).toBe(true);
    const after = Date.now();

    expect(await peekGrantStatus(raw, fp)).toBe("EXPIRED"); // alarm flip in the live map
    expect((await stub.resolveGrant(fp))?.status).toBe("EXPIRED");
    // No ACTIVE grants / reservations / pending intents remain: the
    // unconditional daily candidate governs (CHARACTERIZATION: not deleted).
    expectAlarmBracket(await peekAlarm(raw), before, after, DAY_MS);

    // The alarm flip is journaled via mutate("grant_expired") — unlike
    // resolveGrant's lazy flip (slice 96e) it survives reconstruction.
    const name = "slice132-a1-grant-expiry";
    await evictDurableObject(raw);
    const raw2 = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
    expect(await peekGrantStatus(raw2, fp)).toBe("EXPIRED");
  });

  it("(a2) reservation past TTL: reserveGrantBytes seeds at exact expires_at; real alarm fires -> released=1, reserved freed, never billed; reschedules to grant expiry", async () => {
    const { raw, stub } = await fresh("slice132-a2-orphan");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-a2";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));

    const res = await stub.reserveGrantBytes({
      reservationId: "s132-a2-res",
      grantFingerprint: fp,
      expectedBytes: "4000",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    expect(res.decision).toBe("ALLOW");
    const row = await reservationRow(raw, "s132-a2-res");
    expect(row.expires_at).not.toBeNull();
    // Seeded at the reservation's stored expires_at (created+60s), having
    // moved the alarm earlier than the grant-expiry candidate.
    expect(await peekAlarm(raw)).toBe(row.expires_at);
    expect((await stub.grantByteTotals(fp)).reservedBytes).toBe("4000");

    await sqlUpdate(raw, "UPDATE grant_byte_reservations SET expires_at = ? WHERE reservation_id = ?", Date.now() - 1000, "s132-a2-res");
    expect(await fireAlarm(raw)).toBe(true);

    const totals = await stub.grantByteTotals(fp);
    expect(totals.reservedBytes).toBe("0"); // freed exactly the reserved amount
    expect(totals.usedBytes).toBe("0"); // orphan reclaim never bills
    const after = await reservationRow(raw, "s132-a2-res");
    expect(after.released).toBe(1); // row retained, released=1
    expect(after.settled_bytes).toBeNull();
    // Settling a released row is a no-op (row retained, not deleted/re-billed).
    expect(
      (await stub.settleGrantBytes({ reservationId: "s132-a2-res", bytesForwarded: "4000", completion: "COMPLETED" })).decision,
    ).toBe("RELEASED");
    expect(await peekAlarm(raw)).toBe(expMs); // rescheduled to next candidate: grant expiry (exact)
  });

  it("(a3) stream-started past sweep due: markStreamStarted's seed is guard-masked by the earlier reservation alarm in the normal sequence; isolated (lost-seed) mark seeds at stream_started_at+660s; real alarm fires -> UNCERTAIN settle at full expected + pending intent; reschedules to pending retry +60s", async () => {
    const { raw, stub } = await fresh("slice132-a3-stream-sweep");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-a3";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-a3-res",
      grantFingerprint: fp,
      expectedBytes: "700",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    const reserved = await reservationRow(raw, "s132-a3-res");
    expect((await stub.markStreamStarted("s132-a3-res")).decision).toBe("MARKED");
    // Normal sequence: the reserve-seeded alarm (expires_at ~= mark+60s) is
    // earlier than the sweep due (mark+660s), so the never-postpone guard
    // retains it — mark's own seed computes the same min() and keeps it.
    expect(await peekAlarm(raw)).toBe(reserved.expires_at);

    // Isolate markStreamStarted's seeding: simulate a lost seed, then a
    // re-mark (MARKED again, restamps stream_started_at) must seed at the
    // sweep due (stream_started_at + 10m + 60s, alarm()'s own parameters).
    await deleteAlarm(raw);
    expect(await peekAlarm(raw)).toBeNull();
    expect((await stub.markStreamStarted("s132-a3-res")).decision).toBe("MARKED");
    const row = await reservationRow(raw, "s132-a3-res");
    expect(row.stream_started_at).not.toBeNull();
    expect(await peekAlarm(raw)).toBe((row.stream_started_at as number) + SWEEP_MS);

    // Early fire (before the sweep due): nothing settles/reclaims, and the
    // reschedule lands back on the exact sweep due.
    expect(await fireAlarm(raw)).toBe(true);
    expect((await stub.grantByteTotals(fp)).usedBytes).toBe("0");
    expect((await stub.grantByteTotals(fp)).reservedBytes).toBe("700");
    expect(await stub.pendingSettlementIntents()).toHaveLength(0);
    expect(await peekAlarm(raw)).toBe((row.stream_started_at as number) + SWEEP_MS);

    await sqlUpdate(
      raw,
      "UPDATE grant_byte_reservations SET stream_started_at = ? WHERE reservation_id = ?",
      Date.now() - SWEEP_MS - 60_000,
      "s132-a3-res",
    );
    const before = Date.now();
    expect(await fireAlarm(raw)).toBe(true);
    const after = Date.now();

    const totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("700"); // UNCERTAIN bills full expectedBytes on the Grant leg
    expect(totals.reservedBytes).toBe("0");
    const settled = await reservationRow(raw, "s132-a3-res");
    expect(settled.settled_bytes).toBe("700");
    expect(settled.completion).toBe("UNCERTAIN");
    expect(settled.released).toBe(0);
    const pending = await stub.pendingSettlementIntents();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ reservationId: "s132-a3-res", tenantId: TENANT, bytesForwarded: "700", completion: "UNCERTAIN" });
    // Pending intent remains (alarm never delivers cross-DO); next due is
    // the pending-retry candidate now+60s (earlier than grant expiry/daily).
    expectAlarmBracket(await peekAlarm(raw), before, after, PENDING_RETRY_MS);
  });
});

describe("Slice 132 (b) — reschedule to next expiry", () => {
  it("(b) two grants: alarm seeded at earliest expiry, never postponed by the later grant; after firing the earliest, reschedules at the exact next expiry", async () => {
    const { raw, stub } = await fresh("slice132-b-reschedule");
    const t1 = Date.now() + HOUR_MS;
    const t2 = Date.now() + 2 * HOUR_MS;
    await stub.createGrant(grant("s132-b-g1", { expiresAt: new Date(t1).toISOString() }));
    expect(await peekAlarm(raw)).toBe(t1);
    await stub.createGrant(grant("s132-b-g2", { expiresAt: new Date(t2).toISOString() }));
    expect(await peekAlarm(raw)).toBe(t1); // later due does not move an earlier alarm

    await backdateGrantExpiry(raw, "s132-b-g1", PAST_ISO);
    expect(await fireAlarm(raw)).toBe(true);

    expect(await peekGrantStatus(raw, "s132-b-g1")).toBe("EXPIRED");
    expect(await peekGrantStatus(raw, "s132-b-g2")).toBe("ACTIVE");
    expect(await peekAlarm(raw)).toBe(t2); // exact next-expiry reschedule
  });
});

describe("Slice 132 (c) — idle/deleted characterization", () => {
  it("(c) CHARACTERIZATION: fresh DO (initGroup only) alarm is null; after revoke the seeded alarm is retained (removal never deletes/postpones); firing with no remaining expiry state re-arms to the daily backstop — alarm() never deletes (unconditional +24h candidate)", async () => {
    const { raw, stub } = await fresh("slice132-c-empty");
    expect(await peekAlarm(raw)).toBeNull(); // initGroup/recover seed nothing

    const expMs = Date.now() + HOUR_MS;
    await stub.createGrant(grant("s132-c-g", { expiresAt: new Date(expMs).toISOString() }));
    expect(await peekAlarm(raw)).toBe(expMs);

    expect(await stub.revokeGrant("s132-c-g")).toBe(true);
    expect(await peekAlarm(raw)).toBe(expMs); // removal path: earlier alarm kept, never deleted here
    expect(await peekGrantStatus(raw, "s132-c-g")).toBe("REVOKED");

    const before = Date.now();
    expect(await fireAlarm(raw)).toBe(true);
    const after = Date.now();

    // ACTUAL (not deleted/idle): candidates.push(now+24h) is unconditional
    // in alarm(), so an empty DO re-arms daily forever once seeded.
    const alarm = await peekAlarm(raw);
    expect(alarm).not.toBeNull();
    expectAlarmBracket(alarm, before, after, DAY_MS);
    expect(await peekGrantStatus(raw, "s132-c-g")).toBe("REVOKED"); // fire flipped nothing
  });
});

describe("Slice 132 (d) — settle before expiry is no-op-safe at fire", () => {
  it("(d) settled reservation: alarm retained at reservation expires_at through settle; firing past expiry leaves settled state and totals untouched, reschedules to grant expiry", async () => {
    const { raw, stub } = await fresh("slice132-d-settle-first");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-d";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-d-res",
      grantFingerprint: fp,
      expectedBytes: "1000",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    const row = await reservationRow(raw, "s132-d-res");
    expect(
      (await stub.settleGrantBytes({ reservationId: "s132-d-res", bytesForwarded: "900", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");
    let totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("900");
    expect(totals.reservedBytes).toBe("0");
    expect(await peekAlarm(raw)).toBe(row.expires_at); // settle did not delete/move the earlier alarm

    await sqlUpdate(raw, "UPDATE grant_byte_reservations SET expires_at = ? WHERE reservation_id = ?", Date.now() - 1000, "s132-d-res");
    expect(await fireAlarm(raw)).toBe(true);

    totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("900"); // untouched by the fire (no double-count)
    expect(totals.reservedBytes).toBe("0");
    const after = await reservationRow(raw, "s132-d-res");
    expect(after.settled_bytes).toBe("900");
    expect(after.completion).toBe("COMPLETED");
    expect(after.released).toBe(0);
    expect(await peekAlarm(raw)).toBe(expMs); // next candidate: grant expiry
  });
});

describe("Slice 132 (e) — per-mutation-path seeding pins", () => {
  it("(e1) recordSettlementIntent standalone seeds pending-retry (+60s bracket); alarm fire leaves the intent pending (no cross-DO delivery) and re-arms +60s", async () => {
    const { raw, stub } = await fresh("slice132-e1-record-intent");
    expect(await peekAlarm(raw)).toBeNull();

    const before = Date.now();
    const rec = await stub.recordSettlementIntent({
      reservationId: "s132-e1-intent",
      tenantId: TENANT,
      utcDay: "2026-12-08",
      bytesForwarded: "1234",
      completion: "COMPLETED",
    });
    const after = Date.now();
    expect(rec.decision).toBe("RECORDED");
    expectAlarmBracket(await peekAlarm(raw), before, after, PENDING_RETRY_MS);

    const fireBefore = Date.now();
    expect(await fireAlarm(raw)).toBe(true);
    const fireAfter = Date.now();
    const pending = await stub.pendingSettlementIntents();
    expect(pending).toHaveLength(1); // alarm re-arms only; worker cron delivers
    expect(pending[0]).toMatchObject({ reservationId: "s132-e1-intent", tenantId: TENANT, bytesForwarded: "1234", completion: "COMPLETED" });
    expectAlarmBracket(await peekAlarm(raw), fireBefore, fireAfter, PENDING_RETRY_MS);

    // markTenantSettled removes the candidate; the earlier alarm is kept
    // (guard) and its harmless fire re-arms to the daily backstop.
    expect((await stub.markTenantSettled("s132-e1-intent")).decision).toBe("MARKED");
    expect(await stub.pendingSettlementIntents()).toHaveLength(0);
  });

  it("(e2) settleGrantBytesAndRecordIntent: alarm retained at reservation expires_at (earlier-or-equal guard); fire leaves intent pending and reschedules to pending-retry +60s", async () => {
    const { raw, stub } = await fresh("slice132-e2-settle-intent");
    const expMs = Date.now() + 2 * HOUR_MS;
    const fp = "s132-e2";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-e2-res",
      grantFingerprint: fp,
      expectedBytes: "4000",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    const row = await reservationRow(raw, "s132-e2-res");

    const settled = await stub.settleGrantBytesAndRecordIntent(
      { reservationId: "s132-e2-res", bytesForwarded: "3900", completion: "COMPLETED" },
      { tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded: "3900", completion: "COMPLETED" },
    );
    expect(settled.decision).toBe("SETTLED");
    expect(await stub.pendingSettlementIntents()).toHaveLength(1);
    // Pending due (settleNow+60s) is >= reservation expires_at (reserveNow+60s):
    // the guard keeps the earlier alarm — never postponed by the settle seed.
    expect(await peekAlarm(raw)).toBe(row.expires_at);

    const before = Date.now();
    expect(await fireAlarm(raw)).toBe(true);
    const after = Date.now();
    expect(await stub.pendingSettlementIntents()).toHaveLength(1); // still pending: alarm does not deliver
    const totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("3900");
    expect(totals.reservedBytes).toBe("0");
    expectAlarmBracket(await peekAlarm(raw), before, after, PENDING_RETRY_MS); // pending candidate now earliest
  });

  it("(e3) releaseGrantReservation: seeded alarm retained through release; fire is no-op-safe and reschedules to grant expiry", async () => {
    const { raw, stub } = await fresh("slice132-e3-release");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-e3";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-e3-res",
      grantFingerprint: fp,
      expectedBytes: "800",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    const row = await reservationRow(raw, "s132-e3-res");
    expect((await stub.releaseGrantReservation("s132-e3-res")).decision).toBe("RELEASED");
    expect((await stub.grantByteTotals(fp)).reservedBytes).toBe("0");
    expect(await peekAlarm(raw)).toBe(row.expires_at); // retained, not deleted by the release path

    await sqlUpdate(raw, "UPDATE grant_byte_reservations SET expires_at = ? WHERE reservation_id = ?", Date.now() - 1000, "s132-e3-res");
    expect(await fireAlarm(raw)).toBe(true);
    const totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("0");
    expect(totals.reservedBytes).toBe("0"); // no double-free at fire
    const after = await reservationRow(raw, "s132-e3-res");
    expect(after.released).toBe(1);
    expect(after.settled_bytes).toBeNull();
    expect(await peekAlarm(raw)).toBe(expMs);
  });

  it("(e4) reclaimOrphanedReservations (direct RPC): releases past-TTL row; seeded alarm retained; subsequent fire is no-op-safe and reschedules to grant expiry", async () => {
    const { raw, stub } = await fresh("slice132-e4-reclaim-direct");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-e4";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-e4-res",
      grantFingerprint: fp,
      expectedBytes: "500",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    const row = await reservationRow(raw, "s132-e4-res");
    await sqlUpdate(raw, "UPDATE grant_byte_reservations SET expires_at = ? WHERE reservation_id = ?", Date.now() - 1000, "s132-e4-res");

    const { released } = await stub.reclaimOrphanedReservations(Date.now());
    expect(released).toEqual(["s132-e4-res"]);
    expect((await stub.grantByteTotals(fp)).reservedBytes).toBe("0");
    expect(await peekAlarm(raw)).toBe(row.expires_at); // retained value (original stored expiry)

    expect(await fireAlarm(raw)).toBe(true);
    const totals = await stub.grantByteTotals(fp);
    expect(totals.usedBytes).toBe("0");
    expect(totals.reservedBytes).toBe("0");
    expect(await peekAlarm(raw)).toBe(expMs);
  });

  it("(e5) setGrantStatus to ACTIVE creates the expiry candidate: alarm moves earlier to the exact grant expiry (create as SUSPENDED seeds only the daily backstop)", async () => {
    const { raw, stub } = await fresh("slice132-e5-setstatus");
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-e5";

    const before = Date.now();
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString(), status: "SUSPENDED" }));
    const afterCreate = Date.now();
    // SUSPENDED is not an ACTIVE-expiry candidate: only the daily backstop arms.
    expectAlarmBracket(await peekAlarm(raw), before, afterCreate, DAY_MS);

    expect(await stub.setGrantStatus(fp, "ACTIVE")).toBe(true);
    expect(await peekAlarm(raw)).toBe(expMs); // moved earlier to the now-ACTIVE expiry (exact)
    expect(await peekGrantStatus(raw, fp)).toBe("ACTIVE");
  });

  it("(e6) sweepStaleStreamStarted (direct RPC) seeds the pending-retry due after writing the UNCERTAIN intent (+60s bracket)", async () => {
    const { raw, stub } = await fresh("slice132-e6-sweep-direct");
    const expMs = Date.now() + 2 * HOUR_MS;
    const fp = "s132-e6";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    await stub.reserveGrantBytes({
      reservationId: "s132-e6-res",
      grantFingerprint: fp,
      expectedBytes: "700",
      byteLimit: "10000",
      accessMode: "BEARER_DIRECT",
      tenantId: TENANT,
    });
    await stub.markStreamStarted("s132-e6-res");
    const reserved = await reservationRow(raw, "s132-e6-res");
    await sqlUpdate(
      raw,
      "UPDATE grant_byte_reservations SET stream_started_at = ? WHERE reservation_id = ?",
      Date.now() - SWEEP_MS - 60_000,
      "s132-e6-res",
    );

    const sweep = await stub.sweepStaleStreamStarted(Date.now(), 10 * 60_000, 60_000, "2026-12-08", null);
    expect(sweep.settled).toEqual(["s132-e6-res"]);
    const pending = await stub.pendingSettlementIntents();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ reservationId: "s132-e6-res", bytesForwarded: "700", completion: "UNCERTAIN" });
    // Normal sequence: the sweep's pending-retry due (sweepNow+60s) is
    // >= the reserve-seeded alarm (reserveNow+60s), so the guard retains it.
    expect(await peekAlarm(raw)).toBe(reserved.expires_at);

    // Isolate the sweep RPC's seeding (lost-seed self-heal): with the alarm
    // deleted, a repeat (no-op) sweep re-seeds at the pending-retry due.
    await deleteAlarm(raw);
    expect(await peekAlarm(raw)).toBeNull();
    const before = Date.now();
    const again = await stub.sweepStaleStreamStarted(Date.now(), 10 * 60_000, 60_000, "2026-12-08", null);
    const after = Date.now();
    expect(again.settled).toEqual([]); // idempotent: no double-settle
    expectAlarmBracket(await peekAlarm(raw), before, after, PENDING_RETRY_MS);
  });

  it("(e7) CHARACTERIZATION slice84/96e preserved: past-expiry grant seeds only the daily backstop (past dues filtered); resolveGrant flips lazily in memory, seeds nothing, and the flip is still not journaled across eviction", async () => {
    const name = "slice132-e7-resolve-lazy";
    const { raw, stub } = await fresh(name);
    const fp = "s132-e7";

    const before = Date.now();
    await stub.createGrant(grant(fp, { expiresAt: PAST_ISO }));
    const afterCreate = Date.now();
    const seeded = await peekAlarm(raw);
    expect(seeded).not.toBe(PAST_MS); // a past due is never armed
    expectAlarmBracket(seeded, before, afterCreate, DAY_MS);

    expect((await stub.resolveGrant(fp))?.status).toBe("EXPIRED"); // lazy in-memory flip
    expect(await peekGrantStatus(raw, fp)).toBe("EXPIRED");
    expect(await peekAlarm(raw)).toBe(seeded); // resolveGrant seeded/moved nothing

    const { raw: raw2 } = await evictAndReacquire(name);
    expect(await peekGrantStatus(raw2, fp)).toBe("ACTIVE"); // flip was never journaled (slice 96e)
  });

  it("(e8) seeded alarm persists across eviction (storage-level): after evict the constructor-recovered grant resolves ACTIVE and the alarm value is unchanged (recover() seeds nothing)", async () => {
    const name = "slice132-e8-evict-persist";
    const { raw, stub } = await fresh(name);
    const expMs = Date.now() + HOUR_MS;
    const fp = "s132-e8";
    await stub.createGrant(grant(fp, { expiresAt: new Date(expMs).toISOString() }));
    expect(await peekAlarm(raw)).toBe(expMs);

    const { raw: raw2, stub: stub2 } = await evictAndReacquire(name);
    expect((await stub2.resolveGrant(fp))?.status).toBe("ACTIVE"); // constructor recovery ran
    expect(await peekAlarm(raw2)).toBe(expMs); // scheduled alarm survived instance teardown
    void raw;
  });
});
