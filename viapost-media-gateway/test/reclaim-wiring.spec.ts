// Slice 124 — TenantQuotaDO orphan-reclaim WIRING (Slice 122 design, Option A;
// test-first). Slice 122 landed the service fix (pre-protect intent-backed
// Tenant rows + passthrough report in `reclaimOrphanedBoth`) but that path
// still had NO production caller (Slice 113 dead-path inventory). This slice
// wires it into the cron:
//
//   index.ts scheduled(): drainPendingIntents(env) FIRST, then
//   runReclaimSweep(env) — drain-first ordering (Slice 122 §4) so
//   intent-backed Tenant legs settle before any reclaim scan sees them.
//   Reuses the existing wrangler.jsonc `*/5 * * * *` cron (no config edit).
//
//   byte-quota-service `runReclaimSweep(env, nowMs = Date.now())` mirrors
//   drainPendingIntents' walk EXACTLY (versionsForDispatcher ->
//   SHARD_COUNT_BY_VERSION shards -> ShardAllocatorDO.listGroups() ->
//   per-group), but per group it discovers tenants via the NEW read-only
//   GrantGroupDO.listTenantIds() RPC and calls the Slice 122
//   `reclaimOrphanedBoth(env, group, tenantId, nowMs)` per (group, tenant).
//   Discovery is needed because pure orphans (no intent) have no tenantId
//   reachable from the Worker today — drain discovers tenants only via
//   pending intents.
//
// Failure containment mirrors the drain precedent: enumeration failures
// (listGroups / listTenantIds) are swallowed and the sweep continues —
// drain does `.catch(() => [])` with NO event for exactly those two RPCs;
// the per-intent delivery failure is the only drain site that logErrors
// (media.settlement.dispatcher_failed), and that event's payload is
// intent-shaped (reservationId/bytesForwarded/completion), so per-tenant
// reclaim failures do NOT reuse it and NO new event name is introduced
// (event-catalog completeness would require a catalog update). Sweep
// failures are counted in the returned `failed` instead.
//
// Harness mirrors byte-quota-reclaim-filter.spec.ts (Slice 122): real
// GrantGroupDO + TenantQuotaDO via miniflare `env`, initGroup + createGrant,
// same reservationId on both legs, DO names per the service's own derivation
// (v{v}:s{s}:g{g}, tenant:{tenantId}:quota). The ShardAllocator listing is
// stubbed (Slice 35 dispatcher-stub idiom, event-catalog-completeness.spec.ts)
// so the sweep walks one v1:s0 group list deterministically instead of
// instantiating empty v2/v3 allocator DOs; Grant/Tenant namespaces delegate
// to the real env except where a cell injects a throwing stub. The reclaim
// clock is injectable via runReclaimSweep's nowMs (same seam as
// reclaimOrphanedBoth); scheduled() itself is pinned with a fully-stubbed
// thin cell because its real clock cannot be backdated past the 60s TTL.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import {
  runReclaimSweep,
  drainPendingIntents,
  markStreamStartedBoth,
} from "../src/services/byte-quota-service";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

type GrantApi = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string; tenantId?: string }): Promise<{ decision: string }>;
  markStreamStarted(id: string): Promise<{ decision: string }>;
  sweepStaleStreamStarted(nowMs: number, maxMs: number, marginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }>;
  pendingSettlementIntents(): Promise<{ reservationId: string; tenantId: string }[]>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
  listTenantIds(): Promise<string[]>;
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

describe("Slice 124: reclaim sweep wiring (cron scheduled -> runReclaimSweep, real DOs)", () => {
  let seat = 12400;
  let groupId: number;
  let tenantId: string;
  let fp: string;
  let group: { deliveryVersion: number; shardId: number; groupId: number };
  let grant: GrantApi;
  let tenant: TenantApi;
  // Groups the stubbed v1:s0 allocator reports for the sweep/drain walk.
  let sweepGroups: number[];
  // Group DO name whose listTenantIds() throws (corrupt-group cell).
  let corruptGroupName: string | null;

  const grantStub = (name: string) => env.GRANT_GROUP.getByName(name) as unknown as GrantApi;
  const tenantStub = (t: string) => env.TENANT_QUOTA.getByName(`tenant:${t}:quota`) as unknown as TenantApi;

  /** Real Grant/Tenant DOs; allocator listing stubbed per test assignment. */
  function wrappedEnv(): GatewayEnv {
    return {
      ACTIVE_DELIVERY_VERSION: "1",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => ({
          listGroups: async () => (name === "v1:s0" ? sweepGroups : []),
        }),
      },
      GRANT_GROUP: {
        getByName: (name: string) =>
          corruptGroupName === name
            ? {
                listTenantIds: async () => {
                  throw new Error("corrupt group");
                },
                pendingSettlementIntents: async () => [],
              }
            : env.GRANT_GROUP.getByName(name),
      },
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

  beforeEach(async () => {
    seat++;
    groupId = seat;
    tenantId = `reclaim124-${seat}`;
    fp = `fp-reclaim124-${seat}`;
    group = { deliveryVersion: 1, shardId: 0, groupId };
    sweepGroups = [groupId];
    corruptGroupName = null;
    grant = await makeGroup(groupId, tenantId, fp);
    tenant = tenantStub(tenantId);
  });

  // (a) Intent-less orphan past TTL: the sweep (not a direct
  // reclaimOrphanedBoth call) frees BOTH legs; settle-after proves the
  // Tenant row was actually released (RELEASED, not deleted).
  it("(a) sweep releases intent-less orphan past TTL on both legs; settle-after RELEASED", async () => {
    await reserveDashboardOn(grant, tenant, "s124-a-orphan", 4000, fp, tenantId);
    const after = Date.now();
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("4000");

    const res = await runReclaimSweep(wrappedEnv(), after + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 1, tenantReleased: 1, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("0");
    expect((await tenant.settleTenantBytes({ reservationId: "s124-a-orphan", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });

  // (b) Crash-window-1 intent-backed orphan through the WIRING: sweep must
  // NOT reclaim it (Slice 122 pre-protect intact end-to-end — neither leg
  // released, counters still reserved on overall AND provider), and the
  // intent must still bill via drainPendingIntents afterwards.
  it("(b) intent-backed orphan (crash-window-1): sweep does not reclaim, drain still bills", async () => {
    expect((await grant.reserveGrantBytes({ reservationId: "s124-b-crash1", grantFingerprint: fp, expectedBytes: "4000", byteLimit: null, accessMode: "PROVIDER_FETCH", tenantId })).decision).toBe("ALLOW");
    expect((await tenant.reserveTenantBytes({ reservationId: "s124-b-crash1", utcDay: DAY, expectedBytes: "4000", dailyTransferLimitBytes: "100000", accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision).toBe("ALLOW");
    expect((await grant.markStreamStarted("s124-b-crash1")).decision).toBe("MARKED");
    // Tenant leg deliberately NEVER marked (crash between the two marks).
    const sweep = await grant.sweepStaleStreamStarted(Date.now() + MAX_MS + MARGIN_MS, MAX_MS, MARGIN_MS, DAY, "tiktok");
    expect(sweep.settled).toContain("s124-b-crash1");

    const res = await runReclaimSweep(wrappedEnv(), Date.now() + 10 * TTL_MS);
    expect(res.tenantReleased).toBe(0);
    expect(res.grantReleased).toBe(0);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("4000");

    const drained = await drainPendingIntents(wrappedEnv());
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (c) Stream-started past TTL: untouched by the sweep on both legs.
  it("(c) stream-started past TTL: sweep leaves both legs untouched", async () => {
    await reserveDashboardOn(grant, tenant, "s124-c-started", 4000, fp, tenantId);
    await markStreamStartedBoth(env as unknown as GatewayEnv, group, tenantId, "s124-c-started");

    const res = await runReclaimSweep(wrappedEnv(), Date.now() + 10 * TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 0, failed: 0 });
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe("4000");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe("4000");
  });

  // (d1) Tenant discovery: distinct sorted set from grants in storage
  // (snapshot/journal-recovered GrantRecords) UNION outstanding
  // reservations' tenant_id. Seeds: grants for tenant-a (x2 grants),
  // tenant-m, tenant-z (grant-only, no reservation); outstanding
  // reservations for tenant-a, tenant-m, and tenant-x (reservation-only
  // tenant on tenant-a's grant — the low-level RPC accepts tenantId
  // independently). Exact expected set, sorted: [a, m, x, z] (s124- names).
  it("(d1) listTenantIds: exact distinct sorted set across grants + outstanding reservations", async () => {
    seat++;
    const g = seat;
    const tA = `s124-a-${g}`;
    const tM = `s124-m-${g}`;
    const tX = `s124-x-${g}`;
    const tZ = `s124-z-${g}`;
    const gApi = await makeGroup(g, tA, `fp124-a1-${g}`);
    expect((await gApi.createGrant(grantRecord(`fp124-a2-${g}`, tA))).status).toBe("CREATED");
    expect((await gApi.createGrant(grantRecord(`fp124-m-${g}`, tM))).status).toBe("CREATED");
    expect((await gApi.createGrant(grantRecord(`fp124-z-${g}`, tZ))).status).toBe("CREATED");

    await reserveDashboardOn(gApi, tenantStub(tA), `s124-d1-a-${g}`, 1000, `fp124-a1-${g}`, tA);
    await reserveDashboardOn(gApi, tenantStub(tM), `s124-d1-m-${g}`, 1000, `fp124-m-${g}`, tM);
    await reserveDashboardOn(gApi, tenantStub(tX), `s124-d1-x-${g}`, 1000, `fp124-a1-${g}`, tX);

    expect(await gApi.listTenantIds()).toEqual([tA, tM, tX, tZ]);
    // Deterministic: a second read returns the identical ordering.
    expect(await gApi.listTenantIds()).toEqual([tA, tM, tX, tZ]);
  });

  // (d2) Empty group -> empty set.
  it("(d2) listTenantIds on an empty group returns []", async () => {
    seat++;
    const gApi = grantStub(`v1:s0:g${seat}`);
    await gApi.initGroup(seat, 1, 0, 64);
    expect(await gApi.listTenantIds()).toEqual([]);
  });

  // (d3) Read-only: counters identical before/after the RPC on BOTH legs,
  // and a subsequent settle still bills (RPC released/marked nothing).
  it("(d3) listTenantIds is read-only: counters unchanged, settle still bills afterwards", async () => {
    await reserveDashboardOn(grant, tenant, "s124-d3-ro", 4000, fp, tenantId);
    const tenantReservedBefore = (await tenant.tenantByteTotals(DAY)).reservedBytes;
    const grantReservedBefore = (await grant.grantByteTotals(fp)).reservedBytes;

    expect(await grant.listTenantIds()).toEqual([tenantId]);
    expect((await tenant.tenantByteTotals(DAY)).reservedBytes).toBe(tenantReservedBefore);
    expect((await grant.grantByteTotals(fp)).reservedBytes).toBe(grantReservedBefore);

    expect((await tenant.settleTenantBytes({ reservationId: "s124-d3-ro", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await tenant.tenantByteTotals(DAY)).usedBytes).toBe("4000");
  });

  // (e) Thin scheduled()-wiring pin (Slice 35/82 stub-env precedent): with a
  // fully stubbed env, scheduled() must run the drain walk BEFORE the
  // reclaim sweep touches the group, and the sweep must actually call the
  // Slice 122 reclaim path (grant + tenant scans). Real-DO behaviour of the
  // sweep itself is pinned by (a)-(c)/(f); scheduled()'s real clock cannot
  // be backdated past TTL, hence the stub for wiring order only.
  it("(e) scheduled() runs drain before reclaim sweep and invokes the reclaim path", async () => {
    const order: string[] = [];
    const stubEnv = {
      ACTIVE_DELIVERY_VERSION: "2",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => ({
          listGroups: async () => (name === "v2:s0" ? [880124] : []),
        }),
      },
      GRANT_GROUP: {
        getByName: () => ({
          pendingSettlementIntents: async () => {
            order.push("pending");
            return [];
          },
          listTenantIds: async () => {
            order.push("listTenantIds");
            return ["tenant-124"];
          },
          reclaimOrphanedReservations: async () => {
            order.push("grantReclaim");
            return { released: ["r124"] };
          },
          markTenantSettled: async () => ({ decision: "MARKED" }),
        }),
      },
      TENANT_QUOTA: {
        getByName: () => ({
          settleTenantBytes: async () => ({ decision: "SETTLED" }),
          markTenantStreamStarted: async () => ({ decision: "MARKED" }),
          reclaimOrphanedTenantReservations: async () => {
            order.push("tenantReclaim");
            return { released: ["r124"] };
          },
        }),
      },
    } as unknown as GatewayEnv;

    await (worker as unknown as {
      scheduled: (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void>;
    }).scheduled({}, stubEnv, {});

    const drainIdx = order.indexOf("pending");
    const discoveryIdx = order.indexOf("listTenantIds");
    expect(drainIdx).toBeGreaterThanOrEqual(0);
    expect(discoveryIdx).toBeGreaterThan(drainIdx); // drain FIRST (Slice 122 ordering)
    expect(order).toContain("grantReclaim");
    expect(order).toContain("tenantReclaim");
  });

  // (f) Failure containment at GROUP level: group2's discovery RPC throws
  // (corrupt group) and an empty group sits in the walk — group1 and
  // group3 orphans are still swept, group2's orphan is untouched, the
  // sweep RESOLVES (never throws to scheduled()), failed counts the
  // corrupt group exactly once. Groups walk order: [g1, gEmpty, g2, g3].
  it("(f) corrupt group2 discovery throws: g1/g3 still swept, sweep resolves, failed=1", async () => {
    const mk = async (suffix: string, id: string) => {
      seat++;
      const g = seat;
      const t = `s124-f-${suffix}-${g}`;
      const f = `fp124-f-${suffix}-${g}`;
      const gApi = await makeGroup(g, t, f);
      const tApi = tenantStub(t);
      await reserveDashboardOn(gApi, tApi, id, 4000, f, t);
      return { g, t, tApi };
    };
    const g1 = await mk("g1", "s124-f-g1");
    const g3 = await mk("g3", "s124-f-g3");
    seat++;
    const g2 = await mk("g2", "s124-f-g2");
    seat++;
    const gEmpty = seat;
    await grantStub(`v1:s0:g${gEmpty}`).initGroup(gEmpty, 1, 0, 64);

    sweepGroups = [g1.g, gEmpty, g2.g, g3.g];
    corruptGroupName = `v1:s0:g${g2.g}`;

    const res = await runReclaimSweep(wrappedEnv(), Date.now() + TTL_MS);
    expect(res).toEqual({ groups: 4, tenants: 2, grantReleased: 2, tenantReleased: 2, failed: 1 });
    expect((await g1.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await g3.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("0");
    expect((await g2.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("4000"); // contained, untouched
  });

  // (g) Failure containment at TENANT level: reclaimOrphanedBoth throws
  // synchronously for the first tenant (getByName throws before any RPC —
  // the one throw shape reclaimOrphanedBoth does not swallow internally);
  // the sweep must catch per-(group,tenant), count it, and still sweep the
  // second tenant. Fully stubbed (throw injection is not expressible on
  // real DO stubs).
  it("(g) per-tenant reclaim throw is contained: other tenant still swept, failed=1", async () => {
    let grantGetCalls = 0;
    const stubEnv = {
      ACTIVE_DELIVERY_VERSION: "1",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => ({
          listGroups: async () => (name === "v1:s0" ? [880124] : []),
        }),
      },
      GRANT_GROUP: {
        getByName: () => {
          grantGetCalls++;
          if (grantGetCalls === 2) throw new Error("stub boom"); // first per-tenant reclaim
          return {
            pendingSettlementIntents: async () => [],
            listTenantIds: async () => ["tenant-bad-124", "tenant-good-124"],
            reclaimOrphanedReservations: async () => ({ released: [] }),
            markTenantSettled: async () => ({ decision: "MARKED" }),
          };
        },
      },
      TENANT_QUOTA: {
        getByName: () => ({
          markTenantStreamStarted: async () => ({ decision: "MARKED" }),
          reclaimOrphanedTenantReservations: async () => ({ released: ["ok"] }),
          settleTenantBytes: async () => ({ decision: "SETTLED" }),
        }),
      },
    } as unknown as GatewayEnv;

    const res = await runReclaimSweep(stubEnv, Date.now() + TTL_MS);
    expect(res).toEqual({ groups: 1, tenants: 1, grantReleased: 0, tenantReleased: 1, failed: 1 });
  });
});
