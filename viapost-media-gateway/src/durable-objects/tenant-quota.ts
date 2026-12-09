// TenantQuotaDO — one per tenant (`tenant:{tenantId}:quota`). Phase 1+2 slice:
// current effective policy + revision tuple + hash (contract §6.2.1) with
// durable recovery. Quota/lease accounting (P0, infra prompt §12/§14).
//
// DAILY TRANSFER ACCOUNTING (Agent 2 spec):
//   state: tenantId, utcDay, usedBytes, reservedBytes,
//          dailyTransferLimitBytes (null = unbounded usage STILL RECORDED
//          for observability/billing; only the admission check skips),
//          reservations (keyed by reservationId).
//   admission: usedBytes + reservedBytes + requestedBytes <= limit,
//     atomically in one SQLite transaction.
//   UTC DAY: fixed at RESERVATION time (reservation.utcDay persisted, and
//     settle uses the STORED utcDay — never re-derives from `now`).
//   POLICY SNAPSHOT: each reservation stores platformPolicyRevision,
//     tenantPolicyVersion, dailyLimitSnapshot at creation time. New
//     requests read the live policy; existing reservations settle by
//     their snapshot (policy changes mid-stream never re-price them).
//   PROVIDER BUDGET (§12) is a SEPARATE dimension: provider counters are
//     keyed tenant×utcDay×providerId, never mixed with DASHBOARD_PREVIEW
//     daily totals. PULL_FROM_URL provider delivery uses
//     providerByteBudget as its own counter; dashboard GET 200/206
//     consumes dailyTransferLimitBytes. A request hits exactly one
//     counter family per access mode.
//
//   DOUBLE-APPLY (§1 spec): a PROVIDER_FETCH request consumes BOTH the
//     overall daily counter (providerId='') AND the provider counter
//     (providerId=<id>) under the SAME reservationId. Dashboard requests
//     consume only the overall counter. Limits are enforced independently:
//     provider counter has providerByteBudget, overall has
//     dailyTransferLimitBytes; either DENY fails the whole reservation.
import { DurableObject } from "cloudflare:workers";
import { canonicalJson } from "../crypto/fingerprint";

export type TenantByteDecision = "ALLOW" | "DENY_LIMIT" | "CONFLICT" | "EXISTS" | "SETTLED" | "NOT_FOUND" | "RELEASED";
export type CompletionStatus = "COMPLETED" | "CANCELLED" | "UPSTREAM_ERROR" | "BYTE_LIMIT_EXCEEDED" | "UNCERTAIN" | "REVOKED";

export interface ReserveTenantBytesInput {
  reservationId: string;
  utcDay: string; // "YYYY-MM-DD" fixed at request start (UTC)
  expectedBytes: string;
  /** null = unbounded (usage still recorded; admission check skipped). */
  dailyTransferLimitBytes: string | null;
  accessMode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT";
  providerId?: string | null;
  /** P0: independent per-provider budget (null = unbounded admission, usage still recorded). */
  providerByteBudget?: string | null;
  /** Policy snapshot at reservation time. Immutable for this reservation. */
  platformPolicyRevision?: number;
  tenantPolicyVersion?: number;
  dailyLimitSnapshot?: string | null;
}

export interface SettleTenantBytesInput {
  reservationId: string;
  bytesForwarded: string;
  completion: CompletionStatus;
}

interface DayTotals {
  usedBytes: bigint;
  reservedBytes: bigint;
}

interface TenantReservationRow {
  reservationId: string;
  utcDay: string;
  expectedBytes: bigint;
  settledBytes: bigint | null;
  completion: CompletionStatus | null;
  released: boolean;
  dailyLimit: bigint | null;
  accessMode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT";
  providerId: string | null;
  platformPolicyRevision: number | null;
  tenantPolicyVersion: number | null;
  createdAt: number | null;
  expiresAt: number | null;
  streamStartedAt: number | null;
}

export type RevisionDecision = "APPLY" | "DUPLICATE_OK" | "CONFLICT" | "STALE";

export interface PolicyState {
  platformPolicyRevision: number;
  tenantPolicyVersion: number;
  effectivePolicyHash: string;
  effectivePolicy: Record<string, unknown>;
  effectiveAt: string;
}

export function decideRevision(
  incoming: { platformPolicyRevision: number; tenantPolicyVersion: number; effectivePolicyHash: string },
  applied: { platformPolicyRevision: number; tenantPolicyVersion: number; effectivePolicyHash: string } | null,
): RevisionDecision {
  if (!applied) return "APPLY";
  const cmp =
    incoming.platformPolicyRevision !== applied.platformPolicyRevision
      ? incoming.platformPolicyRevision - applied.platformPolicyRevision
      : incoming.tenantPolicyVersion - applied.tenantPolicyVersion;
  if (cmp > 0) return "APPLY";
  if (cmp < 0) return "STALE";
  return incoming.effectivePolicyHash === applied.effectivePolicyHash ? "DUPLICATE_OK" : "CONFLICT";
}

export class TenantQuotaDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tenant_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        platform_policy_revision INTEGER NOT NULL,
        tenant_policy_version INTEGER NOT NULL,
        effective_policy_hash TEXT NOT NULL,
        effective_policy TEXT NOT NULL,
        effective_at TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tenant_byte_totals (
        utc_day TEXT NOT NULL,
        provider_id TEXT NOT NULL DEFAULT '',
        used_bytes TEXT NOT NULL DEFAULT '0',
        reserved_bytes TEXT NOT NULL DEFAULT '0',
        PRIMARY KEY (utc_day, provider_id)
      );
      CREATE TABLE IF NOT EXISTS tenant_byte_reservations (
        reservation_id TEXT PRIMARY KEY,
        utc_day TEXT NOT NULL,
        provider_id TEXT NOT NULL DEFAULT '',
        expected_bytes TEXT NOT NULL,
        settled_bytes TEXT,
        completion TEXT,
        released INTEGER NOT NULL DEFAULT 0,
        daily_limit TEXT,
        access_mode TEXT NOT NULL,
        platform_policy_revision INTEGER,
        tenant_policy_version INTEGER,
        provider_byte_budget TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        stream_started_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_res_day ON tenant_byte_reservations (utc_day);
      -- Slice 196: covers reclaimOrphanedTenantReservations' SELECT ... WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? (this file, reclaimOrphanedTenantReservations). Partial: only currently-open rows enter the index, so the reclaim SEARCH stays bounded by open orphans while settled/released history (never purged) stays out.
      CREATE INDEX IF NOT EXISTS idx_tenant_res_open_expires ON tenant_byte_reservations (expires_at) WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL;
    `);
    // Additive columns for existing deployments (CREATE TABLE is
    // IF NOT EXISTS-only); each new column is nullable on purpose.
    // NOTE: `provider_byte_budget` is created fresh in CREATE TABLE
    // above (new DBs); existing DBs need ALTER. Duplicate-column
    // errors are swallowed — the column either exists already or
    // was just created above.
    for (const sql of [
      "ALTER TABLE tenant_byte_reservations ADD COLUMN provider_byte_budget TEXT",
      "ALTER TABLE tenant_byte_reservations ADD COLUMN expires_at INTEGER",
      "ALTER TABLE tenant_byte_reservations ADD COLUMN stream_started_at INTEGER",
    ]) {
      try {
        this.ctx.storage.sql.exec(sql);
      } catch {
        /* column already exists */
      }
    }
  }

  /**
   * Reserve bytes against the tenant daily (or provider-budget) counter
   * (infra prompt §12/§14). Atomic formula:
   *   usedBytes + reservedBytes + requestedBytes <= dailyLimit
   * null limit = unlimited ADMISSION, but usage is STILL recorded on
   * settle (observability/billing). utcDay is persisted from the caller
   * (fixed at request start) and never recomputed at settle.
   * Idempotency: same ID + identical payload → EXISTS/SETTLED/RELEASED;
   * same ID + different payload → CONFLICT.
   */
  reserveTenantBytes(input: ReserveTenantBytesInput): { decision: TenantByteDecision } {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const existing = this.reservationRow(input.reservationId);
      if (existing) {
        const samePayload =
          existing.utcDay === input.utcDay &&
          existing.expectedBytes === BigInt(input.expectedBytes) &&
          existing.dailyLimit === (input.dailyTransferLimitBytes === null ? null : BigInt(input.dailyTransferLimitBytes)) &&
          existing.accessMode === input.accessMode &&
          existing.providerId === (input.providerId ?? null) &&
          existing.platformPolicyRevision === (input.platformPolicyRevision ?? null) &&
          existing.tenantPolicyVersion === (input.tenantPolicyVersion ?? null);
        if (samePayload) {
          if (existing.settledBytes !== null) return { decision: "SETTLED" as const };
          if (existing.released) return { decision: "RELEASED" as const };
          return { decision: "EXISTS" as const };
        }
        return { decision: "CONFLICT" as const };
      }
      const providerId = input.providerId ?? "";
      const requested = BigInt(input.expectedBytes);
      // OVERALL daily counter (providerId = '') always applies.
      const overall = this.totalsRow(input.utcDay, null);
      if (input.dailyTransferLimitBytes !== null) {
        if (overall.usedBytes + overall.reservedBytes + requested > BigInt(input.dailyTransferLimitBytes)) {
          return { decision: "DENY_LIMIT" as const };
        }
      }
      // PROVIDER counter (providerId = id) is additional and independent.
      if (providerId !== "") {
        const providerTotals = this.totalsRow(input.utcDay, providerId);
        const providerLimit = input.providerByteBudget !== undefined ? input.providerByteBudget : input.dailyTransferLimitBytes;
        if (providerLimit !== null && providerTotals.usedBytes + providerTotals.reservedBytes + requested > BigInt(providerLimit)) {
          return { decision: "DENY_LIMIT" as const };
        }
        // Reserve on both counters when in provider mode.
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO tenant_byte_totals (utc_day, provider_id, used_bytes, reserved_bytes) VALUES (?, ?, ?, ?)",
          input.utcDay,
          providerId,
          providerTotals.usedBytes.toString(),
          (providerTotals.reservedBytes + requested).toString(),
        );
      }
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO tenant_byte_totals (utc_day, provider_id, used_bytes, reserved_bytes) VALUES (?, ?, ?, ?)",
        input.utcDay,
        "",
        overall.usedBytes.toString(),
        (overall.reservedBytes + requested).toString(),
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO tenant_byte_reservations (reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, completion, released, daily_limit, access_mode, platform_policy_revision, tenant_policy_version, provider_byte_budget, created_at, expires_at, stream_started_at) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?, NULL)",
        input.reservationId,
        input.utcDay,
        providerId,
        input.expectedBytes,
        input.dailyTransferLimitBytes,
        input.accessMode,
        input.platformPolicyRevision ?? null,
        input.tenantPolicyVersion ?? null,
        input.providerByteBudget ?? null,
        now,
        now + 60_000,
      );
      return { decision: "ALLOW" as const };
    });
  }

  /**
   * Settle actual bytes. Idempotent by reservationId; UNCERTAIN bills the
   * full outstanding reservation (§14 recovery). Uses the STORED utcDay
   * and provider dimension — never the current date.
   */
  settleTenantBytes(input: SettleTenantBytesInput): { decision: TenantByteDecision } {
    return this.ctx.storage.transactionSync(() => {
      const row = this.reservationRow(input.reservationId);
      if (!row) return { decision: "NOT_FOUND" as const };
      if (row.released) return { decision: "RELEASED" as const };
      if (row.settledBytes !== null) return { decision: "SETTLED" as const };
      const forwarded = input.completion === "UNCERTAIN" ? row.expectedBytes : BigInt(input.bytesForwarded);
      const settleOne = (providerId: string) => {
        const totals = this.totalsRow(row.utcDay, providerId === "" ? null : providerId);
        const nextReserved = totals.reservedBytes - row.expectedBytes;
        const safeReserved = nextReserved < 0n ? 0n : nextReserved;
        this.ctx.storage.sql.exec(
          "UPDATE tenant_byte_totals SET used_bytes = ?, reserved_bytes = ? WHERE utc_day = ? AND provider_id = ?",
          (totals.usedBytes + forwarded).toString(),
          safeReserved.toString(),
          row.utcDay,
          providerId,
        );
      };
      // Overall daily counter ALWAYS.
      settleOne("");
      // Provider counter additionally (same reservationId, double-apply).
      if (row.providerId) settleOne(row.providerId);
      this.ctx.storage.sql.exec(
        "UPDATE tenant_byte_reservations SET settled_bytes = ?, completion = ? WHERE reservation_id = ?",
        forwarded.toString(),
        input.completion,
        input.reservationId,
      );
      return { decision: "SETTLED" as const };
    });
  }

  /** Compensation: release an outstanding reservation without billing it. */
  releaseTenantReservation(reservationId: string): { decision: TenantByteDecision } {
    return this.ctx.storage.transactionSync(() => {
      const row = this.reservationRow(reservationId);
      if (!row) return { decision: "NOT_FOUND" as const };
      if (row.released) return { decision: "RELEASED" as const };
      if (row.settledBytes !== null) return { decision: "SETTLED" as const };
      const releaseOne = (providerId: string) => {
        const totals = this.totalsRow(row.utcDay, providerId === "" ? null : providerId);
        const nextReserved = totals.reservedBytes - row.expectedBytes;
        const safeReserved = nextReserved < 0n ? 0n : nextReserved;
        this.ctx.storage.sql.exec(
          "UPDATE tenant_byte_totals SET reserved_bytes = ? WHERE utc_day = ? AND provider_id = ?",
          safeReserved.toString(),
          row.utcDay,
          providerId,
        );
      };
      releaseOne("");
      if (row.providerId) releaseOne(row.providerId);
      this.ctx.storage.sql.exec("UPDATE tenant_byte_reservations SET released = 1 WHERE reservation_id = ?", reservationId);
      return { decision: "RELEASED" as const };
    });
  }

  /** Read-only daily totals (test/observability hook). */
  tenantByteTotals(utcDay: string, providerId: string | null = null): { usedBytes: string; reservedBytes: string } {
    return this.ctx.storage.transactionSync(() => {
      const t = this.totalsRow(utcDay, providerId);
      return { usedBytes: t.usedBytes.toString(), reservedBytes: t.reservedBytes.toString() };
    });
  }

  /**
   * Cross-DO orphan reclaim (P0): the Grant leg is orphan-released by
   * GrantGroupDO.reclaimOrphanedReservations, but the Tenant leg
   * (same reservationId) would stay reserved forever. This method
   * releases exactly those no-stream-started Tenant rows past TTL,
   * never billing them (no byte ever left the worker). Idempotent:
   * settled/released rows are no-ops.
   */
  reclaimOrphanedTenantReservations(nowMs: number): { released: string[] } {
    return this.ctx.storage.transactionSync(() => {
      const orphans = this.ctx.storage.sql
        .exec(
          "SELECT reservation_id, utc_day, provider_id, expected_bytes FROM tenant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
          nowMs,
        )
        .toArray() as { reservation_id: string; utc_day: string; provider_id: string; expected_bytes: string }[];
      const released: string[] = [];
      for (const o of orphans) {
        const releaseOne = (pid: string) => {
          const totals = this.totalsRow(o.utc_day, pid === "" ? null : pid);
          const nextReserved = totals.reservedBytes - BigInt(o.expected_bytes);
          const safeReserved = nextReserved < 0n ? 0n : nextReserved;
          this.ctx.storage.sql.exec(
            "UPDATE tenant_byte_totals SET reserved_bytes = ? WHERE utc_day = ? AND provider_id = ?",
            safeReserved.toString(),
            o.utc_day,
            pid,
          );
        };
        releaseOne("");
        if (o.provider_id) releaseOne(o.provider_id);
        this.ctx.storage.sql.exec("UPDATE tenant_byte_reservations SET released = 1 WHERE reservation_id = ?", o.reservation_id);
        released.push(o.reservation_id);
      }
      return { released };
    });
  }

  /** Mark that the body stream actually started (mirrors the Grant leg). */
  markTenantStreamStarted(reservationId: string): { decision: "MARKED" | "NOT_FOUND" | "ALREADY_SETTLED" } {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec(
        "SELECT settled_bytes, released FROM tenant_byte_reservations WHERE reservation_id = ?",
        reservationId,
      ).toArray() as { settled_bytes: string | null; released: number }[];
      if (!rows[0]) return { decision: "NOT_FOUND" as const };
      if (rows[0].settled_bytes !== null || rows[0].released === 1) return { decision: "ALREADY_SETTLED" as const };
      this.ctx.storage.sql.exec(
        "UPDATE tenant_byte_reservations SET stream_started_at = ? WHERE reservation_id = ?",
        Date.now(),
        reservationId,
      );
      return { decision: "MARKED" as const };
    });
  }

  private totalsRow(utcDay: string, providerId: string | null): DayTotals {
    const rows = this.ctx.storage.sql.exec(
      "SELECT used_bytes, reserved_bytes FROM tenant_byte_totals WHERE utc_day = ? AND provider_id = ?",
      utcDay,
      providerId ?? "",
    ).toArray() as { used_bytes: string; reserved_bytes: string }[];
    if (!rows[0]) return { usedBytes: 0n, reservedBytes: 0n };
    return { usedBytes: BigInt(rows[0].used_bytes), reservedBytes: BigInt(rows[0].reserved_bytes) };
  }

  private reservationRow(reservationId: string): TenantReservationRow | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT reservation_id, utc_day, provider_id, expected_bytes, settled_bytes, completion, released, daily_limit, access_mode, platform_policy_revision, tenant_policy_version, created_at, expires_at, stream_started_at FROM tenant_byte_reservations WHERE reservation_id = ?",
      reservationId,
    ).toArray() as {
      reservation_id: string;
      utc_day: string;
      provider_id: string;
      expected_bytes: string;
      settled_bytes: string | null;
      completion: CompletionStatus | null;
      released: number;
      daily_limit: string | null;
      access_mode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT";
      platform_policy_revision: number | null;
      tenant_policy_version: number | null;
      created_at: number | null;
      expires_at: number | null;
      stream_started_at: number | null;
    }[];
    const r = rows[0];
    if (!r) return null;
    return {
      reservationId: r.reservation_id,
      utcDay: r.utc_day,
      expectedBytes: BigInt(r.expected_bytes),
      settledBytes: r.settled_bytes !== null ? BigInt(r.settled_bytes) : null,
      completion: r.completion,
      released: r.released === 1,
      dailyLimit: r.daily_limit !== null ? BigInt(r.daily_limit) : null,
      accessMode: r.access_mode,
      providerId: r.provider_id !== "" ? r.provider_id : null,
      platformPolicyRevision: r.platform_policy_revision,
      tenantPolicyVersion: r.tenant_policy_version,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      streamStartedAt: r.stream_started_at,
    };
  }

  /** Apply (or reject) an incoming policy per the revision rule. Persists before replying. */
  applyPolicy(incoming: PolicyState): { decision: RevisionDecision; applied: PolicyState | null } {
    return this.ctx.storage.transactionSync(() => {
      const current = this.current();
      const decision = decideRevision(
        {
          platformPolicyRevision: incoming.platformPolicyRevision,
          tenantPolicyVersion: incoming.tenantPolicyVersion,
          effectivePolicyHash: incoming.effectivePolicyHash,
        },
        current
          ? {
              platformPolicyRevision: current.platformPolicyRevision,
              tenantPolicyVersion: current.tenantPolicyVersion,
              effectivePolicyHash: current.effectivePolicyHash,
            }
          : null,
      );
      if (decision === "APPLY") {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO tenant_policy (id, platform_policy_revision, tenant_policy_version, effective_policy_hash, effective_policy, effective_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)",
          incoming.platformPolicyRevision,
          incoming.tenantPolicyVersion,
          incoming.effectivePolicyHash,
          canonicalJson(incoming.effectivePolicy),
          incoming.effectiveAt,
          Date.now(),
        );
        return { decision, applied: incoming };
      }
      if (decision === "DUPLICATE_OK" || decision === "STALE") return { decision, applied: current };
      return { decision, applied: current };
    });
  }

  current(): PolicyState | null {
    const rows = this.ctx.storage.sql.exec("SELECT * FROM tenant_policy WHERE id = 1").toArray() as {
      platform_policy_revision: number;
      tenant_policy_version: number;
      effective_policy_hash: string;
      effective_policy: string;
      effective_at: string;
    }[];
    const row = rows[0];
    if (!row) return null;
    return {
      platformPolicyRevision: row.platform_policy_revision,
      tenantPolicyVersion: row.tenant_policy_version,
      effectivePolicyHash: row.effective_policy_hash,
      effectivePolicy: JSON.parse(row.effective_policy) as Record<string, unknown>,
      effectiveAt: row.effective_at,
    };
  }
}
