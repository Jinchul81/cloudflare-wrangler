// Slice 136 — scheduled() drainPendingIntents failure-isolation +
// poison-intent characterization (audit-first).
//
// Audit shape (byte-quota-service.ts drainPendingIntents :365-437):
//   versionsForDispatcher -> shards -> ShardAllocatorDO.listGroups()
//   (.catch -> []) -> per group GrantGroupDO.pendingSettlementIntents()
//   (.catch -> []) -> per intent, inside ONE span:
//     try { TenantQuotaDO.settleTenantBytes; markTenantSettled; delivered++;
//           UNCERTAIN -> logEvent media.settlement.uncertain }
//     catch { logError media.settlement.dispatcher_failed; failed++ }
//   The per-intent catch means a throwing delivery never blocks later
//   intents in the same sweep. Enumeration REJECTIONS (listGroups /
//   pendingSettlementIntents) are swallowed to [] and the walk continues.
//   What was NOT isolated pre-slice: synchronous throws from the ?
//   namespace getByName calls themselves (shard allocator :374, grant
//   group :377) and synchronous throws from the two enumeration RPCs —
//   those escape the .catch(() => []) shape and abort the whole sweep,
//   propagating to scheduled() (runReclaimSweep, Slice 124, already
//   wraps exactly those shapes per-shard/per-group). Cells (i-b)/(i-c)
//   pin that defect RED; the fix mirrors runReclaimSweep containment.
//
// Intent record shape (grant-group.ts settlement_intents :183-192):
//   reservation_id, tenant_id, utc_day, bytes_forwarded, completion,
//   provider_id, settled_at, tenant_settled — NO attempts column, NO
//   nextRetryAt, NO dead-letter. Backoff is group-level only: while any
//   intent is pending the DO alarm re-arms at now+60s (ALARM_PENDING_RETRY_MS,
//   nextAlarmDue :944-945, Slice 132 +60s re-arm semantics) and the cron
//   re-drains every 5 minutes. A failed delivery therefore retries on
//   the next sweep with no per-intent field advancing — cells (ii-a)/
//   (ii-b) pin that retention exactly and flag it; no schema/mechanism
//   exists to wire (brief fix (c) precondition), so no fix is attempted.
//
// Terminal-reservation delivery (tenant-quota.ts settleTenantBytes
// :248-279) returns decisions, never throws, for SETTLED / RELEASED /
// NOT_FOUND rows — and drain IGNORES the decision, always acking via
// markTenantSettled. Cell (iii) pins ack-clean (no error-loop) for all
// three terminal shapes, including the silently-forfeited NOT_FOUND.
//
// Harness mirrors reclaim-wiring.spec.ts (Slice 124): real GrantGroupDO
// + TenantQuotaDO via miniflare env (seat base 13600), allocator listing
// stubbed to one v1:s0 group list, Grant/Tenant namespaces delegate to
// the real env except where a cell injects a throwing/recording wrapper.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

type GrantApi = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(g: GrantRecord): Promise<{ status: string }>;
  recordSettlementIntent(args: {
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: string;
    providerId?: string | null;
  }): Promise<{ decision: string }>;
  pendingSettlementIntents(): Promise<{
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: string;
    providerId: string | null;
  }[]>;
};

type TenantApi = {
  reserveTenantBytes(i: { reservationId: string; utcDay: string; expectedBytes: string; dailyTransferLimitBytes: string | null; accessMode: string; providerId?: string | null; providerByteBudget?: string | null }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  releaseTenantReservation(id: string): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
};

const DAY = "2026-12-08";

describe("Slice 136: drainPendingIntents failure isolation (real DOs + deterministic stubs)", () => {
  let seat = 13600;
  let sweepGroups: number[];
  let grantThrowName: string | null;
  let allocatorThrowName: string | null;
  let tenantWrap: ((name: string, real: TenantApi) => unknown) | null;

  const grantStub = (name: string) => env.GRANT_GROUP.getByName(name) as unknown as GrantApi;
  const tenantStub = (t: string) => env.TENANT_QUOTA.getByName(`tenant:${t}:quota`) as unknown as TenantApi;

  function wrappedEnv(): GatewayEnv {
    return {
      ACTIVE_DELIVERY_VERSION: "1",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => {
          if (name === allocatorThrowName) throw new Error("allocator stub boom");
          return {
            listGroups: async () => (name === "v1:s0" ? sweepGroups : []),
          };
        },
      },
      GRANT_GROUP: {
        getByName: (name: string) => {
          if (name === grantThrowName) throw new Error("grant group stub boom");
          return env.GRANT_GROUP.getByName(name);
        },
      },
      TENANT_QUOTA: {
        getByName: (name: string) => {
          const real = env.TENANT_QUOTA.getByName(name) as unknown as TenantApi;
          return tenantWrap ? tenantWrap(name, real) : real;
        },
      },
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

  /** Fresh group + grant + tenant triple (Slice 124 makeGroup idiom). */
  async function mkGroup(suffix: string): Promise<{
    g: number; t: string; f: string; gApi: GrantApi; tApi: TenantApi;
  }> {
    seat++;
    const g = seat;
    const t = `s136-${suffix}-${g}`;
    const f = `fp136-${suffix}-${g}`;
    const gApi = grantStub(`v1:s0:g${g}`);
    await gApi.initGroup(g, 1, 0, 64);
    expect((await gApi.createGrant(grantRecord(f, t))).status).toBe("CREATED");
    return { g, t, f, gApi, tApi: tenantStub(t) };
  }

  async function reserveTenant(tApi: TenantApi, id: string, size: number): Promise<void> {
    expect((await tApi.reserveTenantBytes({
      reservationId: id, utcDay: DAY, expectedBytes: String(size),
      dailyTransferLimitBytes: "100000000", accessMode: "DASHBOARD_PREVIEW",
    })).decision).toBe("ALLOW");
  }

  async function seedIntent(gApi: GrantApi, id: string, t: string, bytes: string): Promise<void> {
    expect((await gApi.recordSettlementIntent({
      reservationId: id, tenantId: t, utcDay: DAY, bytesForwarded: bytes,
      completion: "COMPLETED", providerId: null,
    })).decision).toBe("RECORDED");
  }

  beforeEach(() => {
    sweepGroups = [];
    grantThrowName = null;
    allocatorThrowName = null;
    tenantWrap = null;
    // Drain failure paths logError per failed intent — silence console.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  // (i-a) Cross-group DELIVERY isolation: group2's tenant delivery throws
  // on every attempt; group1 + group3 intents still drain in the same
  // sweep, the sweep resolves, counts exact, group2 intent retained.
  it("(i-a) group2 tenant delivery throws: g1+g3 drained same sweep, resolves, {delivered:2, failed:1}, g2 retained", async () => {
    const g1 = await mkGroup("g1");
    const g2 = await mkGroup("g2");
    const g3 = await mkGroup("g3");
    await reserveTenant(g1.tApi, "s136-ia-g1", 1000);
    await seedIntent(g1.gApi, "s136-ia-g1", g1.t, "1000");
    await reserveTenant(g2.tApi, "s136-ia-g2", 2000);
    await seedIntent(g2.gApi, "s136-ia-g2", g2.t, "2000");
    await reserveTenant(g3.tApi, "s136-ia-g3", 3000);
    await seedIntent(g3.gApi, "s136-ia-g3", g3.t, "3000");
    sweepGroups = [g1.g, g2.g, g3.g];

    const badTenantName = `tenant:${g2.t}:quota`;
    tenantWrap = (name, real) =>
      name === badTenantName
        ? { settleTenantBytes: async () => { throw new Error("tenant stub boom"); } }
        : real;

    const drained = await drainPendingIntents(wrappedEnv());
    expect(drained).toEqual({ delivered: 2, failed: 1 });
    expect((await g1.tApi.tenantByteTotals(DAY)).usedBytes).toBe("1000");
    expect((await g3.tApi.tenantByteTotals(DAY)).usedBytes).toBe("3000");
    expect((await g1.gApi.pendingSettlementIntents())).toEqual([]);
    expect((await g3.gApi.pendingSettlementIntents())).toEqual([]);
    // g2: delivery never reached the real DO — reserved intact, intent pending.
    expect((await g2.tApi.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await g2.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("2000");
    expect((await g2.gApi.pendingSettlementIntents()).map((i) => i.reservationId)).toEqual(["s136-ia-g2"]);
  });

  // (i-b) DEFECT (a) RED cell: group2's GRANT_GROUP.getByName throws
  // synchronously (the shape .catch(() => []) cannot reach, because the
  // throw happens before pendingSettlementIntents is ever invoked).
  // Drain must isolate per group like runReclaimSweep: g1+g3 drained,
  // sweep resolves. Enumeration failures are not counted in `failed`
  // (existing drain swallow semantics: no count, no event).
  it("(i-b) group2 GRANT_GROUP.getByName sync-throws: g1+g3 still drained, sweep resolves, {delivered:2, failed:0}", async () => {
    const g1 = await mkGroup("g1");
    const g2 = await mkGroup("g2");
    const g3 = await mkGroup("g3");
    await reserveTenant(g1.tApi, "s136-ib-g1", 1000);
    await seedIntent(g1.gApi, "s136-ib-g1", g1.t, "1000");
    await reserveTenant(g2.tApi, "s136-ib-g2", 2000);
    await seedIntent(g2.gApi, "s136-ib-g2", g2.t, "2000");
    await reserveTenant(g3.tApi, "s136-ib-g3", 3000);
    await seedIntent(g3.gApi, "s136-ib-g3", g3.t, "3000");
    sweepGroups = [g1.g, g2.g, g3.g];
    grantThrowName = `v1:s0:g${g2.g}`;

    const drained = await drainPendingIntents(wrappedEnv());
    expect(drained).toEqual({ delivered: 2, failed: 0 });
    expect((await g1.tApi.tenantByteTotals(DAY)).usedBytes).toBe("1000");
    expect((await g3.tApi.tenantByteTotals(DAY)).usedBytes).toBe("3000");
    expect((await g2.gApi.pendingSettlementIntents()).map((i) => i.reservationId)).toEqual(["s136-ib-g2"]);
  });

  // (i-c) DEFECT (a) shard-level RED cell: a middle shard's allocator
  // getByName throws synchronously before the v1 walk is reached
  // (versions walk desc [3,2,1]; v2:s5 is enumerated before v1:s0).
  // Drain must skip that shard and still drain the v1 group.
  it("(i-c) v2:s5 allocator getByName sync-throws: v1 group still drained same sweep, {delivered:1, failed:0}", async () => {
    const g1 = await mkGroup("g1");
    await reserveTenant(g1.tApi, "s136-ic-g1", 1000);
    await seedIntent(g1.gApi, "s136-ic-g1", g1.t, "1000");
    sweepGroups = [g1.g];
    allocatorThrowName = "v2:s5";

    const drained = await drainPendingIntents(wrappedEnv());
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    expect((await g1.tApi.tenantByteTotals(DAY)).usedBytes).toBe("1000");
  });

  // (ii-a) Poison intent FIRST in its group: later intents in the same
  // group are still attempted in the same sweep (no head-of-line block);
  // the poison intent is retained and re-attempted on the next sweep
  // with its record byte-identical — no attempts/nextRetryAt field
  // exists to advance (RPC surface pinned to exactly 6 fields).
  it("(ii-a) poison first in group: siblings drained same sweep, poison retained + re-attempted next sweep, record unchanged (no backoff field)", async () => {
    const grp = await mkGroup("poison");
    await reserveTenant(grp.tApi, "s136-iia-poison", 1000);
    await seedIntent(grp.gApi, "s136-iia-poison", grp.t, "1000");
    await reserveTenant(grp.tApi, "s136-iia-good1", 2000);
    await seedIntent(grp.gApi, "s136-iia-good1", grp.t, "2000");
    await reserveTenant(grp.tApi, "s136-iia-good2", 3000);
    await seedIntent(grp.gApi, "s136-iia-good2", grp.t, "3000");
    sweepGroups = [grp.g];

    const attempts: string[] = [];
    tenantWrap = (_name, real) => ({
      settleTenantBytes: async (i: { reservationId: string; bytesForwarded: string; completion: string }) => {
        attempts.push(i.reservationId);
        if (i.reservationId === "s136-iia-poison") throw new Error("poison stub boom");
        return real.settleTenantBytes(i);
      },
    });

    const drained1 = await drainPendingIntents(wrappedEnv());
    expect(drained1).toEqual({ delivered: 2, failed: 1 });
    expect(attempts).toEqual(["s136-iia-poison", "s136-iia-good1", "s136-iia-good2"]);
    expect((await grp.tApi.tenantByteTotals(DAY)).usedBytes).toBe("5000");

    const pendingBefore = await grp.gApi.pendingSettlementIntents();
    expect(pendingBefore.map((i) => i.reservationId)).toEqual(["s136-iia-poison"]);
    expect(Object.keys(pendingBefore[0]).sort()).toEqual(
      ["bytesForwarded", "completion", "providerId", "reservationId", "tenantId", "utcDay"],
    );

    attempts.length = 0;
    const drained2 = await drainPendingIntents(wrappedEnv());
    expect(drained2).toEqual({ delivered: 0, failed: 1 });
    expect(attempts).toEqual(["s136-iia-poison"]); // unbounded retry, next sweep
    expect(await grp.gApi.pendingSettlementIntents()).toEqual(pendingBefore); // nothing advanced
  });

  // (ii-b) Real-DO poison shape: malformed bytesForwarded makes the
  // Tenant leg's BigInt() throw inside its transaction — delivery
  // fails in drain's catch, intent retained across sweeps, sibling
  // drained, counters for the poison row untouched.
  it("(ii-b) real malformed-bytes poison: fails every sweep, retained, sibling drained, poison counters untouched", async () => {
    const grp = await mkGroup("badbytes");
    await reserveTenant(grp.tApi, "s136-iib-poison", 1000);
    await seedIntent(grp.gApi, "s136-iib-poison", grp.t, "garbage");
    await reserveTenant(grp.tApi, "s136-iib-good", 2000);
    await seedIntent(grp.gApi, "s136-iib-good", grp.t, "2000");
    sweepGroups = [grp.g];

    expect(await drainPendingIntents(wrappedEnv())).toEqual({ delivered: 1, failed: 1 });
    expect(await drainPendingIntents(wrappedEnv())).toEqual({ delivered: 0, failed: 1 });
    expect((await grp.gApi.pendingSettlementIntents()).map((i) => i.reservationId)).toEqual(["s136-iib-poison"]);
    expect((await grp.tApi.tenantByteTotals(DAY)).usedBytes).toBe("2000");
    expect((await grp.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("1000");
  });

  // (iii-a) Terminal RELEASED tenant reservation: settleTenantBytes
  // returns RELEASED (never throws); drain ignores the decision and
  // acks the intent — drained clean, no error-loop, no billing.
  it("(iii-a) intent for RELEASED tenant reservation: acked clean {delivered:1, failed:0}, pending empty, nothing billed", async () => {
    const grp = await mkGroup("released");
    await reserveTenant(grp.tApi, "s136-iiia-rel", 4000);
    expect((await grp.tApi.releaseTenantReservation("s136-iiia-rel")).decision).toBe("RELEASED");
    await seedIntent(grp.gApi, "s136-iiia-rel", grp.t, "4000");
    sweepGroups = [grp.g];

    expect(await drainPendingIntents(wrappedEnv())).toEqual({ delivered: 1, failed: 0 });
    expect(await grp.gApi.pendingSettlementIntents()).toEqual([]);
    expect((await grp.tApi.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await grp.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (iii-b) Terminal SETTLED (idempotent re-delivery, no double-bill)
  // and NOT_FOUND (no tenant row at all — also acked clean, bytes
  // forfeited). Both drain in one sweep with zero failures.
  it("(iii-b) intent for SETTLED reservation + intent with no tenant row (NOT_FOUND): both acked clean, used billed exactly once", async () => {
    const grp = await mkGroup("terminal");
    await reserveTenant(grp.tApi, "s136-iiib-settled", 1500);
    expect((await grp.tApi.settleTenantBytes({
      reservationId: "s136-iiib-settled", bytesForwarded: "1500", completion: "COMPLETED",
    })).decision).toBe("SETTLED");
    await seedIntent(grp.gApi, "s136-iiib-settled", grp.t, "1500");
    // No tenant reservation row for this id — settle returns NOT_FOUND.
    await seedIntent(grp.gApi, "s136-iiib-ghost", grp.t, "2500");
    sweepGroups = [grp.g];

    expect(await drainPendingIntents(wrappedEnv())).toEqual({ delivered: 2, failed: 0 });
    expect(await grp.gApi.pendingSettlementIntents()).toEqual([]);
    expect((await grp.tApi.tenantByteTotals(DAY)).usedBytes).toBe("1500"); // once, not twice
    expect((await grp.tApi.tenantByteTotals(DAY)).reservedBytes).toBe("0");
  });

  // (iv) Ordering: intents of one tenant are delivered in seeded order
  // (pendingSettlementIntents ORDER BY settled_at ASC, drain preserves
  // the snapshot sequence verbatim).
  it("(iv) ordering: same-tenant intents delivered in seeded order (recorded call sequence)", async () => {
    const grp = await mkGroup("order");
    await reserveTenant(grp.tApi, "s136-iv-r1", 1000);
    await seedIntent(grp.gApi, "s136-iv-r1", grp.t, "1000");
    await reserveTenant(grp.tApi, "s136-iv-r2", 2000);
    await seedIntent(grp.gApi, "s136-iv-r2", grp.t, "2000");
    await reserveTenant(grp.tApi, "s136-iv-r3", 3000);
    await seedIntent(grp.gApi, "s136-iv-r3", grp.t, "3000");
    sweepGroups = [grp.g];

    const snapshot = (await grp.gApi.pendingSettlementIntents()).map((i) => i.reservationId);
    expect(snapshot).toEqual(["s136-iv-r1", "s136-iv-r2", "s136-iv-r3"]);

    const calls: string[] = [];
    tenantWrap = (_name, real) => ({
      settleTenantBytes: async (i: { reservationId: string; bytesForwarded: string; completion: string }) => {
        calls.push(i.reservationId);
        return real.settleTenantBytes(i);
      },
    });

    expect(await drainPendingIntents(wrappedEnv())).toEqual({ delivered: 3, failed: 0 });
    expect(calls).toEqual(["s136-iv-r1", "s136-iv-r2", "s136-iv-r3"]);
    expect((await grp.tApi.tenantByteTotals(DAY)).usedBytes).toBe("6000");
  });
});
