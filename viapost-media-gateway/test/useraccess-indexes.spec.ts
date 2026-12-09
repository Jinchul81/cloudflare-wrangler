// Slice 201 — UserAccessDO index-coverage audit pins.
//
// Audit basis (src/durable-objects/user-access.ts read in full; every SQL
// statement inventoried — see slice201 report for the per-query table):
// - user_access: single row id=1 (INTEGER PK). bucketRow SELECT (:328) and
//   setBucket INSERT OR REPLACE (:341) are PK equality — no index needed.
// - stream_leases PK lease_id (TEXT PK autoindex): leaseRow SELECT (:350),
//   heartbeat UPDATE (:247), release UPDATE (:259) and both INSERTs
//   (:177/:224) are PK-served per-request hot path.
// - Exactly three production queries are non-PK, all shaped on
//   expires_at with a released_at predicate, all previously served (with
//   residual table-lookup filters) by the one pre-existing index
//   idx_leases_expiry (expires_at) (:86) — planner-scale EXPLAIN in the
//   audit probe showed SEARCH ... USING INDEX idx_leases_expiry for all
//   three, so it is NOT dead:
//   (i)  activeCount (:369) SELECT COUNT(*) WHERE released_at IS NULL
//        AND expires_at > ? AND max_duration_at > ? — hot path: every
//        acquire/authorize that misses an existing lease, plus getState.
//        Baseline scans the whole future segment (active leases PLUS
//        released-but-unexpired rows) with a table lookup per row for
//        released_at/max_duration_at.
//   (ii) next-due SELECT (:280 doAlarm reschedule, :306 seedAlarm —
//        identical future-only shape from Slices 182/185)
//        SELECT expires_at WHERE released_at IS NULL AND expires_at > ?
//        ORDER BY expires_at ASC LIMIT 1. seedAlarm runs after EVERY
//        mutating RPC (acquire/authorize/heartbeat/release), so the
//        baseline residual scan over released-future rows preceding the
//        first unreleased expiry is paid on the hot path. (The ORDER BY
//        itself needs no TEMP B-TREE: idx_leases_expiry already orders.)
//   (iii) purge DELETE (:278, alarm only) WHERE released_at IS NOT NULL
//        AND expires_at < ?. Baseline range-scans ALL expired rows on
//        every alarm — including expired-but-unreleased rows, which
//        doAlarm never deletes (lazy-masked on read, Slice 182), so that
//        segment grows without bound over the DO's life and is re-scanned
//        (with table lookups) at every alarm firing. This is the
//        Slice 196 unbounded-history shape.
//
// Fix (this slice): two partial indexes in the constructor schema block
// (Slice 196/199 idiom), each naming the query it covers:
// - idx_leases_open_expiry (expires_at, max_duration_at) WHERE
//   released_at IS NULL — covers activeCount (:369; both range columns in
//   the index, released segment excluded) and the next-due SELECTs
//   (:280/:306; first index entry past now is the answer, no released
//   residual scan).
// - idx_leases_released_expiry (expires_at) WHERE released_at IS NOT NULL
//   — covers the purge DELETE (:278; only released rows are in the index,
//   so the never-purged unreleased-expired history is never scanned).
// idx_leases_expiry is retained unchanged (no DROP in scope; cf. Slice 199
// dead-index retention) though at planner scale the planner now prefers
// the partials for all three queries above.
//
// (201a) presence and (201b) EXPLAIN cells are the RED discriminators:
// pre-fix the two partials are absent from sqlite_master and all three
// plans SEARCH idx_leases_expiry. (201c) is a characterization anchor:
// byte-identical token/lease/alarm outcomes via production mutators,
// green pre- and post-index.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { UserAccessDO, UserAccessConfig } from "../src/durable-objects/user-access";
import { DEFAULT_USER_ACCESS } from "../src/durable-objects/user-access";

const BASE = 1_700_000_000_000;
const CFG: UserAccessConfig = {
  sessionTokenBurst: 3,
  sessionRefillPerSecond: 1,
  maxConcurrentStreams: 2,
  streamLeaseTtlMs: 30_000,
  maxStreamDurationMs: 10_000,
};

interface UserAccessStub {
  consumeSessionToken(now: number, c: UserAccessConfig): Promise<string>;
  acquireLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{
    status: string;
    lease: { leaseId: string; fingerprint?: string; startedAt: number; expiresAt: number; maxDurationAt: number; releasedAt: number | null } | null;
    activeStreams: number;
  }>;
  authorizeDashboardAccess(
    leaseId: string | null,
    now: number,
    c: UserAccessConfig,
    fp?: string,
  ): Promise<{ decision: string; lease: { leaseId: string; expiresAt: number } | null }>;
  heartbeat(id: string, now: number, c: UserAccessConfig): Promise<{ expiresAt: number } | null>;
  releaseLease(id: string, now: number): Promise<boolean>;
  reclaimExpired(): Promise<void>;
  getState(now: number, c: UserAccessConfig): Promise<{ tokens: number; activeStreams: number }>;
}

function userAccess(name: string): { raw: DurableObjectStub<UserAccessDO>; stub: UserAccessStub } {
  const raw = env.USER_ACCESS.getByName(name) as unknown as DurableObjectStub<UserAccessDO>;
  return { raw, stub: raw as unknown as UserAccessStub };
}

/** sqlite_master named-index rows for both tables. */
async function indexRows(raw: DurableObjectStub<UserAccessDO>): Promise<{ tbl_name: string; name: string; sql: string | null }[]> {
  return runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql
      .exec("SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('stream_leases', 'user_access')")
      .toArray() as unknown as { tbl_name: string; name: string; sql: string | null }[];
  });
}

function normalizedSql(row: { sql: string | null } | undefined): string {
  return (row?.sql ?? "").toLowerCase().replace(/\s+/g, " ");
}

async function explain(raw: DurableObjectStub<UserAccessDO>, sqlText: string, ...binds: unknown[]): Promise<string> {
  const plan = await runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql.exec(`EXPLAIN QUERY PLAN ${sqlText}`, ...(binds as never[])).toArray() as unknown as { detail: string }[];
  });
  return plan.map((r) => r.detail).join("\n");
}

async function leaseCount(raw: DurableObjectStub<UserAccessDO>, leaseId: string): Promise<number> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql.exec("SELECT COUNT(*) AS n FROM stream_leases WHERE lease_id = ?", leaseId).toArray() as { n: number }[];
    return Number(rows[0]?.n ?? 0);
  });
}

async function getAlarm(raw: DurableObjectStub<UserAccessDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

describe("Slice 201 — UserAccessDO stream_leases indexes", () => {
  it("(201a) index presence: sqlite_master carries the two Slice 201 partials on stream_leases, pre-existing idx_leases_expiry unchanged, none on user_access", async () => {
    const { raw, stub } = userAccess("user:s201-presence:access");
    // Any RPC constructs the DO (constructor schema block runs CREATE INDEX).
    expect((await stub.acquireLease("s201-presence-row", BASE, CFG)).status).toBe("ACQUIRED");

    const rows = await indexRows(raw);
    // Named (sql NOT NULL) indexes: the TEXT PRIMARY KEY autoindex has sql NULL.
    const namedLeases = rows.filter((r) => r.tbl_name === "stream_leases" && r.sql !== null).map((r) => r.name).sort();
    const namedAccess = rows.filter((r) => r.tbl_name === "user_access" && r.sql !== null).map((r) => r.name).sort();
    // Pre-index tree (TDD RED): the two Slice 201 partials are absent —
    // only idx_leases_expiry exists.
    expect(namedLeases).toEqual(["idx_leases_expiry", "idx_leases_open_expiry", "idx_leases_released_expiry"]);
    expect(namedAccess).toEqual([]);

    // Pre-existing definition unchanged.
    expect(normalizedSql(rows.find((r) => r.name === "idx_leases_expiry"))).toContain(
      "on stream_leases (expires_at)",
    );

    // New indexes: partials keyed on the released_at predicates.
    const open = normalizedSql(rows.find((r) => r.name === "idx_leases_open_expiry"));
    expect(open).toContain("on stream_leases (expires_at, max_duration_at)");
    expect(open).toContain("where released_at is null");

    const released = normalizedSql(rows.find((r) => r.name === "idx_leases_released_expiry"));
    expect(released).toContain("on stream_leases (expires_at)");
    expect(released).toContain("where released_at is not null");
  });

  it("(201b) EXPLAIN QUERY PLAN: the three non-PK queries SEARCH the Slice 201 partials (no idx_leases_expiry residual scan)", async () => {
    const { raw, stub } = userAccess("user:s201-explain:access");
    expect((await stub.acquireLease("s201-explain-seed", BASE, CFG)).status).toBe("ACQUIRED");

    // Planner-scale populations (test-only SQL; semantics are pinned in
    // (201c)). Mirrors the audit probe scale at which the planner
    // demonstrably prefers the partials over idx_leases_expiry.
    const probe = Date.now();
    await runInDurableObject(raw, (_instance, state) => {
      const sql = state.storage.sql;
      // Released + expired: purge targets.
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, NULL, ?, ?, ?, ?)",
          `s201-rel-exp-${i}`, probe - 120000, probe - 60000 + i, probe + 540000, probe - 30000,
        );
      }
      // Unreleased + expired: never purged by doAlarm (Slice 182 lazy mask).
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, NULL, ?, ?, ?, NULL)",
          `s201-unrel-exp-${i}`, probe - 120000, probe - 60000 + i, probe + 540000,
        );
      }
      // Released but unexpired, all expiring BEFORE any unreleased-future
      // row: the baseline residual segment for next-due/activeCount.
      for (let i = 0; i < 3000; i++) {
        sql.exec(
          "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, NULL, ?, ?, ?, ?)",
          `s201-rel-fut-${i}`, probe - 30000, probe + 1000 + i, probe + 570000, probe - 1000,
        );
      }
      // Unreleased + future (active leases).
      for (let i = 0; i < 1000; i++) {
        sql.exec(
          "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, NULL, ?, ?, ?, NULL)",
          `s201-unrel-fut-${i}`, probe - 30000, probe + 60000 + i, probe + 570000,
        );
      }
    });

    // EXACT production predicates (user-access.ts:278/:280+:306/:369).
    // Pre-index tree (TDD RED): every cell is SEARCH ... USING INDEX
    // idx_leases_expiry (expires_at<? / expires_at>?) with released_at
    // (and max_duration_at) as residual table-lookup filters.
    const purge = await explain(
      raw,
      "DELETE FROM stream_leases WHERE released_at IS NOT NULL AND expires_at < ?",
      probe,
    );
    expect(purge).toContain("idx_leases_released_expiry");
    expect(purge).toContain("expires_at<");

    const nextDue = await explain(
      raw,
      "SELECT expires_at FROM stream_leases WHERE released_at IS NULL AND expires_at > ? ORDER BY expires_at ASC LIMIT 1",
      probe,
    );
    expect(nextDue).toContain("idx_leases_open_expiry");
    expect(nextDue).toContain("expires_at>");
    expect(nextDue).not.toContain("TEMP B-TREE");

    const active = await explain(
      raw,
      "SELECT COUNT(*) AS n FROM stream_leases WHERE released_at IS NULL AND expires_at > ? AND max_duration_at > ?",
      probe,
      probe,
    );
    expect(active).toContain("idx_leases_open_expiry");
    expect(active).toContain("expires_at>");
  });

  it("(201c) characterization anchor: token bucket + acquire/renew/release + purge/alarm outcomes byte-identical (green pre/post-index)", async () => {
    const { raw, stub } = userAccess("user:s201-anchor:access");

    // Token bucket: burst 3, refill 1/s.
    expect(await stub.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await stub.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await stub.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await stub.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
    expect(await stub.consumeSessionToken(BASE + 1_000, CFG)).toBe("ALLOW"); // 1 refilled
    expect(await stub.consumeSessionToken(BASE + 1_000, CFG)).toBe("RATE_LIMITED");

    // Lease acquire + fingerprint binding + cap (cap = 2).
    const first = await stub.acquireLease("s201-c1", BASE, CFG, "fp-1");
    expect(first.status).toBe("ACQUIRED");
    expect(first.activeStreams).toBe(1);
    expect(first.lease).toEqual({
      leaseId: "s201-c1",
      fingerprint: "fp-1",
      startedAt: BASE,
      expiresAt: BASE + 30_000,
      maxDurationAt: BASE + 10_000,
      releasedAt: null,
    });
    const dup = await stub.acquireLease("s201-c1", BASE, CFG, "fp-1");
    expect(dup.status).toBe("EXISTS");
    expect(dup.lease).toEqual(first.lease);
    expect((await stub.acquireLease("s201-c1", BASE, CFG, "fp-2")).status).toBe("CONFLICT");
    expect((await stub.acquireLease("s201-c2", BASE, CFG)).status).toBe("ACQUIRED");
    const full = await stub.acquireLease("s201-c3", BASE, CFG);
    expect(full.status).toBe("FULL");
    expect(full.activeStreams).toBe(2);

    // Renew (heartbeat): TTL extension clamped to maxDurationAt.
    const hb = await stub.heartbeat("s201-c1", BASE + 5_000, CFG);
    expect(hb?.expiresAt).toBe(BASE + 10_000);

    // activeCount shape via getState: bucket refilled to burst, 2 active.
    const mid = await stub.getState(BASE + 5_000, CFG);
    expect(mid.tokens).toBe(3);
    expect(mid.activeStreams).toBe(2);

    // Release frees the slot immediately; duplicate release is a no-op;
    // a released leaseId never re-activates.
    expect(await stub.releaseLease("s201-c1", BASE + 6_000)).toBe(true);
    expect(await stub.releaseLease("s201-c1", BASE + 6_000)).toBe(false);
    expect((await stub.acquireLease("s201-c1", BASE + 6_000, CFG)).status).toBe("RELEASED");
    expect((await stub.acquireLease("s201-c3", BASE + 6_000, CFG)).status).toBe("ACQUIRED");
    expect((await stub.getState(BASE + 6_000, CFG)).activeStreams).toBe(2);

    // Expired leg: c2/c3 no longer active at BASE+30001 (c3 maxed at
    // BASE+16000), so a fresh lease acquires; past its expiry it reads
    // EXPIRED and heartbeat refuses to resurrect it.
    expect((await stub.acquireLease("s201-cexp", BASE + 30_001, CFG)).status).toBe("ACQUIRED");
    expect((await stub.acquireLease("s201-cexp", BASE + 60_002, CFG)).status).toBe("EXPIRED");
    expect(await stub.heartbeat("s201-cexp", BASE + 60_002, CFG)).toBeNull();

    // Alarm path (doAlarm purge + future-only reschedule) via the real
    // reclaimExpired() hook: the released+expired c1 row is deleted,
    // unreleased rows remain (lazy-masked), and nothing is armed because
    // no lease expires after real now (all BASE-relative).
    await stub.reclaimExpired();
    expect(await leaseCount(raw, "s201-c1")).toBe(0);
    expect(await leaseCount(raw, "s201-c2")).toBe(1);
    expect(await leaseCount(raw, "s201-c3")).toBe(1);
    expect(await leaseCount(raw, "s201-cexp")).toBe(1);
    expect(await getAlarm(raw)).toBeNull();
    // At BASE+60002 every remaining lease is expired/maxed and lazy-masked
    // by activeCount, even though the unreleased rows still exist above.
    const after = await stub.getState(BASE + 60_002, CFG);
    expect(after.activeStreams).toBe(0);
    expect(after.tokens).toBe(3);
  });

  it("(201c2) characterization anchor (atomic authorize + seedAlarm): INSERT/conflict/token outcomes byte-identical (green pre/post-index)", async () => {
    const { raw, stub } = userAccess("user:s201-anchor-auth:access");
    const now = Date.now();
    const authCfg: UserAccessConfig = { ...DEFAULT_USER_ACCESS, maxConcurrentStreams: 10 };

    const a1 = await stub.authorizeDashboardAccess("s201-a1", now, authCfg, "fp-a");
    expect(a1.decision).toBe("ALLOW");
    expect(a1.lease?.leaseId).toBe("s201-a1");
    expect(a1.lease?.expiresAt).toBe(now + authCfg.streamLeaseTtlMs);
    // seedAlarm (post-tx, :306 shape) armed exactly that future expiry.
    expect(await getAlarm(raw)).toBe(now + authCfg.streamLeaseTtlMs);

    // Same lease + same fingerprint: ALLOW with the existing lease, token
    // still consumed (20 - 2 = 18).
    const again = await stub.authorizeDashboardAccess("s201-a1", now, authCfg, "fp-a");
    expect(again.decision).toBe("ALLOW");
    expect(again.lease?.expiresAt).toBe(now + authCfg.streamLeaseTtlMs);

    // Same leaseId + different fingerprint: CONFLICT, no token consumed.
    const conflict = await stub.authorizeDashboardAccess("s201-a1", now, authCfg, "fp-b");
    expect(conflict.decision).toBe("CONFLICT");

    // Session-only authorize (leaseId null): ALLOW, no lease created.
    const sessionOnly = await stub.authorizeDashboardAccess(null, now, authCfg);
    expect(sessionOnly.decision).toBe("ALLOW");
    expect(sessionOnly.lease).toBeNull();

    const state = await stub.getState(now, authCfg);
    expect(state.tokens).toBe(17); // 20 - a1 - again - sessionOnly; conflict consumed none
    expect(state.activeStreams).toBe(1);
    expect(await getAlarm(raw)).toBe(now + authCfg.streamLeaseTtlMs);
  });
});
