// Slice 128 — close the Grant stream-started-without-intent reclaim window
// (Slice 122 residual / Slice 124 residual Q2; test-first).
//
// AUDIT BASIS (read before writing):
// - Grant leg (grant-group.ts): `grant_byte_reservations` rows carry
//   `stream_started_at` (NULL until start) + `reservation_status`
//   ('PENDING' at insert, set to 'STREAM_STARTED' by markStreamStarted in
//   the SAME UPDATE that stamps stream_started_at, :471). Neither settle
//   nor release clears stream_started_at / reservation_status, so the
//   exact "Grant leg considers this reservation started/active-stream"
//   predicate is `stream_started_at IS NOT NULL AND settled_bytes IS NULL
//   AND released = 0` — the shape the Grant reclaim (:488, negated) and
//   the UNCERTAIN sweep (:545) already use. Terminal rows (settled /
//   released) MUST be excluded even though their stream_started_at stays
//   set forever.
// - Tenant leg (tenant-quota.ts:353): markTenantStreamStarted stamps
//   stream_started_at and returns MARKED; settled/released rows return
//   ALREADY_SETTLED, unknown ids NOT_FOUND — all safe no-ops, so
//   pre-protect marking is harmless on terminal/absent rows (Slice 122).
//   Its bulk reclaim (:326) releases only rows with
//   `settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL
//   AND expires_at <= nowMs`, so a pre-marked row is skipped by the scan.
// - Window timeline: reserveBoth (both legs outstanding, TTL 60s) ->
//   markStreamStartedBoth marks GRANT first, Tenant second; worker crash
//   between the two (or Tenant RPC lost) leaves Grant STREAM_STARTED,
//   Tenant unmarked, and NO settlement intent (an intent exists only
//   after Grant settle or the UNCERTAIN sweep at
//   streamStartedAt + maxStreamDuration + margin). The every-5-minutes
//   cron sweep (Slice 124) then snapshots intents (empty -> Slice 122
//   pre-protect does nothing), the Grant scan correctly skips the
//   started row, but the Tenant bulk scan releases the Tenant leg past
//   TTL; when the UNCERTAIN sweep later writes + drains the intent,
//   settleTenantBytes returns RELEASED and the Tenant leg is silently
//   under-billed. Fix: read-only GrantGroupDO.listStreamStartedReservationIds()
//   (tenant-scoped pairs — reservationId is only unique per DO: per
//   GrantGroupDO on the Grant leg, per TenantQuotaDO instance on the
//   Tenant leg) + sweep-level pre-protect marking for the swept tenant
//   BEFORE reclaimOrphanedBoth, reusing the Slice 122 marking shape.
//   The Slice 122 intent pre-protect region inside reclaimOrphanedBoth
//   is NOT edited; Step (a) covers the pre-intent window, cell (e) pins
//   that after the UNCERTAIN sweep settles the Grant leg (terminal ->
//   excluded from the new RPC) the Slice 122 intent path alone still
//   protects the Tenant leg end-to-end.
//
// Harness per reclaim-wiring.spec.ts (Slice 124): real GrantGroupDO +
// TenantQuotaDO via miniflare `env` (seat base 12800, fresh DOs per
// test), initGroup + createGrant, allocator listing stubbed so the
// sweep walks one v1:s0 group; Grant/Tenant namespaces delegate to the
// real env. Reclaim clock injectable via runReclaimSweep's nowMs.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { runReclaimSweep, drainPendingIntents } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

type GrantApi = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string; tenantId?: string }): Promise<{ decision: string }>;
  markStreamStarted(id: string): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  releaseGrantReservation(id: string): Promise<{ decision: string }>;
  sweepStaleStreamStarted(nowMs: number, maxMs: number, marginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }>;
  pendingSettlementIntents(): Promise<{ reservationId: string; tenantId: string }[]>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
  listStreamStartedReservationIds(): Promise<{ reservationId: string; tenantId: string }[]>;
};

type TenantApi = {
  reserveTenantBytes(i: { reservationId: string; utcDay: string; expectedBytes: string; dailyTransferLimitBytes: string | null; accessMode: string; providerId?: string | null; providerByteBudget?: string | null }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
};

const DAY = "2026-12-08";
const TTL_MS = 60_000;
const MAX_MS = 10 * 60 * 1000;
const MARGIN_MS = 60_000;

describe("Slice 128: Grant stream-started-without-intent reclaim protection (sweep, real DOs)", () => {
  let seat = 12800;
  let groupId: number;
  let tenantId: string;
  let fp: string;
  let sweepGroups: number[];

  /** Real Grant/Tenant DOs; allocator listing stubbed per test assignment. */
  function wrappedEnv(): GatewayEnv {
    return {
      ACTIVE_DELIVERY_VERSION: "1",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => ({
          listGroups: async () => (name === "v1:s0" ? sweepGroups : []),
        }),
      },
      GRANT_GROUP: env.GRANT_GROUP,
      TENANT_QUOTA: env.TENANT_QUOTA,
    } as unknown as GatewayEnv;
  }

  function grantRecord(fingerprint: string, t: string): GrantRecord {
    return {
      requestFingerprint: fingerprint,
      grantFingerprint: fingerprint,
      uuid: fingerprint,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenantId: t,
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
  }

  const grantStub = (name: string) => env.GRANT_GROUP.getByName(name) as unknown as GrantApi;
  const tenantStub = (t: string) => env.TENANT_QUOTA.getByName(`tenant:${t}:quota`) as unknown as TenantApi;

  /** Fresh GrantGroupDO + one grant for `t` at `g`; returns the grant stub. */
  async function makeGroup(g: number, t: string, fingerprint: string): Promise<GrantApi> {
    const stub = grantStub(`v1:s0:g${g}`);
    await stub.initGroup(g, 1, 0, 64);
    expect((await stub.createGrant(grantRecord(fingerprint, t))).status).toBe("CREATED");
    return stub;
  }

  async function reserveDashboardOn(gApi: GrantApi, tApi: TenantApi, id: string, size: number, fingerprint: string, t: string): Promise<void> {
    expect((await gApi.reserveGrantBytes({ reservationId: id, grantFingerprint: fingerprint, expectedBytes: String(size), byteLimit: "100000", accessMode: "DASHBOARD_PREVIEW", tenantId: t })).decision).toBe("ALLOW");
    expect((await tApi.reserveTenantBytes({ reservationId: id, utcDay: DAY, expectedBytes: String(size), dailyTransferLimitBytes: "100000", accessMode: "DASHBOARD_PREVIEW" })).decision).toBe("ALLOW");
  }

  let grant: GrantApi;
  let tenant: TenantApi;

  beforeEach(async () => {
    seat++;
    groupId = seat;
    tenantId = `reclaim128-${seat}`;
    fp = `fp-reclaim128-${seat}`;
    sweepGroups = [groupId];
    grant = await makeGroup(groupId, tenantId, fp);
    tenant = tenantStub(tenantId);
  });

  // (a) THE WINDOW: Grant marked stream-started (real Grant DO API),
  // Tenant deliberately never marked, NO intent exists. Past-TTL sweep
  // must NOT reclaim the Tenant leg (counters intact), and the later
  // settle path must still bill the Tenant leg (actual pinned:
  // SETTLED, used 4000 — the pre-protect mark does not block settle).
  it("(a) stream-started without intent: sweep protects Tenant leg past TTL, later settle still bills", async () => {
    await reserveDashboardOn(grant, tenant, "s128-a-window", 4000, fp, tenantId);
    expect((await grant.markStreamStarted("s128-a-window")).decision).toBe("MARKED");
    // Tenant leg deliberately NEVER marked; no intent written anywhere.
    expect(await grant.pendingSettlementIntents()).toEqual([]);
    expect(await grant.listStreamStartedReservationIds()).toEqual([
      { reservationId: "s128-a-window", tenantId },
    ]);
    const after = Date.now();

    const res = await runReclaimSweep(wrappedEnv(), after + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 0, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("4000");

    // Subsequent settle path still bills the Tenant leg.
    expect((await tenant.settleTenantBytes({ reservationId: "s128-a-window", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (b) Protection is lifted by a TERMINAL Grant state — settled:
  // stream_started_at stays set after settle, but settled_bytes makes
  // the row terminal, so the RPC excludes it and the sweep reclaims
  // the (intent-less) Tenant leg normally.
  it("(b) stream-started then settled on Grant leg: protection lifted, sweep reclaims Tenant leg", async () => {
    await reserveDashboardOn(grant, tenant, "s128-b-settled", 4000, fp, tenantId);
    expect((await grant.markStreamStarted("s128-b-settled")).decision).toBe("MARKED");
    // Low-level Grant settle with NO intent (settleGrantBytes -> null intent).
    expect((await grant.settleGrantBytes({ reservationId: "s128-b-settled", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect(await grant.pendingSettlementIntents()).toEqual([]);
    expect(await grant.listStreamStartedReservationIds()).toEqual([]);
    expect((await grant.grantByteTotals(fp)).usedBytes).toBe("4000");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("0");
    const after = Date.now();

    const res = await runReclaimSweep(wrappedEnv(), after + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 1, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await tenant.settleTenantBytes({ reservationId: "s128-b-settled", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });

  // (c) Protection lifted by a terminal Grant state — released: same
  // predicate exactness via released = 1 instead of settled_bytes.
  it("(c) stream-started then released on Grant leg: protection lifted, sweep reclaims Tenant leg", async () => {
    await reserveDashboardOn(grant, tenant, "s128-c-released", 4000, fp, tenantId);
    expect((await grant.markStreamStarted("s128-c-released")).decision).toBe("MARKED");
    expect((await grant.releaseGrantReservation("s128-c-released")).decision).toBe("RELEASED");
    expect(await grant.listStreamStartedReservationIds()).toEqual([]);
    const after = Date.now();

    const res = await runReclaimSweep(wrappedEnv(), after + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 1, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("0");
    expect((await tenant.settleTenantBytes({ reservationId: "s128-c-released", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });

  // (d) Discovery RPC exactness, mixed states: only non-terminal
  // stream-started rows with a tenant are returned, as
  // (tenantId -> reservationId) pairs sorted by (tenantId,
  // reservationId); deterministic on re-read; empty group -> [].
  // Read-only: Grant reserved counters identical across the RPC.
  it("(d) listStreamStartedReservationIds: exact sorted protected set over mixed states; empty -> []", async () => {
    // Empty (fresh group from beforeEach has a grant but no reservations).
    expect(await grant.listStreamStartedReservationIds()).toEqual([]);

    const tB = `reclaim128b-${seat}`;
    const fpB = `fp-reclaim128b-${seat}`;
    expect((await grant.createGrant(grantRecord(fpB, tB))).status).toBe("CREATED");

    const reserveGrantOnly = async (id: string, fingerprint: string, t?: string) => {
      const input: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string; tenantId?: string } =
        { reservationId: id, grantFingerprint: fingerprint, expectedBytes: "1000", byteLimit: "100000", accessMode: "DASHBOARD_PREVIEW" };
      if (t !== undefined) input.tenantId = t;
      expect((await grant.reserveGrantBytes(input)).decision).toBe("ALLOW");
    };

    // Included: non-terminal stream-started with tenant (both tenants).
    await reserveGrantOnly("s128-d-started-a", fp, tenantId);
    expect((await grant.markStreamStarted("s128-d-started-a")).decision).toBe("MARKED");
    await reserveGrantOnly("s128-d-started-b", fpB, tB);
    expect((await grant.markStreamStarted("s128-d-started-b")).decision).toBe("MARKED");
    // Excluded: pending (never started).
    await reserveGrantOnly("s128-d-pending-a", fp, tenantId);
    // Excluded: started then settled (terminal).
    await reserveGrantOnly("s128-d-settled-a", fp, tenantId);
    expect((await grant.markStreamStarted("s128-d-settled-a")).decision).toBe("MARKED");
    expect((await grant.settleGrantBytes({ reservationId: "s128-d-settled-a", bytesForwarded: "1000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    // Excluded: started then released (terminal).
    await reserveGrantOnly("s128-d-released-a", fp, tenantId);
    expect((await grant.markStreamStarted("s128-d-released-a")).decision).toBe("MARKED");
    expect((await grant.releaseGrantReservation("s128-d-released-a")).decision).toBe("RELEASED");
    // Excluded: started but no tenant to scope the Tenant DO mark to
    // (tenant_id NULL, and the empty-string variant).
    await reserveGrantOnly("s128-d-notenant", fp);
    expect((await grant.markStreamStarted("s128-d-notenant")).decision).toBe("MARKED");
    await reserveGrantOnly("s128-d-emptytenant", fp, "");
    expect((await grant.markStreamStarted("s128-d-emptytenant")).decision).toBe("MARKED");

    const reservedBefore = (await grant.grantByteTotals(fp)).reservedBytes;
    const expected = [
      { reservationId: "s128-d-started-a", tenantId },
      { reservationId: "s128-d-started-b", tenantId: tB },
    ];
    expect(await grant.listStreamStartedReservationIds()).toEqual(expected);
    // Deterministic: identical ordering on re-read; read-only.
    expect(await grant.listStreamStartedReservationIds()).toEqual(expected);
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe(reservedBefore);
  });

  // (e) Slice 122 intent-backed protection regression through the same
  // sweep: after the Grant UNCERTAIN sweep settles the Grant leg and
  // writes the intent, the row is terminal on Grant (excluded from the
  // new RPC) and protection comes from the untouched Slice 122 intent
  // pre-protect inside reclaimOrphanedBoth — neither leg reclaimed,
  // overall AND provider counters intact, drain still bills both.
  it("(e) intent-backed (Slice 122) regression: sweep does not reclaim, drain still bills both counters", async () => {
    expect((await grant.reserveGrantBytes({ reservationId: "s128-e-crash1", grantFingerprint: fp, expectedBytes: "4000", byteLimit: null, accessMode: "PROVIDER_FETCH", tenantId })).decision).toBe("ALLOW");
    expect((await tenant.reserveTenantBytes({ reservationId: "s128-e-crash1", utcDay: DAY, expectedBytes: "4000", dailyTransferLimitBytes: "100000", accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision).toBe("ALLOW");
    expect((await grant.markStreamStarted("s128-e-crash1")).decision).toBe("MARKED");
    const sweep = await grant.sweepStaleStreamStarted(Date.now() + MAX_MS + MARGIN_MS, MAX_MS, MARGIN_MS, DAY, "tiktok");
    expect(sweep.settled).toContain("s128-e-crash1");
    expect((await grant.pendingSettlementIntents()).map((p) => p.reservationId)).toContain("s128-e-crash1");
    // Grant leg is now settled (terminal): not in the stream-started set.
    expect(await grant.listStreamStartedReservationIds()).toEqual([]);

    const res = await runReclaimSweep(wrappedEnv(), Date.now() + 10 * TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 0, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("4000");

    const drained = await drainPendingIntents(wrappedEnv());
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (f) Per-tenant scoping: the same reservationId string exists in
  // BOTH tenant DOs (ids are only unique per TenantQuotaDO instance).
  // Grant leg carries tenant A and is stream-started; tenant B is
  // discovered via its own grant in the same group. The sweep must
  // protect A's Tenant row and reclaim B's same-id row normally.
  it("(f) cross-tenant: stream-started for tenant A does not protect tenant B's same-id reservation", async () => {
    const tB = `reclaim128x-${seat}`;
    const fpB = `fp-reclaim128x-${seat}`;
    expect((await grant.createGrant(grantRecord(fpB, tB))).status).toBe("CREATED");
    await reserveDashboardOn(grant, tenant, "s128-f-collide", 4000, fp, tenantId);
    const tenantB = tenantStub(tB);
    expect((await tenantB.reserveTenantBytes({ reservationId: "s128-f-collide", utcDay: DAY, expectedBytes: "3000", dailyTransferLimitBytes: "100000", accessMode: "DASHBOARD_PREVIEW" })).decision).toBe("ALLOW");
    expect((await grant.markStreamStarted("s128-f-collide")).decision).toBe("MARKED");
    expect(await grant.listStreamStartedReservationIds()).toEqual([
      { reservationId: "s128-f-collide", tenantId },
    ]);
    const after = Date.now();

    const res = await runReclaimSweep(wrappedEnv(), after + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 2, grantReleased: 0, tenantReleased: 1, failed: 0 });
    // A protected (still reserved, still billable); B reclaimed.
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenantB.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenantB.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await tenant.settleTenantBytes({ reservationId: "s128-f-collide", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
    expect((await tenantB.settleTenantBytes({ reservationId: "s128-f-collide", bytesForwarded: "3000", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });
});
