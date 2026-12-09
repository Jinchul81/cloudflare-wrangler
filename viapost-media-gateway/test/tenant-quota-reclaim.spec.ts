// Slice 113 — TenantQuotaDO orphan-reservation reclaim CHARACTERIZATION pins.
//
// Audit basis (src/durable-objects/tenant-quota.ts, read before writing):
// - reclaimOrphanedTenantReservations(nowMs) at :322 runs in ONE
//   transactionSync. Eligibility predicate (SQL :326):
//     settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL
//     AND expires_at IS NOT NULL AND expires_at <= nowMs
//   i.e. age is measured from the STORED expires_at, never recomputed from
//   created_at. expires_at is fixed at reserve time as
//   created_at + 60_000 (hard-coded literal at :237 — there is NO named
//   TTL constant in this file; the sibling GrantGroupDO names it
//   RESERVATION_TTL_MS = 60_000 at grant-group.ts:90).
// - Clock: reserve stamps created_at/expires_at from Date.now() inside the
//   DO (:175), but reclaim takes an injectable nowMs parameter — tests
//   control the reclaim clock exactly, only the reserve instant must be
//   bracketed (before/after around the RPC).
// - Return shape: { released: string[] } — the reclaimed reservation ids
//   (no count field, no ordering promised by the SQL: no ORDER BY).
// - State after reclaim: the row is NOT deleted — released flips to 1,
//   and reservedBytes is decremented by exactly expected_bytes on the
//   overall ('') counter and additionally on the provider counter when
//   provider_id is set (clamped at >= 0). used_bytes is never touched
//   (no billing). Observable consequence pinned below: re-reserving the
//   same id+payload after reclaim returns RELEASED, and settling it
//   returns RELEASED — a deleted row would ALLOW / bill instead.
// - stream_started_at is set by markTenantStreamStarted (:353), which
//   returns MARKED / NOT_FOUND / ALREADY_SETTLED (settled or released).
//   Re-marking an already-marked outstanding row returns MARKED again
//   (actual behaviour: no already-marked guard; the timestamp is
//   overwritten) — pinned in (b) as CHARACTERIZATION.
// - Caller inventory (grep over src/, Slice 113 audit): the DO method's
//   only src call site is byte-quota-service.ts:314, inside the exported
//   reclaimOrphanedBoth (:281). reclaimOrphanedBoth itself has NO src
//   caller (only comments at grant-group.ts:453 and index.ts:869) and is
//   absent from the index.ts:53 import list. TenantQuotaDO has no alarm()
//   at all — unlike GrantGroupDO.alarm (grant-group.ts:777) which reaps
//   its own leg. So the DO-level behaviour is pinned here directly; the
//   production wiring gap is reported, not fixed (wiring is an architect
//   decision tied to byte-quota-service ownership — out of scope).
//
// Pre-existing sequential pins this file complements (not duplicates):
// tenant-byte-accounting.spec.ts already pins a loose past-TTL reclaim
// (+10min probe) and a stream-started skip. Cells below add exact freed
// amounts, exact-limit readmission, the expires_at-1 / expires_at
// boundary (>= vs >), settled/released conservation, idempotence with a
// repeated identical nowMs, the provider-counter dimension, and the
// retained-row (released=1, not deleted) state.
//
// Harness mirrors tenant-byte-accounting.spec.ts / slice94: real DO via
// env.TENANT_QUOTA.getByName with seat-suffixed names, fresh DO per test.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import type { TenantQuotaDO } from "../src/durable-objects/tenant-quota";

type TenantApi = {
  reserveTenantBytes(i: {
    reservationId: string;
    utcDay: string;
    expectedBytes: string;
    dailyTransferLimitBytes: string | null;
    accessMode: string;
    providerId?: string | null;
    providerByteBudget?: string | null;
    platformPolicyRevision?: number;
    tenantPolicyVersion?: number;
  }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  releaseTenantReservation(id: string): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
  reclaimOrphanedTenantReservations(nowMs: number): Promise<{ released: string[] }>;
  markTenantStreamStarted(id: string): Promise<{ decision: string }>;
};

const DAY = "2026-12-08";
// Hard-coded at tenant-quota.ts:237 (now + 60_000). No exported constant
// exists in the Tenant DO, so the literal is restated here deliberately:
// if the DO's TTL literal changes, these pins must fail loudly.
const TTL_MS = 60_000;

describe("Slice 113: TenantQuotaDO orphan-reservation reclaim characterization", () => {
  let seat = 11300;
  let api: TenantApi;

  beforeEach(() => {
    seat++;
    api = env.TENANT_QUOTA.getByName(`tenant:quota-reclaim113-${seat}:quota`) as unknown as TenantApi;
  });

  function reserve(id: string, size: number, limit: string | null, extra: { accessMode?: string; providerId?: string; providerByteBudget?: string | null; day?: string } = {}) {
    return api.reserveTenantBytes({
      reservationId: id,
      utcDay: extra.day ?? DAY,
      expectedBytes: String(size),
      dailyTransferLimitBytes: limit,
      accessMode: extra.accessMode ?? "DASHBOARD_PREVIEW",
      ...(extra.providerId !== undefined ? { providerId: extra.providerId } : {}),
      ...(extra.providerByteBudget !== undefined ? { providerByteBudget: extra.providerByteBudget } : {}),
    });
  }

  // (a) Past-TTL reclaim frees exactly the reserved amount (no billing),
  // retains the row as released, and a follow-up reserve at exactly the
  // freed limit is admitted (strict-> admission: sum == limit admits).
  it("(a) reclaim past TTL frees exactly the reserved bytes; exact-limit follow-up reserve admitted", async () => {
    const before = Date.now();
    expect((await reserve("reclaim-a-orphan", 4000, "10000")).decision).toBe("ALLOW");
    const after = Date.now();
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    // While the orphan is outstanding it still blocks quota.
    expect((await reserve("reclaim-a-probe", 6001, "10000")).decision).toBe("DENY_LIMIT");

    // after >= created_at, so after+TTL >= expires_at always: guaranteed past TTL.
    const { released } = await api.reclaimOrphanedTenantReservations(after + TTL_MS);
    expect(released).toEqual(["reclaim-a-orphan"]);
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.reservedBytes).toBe("0"); // freed exactly 4000, not clamped into fiction
    expect(totals.usedBytes).toBe("0"); // reclaim never bills

    // Row retained as released=1 (not deleted): settle and same-payload
    // re-reserve both observe RELEASED instead of billing / re-allowing.
    expect((await api.settleTenantBytes({ reservationId: "reclaim-a-orphan", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");
    expect((await reserve("reclaim-a-orphan", 4000, "10000")).decision).toBe("RELEASED");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("0");

    // Follow-up reserve at exactly the freed limit: sum == limit admits.
    expect((await reserve("reclaim-a-followup", 10000, "10000")).decision).toBe("ALLOW");
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("10000");
  });

  // (a) provider dimension: a PROVIDER_FETCH orphan reclaims on BOTH the
  // overall ('') and provider counters, exactly expected_bytes each.
  it("(a) provider orphan reclaim frees overall AND provider counters exactly", async () => {
    expect(
      (await reserve("reclaim-a-prov", 4000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    const after = Date.now();
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await api.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("4000");

    const { released } = await api.reclaimOrphanedTenantReservations(after + TTL_MS);
    expect(released).toEqual(["reclaim-a-prov"]);
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await api.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("0");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await api.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("0");

    // Provider budget fully restored: a reserve at exactly the provider
    // budget admits again.
    expect(
      (await reserve("reclaim-a-prov2", 10000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
  });

  // (b) A stream-started reservation is NEVER orphan-reclaimed, however
  // far past TTL the probe clock goes, and it keeps blocking quota.
  // CHARACTERIZATION: markTenantStreamStarted has no already-marked
  // guard — re-marking an outstanding row returns MARKED again.
  it("(b) stream-started reservation past TTL is not reclaimed and still blocks quota", async () => {
    expect((await reserve("reclaim-b-started", 4000, "10000")).decision).toBe("ALLOW");
    expect((await api.markTenantStreamStarted("reclaim-b-started")).decision).toBe("MARKED");
    expect((await api.markTenantStreamStarted("reclaim-b-started")).decision).toBe("MARKED"); // actual: re-mark overwrites, no guard
    expect((await api.markTenantStreamStarted("reclaim-b-never-reserved")).decision).toBe("NOT_FOUND");

    const near = await api.reclaimOrphanedTenantReservations(Date.now() + TTL_MS);
    expect(near.released).toEqual([]);
    const far = await api.reclaimOrphanedTenantReservations(Date.now() + 10 * TTL_MS);
    expect(far.released).toEqual([]);
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.reservedBytes).toBe("4000"); // untouched
    expect(totals.usedBytes).toBe("0");

    // Still blocks: 4000 reserved + 6001 > 10000 denies; exactly 6000 admits.
    expect((await reserve("reclaim-b-over", 6001, "10000")).decision).toBe("DENY_LIMIT");
    expect((await reserve("reclaim-b-exact", 6000, "10000")).decision).toBe("ALLOW");
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("10000");
  });

  // (c) A fresh reservation (age < TTL) is a reclaim no-op at every probe
  // below expires_at, and remains fully settleable afterwards.
  it("(c) fresh reservation below TTL: reclaim is a no-op, counters unchanged, row still settleable", async () => {
    const before = Date.now();
    expect((await reserve("reclaim-c-fresh", 3000, "10000")).decision).toBe("ALLOW");
    // expires_at >= before+TTL, so before+TTL-1 is guaranteed below expiry.
    for (const probe of [before, before + TTL_MS - 1, Date.now()]) {
      const { released } = await api.reclaimOrphanedTenantReservations(probe);
      expect(released).toEqual([]);
      const totals = await api.tenantByteTotals(DAY);
      expect(totals.reservedBytes).toBe("3000");
      expect(totals.usedBytes).toBe("0");
    }
    // Untouched and live: settles normally afterwards.
    expect((await api.settleTenantBytes({ reservationId: "reclaim-c-fresh", bytesForwarded: "3000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("3000");
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (d) Settled and released rows past TTL are invisible to reclaim: no
  // double-free, no resurrection, used bytes conserved exactly. Only the
  // still-outstanding orphan is released.
  it("(d) settled/released reservations past TTL are unaffected by reclaim (conservation, no double-free)", async () => {
    expect((await reserve("reclaim-d-settled", 2000, "100000")).decision).toBe("ALLOW");
    expect((await api.settleTenantBytes({ reservationId: "reclaim-d-settled", bytesForwarded: "1800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await reserve("reclaim-d-released", 1500, "100000")).decision).toBe("ALLOW");
    expect((await api.releaseTenantReservation("reclaim-d-released")).decision).toBe("RELEASED");
    expect((await reserve("reclaim-d-orphan", 1000, "100000")).decision).toBe("ALLOW");
    const after = Date.now();

    const pre = await api.tenantByteTotals(DAY);
    expect(pre.usedBytes).toBe("1800");
    expect(pre.reservedBytes).toBe("1000"); // only the orphan outstanding

    const { released } = await api.reclaimOrphanedTenantReservations(after + 10 * TTL_MS);
    expect(released).toEqual(["reclaim-d-orphan"]); // settled/released ids absent

    const post = await api.tenantByteTotals(DAY);
    expect(post.usedBytes).toBe("1800"); // conserved: no double-free, no unbilled resurrection
    expect(post.reservedBytes).toBe("0");
    expect(Number(post.usedBytes) + Number(post.reservedBytes)).toBe(1800);

    // Terminal rows keep their terminal semantics after the reclaim pass.
    expect((await api.settleTenantBytes({ reservationId: "reclaim-d-settled", bytesForwarded: "1800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await api.settleTenantBytes({ reservationId: "reclaim-d-released", bytesForwarded: "1500", completion: "COMPLETED" })).decision).toBe("RELEASED");
    expect((await api.releaseTenantReservation("reclaim-d-settled")).decision).toBe("SETTLED");
    expect((await reserve("reclaim-d-settled", 2000, "100000")).decision).toBe("SETTLED");
    expect((await reserve("reclaim-d-released", 1500, "100000")).decision).toBe("RELEASED");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("1800");
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (e) CHARACTERIZATION boundary: eligibility uses expires_at <= nowMs,
  // so at nowMs == expires_at exactly the row IS reclaimed, and at
  // expires_at - 1 it is not. Exactness needs created_at known exactly:
  // retry on fresh day buckets until the reserve RPC is bracketed by a
  // zero-width [before, after] Date.now() window, which proves
  // created_at == before and therefore expires_at == before + TTL_MS.
  // (Predicate flipped to strict < would RED the at-boundary probe.)
  //
  // Slice 130 de-flake: the retry budget is a WALL-CLOCK deadline, not a
  // fixed attempt count. The old 1000-attempt cap burned out in seconds
  // under full-suite parallel load (each widened RPC attempt is still
  // only a few ms, so 1000 attempts could elapse entirely inside one
  // CPU-contention window where no same-tick bracket is capturable);
  // the deadline spans load transients instead, with the attempt count
  // adapting to the measured per-attempt duration under current load.
  // The zero-width condition and every assertion below are unchanged:
  // no exact bracket within the budget still fails loudly.
  it("(e) boundary: expires_at-1 no-op, expires_at exactly reclaims (<=)", async () => {
    const BRACKET_BUDGET_MS = 45_000; // < the 60s test timeout; leaves room for the probes after capture
    const startedAt = Date.now();
    let pinned = false;
    let attempts = 0;
    let minWidthMs = Number.POSITIVE_INFINITY;
    while (!pinned) {
      const attempt = attempts++;
      const id = `reclaim-e-${attempt}`;
      const day = `reclaim-e-day-${attempt}`;
      const before = Date.now();
      expect((await reserve(id, 1000, "10000", { day })).decision).toBe("ALLOW");
      const after = Date.now();
      minWidthMs = Math.min(minWidthMs, after - before);
      if (after !== before) {
        // created_at bracket not exact; retry until the wall-clock budget expires.
        if (Date.now() - startedAt >= BRACKET_BUDGET_MS) break;
        continue;
      }
      // NOTE: earlier skipped attempts share this DO (different day
      // buckets) and legitimately appear in these scans once their own
      // expiry is passed — assertions therefore target THIS attempt's id
      // and its own day bucket, never the whole released array.
      const early = await api.reclaimOrphanedTenantReservations(before + TTL_MS - 1);
      expect(early.released).not.toContain(id);
      expect((await api.tenantByteTotals(day)).reservedBytes).toBe("1000");
      const at = await api.reclaimOrphanedTenantReservations(before + TTL_MS);
      expect(at.released).toContain(id);
      expect((await api.tenantByteTotals(day)).reservedBytes).toBe("0");
      expect((await api.tenantByteTotals(day)).usedBytes).toBe("0");
      pinned = true;
    }
    // Fails loudly (rather than passing weakly) if an exact bracket was
    // never captured — the >= pin must not silently degrade.
    expect(
      pinned,
      `zero-width bracket never captured: attempts=${attempts} elapsedMs=${Date.now() - startedAt} ` +
        `minBracketWidthMs=${minWidthMs} budgetMs=${BRACKET_BUDGET_MS}`,
    ).toBe(true);
  }, 60_000);

  // (f) Idempotence: after a reclaim pass releases the orphans, repeating
  // reclaim with the same nowMs (and with a later nowMs) releases nothing
  // and moves no counters. Multi-id return is asserted as a set (the SQL
  // has no ORDER BY).
  it("(f) reclaim idempotence: repeated passes (same and later nowMs) are no-ops", async () => {
    expect((await reserve("reclaim-f-o1", 1000, "100000")).decision).toBe("ALLOW");
    expect((await reserve("reclaim-f-o2", 2500, "100000")).decision).toBe("ALLOW");
    const after = Date.now();
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("3500");

    const probe = after + TTL_MS;
    const first = await api.reclaimOrphanedTenantReservations(probe);
    expect([...first.released].sort()).toEqual(["reclaim-f-o1", "reclaim-f-o2"]);
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("0");

    const second = await api.reclaimOrphanedTenantReservations(probe); // identical nowMs
    expect(second.released).toEqual([]);
    const third = await api.reclaimOrphanedTenantReservations(probe + 10 * TTL_MS);
    expect(third.released).toEqual([]);
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.reservedBytes).toBe("0"); // never negative, never double-freed
    expect(totals.usedBytes).toBe("0");

    // Both rows retained as released: settle observes RELEASED for each.
    expect((await api.settleTenantBytes({ reservationId: "reclaim-f-o1", bytesForwarded: "1000", completion: "COMPLETED" })).decision).toBe("RELEASED");
    expect((await api.settleTenantBytes({ reservationId: "reclaim-f-o2", bytesForwarded: "2500", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });
});
