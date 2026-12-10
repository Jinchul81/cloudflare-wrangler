// Version-independent Idempotency Index (Phase 2, criterion 3).
// One DO per UUID-hash bucket; key = grant lookup fingerprint (never raw UUID).
// A row is claimed BEFORE any allocator work, so a lost response or a delivery
// version change cannot fork identity: retry always reconciles this row.
import { DurableObject } from "cloudflare:workers";
import type { GrantRecord } from "../types";

export type IndexRow = {
  grantFingerprint: string;
  requestFingerprint: string;
  uuid: string;
  state: "PENDING" | "COMPLETED" | "FAILED";
  deliveryVersion: number | null;
  shardId: number | null;
  groupId: number | null;
  url: string | null;
  expiresAt: number;
  updatedAt: number;
};

export interface ClaimResult {
  status: "CLAIMED" | "COMPLETED" | "PENDING" | "CONFLICT" | "FAILED";
  row: IndexRow | null;
}

type DbRow = {
  grant_fingerprint: string;
  request_fingerprint: string;
  uuid: string;
  state: "PENDING" | "COMPLETED" | "FAILED";
  delivery_version: number | null;
  shard_id: number | null;
  group_id: number | null;
  url: string | null;
  expires_at: number;
  updated_at: number;
};

function toRow(r: DbRow): IndexRow {
  return {
    grantFingerprint: r.grant_fingerprint,
    requestFingerprint: r.request_fingerprint,
    uuid: r.uuid,
    state: r.state,
    deliveryVersion: r.delivery_version,
    shardId: r.shard_id,
    groupId: r.group_id,
    url: r.url,
    expiresAt: r.expires_at,
    updatedAt: r.updated_at,
  };
}

function firstRow(rows: unknown): IndexRow | null {
  const r = (rows as DbRow[])[0];
  return r ? toRow(r) : null;
}

export class IdempotencyIndexDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS idempotency_index (
        grant_fingerprint TEXT PRIMARY KEY,
        request_fingerprint TEXT NOT NULL,
        uuid TEXT NOT NULL,
        state TEXT NOT NULL,
        delivery_version INTEGER,
        shard_id INTEGER,
        group_id INTEGER,
        url TEXT,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_idempotency_state_updated ON idempotency_index (state, updated_at);
      CREATE INDEX IF NOT EXISTS idx_idempotency_state_expires ON idempotency_index (state, expires_at);
    `);
  }

  /** Single-winner claim: only the first writer creates the row. */
  async claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = firstRow(this.ctx.storage.sql.exec("SELECT * FROM idempotency_index WHERE grant_fingerprint = ?", grantFingerprint).toArray());
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint) {
          return { status: "CONFLICT" as const, row: existing };
        }
        if (existing.state === "COMPLETED") return { status: "COMPLETED" as const, row: existing };
        if (existing.state === "FAILED") return { status: "FAILED" as const, row: existing };
        return { status: "PENDING" as const, row: existing };
      }
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO idempotency_index (grant_fingerprint, request_fingerprint, uuid, state, delivery_version, shard_id, group_id, url, expires_at, updated_at) VALUES (?, ?, ?, 'PENDING', NULL, NULL, NULL, NULL, ?, ?)",
        grantFingerprint,
        requestFingerprint,
        uuid,
        expiresAt,
        now,
      );
      return { status: "CLAIMED" as const, row: null as IndexRow | null };
    });
    await this.seedAlarm();
    return result;
  }

  /** PENDING → COMPLETED with the final routing. Idempotent; never overwrites a different routing. */
  async complete(
    grantFingerprint: string,
    routing: { deliveryVersion: number; shardId: number; groupId: number; url: string },
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const existing = firstRow(this.ctx.storage.sql.exec("SELECT * FROM idempotency_index WHERE grant_fingerprint = ?", grantFingerprint).toArray());
      if (!existing) throw new Error("idempotency row missing on complete");
      if (existing.state === "COMPLETED") {
        if (
          existing.deliveryVersion !== routing.deliveryVersion ||
          existing.shardId !== routing.shardId ||
          existing.groupId !== routing.groupId ||
          existing.url !== routing.url
        ) {
          throw new Error("completed routing mismatch");
        }
        return;
      }
      this.ctx.storage.sql.exec(
        "UPDATE idempotency_index SET state = 'COMPLETED', delivery_version = ?, shard_id = ?, group_id = ?, url = ?, updated_at = ? WHERE grant_fingerprint = ?",
        routing.deliveryVersion,
        routing.shardId,
        routing.groupId,
        routing.url,
        Date.now(),
        grantFingerprint,
      );
    });
    await this.seedAlarm();
  }

  /** N2-A: keep the completed row's expiry (alarm retention clock) aligned
   *  with an in-place GrantGroup renewal. No-op for non-COMPLETED rows. */
  renewExpiry(grantFingerprint: string, expiresAtMs: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE idempotency_index SET expires_at = ?, updated_at = ? WHERE grant_fingerprint = ? AND state = 'COMPLETED'",
      expiresAtMs,
      Date.now(),
      grantFingerprint,
    );
  }

  async markFailed(grantFingerprint: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE idempotency_index SET state = 'FAILED', updated_at = ? WHERE grant_fingerprint = ? AND state = 'PENDING'",
        Date.now(),
        grantFingerprint,
      );
    });
    await this.seedAlarm();
  }

  get(grantFingerprint: string): IndexRow | null {
    return firstRow(this.ctx.storage.sql.exec("SELECT * FROM idempotency_index WHERE grant_fingerprint = ?", grantFingerprint).toArray());
  }

  /** Alarm: drop long-expired FAILED rows (COMPLETED rows must outlive their grant). */
  async alarm(): Promise<void> {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.ctx.storage.sql.exec("DELETE FROM idempotency_index WHERE state = 'FAILED' AND updated_at < ?", cutoff);
    const due = this.nextAlarmDue();
    if (due !== null) {
      await this.ctx.storage.setAlarm(due);
    }
  }

  /**
   * Next alarm due, computed from the table so seeding and alarm() rescheduling
   * can never drift: earliest FAILED purge time (updated_at + 7d, when the row
   * becomes deletable) vs earliest COMPLETED re-arm time (expires_at + 7d, the
   * original alarm() computation). Null when neither candidate exists.
   *
   * Future-only (Slice 187, MINOR-183-1 class; GrantGroupDO discipline): a
   * candidate is included only when its due is still in the future
   * (`due > now`, one `now` captured once per computation for both queries),
   * so a past due can never poison the min() or be re-armed forever. The
   * filter sits in the query (earliest *future* candidate per state) so a
   * past earliest row cannot mask a younger row of the same state whose due
   * is still future. COMPLETED rows are never deleted by alarm(), so a past
   * COMPLETED due previously re-armed indefinitely; a past FAILED due is
   * normally auto-removed by alarm()'s upfront DELETE before rescheduling,
   * but seedAlarm() must not arm it either (same trade-off as
   * ShardAllocatorDO: it arms nothing until the next candidate/mutating op,
   * and a later firing's upfront DELETE still purges the row). No daily
   * backstop is added: the candidate set is purge-driven, so no future
   * candidate arms nothing (Slice 183 F8).
   */
  private nextAlarmDue(): number | null {
    const retentionMs = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const failed = this.ctx.storage.sql.exec(
      "SELECT updated_at FROM idempotency_index WHERE state = 'FAILED' AND updated_at > ? ORDER BY updated_at ASC LIMIT 1",
      now - retentionMs,
    ).toArray() as { updated_at: number }[];
    const completed = this.ctx.storage.sql.exec(
      "SELECT expires_at FROM idempotency_index WHERE state = 'COMPLETED' AND expires_at > ? ORDER BY expires_at ASC LIMIT 1",
      now - retentionMs,
    ).toArray() as { expires_at: number }[];
    const candidates: number[] = [];
    if (failed.length > 0) candidates.push(failed[0].updated_at + retentionMs);
    if (completed.length > 0) candidates.push(completed[0].expires_at + retentionMs);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  /**
   * Best-effort alarm seeding after a mutating tx commits (setAlarm is async and
   * cannot run inside transactionSync, whose atomicity is unchanged). An
   * already-earlier alarm is kept, never postponed; a lost seed self-heals on
   * the next mutating op.
   */
  private async seedAlarm(): Promise<void> {
    try {
      const due = this.nextAlarmDue();
      if (due === null) return;
      const existing = await this.ctx.storage.getAlarm();
      if (existing !== null && existing <= due) return;
      await this.ctx.storage.setAlarm(due);
    } catch {
      // Best-effort only: the state change already committed above.
    }
  }
}

export function idempotencyStub(
  ns: DurableObjectNamespace,
  grantFingerprint: string,
  shardCount: number,
): DurableObjectStub<IdempotencyIndexDO> {
  // Bucket by stable hex prefix so lookup never depends on delivery version.
  const bucket = parseInt(grantFingerprint.slice(0, 8), 16) % shardCount;
  return ns.getByName(`idem:${bucket}`) as DurableObjectStub<IdempotencyIndexDO>;
}
