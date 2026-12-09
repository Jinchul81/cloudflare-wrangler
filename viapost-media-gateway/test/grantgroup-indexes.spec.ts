// Slice 199 — GrantGroupDO index-coverage audit pins.
//
// Audit basis (src/durable-objects/grant-group.ts read in full; every SQL
// statement inventoried — see slice199 report for the per-query table):
// - group_meta / grant_byte_totals: PK equality only (id = 1 /
//   grant_fingerprint PK). group_snapshot: INSERT OR REPLACE by PK id;
//   recover (:832) ORDER BY id DESC LIMIT 1 is a reverse-rowid first-row
//   read over a <=1-row table. group_journal: recover ORDER BY CAST(...)
//   (:847) + snapshot DELETE (:1028) are SCANs, but the journal is bounded
//   by SNAPSHOT_INTERVAL=64 compaction — no index (evidenced bound).
// - grant_byte_reservations PK lookups (reservationRow, settle/release/
//   markStreamStarted UPDATEs) are per-request hot path and PK-served.
// - Non-PK anchor shapes, all currently SEARCH-bounded by the pre-existing
//   partial idx_reservations_open (released) WHERE open — i.e. O(open rows),
//   never O(history) (both tables are never purged) — but with three
//   evidenced inefficiencies, proven by EXPLAIN QUERY PLAN in the audit:
//   (i) nextAlarmDue MIN(expires_at) (:933) / MIN(stream_started_at) (:939)
//       scan ALL open rows on EVERY mutating RPC (seedAlarm post-tx);
//   (ii) reclaim (:505) scans all open rows to find expired orphans;
//   (iii) listTenantIds DISTINCT (:635), listStreamStartedReservationIds
//       ORDER BY (:668) and pendingSettlementIntents ORDER BY settled_at
//       (:686) each pay USE TEMP B-TREE over the open/pending subset.
// - DEAD pre-existing indexes (no production query filters/orders by their
//   columns — grep evidence in report; retained per slice scope):
//   idx_snapshot_expires (expires_at) and idx_reservations_grant
//   (grant_fingerprint) on grant_byte_reservations.
//
// Fix (this slice): five partial composite indexes in the constructor
// schema block, (filter-col, range/order-col) in the Slice 191 idiom —
// plain single-column partials are NOT chosen by the planner while
// idx_reservations_open exists (audit probe evidence), composites are.
// (199a) presence + (199b) EXPLAIN cells are the RED discriminators:
// pre-fix, the five indexes are absent from sqlite_master and the plans
// are idx_reservations_open/idx_intents_pending SEARCH + TEMP B-TREE.
// (199c) is a characterization anchor: byte-identical decision/counter
// outcomes via production mutators, green pre- and post-index.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

type GroupApi = {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  reserveGrantBytes(i: {
    reservationId: string;
    grantFingerprint: string;
    expectedBytes: string;
    byteLimit: string | null;
    accessMode: string;
    tenantId?: string;
  }): Promise<{ decision: string }>;
  settleGrantBytesAndRecordIntent(
    i: { reservationId: string; bytesForwarded: string; completion: string },
    intent: { tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId?: string | null } | null,
  ): Promise<{ decision: string }>;
  releaseGrantReservation(id: string): Promise<{ decision: string }>;
  markStreamStarted(id: string): Promise<{ decision: string }>;
  reclaimOrphanedReservations(nowMs: number): Promise<{ released: string[] }>;
  sweepStaleStreamStarted(nowMs: number, maxMs: number, marginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }>;
  markTenantSettled(id: string): Promise<{ decision: string }>;
  pendingSettlementIntents(): Promise<
    { reservationId: string; tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId: string | null }[]
  >;
  listTenantIds(): Promise<string[]>;
  listStreamStartedReservationIds(): Promise<{ reservationId: string; tenantId: string }[]>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
};

const DAY = "2026-12-09";
const FP = "fp-s199";
const TENANT_A = "tenant-s199-a";
const TENANT_B = "tenant-s199-b";

function grant(fp: string, tenantId: string): GrantRecord {
  return {
    requestFingerprint: `req-${fp}`,
    grantFingerprint: fp,
    uuid: "550e8400-e29b-41d4-a716-446655449609",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId,
    mediaFileId: "m1",
    r2ObjectKey: "user/t/s199.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "1048576",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d199",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
}

async function fresh(name: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; api: GroupApi }> {
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  const api = raw as unknown as GroupApi;
  await api.initGroup(199100, 2, 0, 64);
  return { raw, api };
}

/** sqlite_master named-index rows for the two never-purged tables. */
async function indexRows(raw: DurableObjectStub<GrantGroupDO>): Promise<{ tbl_name: string; name: string; sql: string | null }[]> {
  return runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql
      .exec("SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('grant_byte_reservations', 'settlement_intents')")
      .toArray() as unknown as { tbl_name: string; name: string; sql: string | null }[];
  });
}

function normalizedSql(row: { sql: string | null } | undefined): string {
  return (row?.sql ?? "").toLowerCase().replace(/\s+/g, " ");
}

async function explain(raw: DurableObjectStub<GrantGroupDO>, sqlText: string, ...binds: unknown[]): Promise<string> {
  const plan = await runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql.exec(`EXPLAIN QUERY PLAN ${sqlText}`, ...(binds as never[])).toArray() as unknown as { detail: string }[];
  });
  return plan.map((r) => r.detail).join("\n");
}

describe("Slice 199 — GrantGroupDO anchor-path indexes", () => {
  it("(199a) index presence: sqlite_master carries the five Slice 199 partial composites, pre-existing named indexes unchanged", async () => {
    const { raw, api } = await fresh("slice199-presence");
    expect((await api.createGrant(grant(FP, TENANT_A))).status).toBe("CREATED");
    expect(
      (await api.reserveGrantBytes({
        reservationId: "s199-presence-row",
        grantFingerprint: FP,
        expectedBytes: "100",
        byteLimit: "100000",
        accessMode: "BEARER_DIRECT",
        tenantId: TENANT_A,
      })).decision,
    ).toBe("ALLOW");

    const rows = await indexRows(raw);
    const named = rows.filter((r) => r.sql !== null).map((r) => r.name).sort();
    // Pre-index tree (TDD RED): the five Slice 199 indexes are absent —
    // only idx_intents_pending / idx_reservations_grant / idx_reservations_open.
    expect(named).toEqual([
      "idx_intents_pending",
      "idx_intents_pending_settled",
      "idx_reservations_grant",
      "idx_reservations_open",
      "idx_reservations_open_expires",
      "idx_reservations_open_stream",
      "idx_reservations_open_tenant",
      "idx_reservations_started_tenant",
    ]);

    // Pre-existing definitions unchanged.
    expect(normalizedSql(rows.find((r) => r.name === "idx_reservations_open"))).toContain(
      "on grant_byte_reservations (released) where released = 0 and settled_bytes is null",
    );
    expect(normalizedSql(rows.find((r) => r.name === "idx_intents_pending"))).toContain(
      "on settlement_intents (tenant_settled) where tenant_settled = 0",
    );
    expect(normalizedSql(rows.find((r) => r.name === "idx_reservations_grant"))).toContain(
      "on grant_byte_reservations (grant_fingerprint)",
    );

    // New indexes: (filter-col, range/order-col) partials.
    const expires = normalizedSql(rows.find((r) => r.name === "idx_reservations_open_expires"));
    expect(expires).toContain("on grant_byte_reservations (released, expires_at)");
    expect(expires).toContain("where released = 0 and settled_bytes is null and stream_started_at is null and expires_at is not null");

    const stream = normalizedSql(rows.find((r) => r.name === "idx_reservations_open_stream"));
    expect(stream).toContain("on grant_byte_reservations (released, stream_started_at)");
    expect(stream).toContain("where released = 0 and settled_bytes is null and stream_started_at is not null");

    const tenant = normalizedSql(rows.find((r) => r.name === "idx_reservations_open_tenant"));
    expect(tenant).toContain("on grant_byte_reservations (released, tenant_id)");
    expect(tenant).toContain("where released = 0 and settled_bytes is null and tenant_id is not null and tenant_id <> ''");

    const startedTenant = normalizedSql(rows.find((r) => r.name === "idx_reservations_started_tenant"));
    expect(startedTenant).toContain("on grant_byte_reservations (released, tenant_id, reservation_id)");
    expect(startedTenant).toContain(
      "where released = 0 and settled_bytes is null and stream_started_at is not null and tenant_id is not null and tenant_id <> ''",
    );

    const intents = normalizedSql(rows.find((r) => r.name === "idx_intents_pending_settled"));
    expect(intents).toContain("on settlement_intents (tenant_settled, settled_at) where tenant_settled = 0");
  });

  it("(199b) EXPLAIN QUERY PLAN: anchor queries SEARCH the Slice 199 composites (no TEMP B-TREE sorts)", async () => {
    const { raw, api } = await fresh("slice199-explain");
    expect((await api.createGrant(grant(FP, TENANT_A))).status).toBe("CREATED");
    expect(
      (await api.reserveGrantBytes({
        reservationId: "s199-explain-seed",
        grantFingerprint: FP,
        expectedBytes: "100",
        byteLimit: "100000000",
        accessMode: "BEARER_DIRECT",
        tenantId: TENANT_A,
      })).decision,
    ).toBe("ALLOW");

    // Planner-scale history/open populations (test-only SQL; semantics are
    // pinned in (199c)). Mirrors the audit probe scale at which the
    // planner demonstrably prefers the composites over the incumbents.
    const probe = Date.now();
    await runInDurableObject(raw, (_instance, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < 1000; i++) {
        sql.exec(
          "INSERT INTO grant_byte_reservations (reservation_id, grant_fingerprint, expected_bytes, settled_bytes, completion, released, access_mode, tenant_id, created_at, expires_at, stream_started_at, reservation_status) VALUES (?, 'fp-s199', '100', '100', 'COMPLETED', 0, 'BEARER_DIRECT', 'tenant-hist', ?, ?, NULL, 'PENDING')",
          `s199-hist-${i}`, probe - 120000, probe - 60000,
        );
      }
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO grant_byte_reservations (reservation_id, grant_fingerprint, expected_bytes, settled_bytes, completion, released, access_mode, tenant_id, created_at, expires_at, stream_started_at, reservation_status) VALUES (?, 'fp-s199', '100', NULL, NULL, 0, 'BEARER_DIRECT', ?, ?, ?, NULL, 'PENDING')",
          `s199-open-future-${i}`, `tenant-big-${i % 50}`, probe, probe + 60000 + i,
        );
      }
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO grant_byte_reservations (reservation_id, grant_fingerprint, expected_bytes, settled_bytes, completion, released, access_mode, tenant_id, created_at, expires_at, stream_started_at, reservation_status) VALUES (?, 'fp-s199', '100', NULL, NULL, 0, 'BEARER_DIRECT', ?, ?, ?, ?, 'STREAM_STARTED')",
          `s199-started-${i}`, `tenant-started-big-${i % 50}`, probe, probe + 60000, probe - i * 10,
        );
      }
      for (let i = 0; i < 1000; i++) {
        sql.exec(
          "INSERT INTO settlement_intents (reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id, settled_at, tenant_settled) VALUES (?, 'tenant-hist', '2026-12-09', '100', 'COMPLETED', NULL, ?, 1)",
          `s199-intent-done-${i}`, probe - 120000 + i,
        );
      }
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO settlement_intents (reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id, settled_at, tenant_settled) VALUES (?, ?, '2026-12-09', '100', 'COMPLETED', NULL, ?, 0)",
          `s199-intent-pending-${i}`, `tenant-big-${i % 50}`, probe - ((i * 7919) % 3000) * 1000,
        );
      }
    });

    // EXACT production predicates (grant-group.ts:505/:566/:635/:668/:686/:933/:939).
    // Pre-index tree (TDD RED): every cell is SEARCH ... USING INDEX
    // idx_reservations_open (released=?) [or idx_intents_pending] — Q3/Q4/Q5
    // additionally USE TEMP B-TREE; no expires_at/stream_started_at bound.
    const reclaim = await explain(
      raw,
      "SELECT reservation_id, grant_fingerprint, expected_bytes FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
      probe,
    );
    expect(reclaim).toContain("idx_reservations_open_expires");
    expect(reclaim).toContain("expires_at<");

    const minExpires = await explain(
      raw,
      "SELECT MIN(expires_at) AS due FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL",
    );
    expect(minExpires).toContain("idx_reservations_open_expires");

    const minStream = await explain(
      raw,
      "SELECT MIN(stream_started_at) AS due FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL",
    );
    expect(minStream).toContain("idx_reservations_open_stream");

    const sweep = await explain(
      raw,
      "SELECT reservation_id, grant_fingerprint, expected_bytes, tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL AND stream_started_at + ? + ? <= ?",
      600000, 60000, probe,
    );
    expect(sweep).toContain("idx_reservations_open_stream");

    const distinctTenants = await explain(
      raw,
      "SELECT DISTINCT tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND tenant_id IS NOT NULL AND tenant_id <> ''",
    );
    expect(distinctTenants).toContain("idx_reservations_open_tenant");
    expect(distinctTenants).not.toContain("TEMP B-TREE");

    const startedList = await explain(
      raw,
      "SELECT reservation_id, tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL AND tenant_id IS NOT NULL AND tenant_id <> '' ORDER BY tenant_id ASC, reservation_id ASC",
    );
    expect(startedList).toContain("idx_reservations_started_tenant");
    expect(startedList).not.toContain("TEMP B-TREE");

    const pending = await explain(
      raw,
      "SELECT reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id FROM settlement_intents WHERE tenant_settled = 0 ORDER BY settled_at ASC",
    );
    expect(pending).toContain("idx_intents_pending_settled");
    expect(pending).not.toContain("TEMP B-TREE");
  });

  it("(199c) characterization anchor: settle+intent, release, reclaim, sweep, discovery counters byte-identical (green pre/post-index)", async () => {
    const { raw, api } = await fresh("slice199-anchor");
    expect((await api.createGrant(grant(FP, TENANT_A))).status).toBe("CREATED");
    expect((await api.createGrant(grant("fp-s199-anchor-2", TENANT_B))).status).toBe("CREATED");
    const reserve = (id: string, size: number, tenantId: string) =>
      api.reserveGrantBytes({
        reservationId: id,
        grantFingerprint: FP,
        expectedBytes: String(size),
        byteLimit: "100000",
        accessMode: "BEARER_DIRECT",
        tenantId,
      });

    // Settle leg: 2000 reserved, 1800 billed, intent recorded atomically.
    expect((await reserve("s199-c-settled", 2000, TENANT_A)).decision).toBe("ALLOW");
    expect(
      (
        await api.settleGrantBytesAndRecordIntent(
          { reservationId: "s199-c-settled", bytesForwarded: "1800", completion: "COMPLETED" },
          { tenantId: TENANT_A, utcDay: DAY, bytesForwarded: "1800", completion: "COMPLETED" },
        )
      ).decision,
    ).toBe("SETTLED");
    // Release leg: 1500 reserved then freed unbilled.
    expect((await reserve("s199-c-released", 1500, TENANT_A)).decision).toBe("ALLOW");
    expect((await api.releaseGrantReservation("s199-c-released")).decision).toBe("RELEASED");
    // Orphan leg: 1000 reserved, never streamed, reclaimed past TTL.
    expect((await reserve("s199-c-orphan", 1000, TENANT_A)).decision).toBe("ALLOW");
    const reclaimProbe = Date.now() + 120000;
    // Stream-started stale leg: 700 reserved, started, backdated past sweep due.
    expect((await reserve("s199-c-stale", 700, TENANT_A)).decision).toBe("ALLOW");
    expect((await api.markStreamStarted("s199-c-stale")).decision).toBe("MARKED");

    const preTotals = await api.grantByteTotals(FP);
    expect(preTotals.usedBytes).toBe("1800");
    expect(preTotals.reservedBytes).toBe("1700"); // settled/released legs freed; orphan 1000 + stale 700 open

    const { released } = await api.reclaimOrphanedReservations(reclaimProbe);
    expect(released).toEqual(["s199-c-orphan"]);
    expect((await api.reclaimOrphanedReservations(reclaimProbe)).released).toEqual([]); // idempotent (before fresh legs exist)

    await runInDurableObject(raw, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE grant_byte_reservations SET stream_started_at = ? WHERE reservation_id = ?",
        Date.now() - 720000,
        "s199-c-stale",
      );
    });
    const sweepProbe = Date.now() + 60000; // intent settled_at strictly after the settle leg's
    const { settled } = await api.sweepStaleStreamStarted(sweepProbe, 600000, 60000, DAY, null);
    expect(settled).toEqual(["s199-c-stale"]);

    // Fresh legs reserved after reclaim/sweep: one open orphan (tenant not
    // a grant tenant — discovery must union it), one open stream-started.
    expect((await reserve("s199-c-fresh-orphan", 300, "tenant-s199-c")).decision).toBe("ALLOW");
    expect((await reserve("s199-c-fresh-started", 500, TENANT_B)).decision).toBe("ALLOW");
    expect((await api.markStreamStarted("s199-c-fresh-started")).decision).toBe("MARKED");

    const totals = await api.grantByteTotals(FP);
    expect(totals.usedBytes).toBe("2500"); // 1800 settled + 700 UNCERTAIN sweep (full expected)
    expect(totals.reservedBytes).toBe("800"); // fresh orphan 300 + fresh started 500

    const pending = await api.pendingSettlementIntents();
    expect(pending.map((p) => p.reservationId)).toEqual(["s199-c-settled", "s199-c-stale"]);
    expect(pending[0]).toMatchObject({ tenantId: TENANT_A, bytesForwarded: "1800", completion: "COMPLETED" });
    expect(pending[1]).toMatchObject({ tenantId: TENANT_A, bytesForwarded: "700", completion: "UNCERTAIN" });

    expect(await api.listTenantIds()).toEqual([TENANT_A, TENANT_B, "tenant-s199-c"]);
    expect(await api.listStreamStartedReservationIds()).toEqual([{ reservationId: "s199-c-fresh-started", tenantId: TENANT_B }]);

    // Retained-row semantics + idempotence.
    expect(
      (
        await api.settleGrantBytesAndRecordIntent(
          { reservationId: "s199-c-orphan", bytesForwarded: "1000", completion: "COMPLETED" },
          null,
        )
      ).decision,
    ).toBe("RELEASED");
    expect((await api.markTenantSettled("s199-c-settled")).decision).toBe("MARKED");
    expect((await api.pendingSettlementIntents()).map((p) => p.reservationId)).toEqual(["s199-c-stale"]);
    expect((await api.grantByteTotals(FP)).usedBytes).toBe("2500");
    expect((await api.grantByteTotals(FP)).reservedBytes).toBe("800");
  });
});
