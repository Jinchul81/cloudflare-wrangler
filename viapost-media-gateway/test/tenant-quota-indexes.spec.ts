// Slice 196 — TenantQuotaDO index-coverage audit pins.
//
// Audit basis (src/durable-objects/tenant-quota.ts, read in full before
// writing; every SQL statement inventoried — see slice report):
// - tenant_policy: single row (id = 1 PK). SELECT/INSERT by PK equality.
// - tenant_byte_totals: PK (utc_day, provider_id). Every read/update is
//   full composite-PK equality (totalsRow + settle/release/reclaim UPDATEs).
// - tenant_byte_reservations: PK reservation_id. reserve dup-check,
//   settle, release, markTenantStreamStarted are all PK equality.
// - EXACTLY ONE query is not PK-equality: reclaimOrphanedTenantReservations
//   (:326) SELECT ... WHERE settled_bytes IS NULL AND released = 0
//   AND stream_started_at IS NULL AND expires_at IS NOT NULL
//   AND expires_at <= ?. The reservations table is NEVER purged (no DELETE
//   anywhere in the file; settled/released rows are retained), so this
//   cron-reclaim scan is O(all reservations ever) and grows without bound.
//   The one pre-existing index, idx_tenant_res_day (utc_day), is filtered
//   by NO query in this DO (utc_day never appears in a reservations WHERE)
//   and cannot serve the reclaim predicate.
//
// Fix (this slice): partial index idx_tenant_res_open_expires on
// (expires_at) WHERE the reclaim's open-row predicates — the GrantGroupDO
// idx_reservations_open precedent (:180) keyed on the reclaim's range
// column. The partial index contains only currently-open rows, so the
// reclaim SEARCH is bounded by open orphans, not history. A plain
// (expires_at) index would NOT bound growth: every historical row has a
// past expires_at and would match expires_at <= now.
//
// (196a) is the RED discriminator: written test-first against the
// pre-index tree, where idx_tenant_res_open_expires is absent from
// sqlite_master. (196b) evidences the planner change via test-only
// EXPLAIN QUERY PLAN through runInDurableObject (SCAN pre-fix, SEARCH
// post-fix). (196c) is a characterization anchor: byte-identical counter
// outcomes, green pre- and post-index, proving index creation changed no
// semantics. Harness mirrors Slice 191 / tenant-quota-reclaim idiom —
// real DO via env namespace, production mutators for semantic seeds;
// the EXPLAIN cell additionally seeds planner-only history rows via
// test-only SQL (no public API can fabricate settled history at scale).
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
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
  }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  releaseTenantReservation(id: string): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
  reclaimOrphanedTenantReservations(nowMs: number): Promise<{ released: string[] }>;
  markTenantStreamStarted(id: string): Promise<{ decision: string }>;
};

const DAY = "2026-12-09";
const TTL_MS = 60_000; // hard-coded at tenant-quota.ts reserve (now + 60_000)

function fresh(name: string): { raw: DurableObjectStub<TenantQuotaDO>; api: TenantApi } {
  const raw = env.TENANT_QUOTA.getByName(name) as unknown as DurableObjectStub<TenantQuotaDO>;
  return { raw, api: raw as unknown as TenantApi };
}

/** sqlite_master index rows for tenant_byte_reservations via runInDurableObject. */
async function indexRows(raw: DurableObjectStub<TenantQuotaDO>): Promise<{ name: string; sql: string | null }[]> {
  return runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql
      .exec("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tenant_byte_reservations'")
      .toArray() as unknown as { name: string; sql: string | null }[];
  });
}

function normalizedSql(row: { name: string; sql: string | null } | undefined): string {
  return (row?.sql ?? "").toLowerCase().replace(/\s+/g, " ");
}

describe("Slice 196 — TenantQuotaDO reclaim index", () => {
  it("(196a) index presence: sqlite_master carries idx_tenant_res_open_expires partial ON tenant_byte_reservations (expires_at) WHERE open predicates, and no other named index besides pre-existing idx_tenant_res_day", async () => {
    const { raw, api } = fresh("tenant:s196-index-presence:quota");
    // Any RPC constructs the DO (constructor schema block runs CREATE INDEX).
    expect(
      (await api.reserveTenantBytes({
        reservationId: "s196-presence-row",
        utcDay: DAY,
        expectedBytes: "100",
        dailyTransferLimitBytes: "10000",
        accessMode: "DASHBOARD_PREVIEW",
      })).decision,
    ).toBe("ALLOW");

    const rows = await indexRows(raw);
    // Named (sql NOT NULL) indexes: the TEXT PRIMARY KEY autoindex has sql NULL.
    const named = rows.filter((r) => r.sql !== null).map((r) => r.name).sort();
    // Pre-index tree (TDD RED): idx_tenant_res_open_expires is absent.
    expect(named).toEqual(["idx_tenant_res_day", "idx_tenant_res_open_expires"]);

    const idx = rows.find((r) => r.name === "idx_tenant_res_open_expires");
    expect(idx).toBeDefined();
    const sql = normalizedSql(idx);
    expect(sql).toContain("tenant_byte_reservations");
    expect(sql).toContain("(expires_at)");
    expect(sql).toContain("where settled_bytes is null and released = 0 and stream_started_at is null and expires_at is not null");
  });

  it("(196b) EXPLAIN QUERY PLAN: the reclaim SELECT SEARCHes idx_tenant_res_open_expires (no SCAN of tenant_byte_reservations)", async () => {
    const { raw, api } = fresh("tenant:s196-explain:quota");
    // One production-mutator row so the DO demonstrably exists.
    expect(
      (await api.reserveTenantBytes({
        reservationId: "s196-explain-seed",
        utcDay: DAY,
        expectedBytes: "100",
        dailyTransferLimitBytes: "100000000",
        accessMode: "DASHBOARD_PREVIEW",
      })).decision,
    ).toBe("ALLOW");

    // Planner-only history (test-only SQL): 1000 settled historical rows
    // (all with past expires_at — the unbounded-growth shape) plus open
    // rows on both sides of the probe. Semantics are pinned in (196c);
    // this cell only needs a table where SCAN vs SEARCH is cost-visible.
    const probe = Date.now(); // open orphans below expire at probe-1000; live opens at probe+60000
    await runInDurableObject(raw, (_instance, state) => {
      for (let i = 0; i < 1000; i++) {
        state.storage.sql.exec(
          "INSERT INTO tenant_byte_reservations (reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, released, access_mode, created_at, expires_at, stream_started_at) VALUES (?, ?, '', '100', '100', 0, 'DASHBOARD_PREVIEW', ?, ?, NULL)",
          `s196-hist-${i}`,
          DAY,
          probe - 120_000,
          probe - 60_000,
        );
      }
      for (let i = 0; i < 3; i++) {
        state.storage.sql.exec(
          "INSERT INTO tenant_byte_reservations (reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, released, access_mode, created_at, expires_at, stream_started_at) VALUES (?, ?, '', '100', NULL, 0, 'DASHBOARD_PREVIEW', ?, ?, NULL)",
          `s196-orphan-${i}`,
          DAY,
          probe - 61_000,
          probe - 1_000,
        );
      }
      state.storage.sql.exec(
        "INSERT INTO tenant_byte_reservations (reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, released, access_mode, created_at, expires_at, stream_started_at) VALUES (?, ?, '', '100', NULL, 0, 'DASHBOARD_PREVIEW', ?, ?, NULL)",
        "s196-live-open",
        DAY,
        probe,
        probe + TTL_MS,
      );
    });

    // Test-only EXPLAIN of the EXACT reclaim predicate (:326).
    const plan = await runInDurableObject(raw, (_instance, state) => {
      return state.storage.sql
        .exec(
          "EXPLAIN QUERY PLAN SELECT reservation_id, utc_day, provider_id, expected_bytes FROM tenant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
          probe,
        )
        .toArray() as unknown as { detail: string }[];
    });
    const detail = plan.map((r) => r.detail).join("\n");
    // Pre-index tree (TDD RED): detail is SCAN tenant_byte_reservations.
    expect(detail).toContain("idx_tenant_res_open_expires");
    expect(detail).not.toContain("SCAN tenant_byte_reservations");
  });

  it("(196c) characterization anchor: admission + settle + release + reclaim counters byte-identical (green pre/post-index)", async () => {
    const { api } = fresh("tenant:s196-anchor:quota");
    const reserve = (id: string, size: number, extra: { providerId?: string; providerByteBudget?: string } = {}) =>
      api.reserveTenantBytes({
        reservationId: id,
        utcDay: DAY,
        expectedBytes: String(size),
        dailyTransferLimitBytes: "100000",
        accessMode: extra.providerId ? "PROVIDER_FETCH" : "DASHBOARD_PREVIEW",
        ...(extra.providerId !== undefined ? { providerId: extra.providerId } : {}),
        ...(extra.providerByteBudget !== undefined ? { providerByteBudget: extra.providerByteBudget } : {}),
      });

    // Settle leg: 2000 reserved, 1800 billed.
    expect((await reserve("s196-settled", 2000)).decision).toBe("ALLOW");
    expect((await api.settleTenantBytes({ reservationId: "s196-settled", bytesForwarded: "1800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    // Release leg: 1500 reserved then freed unbilled.
    expect((await reserve("s196-released", 1500)).decision).toBe("ALLOW");
    expect((await api.releaseTenantReservation("s196-released")).decision).toBe("RELEASED");
    // Orphan leg (provider double-apply): 1000 on overall + tiktok counters.
    expect((await reserve("s196-orphan", 1000, { providerId: "tiktok", providerByteBudget: "10000" })).decision).toBe("ALLOW");
    // Stream-started leg: 500 reserved, never reclaimable.
    expect((await reserve("s196-started", 500)).decision).toBe("ALLOW");
    expect((await api.markTenantStreamStarted("s196-started")).decision).toBe("MARKED");

    const after = Date.now();
    const preOverall = await api.tenantByteTotals(DAY);
    expect(preOverall.usedBytes).toBe("1800");
    expect(preOverall.reservedBytes).toBe("1500"); // orphan 1000 + started 500
    const preProvider = await api.tenantByteTotals(DAY, "tiktok");
    expect(preProvider.usedBytes).toBe("0");
    expect(preProvider.reservedBytes).toBe("1000");

    // Reclaim-shaped read: only the orphan is past-TTL eligible.
    const { released } = await api.reclaimOrphanedTenantReservations(after + TTL_MS);
    expect(released).toEqual(["s196-orphan"]);

    const postOverall = await api.tenantByteTotals(DAY);
    expect(postOverall.usedBytes).toBe("1800"); // reclaim never bills
    expect(postOverall.reservedBytes).toBe("500"); // only stream-started remains
    const postProvider = await api.tenantByteTotals(DAY, "tiktok");
    expect(postProvider.usedBytes).toBe("0");
    expect(postProvider.reservedBytes).toBe("0");

    // Retained-row semantics + idempotence.
    expect((await api.settleTenantBytes({ reservationId: "s196-orphan", bytesForwarded: "1000", completion: "COMPLETED" })).decision).toBe("RELEASED");
    expect((await api.reclaimOrphanedTenantReservations(after + TTL_MS)).released).toEqual([]);
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("500");
  });
});
