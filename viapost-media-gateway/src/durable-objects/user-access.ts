// UserAccessDO — fifth DO (one per user). Dashboard-only session rate limit
// (token bucket) + concurrent stream leases (contract §7/§8/§14, decisions).
// PROVIDER_FETCH and BEARER_DIRECT never enter this DO's stream/rate paths.
//
// State is SQLite per user; all mutations run inside transactionSync so a
// concurrent acquire cannot exceed the stream cap. Alarm reclaims expired
// leases (Worker crash mid-stream) and schedules the next expiry. Duplicate
// acquire/release are idempotent. Token bucket recovers across DO restarts
// via the persisted `updated_at` refill math.
import { DurableObject } from "cloudflare:workers";

export interface UserAccessConfig {
  sessionTokenBurst: number;
  sessionRefillPerSecond: number;
  maxConcurrentStreams: number;
  streamLeaseTtlMs: number;
  maxStreamDurationMs: number;
}

export const MAX_CONCURRENT_STREAMS_DASHBOARD = 1000;

export const DEFAULT_USER_ACCESS: UserAccessConfig = {
  sessionTokenBurst: 20,
  sessionRefillPerSecond: 5,
  maxConcurrentStreams: MAX_CONCURRENT_STREAMS_DASHBOARD,
  streamLeaseTtlMs: 30_000,
  maxStreamDurationMs: 10 * 60 * 1000,
};

/** Build a UserAccessConfig from a grant's effective-policy snapshot.
 *  DASHBOARD_PREVIEW is the only mode whose concurrency is capped
 *  (maxConcurrentStreamsPerUser, default 1000); PROVIDER_FETCH is never
 *  capped by this field — its quotas live in TenantQuotaDO (daily /
 *  provider budget) and GrantGroupDO (grant byte budget). */
export function userAccessConfigFromPolicy(
  policy: Record<string, unknown> | null | undefined,
): UserAccessConfig {
  const pick = <T,>(v: unknown, fallback: T): T => (v === undefined || v === null ? fallback : (v as T));
  return {
    sessionTokenBurst: pick<number>(policy?.sessionBurstCapacity, DEFAULT_USER_ACCESS.sessionTokenBurst),
    sessionRefillPerSecond: pick<number>(policy?.sessionRefillPerSecond, DEFAULT_USER_ACCESS.sessionRefillPerSecond),
    maxConcurrentStreams: pick<number>(policy?.maxConcurrentStreamsPerUser, MAX_CONCURRENT_STREAMS_DASHBOARD),
    streamLeaseTtlMs: DEFAULT_USER_ACCESS.streamLeaseTtlMs,
    maxStreamDurationMs: DEFAULT_USER_ACCESS.maxStreamDurationMs,
  };
}

export type SessionDecision = "ALLOW" | "RATE_LIMITED";

export interface Lease {
  leaseId: string;
  /**
   * Request fingerprint the lease is bound to. Same leaseId + different
   * fingerprint → CONFLICT (the id is bound to exactly one logical stream).
   */
  fingerprint?: string;
  startedAt: number;
  expiresAt: number;
  maxDurationAt: number;
  releasedAt: number | null;
}

export interface LeaseResult {
  status: "ACQUIRED" | "EXISTS" | "FULL" | "RATE_LIMITED" | "EXPIRED" | "RELEASED" | "CONFLICT";
  lease: Lease | null;
  activeStreams: number;
}

export class UserAccessDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS user_access (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stream_leases (
        lease_id TEXT PRIMARY KEY,
        fingerprint TEXT,
        started_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        max_duration_at INTEGER NOT NULL,
        released_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_leases_expiry ON stream_leases (expires_at);
      CREATE INDEX IF NOT EXISTS idx_leases_open_expiry ON stream_leases (expires_at, max_duration_at) WHERE released_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_leases_released_expiry ON stream_leases (expires_at) WHERE released_at IS NOT NULL
    `);
    // Slice 201 index coverage (audit: slice201 report):
    // - idx_leases_open_expiry serves the next-due SELECT in doAlarm()
    //   and seedAlarm() (released_at IS NULL AND expires_at > ? ORDER BY
    //   expires_at ASC LIMIT 1 — first index entry past now is the due)
    //   and activeCount() (released_at IS NULL AND expires_at > ? AND
    //   max_duration_at > ? — both range columns in the index, so the
    //   released-but-unexpired segment is never scanned).
    // - idx_leases_released_expiry serves the doAlarm() purge DELETE
    //   (released_at IS NOT NULL AND expires_at < ? — only released rows
    //   are indexed, so expired-but-unreleased rows, which are never
    //   purged, are never scanned at every alarm).
    // idx_leases_expiry is retained unchanged for existing deployments.
  }

  /** Consume one session token. The refill math alone decides ALLOW vs 429. */
  consumeSessionToken(now: number, cfg: UserAccessConfig): SessionDecision {
    return this.ctx.storage.transactionSync(() => {
      const row = this.bucketRow(cfg, now);
      const avail = this.availableTokens(row, now, cfg);
      let decision: SessionDecision;
      if (avail >= 1) {
        this.setBucket(avail - 1, now);
        decision = "ALLOW";
      } else {
        // Persist the refilled value even on deny so restarts resume correctly.
        this.setBucket(avail, now);
        decision = "RATE_LIMITED";
      }
      return decision;
    });
  }

  /**
   * Consume a single dashboard session token (no lease). Used as the first step of
   * the conditional-GET flow: Grant auth → consume token → HEAD preflight →
   * if 304, stop here (Session 1 / Lease 0 / Byte 0). Never acquires a lease.
   */
  consumeDashboardSessionToken(now: number, cfg: UserAccessConfig): SessionDecision {
    return this.consumeSessionToken(now, cfg);
  }

  /**
   * Acquire a stream lease WITHOUT consuming a session token. Must be called
   * after `consumeDashboardSessionToken`. For a 304 preflight, callers must
   * NOT call this at all (Lease stays 0). For HEAD, callers must pass
   * leaseId=null — HEAD counts as a session request only.
   * If the lease already exists with the same fingerprint, return EXISTS.
   */
  async acquireDashboardStreamLease(
    leaseId: string,
    now: number,
    cfg: UserAccessConfig,
    fingerprint?: string,
  ): Promise<LeaseResult> {
    return this.acquireLease(leaseId, now, cfg, fingerprint);
  }

  /**
   * Atomic Dashboard authorization: session token + (optionally) stream lease
   * committed in ONE transactionSync — no compensation needed.
   * When `startStream=true` and the stream cap is full, the token IS consumed
   * (by design — a full-stream request still counts toward session rate limit).
   */
  async authorizeDashboardAccess(
    leaseId: string | null,
    now: number,
    cfg: UserAccessConfig,
    fingerprint?: string,
  ): Promise<{ decision: "ALLOW" | "RATE_LIMITED" | "FULL" | "CONFLICT"; lease: Lease | null }> {
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.bucketRow(cfg, now);
      const avail = this.availableTokens(row, now, cfg);
      if (avail < 1) {
        this.setBucket(avail, now);
        return { decision: "RATE_LIMITED" as const, lease: null };
      }
      if (leaseId !== null) {
        // Fingerprint binding: same ID + different fingerprint is a CONFLICT. Do
        // NOT consume a token on conflict (fail before reserving).
        const existing = this.leaseRow(leaseId);
        if (existing && existing.fingerprint !== undefined && fingerprint !== undefined && existing.fingerprint !== fingerprint) {
          this.setBucket(avail, now);
          return { decision: "CONFLICT" as const, lease: existing };
        }
        if (existing && existing.releasedAt === null && existing.expiresAt > now) {
          this.setBucket(avail - 1, now);
          return { decision: "ALLOW" as const, lease: existing };
        }
        const active = this.activeCount(now);
        if (active >= cfg.maxConcurrentStreams) {
          this.setBucket(avail - 1, now);
          return { decision: "FULL" as const, lease: null };
        }
        const lease: Lease = {
          leaseId,
          fingerprint,
          startedAt: now,
          expiresAt: now + cfg.streamLeaseTtlMs,
          maxDurationAt: now + cfg.maxStreamDurationMs,
          releasedAt: null,
        };
        this.ctx.storage.sql.exec(
          "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, ?, ?, ?, ?, NULL)",
          leaseId,
          fingerprint ?? null,
          lease.startedAt,
          lease.expiresAt,
          lease.maxDurationAt,
        );
        this.setBucket(avail - 1, now);
        return { decision: "ALLOW" as const, lease };
      }
      this.setBucket(avail - 1, now);
      return { decision: "ALLOW" as const, lease: null };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Acquire a stream lease atomically. Same ID + active lease + same fingerprint → EXISTS.
   * Same ID + different fingerprint → CONFLICT. Same ID + expired/released → EXPIRED/RELEASED.
   * Beyond the cap → FULL.
   */
  async acquireLease(leaseId: string, now: number, cfg: UserAccessConfig, fingerprint?: string): Promise<LeaseResult> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.leaseRow(leaseId);
      if (existing) {
        if (existing.releasedAt !== null) return { status: "RELEASED" as const, lease: existing, activeStreams: this.activeCount(now) };
        if (existing.expiresAt <= now) return { status: "EXPIRED" as const, lease: existing, activeStreams: this.activeCount(now) };
        // Active lease: fingerprint must match if both are bound.
        if (existing.fingerprint !== undefined && fingerprint !== undefined && existing.fingerprint !== fingerprint) {
          return { status: "CONFLICT" as const, lease: existing, activeStreams: this.activeCount(now) };
        }
        return { status: "EXISTS" as const, lease: existing, activeStreams: this.activeCount(now) };
      }
      const active = this.activeCount(now);
      if (active >= cfg.maxConcurrentStreams) {
        return { status: "FULL" as const, lease: null, activeStreams: active };
      }
      const lease: Lease = {
        leaseId,
        fingerprint,
        startedAt: now,
        expiresAt: now + cfg.streamLeaseTtlMs,
        maxDurationAt: now + cfg.maxStreamDurationMs,
        releasedAt: null,
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO stream_leases (lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at) VALUES (?, ?, ?, ?, ?, NULL)",
        leaseId,
        fingerprint ?? null,
        lease.startedAt,
        lease.expiresAt,
        lease.maxDurationAt,
      );
      return { status: "ACQUIRED" as const, lease, activeStreams: active + 1 };
    });
    await this.seedAlarm();
    return result;
  }

  /** Extend lease expiry by TTL, never beyond startedAt + maxStreamDuration. Idempotent. */
  async heartbeat(leaseId: string, now: number, cfg: UserAccessConfig): Promise<Lease | null> {
    const result = this.ctx.storage.transactionSync(() => {
      const lease = this.leaseRow(leaseId);
      if (!lease || lease.releasedAt !== null) return null;
      if (now >= lease.maxDurationAt) return null;
      // Never resurrect — an expired lease must not be extended by heartbeat.
      if (lease.expiresAt <= now) return null;
      const nextExpiry = Math.min(now + cfg.streamLeaseTtlMs, lease.maxDurationAt);
      this.ctx.storage.sql.exec("UPDATE stream_leases SET expires_at = ? WHERE lease_id = ?", nextExpiry, leaseId);
      return { ...lease, expiresAt: nextExpiry };
    });
    await this.seedAlarm();
    return result;
  }

  /** Release a lease. Duplicate release returns false (no-op). */
  async releaseLease(leaseId: string, now: number): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => {
      const lease = this.leaseRow(leaseId);
      if (!lease || lease.releasedAt !== null) return false;
      this.ctx.storage.sql.exec("UPDATE stream_leases SET released_at = ? WHERE lease_id = ?", now, leaseId);
      return true;
    });
    await this.seedAlarm();
    return result;
  }

  /** Test/debug hook: run the same reclamation path the alarm runs. */
  async reclaimExpired(): Promise<void> {
    await this.doAlarm();
  }

  /** Alarm entry: reclaim expired lease rows and schedule the next expiry. */
  async alarm(): Promise<void> {
    await this.doAlarm();
  }

  private async doAlarm(): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM stream_leases WHERE released_at IS NOT NULL AND expires_at < ?", now);
    const next = this.ctx.storage.sql
      .exec("SELECT expires_at FROM stream_leases WHERE released_at IS NULL AND expires_at > ? ORDER BY expires_at ASC LIMIT 1", now)
      .toArray() as { expires_at: number }[];
    if (next.length > 0) {
      await this.ctx.storage.setAlarm(next[0].expires_at);
    }
  }

  /**
   * Best-effort alarm seeding after a mutating tx commits (setAlarm is
   * async and cannot run inside transactionSync — slice 106 pattern).
   * The due is the same future-only computation doAlarm() uses for its
   * reschedule (slice 182): the earliest unreleased expires_at with
   * expires_at > now, queried here exactly as doAlarm() queries it, so
   * seeding arms exactly the instant doAlarm() would arm and never a
   * past-due instant; without it the first alarm is never seeded and
   * doAlarm()'s reschedule is unreachable. An already-earlier alarm
   * is kept, never postponed; a lost seed self-heals on the next
   * mutating op. Future-only guard: an already-expired unreleased
   * lease is lazy-masked on read (activeCount filters it), and arming
   * a past-due alarm would spin doAlarm()'s reschedule, which re-arms
   * at that same past instant.
   */
  private async seedAlarm(): Promise<void> {
    try {
      const now = Date.now();
      const next = this.ctx.storage.sql
        .exec("SELECT expires_at FROM stream_leases WHERE released_at IS NULL AND expires_at > ? ORDER BY expires_at ASC LIMIT 1", now)
        .toArray() as { expires_at: number }[];
      if (next.length === 0) return;
      const due = next[0].expires_at;
      const existing = await this.ctx.storage.getAlarm();
      if (existing !== null && existing <= due) return;
      await this.ctx.storage.setAlarm(due);
    } catch {
      // Best-effort only: the state change already committed above.
    }
  }

  getState(now: number, cfg: UserAccessConfig): { tokens: number; activeStreams: number } {
    return this.ctx.storage.transactionSync(() => {
      const row = this.bucketRow(cfg, now);
      return { tokens: this.availableTokens(row, now, cfg), activeStreams: this.activeCount(now) };
    });
  }

  // ---- internals ---------------------------------------------------------

  private bucketRow(cfg: UserAccessConfig, now: number): { tokens: number; updated_at: number } {
    const rows = this.ctx.storage.sql.exec("SELECT tokens, updated_at FROM user_access WHERE id = 1").toArray() as { tokens: number; updated_at: number }[];
    if (rows[0]) return rows[0];
    this.setBucket(cfg.sessionTokenBurst, now);
    return { tokens: cfg.sessionTokenBurst, updated_at: now };
  }

  private availableTokens(row: { tokens: number; updated_at: number }, now: number, cfg: UserAccessConfig): number {
    const elapsed = Math.max(0, now - row.updated_at);
    const refilled = row.tokens + (elapsed / 1000) * cfg.sessionRefillPerSecond;
    return Math.min(cfg.sessionTokenBurst, refilled);
  }

  private setBucket(tokens: number, now: number): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO user_access (id, tokens, updated_at) VALUES (1, ?, ?)",
      tokens,
      now,
    );
  }

  private leaseRow(leaseId: string): Lease | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT lease_id, fingerprint, started_at, expires_at, max_duration_at, released_at FROM stream_leases WHERE lease_id = ?", leaseId)
      .toArray() as { lease_id: string; fingerprint: string | null; started_at: number; expires_at: number; max_duration_at: number; released_at: number | null }[];
    const r = rows[0];
    if (!r) return null;
    return {
      leaseId: r.lease_id,
      fingerprint: r.fingerprint ?? undefined,
      startedAt: r.started_at,
      expiresAt: r.expires_at,
      maxDurationAt: r.max_duration_at,
      releasedAt: r.released_at,
    };
  }

  private activeCount(now: number): number {
    // A lease is active only strictly before both expiry and max duration.
    // At `now >= maxDurationAt` heartbeat is refused (see heartbeat), so the
    // lease must not count as active either.
    const rows = this.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS n FROM stream_leases WHERE released_at IS NULL AND expires_at > ? AND max_duration_at > ?",
      now,
      now,
    ).toArray() as { n: number }[];
    return Number(rows[0]?.n ?? 0);
  }
}
