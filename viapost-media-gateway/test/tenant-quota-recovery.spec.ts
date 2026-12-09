// Slice 140 — TenantQuotaDO eviction/recovery EQUIVALENCE pins (audit-first).
//
// Audit basis (src/durable-objects/tenant-quota.ts, 473 lines, read fully):
// - STORAGE MODEL: read-through DO-SQLite with NO in-memory shadow state.
//   The class declares zero mutable fields (no Map, no scalar counters, no
//   cache): every method runs `transactionSync` and SELECTs its rows from
//   SQLite on each call (`totalsRow` :370-378, `reservationRow` :380-418).
//   State classes, all durable rows in three tables created in the
//   constructor (:108-143):
//     tenant_byte_totals       — overall (provider_id='') and provider
//                                counters as STORED scalars used_bytes /
//                                reserved_bytes (TEXT, recomputed never;
//                                mutated in place by reserve/settle/
//                                release/reclaim inside the same tx).
//     tenant_byte_reservations — one row per reservationId incl.
//                                expected_bytes, settled_bytes, completion,
//                                released, daily_limit, access_mode,
//                                provider_id, policy revisions,
//                                provider_byte_budget, created_at,
//                                expires_at (= created_at + 60_000, :237),
//                                stream_started_at.
//     tenant_policy            — singleton current policy row (:455-472).
// - HYDRATION: there is none to diverge. The constructor (:106-161) is
//   SYNCHRONOUS schema-only work — CREATE TABLE IF NOT EXISTS x3 + index,
//   then swallowed duplicate-column ALTERs for additive columns. No
//   blockConcurrencyWhile, no recover()/replay, no alarm(). A fresh
//   instance serves RPCs straight against the persisted tables.
// - DIVERGENCE vs the Grant leg (slice96): GrantGroupDO keeps an in-memory
//   `grants` Map that MUST be rebuilt by constructor snapshot+journal
//   replay inside blockConcurrencyWhile (grant-group.ts:116-202), which is
//   why slice96 needed recovery-equivalence pins — and why its lazy
//   expiry flip (memory-only, never journaled) is a proven divergence
//   class there. TenantQuotaDO has no shadow copy and no journal: the
//   SQL write IS the state, committed in the same transactionSync as the
//   decision. Eviction discards only the JS heap, which holds nothing.
//   Byte-equal survival is therefore expected BY CONSTRUCTION; these pins
//   exist so a future refactor (e.g. adding an in-memory cache, counters
//   recomputed from rows, or a shadow map) cannot silently break it
//   without a loud failure. (GrantGroupDO's own byte tables were already
//   in this same read-through category per slice96 §1.)
//
// HARNESS FIDELITY (same ceiling as slice96 §2): `evictDurableObject`
// (cloudflare:test, slice96 idiom) tears down the running instance; the
// next RPC via a re-acquired stub constructs a genuinely NEW TenantQuotaDO
// over the preserved durable storage. NO priming/setup call is made after
// eviction in any pin — the first post-eviction RPC is the probe itself.
// Graceful plugin eviction in one miniflare run; NOT a persistent-storage
// miniflare restart and NOT production-eviction proof.
//
// Deterministic: fresh DO per test (seat base 14000, slice113 harness
// pattern), real reserve/settle/release/markStreamStarted paths only for
// seeding, reclaim clock injected via nowMs, no sleeps. The direct-SQL
// peeks via runInDurableObject (slice96/106 idiom) are supplementary
// field-level assertions AFTER the behavioral probes, never instead of them.
import { describe, it, expect, beforeEach } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { PolicyState, TenantQuotaDO } from "../src/durable-objects/tenant-quota";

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
  applyPolicy(s: PolicyState): Promise<{ decision: string; applied: PolicyState | null }>;
  current(): Promise<PolicyState | null>;
};

const DAY = "2026-12-08";
// Hard-coded at tenant-quota.ts:237 (now + 60_000); restated deliberately
// (slice113 rationale): if the DO's TTL literal changes, pins fail loudly.
const TTL_MS = 60_000;
const HASH_A = "sha256:" + "a".repeat(64);
const HASH_B = "sha256:" + "b".repeat(64);

interface ReservationSqlRow {
  reservation_id: string;
  utc_day: string;
  provider_id: string;
  expected_bytes: string;
  settled_bytes: string | null;
  released: number;
  created_at: number;
  expires_at: number | null;
  stream_started_at: number | null;
}

describe("Slice 140: TenantQuotaDO eviction/recovery equivalence (evict -> new instance -> SQL read-through)", () => {
  let seat = 14000;
  let name: string;
  let api: TenantApi;

  beforeEach(() => {
    seat++;
    name = `tenant:quota-recovery140-${seat}:quota`;
    api = env.TENANT_QUOTA.getByName(name) as unknown as TenantApi;
  });

  function reserve(
    id: string,
    size: number,
    limit: string | null,
    extra: { accessMode?: string; providerId?: string; providerByteBudget?: string | null; day?: string } = {},
  ) {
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

  /** Slice96 idiom: tear down the instance; next RPC constructs a new one. */
  async function evictAndReacquire(): Promise<void> {
    const rawBefore = env.TENANT_QUOTA.getByName(name) as unknown as DurableObjectStub<TenantQuotaDO>;
    await evictDurableObject(rawBefore);
    api = env.TENANT_QUOTA.getByName(name) as unknown as TenantApi;
  }

  /** Supplementary direct-SQL row peek (slice96 runInDurableObject idiom). */
  async function peekReservation(id: string): Promise<ReservationSqlRow> {
    const raw = env.TENANT_QUOTA.getByName(name) as unknown as DurableObjectStub<TenantQuotaDO>;
    return runInDurableObject(raw, (_instance, state) => {
      const rows = state.storage.sql
        .exec(
          "SELECT reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, released, created_at, expires_at, stream_started_at FROM tenant_byte_reservations WHERE reservation_id = ?",
          id,
        )
        .toArray() as unknown as ReservationSqlRow[];
      return rows[0];
    });
  }

  // (a) Mixed seed (settled, released, provider in-flight, stream-started,
  // expired-unreclaimed, provider settled) -> evict -> every counter
  // (overall + each provider) reads byte-equal via the existing read
  // surface tenantByteTotals, and post-recovery admission boundaries move
  // by exactly those counters (strict->: sum == limit admits).
  it("[RECONSTRUCT-EQUIVALENT] (a) mixed-state counters byte-equal after eviction (overall + provider); admission boundaries preserved", async () => {
    // Settled dashboard: used 1800.
    expect((await reserve("rec-a-settled", 2000, "100000")).decision).toBe("ALLOW");
    expect((await api.settleTenantBytes({ reservationId: "rec-a-settled", bytesForwarded: "1800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    // Released dashboard: reserved freed, nothing billed.
    expect((await reserve("rec-a-released", 1500, "100000")).decision).toBe("ALLOW");
    expect((await api.releaseTenantReservation("rec-a-released")).decision).toBe("RELEASED");
    // Provider in-flight (tiktok): reserved 4000 on BOTH dimensions.
    expect(
      (await reserve("rec-a-prov", 4000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    // Stream-started dashboard in-flight: reserved 1000 overall.
    expect((await reserve("rec-a-started", 1000, "100000")).decision).toBe("ALLOW");
    expect((await api.markTenantStreamStarted("rec-a-started")).decision).toBe("MARKED");
    // Expired-unreclaimed orphan (expires_at <= probe clock, never reclaimed): reserved 500 overall.
    expect((await reserve("rec-a-orphan", 500, "100000")).decision).toBe("ALLOW");
    // Provider settled (youtube): used 700 on both dimensions.
    expect(
      (await reserve("rec-a-provset", 700, "100000", { accessMode: "PROVIDER_FETCH", providerId: "youtube", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    expect((await api.settleTenantBytes({ reservationId: "rec-a-provset", bytesForwarded: "700", completion: "COMPLETED" })).decision).toBe("SETTLED");

    const preOverall = { ...(await api.tenantByteTotals(DAY)) };
    const preTiktok = { ...(await api.tenantByteTotals(DAY, "tiktok")) };
    const preYoutube = { ...(await api.tenantByteTotals(DAY, "youtube")) };
    expect(preOverall).toEqual({ usedBytes: "2500", reservedBytes: "5500" }); // used 1800+700; reserved 4000+1000+500
    expect(preTiktok).toEqual({ usedBytes: "0", reservedBytes: "4000" });
    expect(preYoutube).toEqual({ usedBytes: "700", reservedBytes: "0" });

    // True instance teardown; NO priming call after this point.
    await evictAndReacquire();

    // First post-eviction RPCs are the read-surface probes themselves.
    expect(await api.tenantByteTotals(DAY)).toEqual(preOverall);
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual(preTiktok);
    expect(await api.tenantByteTotals(DAY, "youtube")).toEqual(preYoutube);

    // Admission still driven by the recovered counters, exactly:
    // overall used+reserved = 8000 -> 2001 over a 10000 limit denies, 2000 admits.
    expect((await reserve("rec-a-over", 2001, "10000")).decision).toBe("DENY_LIMIT");
    expect((await reserve("rec-a-exact", 2000, "10000")).decision).toBe("ALLOW");
    // provider tiktok used+reserved = 4000 -> 6001 over budget 10000 denies, 6000 admits.
    expect(
      (await reserve("rec-a-prov-over", 6001, "1000000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("DENY_LIMIT");
    expect(
      (await reserve("rec-a-prov-exact", 6000, "1000000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "2500", reservedBytes: "13500" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "10000" });
  });

  // (b) In-flight PROVIDER reservation settles exactly once post-recovery
  // and bills the FULL stored amount: UNCERTAIN ignores bytesForwarded and
  // bills expected_bytes (tenant-quota.ts:254) on overall AND provider
  // counters — only possible if expected_bytes/provider_id/utc_day rows
  // survived the new-instance construction intact.
  it("[RECONSTRUCT-EQUIVALENT] (b) in-flight provider reservation settles exactly once post-recovery, billing the full stored amount on both counters", async () => {
    expect(
      (await reserve("rec-b-prov", 4000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "4000" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "4000" });

    await evictAndReacquire();

    expect(
      (await api.settleTenantBytes({ reservationId: "rec-b-prov", bytesForwarded: "0", completion: "UNCERTAIN" })).decision,
    ).toBe("SETTLED");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "4000", reservedBytes: "0" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "4000", reservedBytes: "0" });

    // Exactly once: a second settle (different bytes) is a SETTLED no-op,
    // same-payload re-reserve observes terminal SETTLED, release too.
    expect(
      (await api.settleTenantBytes({ reservationId: "rec-b-prov", bytesForwarded: "9999", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");
    expect(
      (await reserve("rec-b-prov", 4000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("SETTLED");
    expect((await api.releaseTenantReservation("rec-b-prov")).decision).toBe("SETTLED");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "4000", reservedBytes: "0" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "4000", reservedBytes: "0" });
  });

  // (c) Stream-started reservation remains reclaim-EXCLUDED post-recovery:
  // the stored stream_started_at column (reclaim predicate
  // `stream_started_at IS NULL`, tenant-quota.ts:326) survives the new
  // instance, however far past expires_at the probe clock goes.
  it("[RECONSTRUCT-EQUIVALENT] (c) stream-started reservation still reclaim-excluded post-recovery (predicate field survives)", async () => {
    const before = Date.now();
    expect((await reserve("rec-c-started", 4000, "10000")).decision).toBe("ALLOW");
    const after = Date.now();
    expect((await api.markTenantStreamStarted("rec-c-started")).decision).toBe("MARKED");

    await evictAndReacquire();

    const near = await api.reclaimOrphanedTenantReservations(after + TTL_MS);
    expect(near.released).toEqual([]);
    const far = await api.reclaimOrphanedTenantReservations(Date.now() + 10 * TTL_MS);
    expect(far.released).toEqual([]);
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "4000" }); // untouched, never billed/freed

    // Supplementary field-level peek AFTER the behavioral probes.
    const row = await peekReservation("rec-c-started");
    expect(typeof row.stream_started_at).toBe("number");
    expect((row.stream_started_at as number) > 0).toBe(true);
    expect(row.expires_at).toBe(row.created_at + TTL_MS);
    expect(row.settled_bytes).toBeNull();
    expect(row.released).toBe(0);
    expect(row.utc_day).toBe(DAY);

    // The row is still live (exposure is reclaim-only): settle bills normally.
    expect(
      (await api.settleTenantBytes({ reservationId: "rec-c-started", bytesForwarded: "4000", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "4000", reservedBytes: "0" });
    expect(before).toBeLessThanOrEqual(after);
  });

  // (d) Released PROVIDER row still RELEASED on re-settle post-recovery:
  // released=1, settled_bytes IS NULL and provider_id must all survive —
  // a lost/rebuilt-empty reservations table would answer NOT_FOUND or
  // bill instead of RELEASED.
  it("[RECONSTRUCT-EQUIVALENT] (d) released row still RELEASED on re-settle / re-reserve / re-release post-recovery", async () => {
    expect(
      (await reserve("rec-d-released", 1500, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    expect((await api.releaseTenantReservation("rec-d-released")).decision).toBe("RELEASED");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "0" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "0" });

    await evictAndReacquire();

    expect(
      (await api.settleTenantBytes({ reservationId: "rec-d-released", bytesForwarded: "1500", completion: "COMPLETED" })).decision,
    ).toBe("RELEASED");
    expect(
      (await reserve("rec-d-released", 1500, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("RELEASED");
    expect((await api.releaseTenantReservation("rec-d-released")).decision).toBe("RELEASED");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "0" }); // never billed, never negative
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "0" });

    const row = await peekReservation("rec-d-released");
    expect(row.released).toBe(1);
    expect(row.settled_bytes).toBeNull();
    expect(row.provider_id).toBe("tiktok");
    expect(row.expected_bytes).toBe("1500");
  });

  // (e) Expired-but-unreclaimed rows remain reclaimable post-recovery:
  // stored expires_at (and stream_started_at IS NULL) survive, so a
  // post-eviction reclaim at >= expires_at releases exactly the orphans
  // (dashboard + provider), never bills, frees both counters exactly,
  // and leaves the stream-started row reserved. No reclaim runs before
  // eviction — the rows are genuinely unreclaimed at teardown.
  it("[RECONSTRUCT-EQUIVALENT] (e) expired-unreclaimed rows still reclaimable post-recovery; stream-started row spared; freed amounts exact", async () => {
    const before = Date.now();
    expect((await reserve("rec-e-orphan-dash", 3000, "100000")).decision).toBe("ALLOW");
    expect(
      (await reserve("rec-e-orphan-prov", 2000, "100000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })).decision,
    ).toBe("ALLOW");
    expect((await reserve("rec-e-started", 1000, "100000")).decision).toBe("ALLOW");
    expect((await api.markTenantStreamStarted("rec-e-started")).decision).toBe("MARKED");
    const after = Date.now();

    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "6000" });
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "2000" });

    await evictAndReacquire();

    // after >= every created_at, so after+TTL >= every expires_at.
    const { released } = await api.reclaimOrphanedTenantReservations(after + TTL_MS);
    expect([...released].sort()).toEqual(["rec-e-orphan-dash", "rec-e-orphan-prov"]); // set: no ORDER BY promised
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "1000" }); // only stream-started remains
    expect(await api.tenantByteTotals(DAY, "tiktok")).toEqual({ usedBytes: "0", reservedBytes: "0" });

    // Idempotent post-recovery: same probe again releases nothing.
    expect((await api.reclaimOrphanedTenantReservations(after + TTL_MS)).released).toEqual([]);
    // Reclaimed row retained as released=1: settle observes RELEASED, never bills.
    expect(
      (await api.settleTenantBytes({ reservationId: "rec-e-orphan-dash", bytesForwarded: "3000", completion: "COMPLETED" })).decision,
    ).toBe("RELEASED");

    // Predicate fields themselves survived (supplementary peek).
    const orphan = await peekReservation("rec-e-orphan-prov");
    expect(orphan.expires_at).toBe(orphan.created_at + TTL_MS);
    expect(orphan.stream_started_at).toBeNull();
    expect(orphan.released).toBe(1);
    const started = await peekReservation("rec-e-started");
    expect(typeof started.stream_started_at).toBe("number");
    expect(started.released).toBe(0);

    // Freed capacity is real post-recovery: 1000 still reserved, so exactly
    // 9000 more fits a 10000 limit (strict->), and 9001 would deny first.
    expect((await reserve("rec-e-over", 9001, "10000")).decision).toBe("DENY_LIMIT");
    expect((await reserve("rec-e-exact", 9000, "10000")).decision).toBe("ALLOW");
    expect(await api.tenantByteTotals(DAY)).toEqual({ usedBytes: "0", reservedBytes: "10000" });
    expect(before).toBeLessThanOrEqual(after);
  });

  // (f) Policy singleton (tenant_policy row) — the remaining state class
  // in this DO: applyPolicy -> evict -> current() byte-equal, and the
  // revision rule still reads the recovered row (DUPLICATE_OK / STALE /
  // APPLY), which an empty table could not produce.
  it("[RECONSTRUCT-EQUIVALENT] (f) tenant_policy singleton survives eviction; revision decisions read the recovered row", async () => {
    const policy: PolicyState = {
      platformPolicyRevision: 1,
      tenantPolicyVersion: 2,
      effectivePolicyHash: HASH_B,
      effectivePolicy: { mode: "x", limits: { dailyBytes: 10000 } },
      effectiveAt: "2026-12-08T00:00:00.000Z",
    };
    expect((await api.applyPolicy(policy)).decision).toBe("APPLY");
    const pre = await api.current();
    expect(pre).toEqual(policy);

    await evictAndReacquire();

    expect(await api.current()).toEqual(pre);
    expect((await api.applyPolicy(policy)).decision).toBe("DUPLICATE_OK");
    expect(
      (
        await api.applyPolicy({ ...policy, tenantPolicyVersion: 1 })
      ).decision,
    ).toBe("STALE");
    expect(
      (
        await api.applyPolicy({
          platformPolicyRevision: 2,
          tenantPolicyVersion: 1,
          effectivePolicyHash: HASH_A,
          effectivePolicy: { mode: "y" },
          effectiveAt: "2026-12-08T01:00:00.000Z",
        })
      ).decision,
    ).toBe("APPLY");
    expect((await api.current())?.platformPolicyRevision).toBe(2);
  });
});
