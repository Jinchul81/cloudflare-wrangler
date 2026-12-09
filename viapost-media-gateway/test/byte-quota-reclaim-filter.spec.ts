// Slice 122 — byte-quota-service `reclaimOrphanedBoth` post-filter adjudication
// (Slice 113 Q1 follow-up; audit-first).
//
// AUDIT BASIS (src/services/byte-quota-service.ts reclaimOrphanedBoth, read
// before writing; tenant-quota.ts reclaim :322-350 read in full):
// - :300 pendingSettlementIntents() is fetched FIRST from GrantGroupDO
//   (state snapshot, errors swallowed to []), mapped to intentIds.
// - :302-305 GrantGroupDO.reclaimOrphanedReservations(nowMs) runs (mutates
//   the Grant leg; its own predicate excludes stream-started rows).
// - :314 TenantQuotaDO.reclaimOrphanedTenantReservations(nowMs) runs the
//   BULK scan: in ONE transactionSync it releases EVERY eligible Tenant
//   row (settled_bytes IS NULL AND released=0 AND stream_started_at IS
//   NULL AND expires_at <= nowMs), decrementing reserved_bytes on the
//   overall ('') counter and additionally the provider counter, setting
//   released=1, and returns { released: ids }.
// - :315 (brief's ":317" post-filter) tenantReleased =
//   tenantScan.released.filter(id => !intentIds.has(id)) — applied to the
//   RETURNED LIST ONLY, after the DO already mutated. There is no second
//   Tenant DO read and no re-evaluation of any time predicate: the filter
//   is pure Set membership over the returned ids. The single caller-
//   supplied nowMs is threaded unchanged to both DO scans (:305, :314) —
//   no second clock read exists in the service, so no TTL-boundary skew
//   between DO reclaim and service filter is constructible (cell iii pins
//   the boundary through the service entry point anyway).
//
// DEFECT ADJUDICATION:
// (a) reported-set != actually-released-set — PROVEN reachable. When an
//     id is BOTH pending-intent-backed on Grant AND tenant-eligible
//     (the designed crash-window-1 state: Grant marked stream-started,
//     Tenant mark lost to the crash, Grant UNCERTAIN sweep then writes
//     the intent — byte-settlement-recovery.spec.ts crash-1), the Tenant
//     DO releases the row at :314 and the :315 filter then DROPS the id
//     from the report. Reported {} while actual {id}: the counters were
//     freed and a later intent delivery settleTenantBytes returns
//     RELEASED (tenant leg silently under-billed; drainPendingIntents
//     ignores the settle decision and marks the intent settled). The
//     :306-313 comment claims the filter runs "BEFORE the Tenant release
//     takes effect" — it cannot; bulk release already committed.
//     Consequence TODAY: none in production — reclaimOrphanedBoth has no
//     src caller (Slice 113 inventory; only comments grant-group.ts:453 /
//     index.ts:869), so the mismatch is latent. If wired as-is, any
//     caller trusting tenantReleased (logs/metrics/audit) under-reports,
//     and — worse — the Tenant leg is freed despite the intent, so the
//     grant-billed bytes never bill the tenant leg (no double-free: the
//     DO release is idempotent, but the bill is lost, not duplicated).
// (b) provider-leg asymmetry — the filter is id-only and the DO frees
//     overall AND provider counters for a provider row, so an intent-
//     backed provider orphan hides BOTH counter frees behind one dropped
//     id; post-fix cells (iv)/(v) pin both counters explicitly.
// (c) nowMs skew — none constructible (single nowMs threaded; filter has
//     no clock). State-snapshot race remains: an intent created between
//     the :300 snapshot and the :314 scan escapes protection; the
//     passthrough report at least stays truthful for that race.
//
// FIX (Slice 122, confined to the reclaim region of byte-quota-service.ts):
// protect intent-backed Tenant rows BEFORE the bulk scan by marking the
// Tenant leg stream-started (an intent means Grant already decided to
// bill; MARKED/ALREADY_SETTLED/NOT_FOUND are all safe), and replace the
// post-filter with passthrough of the DO-returned set (DO is source of
// truth for what it released). Cell (iv) was RED against the pre-fix
// code (counters freed + settle RELEASED); cells (i)/(ii)/(iii)/(v) are
// characterization pins green before and after.
//
// Harness mirrors byte-settlement-recovery.spec.ts (initGroup +
// createGrant on a real GrantGroupDO, real TenantQuotaDO, same
// reservationId on both legs) with fresh DOs per test (seat base 12200).
// The service entry point resolves DOs from env by name, so DO names
// follow the service's own derivation: v{v}:s{s}:g{g} and
// tenant:{tenantId}:quota. Fidelity: reclaim nowMs is injectable through
// reclaimOrphanedBoth; reserve-time created_at is DO-internal Date.now(),
// so cell (iii) uses the Slice 113 zero-width-bracket idiom (exact).
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { reclaimOrphanedBoth, markStreamStartedBoth } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

type GrantApi = {
  reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string; tenantId?: string }): Promise<{ decision: string }>;
  markStreamStarted(id: string): Promise<{ decision: string }>;
  sweepStaleStreamStarted(nowMs: number, maxMs: number, marginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }>;
  pendingSettlementIntents(): Promise<{ reservationId: string; tenantId: string }[]>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
};

type TenantApi = {
  reserveTenantBytes(i: { reservationId: string; utcDay: string; expectedBytes: string; dailyTransferLimitBytes: string | null; accessMode: string; providerId?: string | null; providerByteBudget?: string | null }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
};

const DAY = "2026-12-08";
const TTL_MS = 60_000; // hard-coded at tenant-quota.ts:237 / grant-group RESERVATION_TTL_MS
const MAX_MS = 10 * 60 * 1000;
const MARGIN_MS = 60_000;

describe("Slice 122: reclaimOrphanedBoth post-filter adjudication (service layer, real DOs)", () => {
  let seat = 12200;
  let groupId: number;
  let tenantId: string;
  let fp: string;
  let group: { deliveryVersion: number; shardId: number; groupId: number };
  let grant: GrantApi;
  let tenant: TenantApi;

  beforeEach(async () => {
    seat++;
    groupId = seat;
    tenantId = `reclaim122-${seat}`;
    fp = `fp-reclaim122-${seat}`;
    group = { deliveryVersion: 1, shardId: 0, groupId };
    grant = env.GRANT_GROUP.getByName(`v1:s0:g${seat}`) as unknown as GrantApi;
    await (grant as unknown as { initGroup(g: number, v: number, s: number, m: number): Promise<void> }).initGroup(seat, 1, 0, 64);
    const record: GrantRecord = {
      requestFingerprint: fp,
      grantFingerprint: fp,
      uuid: fp,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenantId,
      mediaFileId: "m1",
      r2ObjectKey: "k",
      deliveryFileName: "v.mp4",
      fileSizeBytes: "104857600",
      contentType: "video/mp4",
      etag: null,
      accessMode: "DASHBOARD_PREVIEW",
      methods: ["GET"],
      deliveryId: "d1",
      generation: 1,
      policySnapshotCanonical: null,
      status: "ACTIVE",
      blockReason: null,
      updatedAt: Date.now(),
    };
    expect((await (grant as unknown as { createGrant(g: GrantRecord): Promise<{ status: string }> }).createGrant(record)).status).toBe("CREATED");
    tenant = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as TenantApi;
  });

  const envArg = () => env as unknown as GatewayEnv;

  async function reserveDashboard(id: string, size: number): Promise<void> {
    expect((await grant.reserveGrantBytes({ reservationId: id, grantFingerprint: fp, expectedBytes: String(size), byteLimit: "100000", accessMode: "DASHBOARD_PREVIEW", tenantId })).decision).toBe("ALLOW");
    expect((await tenant.reserveTenantBytes({ reservationId: id, utcDay: DAY, expectedBytes: String(size), dailyTransferLimitBytes: "100000", accessMode: "DASHBOARD_PREVIEW" })).decision).toBe("ALLOW");
  }

  async function reserveProvider(id: string, size: number): Promise<void> {
    expect((await grant.reserveGrantBytes({ reservationId: id, grantFingerprint: fp, expectedBytes: String(size), byteLimit: null, accessMode: "PROVIDER_FETCH", tenantId })).decision).toBe("ALLOW");
    expect((await tenant.reserveTenantBytes({ reservationId: id, utcDay: DAY, expectedBytes: String(size), dailyTransferLimitBytes: "100000", accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision).toBe("ALLOW");
  }

  // (i) Normal orphan: reported tenant set == DO-released set exactly.
  // DO-release is proven independently of the report: counters freed and
  // a subsequent settle observes RELEASED (row retained released=1).
  it("(i) normal orphan: reported tenantReleased == DO-released set exactly, second pass empty", async () => {
    await reserveDashboard("s122-i-orphan", 4000);
    const after = Date.now();
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");

    const probe = after + TTL_MS; // >= expires_at on both legs (after >= created_at)
    const first = await reclaimOrphanedBoth(envArg(), group, tenantId, probe);
    expect(first.tenantReleased).toEqual(["s122-i-orphan"]);
    expect(first.grantReleased).toEqual(["s122-i-orphan"]);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("0");
    // Independent DO-state proof the reported id was actually released:
    expect((await tenant.settleTenantBytes({ reservationId: "s122-i-orphan", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");

    const second = await reclaimOrphanedBoth(envArg(), group, tenantId, probe); // identical nowMs
    expect(second.tenantReleased).toEqual([]);
    expect(second.grantReleased).toEqual([]);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (ii) Stream-started reservation past TTL: neither released by the DOs
  // nor reported by the service; counters keep blocking quota.
  it("(ii) stream-started past TTL: not DO-released and not reported, counters untouched", async () => {
    await reserveDashboard("s122-ii-started", 4000);
    await markStreamStartedBoth(envArg(), group, tenantId, "s122-ii-started");

    const res = await reclaimOrphanedBoth(envArg(), group, tenantId, Date.now() + 10 * TTL_MS);
    expect(res.tenantReleased).toEqual([]);
    expect(res.grantReleased).toEqual([]);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("4000");
  });

  // (iv) DEFECT cell — crash-window-1 intent-backed provider orphan:
  // Grant marked stream-started, Tenant mark lost, Grant UNCERTAIN sweep
  // writes the intent. The Tenant row is bulk-reclaim-eligible, but the
  // intent means Grant already decided to bill: the Tenant leg must be
  // NEITHER released NOR reported, on overall AND provider counters, and
  // must still bill when the intent is delivered. Pre-fix this cell is
  // RED: the DO released the row (counters 0, settle -> RELEASED = tenant
  // under-bill) while the post-filter hid the id from tenantReleased
  // (reported {} != actual {id}).
  it("(iv) intent-backed orphan (crash-window-1): tenant leg protected on both counters, intent still bills", async () => {
    await reserveProvider("s122-iv-crash1", 4000);
    expect((await grant.markStreamStarted("s122-iv-crash1")).decision).toBe("MARKED");
    // Tenant leg deliberately NEVER marked (crash between the two marks).
    const sweep = await grant.sweepStaleStreamStarted(Date.now() + MAX_MS + MARGIN_MS, MAX_MS, MARGIN_MS, DAY, "tiktok");
    expect(sweep.settled).toContain("s122-iv-crash1");
    expect((await grant.pendingSettlementIntents()).map((p) => p.reservationId)).toContain("s122-iv-crash1");

    const res = await reclaimOrphanedBoth(envArg(), group, tenantId, Date.now() + 10 * TTL_MS);
    expect(res.tenantReleased).not.toContain("s122-iv-crash1"); // not reported...
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000"); // ...because not released (overall)
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("4000"); // (provider)

    // Intent delivery settles the Tenant leg (UNCERTAIN bills expected):
    expect((await tenant.settleTenantBytes({ reservationId: "s122-iv-crash1", bytesForwarded: "0", completion: "UNCERTAIN" })).decision).toBe("SETTLED");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("4000");
  });

  // (v) Provider-leg symmetry for the non-intent case: reported id implies
  // BOTH overall and provider counters were freed by the DO.
  it("(v) provider orphan: reported exactly, overall AND provider counters freed", async () => {
    await reserveProvider("s122-v-prov", 4000);
    const after = Date.now();
    const res = await reclaimOrphanedBoth(envArg(), group, tenantId, after + TTL_MS);
    expect(res.tenantReleased).toEqual(["s122-v-prov"]);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("0");
  });

  // (iii) Boundary through the service entry point: expires_at-1 no-op,
  // expires_at exactly releases + reports (<=). Service clock is the
  // injectable nowMs parameter; fidelity is EXACT via the Slice 113
  // zero-width bracket (before == after around the Tenant reserve RPC
  // proves tenant created_at == before, hence expires_at == before+TTL).
  //
  // Slice 130 de-flake: the retry budget is a WALL-CLOCK deadline, not a
  // fixed attempt count (same change as Slice 113 (e)). The injectable
  // service nowMs was already used for both probes — it cannot remove
  // the bracket, because the unknown is the reserve-side DO-internal
  // created_at (tenant-quota.ts Date.now() at reserve), not the reclaim
  // clock. The old 1000-attempt cap could elapse entirely inside one
  // full-suite CPU-contention window; the deadline spans load
  // transients, with attempts adapting to measured per-attempt
  // duration. Zero-width condition and assertions unchanged: no exact
  // bracket within the budget still fails loudly.
  it("(iii) boundary expires_at==nowMs: -1ms no-op, exact ms releases and reports (exact bracket)", async () => {
    // Same Tenant DO across attempts (Slice 113 idiom): a fresh DO per
    // attempt makes the reserve RPC always straddle (instantiation cost),
    // while missed-bracket attempts on a shared DO are isolated by
    // per-attempt utcDay buckets and asserting only the current id.
    const BRACKET_BUDGET_MS = 45_000; // < the 60s test timeout; leaves room for the probes after capture
    const startedAt = Date.now();
    let pinned = false;
    let attempts = 0;
    let minWidthMs = Number.POSITIVE_INFINITY;
    while (!pinned) {
      const attempt = attempts++;
      const day = `s122-iii-day-${attempt}`;
      const id = `s122-iii-e-${attempt}`;
      const before = Date.now();
      expect((await tenant.reserveTenantBytes({ reservationId: id, utcDay: day, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" })).decision).toBe("ALLOW");
      const after = Date.now();
      minWidthMs = Math.min(minWidthMs, after - before);
      if (after !== before) {
        // Reserve bracket not exact; retry until the wall-clock budget expires.
        if (Date.now() - startedAt >= BRACKET_BUDGET_MS) break;
        continue;
      }
      // Grant leg reserved after the bracket (realism; boundary asserts tenant leg).
      expect((await grant.reserveGrantBytes({ reservationId: id, grantFingerprint: fp, expectedBytes: "1000", byteLimit: "100000", accessMode: "DASHBOARD_PREVIEW", tenantId })).decision).toBe("ALLOW");

      const early = await reclaimOrphanedBoth(envArg(), group, tenantId, before + TTL_MS - 1);
      expect(early.tenantReleased).not.toContain(id);
      expect((await tenant.tenantByteTotals(day)).reservedBytes).toBe("1000");

      const at = await reclaimOrphanedBoth(envArg(), group, tenantId, before + TTL_MS);
      expect(at.tenantReleased).toContain(id);
      expect((await tenant.tenantByteTotals(day)).reservedBytes).toBe("0");
      expect((await tenant.tenantByteTotals(day)).usedBytes).toBe("0");
      pinned = true;
    }
    // Fails loudly if no exact bracket captured (diagnostics: attempts
    // actually made under load, elapsed wall time, best bracket width).
    expect(
      pinned,
      `zero-width bracket never captured: attempts=${attempts} elapsedMs=${Date.now() - startedAt} ` +
        `minBracketWidthMs=${minWidthMs} budgetMs=${BRACKET_BUDGET_MS}`,
    ).toBe(true);
  }, 60_000);
});
