// Slice 191 — IdempotencyIndexDO (state, updated_at) + (state, expires_at)
// indexes + index-presence pins.
//
// Slice 187 (confirmed) made nextAlarmDue() issue, per seed/alarm, two
// queries, both `WHERE state = ? AND <timecol> > ? ORDER BY <timecol> ASC
// LIMIT 1`: FAILED by updated_at, COMPLETED by expires_at
// (src/durable-objects/idempotency-index.ts nextAlarmDue). The queries filter
// on state and order by a different column per state, so both
// (state, updated_at) and (state, expires_at) indexes are needed to cover
// them; a single index would leave one unfunded. Slice 190 added the
// analogous (status, updated_at) index to ShardAllocatorDO and recorded this
// index as its residual; this slice commissions it for IdempotencyIndexDO.
//
// The indexes are added in the constructor schema block
// (CREATE INDEX IF NOT EXISTS, GrantGroupDO / Slice 190 precedent — existing
// DO storage builds them on construction; no migration/backfill). Table
// definitions, data, nextAlarmDue/seeding/alarm logic and retentionMs are
// untouched.
//
// Harness: Slice 187/190 idiom — real DO via env namespace, getAlarm/delete
// via runInDurableObject, sqlite_master introspection via
// runInDurableObject, test-only SQL backdating of idempotency_index.updated_at
// (no production test hooks; no public API can set updated_at).
//
// (191a) is the RED discriminator: written test-first against the pre-index
// tree, where both named indexes are absent from sqlite_master.
// (191b) is a characterization anchor: it must pass both pre- and post-index,
// proving the indexed queries still compute the confirmed Slice 187 due.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type {
  ClaimResult,
  IdempotencyIndexDO,
  IndexRow,
} from "../src/durable-objects/idempotency-index";
import type { GatewayEnv } from "../src/config";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

type Routing = { deliveryVersion: number; shardId: number; groupId: number; url: string };
type IdemStub = {
  claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult>;
  complete(grantFingerprint: string, routing: Routing): Promise<void>;
  markFailed(grantFingerprint: string): Promise<void>;
  get(grantFingerprint: string): Promise<IndexRow | null>;
};

const ROUTE: Routing = { deliveryVersion: 2, shardId: 3, groupId: 7, url: "https://media.viapost.net/tok-s191/file.mp4" };

function fresh(name: string): { raw: DurableObjectStub<IdempotencyIndexDO>; stub: IdemStub } {
  const e = env as unknown as GatewayEnv;
  const raw = e.IDEMPOTENCY_INDEX.getByName(name) as unknown as DurableObjectStub<IdempotencyIndexDO>;
  return { raw, stub: raw as unknown as IdemStub };
}

/** storage.getAlarm() peek via the slice-187 runInDurableObject seam. */
async function peekAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function deleteAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => {
    await state.storage.deleteAlarm();
  });
}

/**
 * Test-only: set a FAILED row's updated_at to an exact instant (Slice 187
 * idiom — no public API can backdate updated_at). The row/state itself is
 * always created via the production claim/markFailed mutators.
 */
async function backdateUpdatedAt(
  raw: DurableObjectStub<IdempotencyIndexDO>,
  grantFingerprint: string,
  updatedAt: number,
): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE idempotency_index SET updated_at = ? WHERE grant_fingerprint = ?",
      updatedAt,
      grantFingerprint,
    );
  });
}

/** sqlite_master index rows for idempotency_index via runInDurableObject. */
async function indexRows(
  raw: DurableObjectStub<IdempotencyIndexDO>,
): Promise<{ name: string; sql: string | null }[]> {
  return runInDurableObject(raw, (_instance, state) => {
    return state.storage.sql
      .exec("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'idempotency_index'")
      .toArray() as unknown as { name: string; sql: string | null }[];
  });
}

function normalizedSql(row: { name: string; sql: string | null } | undefined): string {
  return (row?.sql ?? "").toLowerCase().replace(/\s+/g, " ");
}

describe("Slice 191 — IdempotencyIndexDO (state, updated_at) + (state, expires_at) indexes", () => {
  it("(191a) index presence: sqlite_master carries idx_idempotency_state_updated ON idempotency_index (state, updated_at) and idx_idempotency_state_expires ON idempotency_index (state, expires_at)", async () => {
    const { raw, stub } = fresh("s191-index-presence");
    // Any RPC constructs the DO (constructor schema block runs the CREATE
    // INDEX statements); claim one row so the instance demonstrably exists.
    expect((await stub.claim("fp-s191-a", "req-s191-a", "uuid-s191-a", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");

    const rows = await indexRows(raw);
    // Pre-index tree (TDD RED): both named indexes are absent — only the
    // TEXT PRIMARY KEY autoindex (sql NULL) appears for this table.
    const byUpdated = rows.find((r) => r.name === "idx_idempotency_state_updated");
    expect(byUpdated).toBeDefined();
    const byUpdatedSql = normalizedSql(byUpdated);
    expect(byUpdatedSql).toContain("idempotency_index");
    expect(byUpdatedSql).toContain("(state, updated_at)");
    expect(byUpdatedSql.indexOf("state")).toBeLessThan(byUpdatedSql.indexOf("updated_at"));

    const byExpires = rows.find((r) => r.name === "idx_idempotency_state_expires");
    expect(byExpires).toBeDefined();
    const byExpiresSql = normalizedSql(byExpires);
    expect(byExpiresSql).toContain("idempotency_index");
    expect(byExpiresSql).toContain("(state, expires_at)");
    expect(byExpiresSql.indexOf("state")).toBeLessThan(byExpiresSql.indexOf("expires_at"));
  });

  it("(191b) characterization anchor: COMPLETED future expires_at + young FAILED updated_at, alarm lost and re-seeded via production mutator, arms min(failed.updated_at+7d, completed.expires_at+7d) exactly (green pre/post-index)", async () => {
    const { raw, stub } = fresh("s191-characterization-anchor");
    const base = Date.now();
    const completedFp = "fp-s191-b-completed";
    const failedFp = "fp-s191-b-failed";
    // COMPLETED due = completedExpiresAt + 7d = base + 8d (future).
    const completedExpiresAt = base + DAY_MS;
    // FAILED due = failedUpdatedAt + 7d = base + 1d (young: 6d old, future-due).
    const failedUpdatedAt = base - 6 * DAY_MS;

    // Seed both rows via the production mutators.
    expect((await stub.claim(completedFp, "req-s191-b-c", "uuid-s191-b-c", completedExpiresAt)).status).toBe("CLAIMED");
    await stub.complete(completedFp, ROUTE);
    expect((await stub.claim(failedFp, "req-s191-b-f", "uuid-s191-b-f", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(failedFp);
    expect((await stub.get(completedFp))?.state).toBe("COMPLETED");
    expect((await stub.get(failedFp))?.state).toBe("FAILED");

    // Pin the FAILED row's updated_at to the exact young instant above
    // (test-only backdate, Slice 187 idiom) so both dues are known exactly.
    await backdateUpdatedAt(raw, failedFp, failedUpdatedAt);
    const failedRow = await stub.get(failedFp);
    const completedRow = await stub.get(completedFp);
    expect(failedRow?.updatedAt).toBe(failedUpdatedAt);
    expect(completedRow?.expiresAt).toBe(completedExpiresAt);

    await deleteAlarm(raw); // lost alarm: the due below must come from seedAlarm()
    expect(await peekAlarm(raw)).toBeNull();

    // Re-seed via a production mutator: markFailed on the already-FAILED row
    // is a no-op UPDATE (WHERE state = 'PENDING') that still runs seedAlarm()
    // post-tx (Slice 187 I1/I2 idiom), leaving failedUpdatedAt unchanged.
    await stub.markFailed(failedFp);
    expect((await stub.get(failedFp))?.state).toBe("FAILED");
    expect((await stub.get(failedFp))?.updatedAt).toBe(failedUpdatedAt);

    const expectedDue = Math.min(
      failedRow!.updatedAt + WEEK_MS,
      completedRow!.expiresAt + WEEK_MS,
    );
    // Exact Slice 187 due: min(base+1d, base+8d) = base+1d.
    expect(expectedDue).toBe(Math.min(failedUpdatedAt + WEEK_MS, completedExpiresAt + WEEK_MS));
    expect(await peekAlarm(raw)).toBe(expectedDue);
  });
});
