// ShardAllocatorDO — one per (version, shard). Atomic Group ID watermark +
// idempotent reservations (Phase 2, criteria 2/5). Group IDs never reused:
// next_group_id increments inside the same transaction as the PENDING row,
// before any GroupDO exists, and is never decremented on abort.
import { DurableObject } from "cloudflare:workers";
import type { GrantRecord } from "../types";

interface ReservationRow {
  grant_fingerprint: string;
  request_fingerprint: string;
  status: string;
  group_id: number | null;
  grant_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface ReserveResult {
  status: "RESERVED" | "EXISTS" | "CONFLICT" | "GROUP_FULL" | "NOT_FOUND";
  groupId: number | null;
  grant: GrantRecord | null;
}

export class ShardAllocatorDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS allocator_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_group_id INTEGER NOT NULL DEFAULT 0,
        current_group_id INTEGER,
        high_watermark INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS reservations (
        grant_fingerprint TEXT PRIMARY KEY,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        group_id INTEGER,
        grant_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_status_updated ON reservations (status, updated_at);
      CREATE TABLE IF NOT EXISTS groups (
        group_id INTEGER PRIMARY KEY,
        committed_count INTEGER NOT NULL DEFAULT 0,
        reserved_count INTEGER NOT NULL DEFAULT 0,
        creation_max_grants INTEGER NOT NULL DEFAULT 64,
        closed INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  /** Atomic: find-or-create the current group (capacity check) + insert PENDING reservation + bump watermark. */
  async reserveGrant(grantFingerprint: string, requestFingerprint: string, grant: GrantRecord, maxGrants: number): Promise<ReserveResult> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.findReservation(grantFingerprint);
      if (existing) {
        if (existing.request_fingerprint !== requestFingerprint) return { status: "CONFLICT" as const, groupId: existing.group_id, grant: null };
        return { status: "EXISTS" as const, groupId: existing.group_id, grant: existing.grant_json ? (JSON.parse(existing.grant_json) as GrantRecord) : null };
      }
      this.ensureState();
      const state = this.currentState();
      let groupId = state.current_group_id;

      const row = groupId === null ? null : this.groupRow(groupId);
      const effectiveMax = Math.min(row?.creation_max_grants ?? maxGrants, maxGrants);
      const used = row ? row.committed_count + row.reserved_count : 0;
      if (groupId === null || row === null || row.closed === 1 || used >= effectiveMax) {
        groupId = this.allocateGroup(maxGrants);
      } else if (row.committed_count + row.reserved_count >= effectiveMax) {
        groupId = this.allocateGroup(maxGrants);
      }

      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO reservations (grant_fingerprint, request_fingerprint, status, group_id, grant_json, created_at, updated_at) VALUES (?, ?, 'PENDING', ?, ?, ?, ?)",
        grantFingerprint,
        requestFingerprint,
        groupId,
        JSON.stringify(grant),
        now,
        now,
      );
      this.ctx.storage.sql.exec("UPDATE groups SET reserved_count = reserved_count + 1 WHERE group_id = ?", groupId);
      return { status: "RESERVED" as const, groupId, grant: null };
    });
    await this.seedAlarm();
    return result;
  }

  /** PENDING → COMMITTED. Idempotent; a COMMITTED retry returns the same group. */
  async commitGrant(grantFingerprint: string, requestFingerprint: string): Promise<{ status: "COMMITTED" | "CONFLICT" | "NOT_FOUND"; groupId: number | null }> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.findReservation(grantFingerprint);
      if (!existing) return { status: "NOT_FOUND" as const, groupId: null };
      if (existing.request_fingerprint !== requestFingerprint) return { status: "CONFLICT" as const, groupId: existing.group_id };
      if (existing.status === "COMMITTED") return { status: "COMMITTED" as const, groupId: existing.group_id };
      // FAILED (aborted) is terminal: abort already returned the reserved
      // slot, so committing must not resurrect it or decrement again.
      if (existing.status === "FAILED") return { status: "CONFLICT" as const, groupId: existing.group_id };
      const groupId = existing.group_id!;
      this.ctx.storage.sql.exec("UPDATE reservations SET status = 'COMMITTED', updated_at = ? WHERE grant_fingerprint = ?", Date.now(), grantFingerprint);
      this.ctx.storage.sql.exec("UPDATE groups SET reserved_count = MAX(reserved_count - 1, 0), committed_count = committed_count + 1 WHERE group_id = ?", groupId);
      return { status: "COMMITTED" as const, groupId };
    });
    await this.seedAlarm();
    return result;
  }

  /** PENDING → FAILED. The group count is returned to the pool for capacity accounting,
   *  but the group_id itself is NEVER reused (criterion 5). */
  async abortGrant(grantFingerprint: string): Promise<{ status: "ABORTED" | "NOT_FOUND" | "ALREADY_COMMITTED" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.findReservation(grantFingerprint);
      if (!existing) return { status: "NOT_FOUND" as const };
      if (existing.status === "COMMITTED") return { status: "ALREADY_COMMITTED" as const };
      if (existing.status !== "FAILED") {
        this.ctx.storage.sql.exec("UPDATE reservations SET status = 'FAILED', updated_at = ? WHERE grant_fingerprint = ?", Date.now(), grantFingerprint);
        if (existing.group_id !== null) {
          this.ctx.storage.sql.exec("UPDATE groups SET reserved_count = MAX(reserved_count - 1, 0) WHERE group_id = ?", existing.group_id);
        }
      }
      return { status: "ABORTED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  getReservation(grantFingerprint: string): { status: string; groupId: number | null; grant: GrantRecord | null } | null {
    const row = this.findReservation(grantFingerprint);
    if (!row) return null;
    return { status: row.status, groupId: row.group_id, grant: row.grant_json ? (JSON.parse(row.grant_json) as GrantRecord) : null };
  }

  /** Alarm: abandoned PENDING reservations are left intact (GroupDO reconcile owns
   *  the truth). Only FAILED rows older than 7 days are cleared; the watermark stays.
   *  Reschedule considers the FAILED purge due alongside PENDING staleness, so a
   *  FAILED-only shard (last PENDING resolved) still re-arms for the purge. */
  async alarm(): Promise<void> {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.ctx.storage.sql.exec("DELETE FROM reservations WHERE status = 'FAILED' AND updated_at < ?", cutoff);
    const due = this.nextAlarmDue();
    if (due !== null) {
      await this.ctx.storage.setAlarm(due);
    }
  }

  /**
   * Next alarm due, computed from the table so seeding and alarm() rescheduling
   * can never drift: earliest FAILED purge time (updated_at + 7d, when the row
   * becomes deletable) vs earliest PENDING stale time (updated_at + 24h, the
   * original alarm() computation). Null when neither candidate exists.
   *
   * Future-only (Slice 187, MINOR-183-1 class; GrantGroupDO discipline): a
   * candidate is included only when its due is still in the future
   * (`updated_at + retention > now`, one `now` per computation), so a past
   * due can never poison the min() or be re-armed forever — alarm() leaves
   * PENDING rows intact, so an abandoned >24h PENDING row previously
   * re-armed its past instant on every firing. The filter sits in the query
   * (earliest *future* candidate per status) so a past earliest row cannot
   * mask a younger row of the same status whose due is still future.
   * Trade-off for FAILED: post-DELETE in alarm() the filter is normally
   * automatic (past-due FAILED rows were just purged), but seedAlarm() must
   * not arm a past FAILED due either. A >7d FAILED row armed in the past
   * self-heals in one alarm pass today (the firing's upfront DELETE purges
   * it); with the filter it simply arms nothing until the next FAILED
   * row/mutating op, and if an alarm later fires for any reason the upfront
   * DELETE still purges it. No daily backstop is added: the candidate set
   * is purge-driven, so no future candidate arms nothing (Slice 183 F8).
   */
  private nextAlarmDue(): number | null {
    const now = Date.now();
    const candidates: number[] = [];
    const stale = this.ctx.storage.sql
      .exec("SELECT grant_fingerprint, updated_at FROM reservations WHERE status = 'PENDING' AND updated_at > ? ORDER BY updated_at ASC LIMIT 1", now - 24 * 60 * 60 * 1000)
      .toArray() as { updated_at: number }[];
    if (stale.length > 0) candidates.push(stale[0].updated_at + 24 * 60 * 60 * 1000);
    const failed = this.ctx.storage.sql
      .exec("SELECT grant_fingerprint, updated_at FROM reservations WHERE status = 'FAILED' AND updated_at > ? ORDER BY updated_at ASC LIMIT 1", now - 7 * 24 * 60 * 60 * 1000)
      .toArray() as { updated_at: number }[];
    if (failed.length > 0) candidates.push(failed[0].updated_at + 7 * 24 * 60 * 60 * 1000);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  /**
   * Best-effort alarm seeding after a mutating tx commits (setAlarm is
   * async and cannot run inside transactionSync — slice 106 pattern).
   * The due mirrors alarm()'s own computation exactly (nextAlarmDue());
   * without it the first alarm is never seeded and alarm()'s reschedule
   * is unreachable — including for a FAILED-only shard with no PENDING
   * row left to offer a due. An already-earlier alarm is kept, never
   * postponed; a lost seed self-heals on the next mutating op.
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

  getDebugState(): { nextGroupId: number; highWatermark: number; groups: number } {
    this.ensureState();
    const state = this.currentState();
    const groups = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM groups").toArray() as { n: number }[];
    return { nextGroupId: state.next_group_id, highWatermark: state.high_watermark, groups: Number(groups[0]?.n ?? 0) };
  }

  /** Settlement dispatcher source: all allocated group IDs for this shard. */
  listGroups(): number[] {
    return (this.ctx.storage.sql.exec("SELECT group_id FROM groups ORDER BY group_id ASC").toArray() as { group_id: number }[]).map(
      (r) => r.group_id,
    );
  }

  private ensureState(): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO allocator_state (id, next_group_id, current_group_id, high_watermark) VALUES (1, 0, NULL, 0)");
  }

  private currentState(): { next_group_id: number; current_group_id: number | null; high_watermark: number } {
    const rows = this.ctx.storage.sql.exec("SELECT next_group_id, current_group_id, high_watermark FROM allocator_state WHERE id = 1").toArray() as {
      next_group_id: number;
      current_group_id: number | null;
      high_watermark: number;
    }[];
    return rows[0];
  }

  private groupRow(groupId: number): { group_id: number; committed_count: number; reserved_count: number; creation_max_grants: number; closed: number } | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT group_id, committed_count, reserved_count, creation_max_grants, closed FROM groups WHERE group_id = ?", groupId)
      .toArray() as { group_id: number; committed_count: number; reserved_count: number; creation_max_grants: number; closed: number }[];
    return rows[0] ?? null;
  }

  private allocateGroup(maxGrants: number): number {
    const state = this.currentState();
    const groupId = state.next_group_id;
    this.ctx.storage.sql.exec(
      "UPDATE allocator_state SET next_group_id = ?, current_group_id = ?, high_watermark = ? WHERE id = 1",
      groupId + 1,
      groupId,
      Math.max(state.high_watermark, groupId),
    );
    this.ctx.storage.sql.exec(
      "INSERT INTO groups (group_id, committed_count, reserved_count, creation_max_grants, closed) VALUES (?, 0, 0, ?, 0)",
      groupId,
      maxGrants,
    );
    return groupId;
  }

  private findReservation(grantFingerprint: string): ReservationRow | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT grant_fingerprint, request_fingerprint, status, group_id, grant_json, created_at, updated_at FROM reservations WHERE grant_fingerprint = ?", grantFingerprint)
      .toArray() as unknown as ReservationRow[];
    return rows[0] ?? null;
  }
}
