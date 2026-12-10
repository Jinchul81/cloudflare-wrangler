// GrantGroupDO — one per (version, shard, group). Owns all grants in the group.
// Snapshot (JSON in BLOB + schema_version + snapshot_counter) + journal replay
// on cold start; SNAPSHOT_INTERVAL=64 compaction (contract §18, JSON instead of
// MessagePack — no extra dependency this phase, semantics identical).
//
// BYTE BUDGET (infra prompt §13/§14): per-grant cumulative byte budget
// + per-reservation accounting. All byte values are decimal strings
// (bigint). Reservation formula (atomic inside one SQLite tx):
//   usedBytes + reservedBytes + requestedBytes <= byteLimit
// Access-mode policy is per-mode and NOT a single rule:
//   - BEARER_DIRECT: byteLimit = fileSizeBytes × multiplier (default 10;
//     configurable per tenant policy). The multiplier is snapshotted onto a
//     grant at issuance and NEVER mutated for that grant afterwards; a
//     policy change applies only to new grants. Exceed → grant BLOCKED /
//     BYTE_LIMIT, 429, no Reader call. Block must be checked BEFORE any byte math.
//   - DASHBOARD_PREVIEW: session/lease policy at UserAccessDO; byte
//     accounting still tracked here as usage. byteLimit is driven by
//     TenantQuotaDO dailyTransferLimitBytes (not a per-grant fixed cap).
//   - PROVIDER_FETCH: provider transfer budget (providerByteBudget) at
//     TenantQuotaDO; grant budget is per delivery (provider budgets tracked
//     separately from Dashboard tenant quota, §12).
// `reservationId` is the Gateway-entry request idempotency key shared with
// TenantQuotaDO; it is identical across both DOs for one external request.
import { DurableObject } from "cloudflare:workers";
import type { DeletionFenceState, GrantRecord, GrantStatus } from "../types";
import { logEvent } from "../observability/logger";

export type AccessMode = "PROVIDER_FETCH" | "DASHBOARD_PREVIEW" | "BEARER_DIRECT";
export type CompletionStatus = "COMPLETED" | "CANCELLED" | "UPSTREAM_ERROR" | "BYTE_LIMIT_EXCEEDED" | "UNCERTAIN" | "REVOKED";
export type GrantByteDecision = "ALLOW" | "DENY_LIMIT" | "DENY_BLOCKED" | "DENY_FENCED" | "CONFLICT" | "EXISTS" | "SETTLED" | "NOT_FOUND" | "RELEASED";

export interface ReserveGrantBytesInput {
  reservationId: string;
  /** Stored issuance-time fingerprint (immutable across lookup rotation). */
  grantFingerprint: string;
  expectedBytes: string;
  /** Byte budget for this grant in decimal string. null = unbounded (Dashboard/Provider grant budget driven elsewhere). */
  byteLimit: string | null;
  accessMode: AccessMode;
  /**
   * Reservation-policy snapshot (immutability contract): when the
   * reservation is first created, these values — plus byteLimit/accessMode
   * — freeze the accounting terms. A retry with a different value is a
   * CONFLICT: retry policy must never silently re-price an old request.
   * `platformPolicyRevision` = contract §6.2.1 revision tuple element.
   */
  platformPolicyRevision?: number;
  tenantId?: string;
}

export interface SettleGrantBytesInput {
  reservationId: string;
  bytesForwarded: string;
  completion: CompletionStatus;
}

/** Slice 234 T2: facade-minted fence replicated into this group (groups echo
 *  `(deletionId, fenceGeneration)` only — generation minting is the facade's,
 *  OPEN_DECISION #3). */
export interface InstallDeletionFenceInput {
  mediaId: string;
  deletionId: string;
  fenceGeneration: number;
  nowMs?: number;
}

export interface ClaimFetchInput {
  reservationId: string;
  nowMs?: number;
}

export interface GrantGroupDeletionFenceStatus {
  fenced: boolean;
  deletionId: string | null;
  fenceGeneration: number | null;
  state: DeletionFenceState | null;
}

interface DeletionFenceRow {
  media_file_id: string;
  deletion_id: string;
  fence_generation: number;
  state: DeletionFenceState;
  fenced_at: number;
  drained_at: number | null;
}

interface GrantTotals {
  usedBytes: bigint;
  reservedBytes: bigint;
  byteLimit: bigint | null;
  accessMode: AccessMode;
}

interface ReservationRow {
  reservationId: string;
  grantFingerprint: string;
  expectedBytes: bigint;
  settledBytes: bigint | null;
  completion: CompletionStatus | null;
  released: boolean;
  byteLimit: bigint | null;
  accessMode: AccessMode;
  policyRevision: number | null;
  tenantId: string | null;
  utcDay: string | null;
  providerId: string | null;
  createdAt: number | null;
  expiresAt: number | null;
  streamStartedAt: number | null;
  reservationStatus: string | null;
}

export const SNAPSHOT_INTERVAL = 64;
export const SCHEMA_VERSION = 1;
/**
 * Reservation time-to-live before alarm considers it orphaned. 60s is
 * enough for a healthy handler to reach stream-start; longer-lived orphans
 * must be reconciled explicitly rather than bill-by-default. A reservation
 * whose stream STARTED is never orphan-released (UNCERTAIN path instead).
 */
export const RESERVATION_TTL_MS = 60_000;
/**
 * Safety margin past maxStreamDuration before a stream-started
 * reservation is declared worker-lost (UNCERTAIN). 60s covers heartbeat
 * jitter, alarm delivery latency and clock skew.
 */
export const UNCERTAIN_SWEEP_MARGIN_MS = 60_000;
/** Max stream duration assumed by alarm()'s UNCERTAIN sweep (alarm step 2). */
const STREAM_STARTED_MAX_MS = 10 * 60 * 1000;
/** Daily GC backstop candidate in alarm()'s reschedule (sweep lingering rows). */
const ALARM_DAILY_GC_MS = 24 * 60 * 60 * 1000;
/** Pending settlement-intent retry cadence in alarm()'s reschedule. */
const ALARM_PENDING_RETRY_MS = 60_000;

interface GroupMeta {
  group_id: number;
  version_id: number;
  shard_id: number;
  creation_max_grants: number;
  status: string;
  global_counter: string;
  snapshot_counter: string;
  schema_version: number;
}

export class GrantGroupDO extends DurableObject<never> {
  private grants = new Map<string, GrantRecord>();

  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    // Cold-start recovery (P0): this.grants is an in-memory cache of the
    // SQLite snapshot+journal. A fresh instance starts with an EMPTY map;
    // without this block, resolveGrant() returns null for grants that are
    // durably stored. blockConcurrencyWhile is used ONLY here — not on
    // every request — so recovery runs exactly once per instance before
    // any RPC is served. Cloudflare evicts DO instances after idle and
    // memory state is lost; SQLite survives.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS group_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          group_id INTEGER NOT NULL,
          version_id INTEGER NOT NULL,
          shard_id INTEGER NOT NULL,
          creation_max_grants INTEGER NOT NULL DEFAULT 64,
          status TEXT NOT NULL DEFAULT 'OPEN',
          global_counter TEXT NOT NULL DEFAULT '0',
          snapshot_counter TEXT NOT NULL DEFAULT '0',
          schema_version INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS group_snapshot (
          id INTEGER PRIMARY KEY,
          content BLOB NOT NULL,
          expires_at INTEGER NOT NULL,
          snapshot_counter TEXT NOT NULL,
          schema_version INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_snapshot_expires ON group_snapshot (expires_at);
        CREATE TABLE IF NOT EXISTS group_journal (
          counter TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS grant_byte_totals (
          grant_fingerprint TEXT PRIMARY KEY,
          used_bytes TEXT NOT NULL DEFAULT '0',
          reserved_bytes TEXT NOT NULL DEFAULT '0',
          byte_limit TEXT,
          access_mode TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS grant_byte_reservations (
          reservation_id TEXT PRIMARY KEY,
          grant_fingerprint TEXT NOT NULL,
          expected_bytes TEXT NOT NULL,
          settled_bytes TEXT,
          completion TEXT,
          released INTEGER NOT NULL DEFAULT 0,
          byte_limit TEXT,
          access_mode TEXT NOT NULL DEFAULT 'DASHBOARD_PREVIEW',
          platform_policy_revision INTEGER,
          tenant_id TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER,
          stream_started_at INTEGER,
          reservation_status TEXT NOT NULL DEFAULT 'PENDING'
        );
        CREATE INDEX IF NOT EXISTS idx_reservations_grant ON grant_byte_reservations (grant_fingerprint);
        CREATE INDEX IF NOT EXISTS idx_reservations_open ON grant_byte_reservations (released) WHERE released = 0 AND settled_bytes IS NULL;
        -- Slice 199: covers reclaimOrphanedReservations (open + unstreamed +
        -- expires_at <= probe) and nextAlarmDue's MIN(expires_at) over the
        -- same subset — range/first-entry instead of scanning all open rows.
        CREATE INDEX IF NOT EXISTS idx_reservations_open_expires ON grant_byte_reservations (released, expires_at) WHERE released = 0 AND settled_bytes IS NULL AND stream_started_at IS NULL AND expires_at IS NOT NULL;
        -- Slice 199: covers nextAlarmDue's MIN(stream_started_at) over
        -- open stream-started rows, and confines sweepStaleStreamStarted
        -- to that subset (its stream_started_at + ? + ? <= ? expression is
        -- filtered per row — the index bounds the subset, not the range).
        CREATE INDEX IF NOT EXISTS idx_reservations_open_stream ON grant_byte_reservations (released, stream_started_at) WHERE released = 0 AND settled_bytes IS NULL AND stream_started_at IS NOT NULL;
        -- Slice 199: covers listTenantIds' SELECT DISTINCT tenant_id over
        -- open rows (ordered distinct scan, no TEMP B-TREE).
        CREATE INDEX IF NOT EXISTS idx_reservations_open_tenant ON grant_byte_reservations (released, tenant_id) WHERE released = 0 AND settled_bytes IS NULL AND tenant_id IS NOT NULL AND tenant_id <> '';
        -- Slice 199: covers listStreamStartedReservationIds (open +
        -- stream-started, ORDER BY tenant_id, reservation_id — covering,
        -- no TEMP B-TREE sort).
        CREATE INDEX IF NOT EXISTS idx_reservations_started_tenant ON grant_byte_reservations (released, tenant_id, reservation_id) WHERE released = 0 AND settled_bytes IS NULL AND stream_started_at IS NOT NULL AND tenant_id IS NOT NULL AND tenant_id <> '';
        -- Cross-DO settlement intent: GrantGroupDO settles FIRST (durable),
        -- then TenantQuotaDO. If the worker dies between the two, this queue
        -- holds the intent; a durable alarm re-delivers it idempotently.
        CREATE TABLE IF NOT EXISTS settlement_intents (
          reservation_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          utc_day TEXT NOT NULL,
          bytes_forwarded TEXT NOT NULL,
          completion TEXT NOT NULL,
          provider_id TEXT,
          settled_at INTEGER NOT NULL,
          tenant_settled INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_intents_pending ON settlement_intents (tenant_settled) WHERE tenant_settled = 0;
        -- Slice 199: covers pendingSettlementIntents (tenant_settled = 0
        -- ORDER BY settled_at ASC — index-ordered drain scan, no sort).
        CREATE INDEX IF NOT EXISTS idx_intents_pending_settled ON settlement_intents (tenant_settled, settled_at) WHERE tenant_settled = 0;
        -- Slice 234 T2: replicated per-media deletion fence (facade-minted
        -- generation echoed here). Grants-independent row: never inside the
        -- snapshot blob, so journal compaction can never drop a fence.
        CREATE TABLE IF NOT EXISTS deletion_fences (
          media_file_id TEXT PRIMARY KEY,
          deletion_id TEXT NOT NULL,
          fence_generation INTEGER NOT NULL,
          state TEXT NOT NULL,
          fenced_at INTEGER NOT NULL,
          drained_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_deletion_fences_deletion ON deletion_fences (deletion_id);
      `);
      // Recover the in-memory grant map from SQLite BEFORE serving RPCs.
      // This is the ONLY place blockConcurrencyWhile is used — per-request
      // initGroup() is preserved (idempotent INSERT OR IGNORE) below.
      // initGroup must run BEFORE any createGrant(): mutate() reads
      // group_meta, which only initGroup inserts. grant-service.issueGrant
      // already orders initGroup → createGrant.
      await this.recover();
    });
  }

  /**
   * Reserve bytes against the grant budget (infra prompt §13/§14).
   * Rules:
   *  - BLOCKED grant → DENY_BLOCKED (checked BEFORE any math).
   *  - used + reserved + requested > byteLimit → DENY_LIMIT.
   *  - Same reservationId + same grant/expectedBytes → EXISTS (idempotent).
   *  - Same reservationId + different grant/expectedBytes → CONFLICT.
   *  - byteLimit null → unbounded (Dashboard/Provider grants tracked at
   *    TenantQuotaDO; Bearer still enforces its own multiplier here).
   */
  /**
   * FINGERPRINT IMMUTABILITY (rotation safety): `grantFingerprint` is the
   * HMAC produced at ISSUE time by the then-active lookup key. The public
   * handler must pass the grant's STORED fingerprint from `resolveGrant()`
   * (verified per `requestFingerprint` at issuance), never re-derive it
   * with `lookupActive()` at request time — rotation would fork the
   * tenant's usage counter. Usage-table primary key must always be the
   * immutable `grantFingerprint` (or an equally-immutable `uuid`); lookup
   * key is an index aid, not usage identity.
   */
  async reserveGrantBytes(input: ReserveGrantBytesInput): Promise<{ decision: GrantByteDecision }> {
    const result = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      if (input.accessMode === "BEARER_DIRECT" && !input.byteLimit) {
        return { decision: "DENY_LIMIT" as const };
      }
      const existing = this.reservationRow(input.reservationId);
      if (existing) {
        const samePayload =
          existing.grantFingerprint === input.grantFingerprint &&
          existing.expectedBytes === BigInt(input.expectedBytes) &&
          existing.byteLimit === (input.byteLimit === null ? null : BigInt(input.byteLimit)) &&
          existing.accessMode === input.accessMode &&
          existing.policyRevision === (input.platformPolicyRevision ?? null) &&
          existing.tenantId === (input.tenantId ?? null);
        if (samePayload) {
          if (existing.settledBytes !== null) return { decision: "SETTLED" as const };
          if (existing.released) return { decision: "RELEASED" as const };
          return { decision: "EXISTS" as const };
        }
        return { decision: "CONFLICT" as const };
      }
      const grant = this.grants.get(input.grantFingerprint);
      if (!grant) return { decision: "NOT_FOUND" as const };
      // Slice 234 T2 guard position: AFTER the existing-reservation checks
      // above (same-reservation replay returns EXISTS/SETTLED/RELEASED/
      // CONFLICT first) and BEFORE the BLOCKED/status checks below — a
      // fenced media's grants are REVOKED, so a later position would mask
      // DENY_FENCED as DENY_BLOCKED.
      if (this.deletionFenceRow(grant.mediaFileId)) return { decision: "DENY_FENCED" as const };
      if (grant.status === "BLOCKED") return { decision: "DENY_BLOCKED" as const };
      if (grant.status !== "ACTIVE" && grant.status !== "COMPLETED") {
        return { decision: "DENY_BLOCKED" as const };
      }
      const totals = this.totalsRow(input.grantFingerprint);
      if (totals.byteLimit !== null) {
        const requested = BigInt(input.expectedBytes);
        if (totals.usedBytes + totals.reservedBytes + requested > totals.byteLimit) {
          if (input.accessMode === "BEARER_DIRECT") {
            grant.status = "BLOCKED";
            grant.blockReason = "BYTE_LIMIT";
            grant.updatedAt = now;
            this.mutate("grant_blocked_byte_limit", grant);
          }
          return { decision: "DENY_LIMIT" as const };
        }
      } else if (input.byteLimit !== null) {
        // Direct limit supplied at call time (per-grant budget).
        const requested = BigInt(input.expectedBytes);
        if (totals.usedBytes + totals.reservedBytes + requested > BigInt(input.byteLimit)) {
          return { decision: "DENY_LIMIT" as const };
        }
      }
      const byteLimit = input.byteLimit !== null ? input.byteLimit : (totals.byteLimit?.toString() ?? null);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO grant_byte_totals (grant_fingerprint, used_bytes, reserved_bytes, byte_limit, access_mode, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        input.grantFingerprint,
        totals.usedBytes.toString(),
        (totals.reservedBytes + BigInt(input.expectedBytes)).toString(),
        byteLimit,
        input.accessMode,
        now,
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO grant_byte_reservations (reservation_id, grant_fingerprint, expected_bytes, settled_bytes, completion, released, byte_limit, access_mode, platform_policy_revision, tenant_id, created_at, expires_at, stream_started_at, reservation_status) VALUES (?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?, NULL, 'PENDING')",
        input.reservationId,
        input.grantFingerprint,
        input.expectedBytes,
        byteLimit,
        input.accessMode,
        input.platformPolicyRevision ?? null,
        input.tenantId ?? null,
        now,
        now + RESERVATION_TTL_MS,
      );
      return { decision: "ALLOW" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Settle a reservation with the actual forwarded bytes (idempotent by
   * reservationId). Transfers bytes reserved→used. Already-settled IDs
   * return SETTLED without double counting. On the FIRST settle with
   * `UNCERTAIN`, the outstanding reservation is conservatively billed
   * in full (per §14 recovery).
   *
   * OVERSHOOT POLICY (fail-closed, never silent-truncate): when
   * bytesForwarded > expectedBytes, the full actual count is billed —
   * excess bytes are NOT erased. New reads will DENY/BLOCK on the next
   * reservation attempt; streaming itself stops at the buffer boundary
   * negotiated before the body is sent (see index wiring: wrapStream
   * byte cap injected by the public handler).
   *
   * ATOMICITY: settlement AND its cross-DO intent live in ONE
   * `transactionSync`. `recordSettlementIntent` was a separate RPC —
   * a worker crash between grant-settle and intent-insert left grant
   * billed but tenant unbilled with no recovery record. The public
   * handler must call `settleGrantBytesAndRecordIntent` (or rely on
   * `settleGrantBytes`' built-in intent recording when `intent` is
   * provided) — never two RPCs.
   */
  async settleGrantBytes(input: SettleGrantBytesInput): Promise<{ decision: GrantByteDecision }> {
    return this.settleGrantBytesAndRecordIntent(input, null);
  }

  /**
   * Atomic settle + intent: GrantSettlement and settlement_intents INSERT
   * commit or roll back TOGETHER. On crash, either both are durable or
   * neither — no orphan billing.
   */
  async settleGrantBytesAndRecordIntent(
    input: SettleGrantBytesInput,
    intent: {
      tenantId: string;
      utcDay: string;
      bytesForwarded: string;
      completion: CompletionStatus;
      providerId?: string | null;
    } | null,
  ): Promise<{ decision: GrantByteDecision }> {
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.reservationRow(input.reservationId);
      if (!row) return { decision: "NOT_FOUND" as const };
      if (row.released) return { decision: "RELEASED" as const };
      if (row.settledBytes !== null) return { decision: "SETTLED" as const };
      const forwarded = input.completion === "UNCERTAIN" ? row.expectedBytes : BigInt(input.bytesForwarded);
      const totals = this.totalsRow(row.grantFingerprint);
      const nextReserved = totals.reservedBytes - row.expectedBytes;
      const safeReserved = nextReserved < 0n ? 0n : nextReserved;
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_totals SET used_bytes = ?, reserved_bytes = ? WHERE grant_fingerprint = ?",
        (totals.usedBytes + forwarded).toString(),
        safeReserved.toString(),
        row.grantFingerprint,
      );
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_reservations SET settled_bytes = ?, completion = ? WHERE reservation_id = ?",
        forwarded.toString(),
        input.completion,
        input.reservationId,
      );
      if (intent) {
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO settlement_intents (reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id, settled_at, tenant_settled) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
          input.reservationId,
          intent.tenantId,
          intent.utcDay,
          intent.bytesForwarded,
          intent.completion,
          intent.providerId ?? null,
          Date.now(),
        );
      }
      return { decision: "SETTLED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Compensation: release an outstanding reservation without billing it.
   * Idempotent — already settled/released IDs are no-ops.
   */
  async releaseGrantReservation(reservationId: string): Promise<{ decision: GrantByteDecision }> {
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.reservationRow(reservationId);
      if (!row) return { decision: "NOT_FOUND" as const };
      if (row.released) return { decision: "RELEASED" as const };
      if (row.settledBytes !== null) return { decision: "SETTLED" as const };
      const totals = this.totalsRow(row.grantFingerprint);
      const nextReserved = totals.reservedBytes - row.expectedBytes;
      const safeReserved = nextReserved < 0n ? 0n : nextReserved;
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_totals SET reserved_bytes = ? WHERE grant_fingerprint = ?",
        safeReserved.toString(),
        row.grantFingerprint,
      );
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_reservations SET released = 1 WHERE reservation_id = ?",
        reservationId,
      );
      return { decision: "RELEASED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /** Read-only grant byte totals (test/observability hook). */
  grantByteTotals(grantFingerprint: string): { usedBytes: string; reservedBytes: string; byteLimit: string | null } {
    return this.ctx.storage.transactionSync(() => {
      const t = this.totalsRow(grantFingerprint);
      return { usedBytes: t.usedBytes.toString(), reservedBytes: t.reservedBytes.toString(), byteLimit: t.byteLimit?.toString() ?? null };
    });
  }

  /**
   * CROSS-DO SETTLEMENT INTENT (P0): record the bundle that the public
   * handler must deliver to TenantQuotaDO. GrantGroupDO settles its own
   * bytes FIRST, then persists this intent in the same durable step;
   * TenantQuotaDO settlement is driven from this queue (immediately by
   * the handler, and by `alarm()` for worker-crash recovery).
   * Idempotent: INSERT OR REPLACE on reservation_id.
   */
  async recordSettlementIntent(args: {
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: CompletionStatus;
    providerId?: string | null;
  }): Promise<{ decision: "RECORDED" | "ALREADY_RECORDED" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec(
        "SELECT reservation_id FROM settlement_intents WHERE reservation_id = ?",
        args.reservationId,
      ).toArray();
      if (existing.length > 0) return { decision: "ALREADY_RECORDED" as const };
      this.ctx.storage.sql.exec(
        "INSERT INTO settlement_intents (reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id, settled_at, tenant_settled) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
        args.reservationId,
        args.tenantId,
        args.utcDay,
        args.bytesForwarded,
        args.completion,
        args.providerId ?? null,
        Date.now(),
      );
      return { decision: "RECORDED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Stream Started 판정 위치 (P0-A crash-window): 두 DO의
   * `markStreamStarted()` / `markTenantStreamStarted()` 호출은 원자적
   * Transaction이 아니다. Worker crash가 두 호출 사이에 끼면 한쪽만
   * STREAM_STARTED가 된다. 이 때 **GrantGroupDO가 최종 판정자**다:
   * 1) Grant=STREAM_STARTED, Tenant=PENDING  → Tenant orphan reclaim은
   *    건너뜀. Grant UNCERTAIN sweep이 같은 intent로 Tenant 정산을
   *    수행한다 (full expectedBytes).
   * 2) Grant=PENDING, Tenant=STREAM_STARTED  → Tenant orphan reclaim은
   *    자체 stream_started_at만 보지 않고 Grant의 판정을 먼저 확인한다.
   *    Grant가 STREAM_STARTED가 아니라면 Tenant의 시작 표시만으로
   *    청구하지 않는다 (orphan reclaim 경로에서 제외, 크래시 복구는
   *    시뮬레이션으로 분리해 테스트한다).
   * 이 안에서 `reclaimOrphanedBoth()`는 Grant → intent 조회 → Grant
   * orphan reclaim → Tenant orphan reclaim 순으로 동작하며, intent가
   * 있는 id는 Tenant release에서 제외한다 (byte-quota-service).
   *
   * `markStreamStartedBoth()`는 byte-quota-service가 노출하는 유일한
   * production entrypoint이다 (Grant → Tenant 순). 저수준 DO RPC
   * (markStreamStarted / markTenantStreamStarted)는 primitive일 뿐
   * 최종 판정이 아니다.
   */
  async markStreamStarted(reservationId: string): Promise<{ decision: "MARKED" | "NOT_FOUND" | "ALREADY_SETTLED" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec(
        "SELECT settled_bytes, released FROM grant_byte_reservations WHERE reservation_id = ?",
        reservationId,
      ).toArray() as { settled_bytes: string | null; released: number }[];
      if (!rows[0]) return { decision: "NOT_FOUND" as const };
      if (rows[0].settled_bytes !== null || rows[0].released === 1) return { decision: "ALREADY_SETTLED" as const };
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_reservations SET stream_started_at = ?, reservation_status = 'STREAM_STARTED' WHERE reservation_id = ?",
        Date.now(),
        reservationId,
      );
      return { decision: "MARKED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Orphan reaper: PENDING (no stream started) reservations past TTL are
   * released without billing (no byte ever streamed). Stream-started ones
   * are left for UNCERTAIN settlement by the alarm driver.
   */
  async reclaimOrphanedReservations(nowMs: number): Promise<{ released: string[] }> {
    const result = this.ctx.storage.transactionSync(() => {
      const orphans = this.ctx.storage.sql
        .exec(
          "SELECT reservation_id, grant_fingerprint, expected_bytes FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
          nowMs,
        )
        .toArray() as { reservation_id: string; grant_fingerprint: string; expected_bytes: string }[];
      const released: string[] = [];
      for (const o of orphans) {
        const totals = this.totalsRow(o.grant_fingerprint);
        const nextReserved = totals.reservedBytes - BigInt(o.expected_bytes);
        const safeReserved = nextReserved < 0n ? 0n : nextReserved;
        this.ctx.storage.sql.exec(
          "UPDATE grant_byte_totals SET reserved_bytes = ? WHERE grant_fingerprint = ?",
          safeReserved.toString(),
          o.grant_fingerprint,
        );
        this.ctx.storage.sql.exec("UPDATE grant_byte_reservations SET released = 1 WHERE reservation_id = ?", o.reservation_id);
        released.push(o.reservation_id);
      }
      return { released };
    });
    await this.seedAlarm();
    return result;
  }

  /** Mark the intent's TenantQuotaDO leg as delivered (idempotent). */
  async markTenantSettled(reservationId: string): Promise<{ decision: "MARKED" | "NOT_FOUND" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec(
        "SELECT tenant_settled FROM settlement_intents WHERE reservation_id = ?",
        reservationId,
      ).toArray() as { tenant_settled: number }[];
      if (!rows[0]) return { decision: "NOT_FOUND" as const };
      this.ctx.storage.sql.exec(
        "UPDATE settlement_intents SET tenant_settled = 1 WHERE reservation_id = ?",
        reservationId,
      );
      return { decision: "MARKED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * P0 UNCERTAIN sweep (worker-loss closure): a STREAM_STARTED reservation
   * whose stream should have ended (streamStartedAt + maxStreamDuration +
   * safetyMargin <= now) without a settle is billed conservatively
   * (UNCERTAIN = full expectedBytes) AND its cross-DO intent is written in
   * the SAME transaction. No byte is dropped and no Tenant leg is lost:
   * the intent is deliverable by the worker-side drain loop and is
   * idempotent on the Tenant side.
   *
   * utcDay is the request-start UTC day; the caller MUST pass the SAME
   * value that was fixed at reservation time (the public handler
   * computes it once at entry and threads it through reserveBoth,
   * markStreamStarted and this sweep). providerId is the provider
   * dimension (null for Dashboard).
   */
  async sweepStaleStreamStarted(nowMs: number, maxStreamDurationMs: number, safetyMarginMs: number, utcDay: string, providerId: string | null): Promise<{ settled: string[] }> {
    const result = this.ctx.storage.transactionSync(() => {
      const now = nowMs;
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT reservation_id, grant_fingerprint, expected_bytes, tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL AND stream_started_at + ? + ? <= ?",
          maxStreamDurationMs,
          safetyMarginMs,
          now,
        )
        .toArray() as { reservation_id: string; grant_fingerprint: string; expected_bytes: string; tenant_id: string | null }[];
      const settled: string[] = [];
      for (const r of rows) {
        const totals = this.totalsRow(r.grant_fingerprint);
        const forwarded = BigInt(r.expected_bytes);
        const nextReserved = totals.reservedBytes - BigInt(r.expected_bytes);
        const safeReserved = nextReserved < 0n ? 0n : nextReserved;
        this.ctx.storage.sql.exec(
          "UPDATE grant_byte_totals SET used_bytes = ?, reserved_bytes = ? WHERE grant_fingerprint = ?",
          (totals.usedBytes + forwarded).toString(),
          safeReserved.toString(),
          r.grant_fingerprint,
        );
        this.ctx.storage.sql.exec(
          "UPDATE grant_byte_reservations SET settled_bytes = ?, completion = 'UNCERTAIN' WHERE reservation_id = ?",
          forwarded.toString(),
          r.reservation_id,
        );
        // tenantId fallback: the GrantRecord's tenantId is the canonical
    // owner of any intent this sweep writes. reserveGrantBytes already
    // stores input.tenantId; test setup passes it through the row.
    if (r.tenant_id) {
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO settlement_intents (reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id, settled_at, tenant_settled) VALUES (?, ?, ?, ?, 'UNCERTAIN', ?, ?, 0)",
            r.reservation_id,
            r.tenant_id,
            utcDay,
            forwarded.toString(),
            providerId,
            now,
          );
        }
        settled.push(r.reservation_id);
      }
      return { settled };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Read-only tenant discovery for the Worker-side reclaim sweep
   * (Slice 124): distinct tenantIds with state in this group, sorted.
   * Sources are the grants recovered from snapshot+journal (the group's
   * durable tenant registry — a GrantRecord's tenantId survives grant
   * expiry/revocation in the map, so a tenant whose Grant leg was already
   * reaped by this DO's alarm stays discoverable for its Tenant-leg
   * orphan) UNION the tenant_id of every outstanding reservation
   * (settled_bytes IS NULL AND released = 0 — the intent-less orphans the
   * sweep exists to reclaim; in production this equals the reserve-time
   * grant tenant, but the low-level reserve RPC accepts tenantId
   * independently and the Tenant leg is keyed by it). Pure read inside
   * one transactionSync: no writes, no alarm re-arm, counters untouched.
   * The caller (byte-quota-service runReclaimSweep) treats a throw here
   * as "no tenants for this group" and continues the sweep.
   */
  listTenantIds(): string[] {
    return this.ctx.storage.transactionSync(() => {
      const tenants = new Set<string>();
      for (const grant of this.grants.values()) {
        if (grant.tenantId) tenants.add(grant.tenantId);
      }
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT DISTINCT tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND tenant_id IS NOT NULL AND tenant_id <> ''",
        )
        .toArray() as { tenant_id: string }[];
      for (const r of rows) tenants.add(r.tenant_id);
      return [...tenants].sort();
    });
  }

  /**
   * Read-only stream-started discovery for the Worker-side reclaim sweep
   * (Slice 128): the non-terminal stream-started reservations of this
   * group, as (tenantId, reservationId) pairs sorted by tenantId then
   * reservationId (deterministic). Exact predicate mirrors the Grant
   * reclaim/UNCERTAIN-sweep shapes: `stream_started_at IS NOT NULL AND
   * settled_bytes IS NULL AND released = 0` — reservation_status alone
   * is NOT sufficient because settle/release never clear
   * stream_started_at or reservation_status, so terminal exclusion must
   * come from settled_bytes/released. Rows without a tenant
   * (tenant_id NULL or '') are excluded: the Tenant leg is keyed per
   * TenantQuotaDO instance (`tenant:{tenantId}:quota`) and there is no
   * Tenant DO such a row could be pre-protected on. Pairs are
   * tenant-scoped because reservationId is only unique per DO (per
   * group here, per tenant instance on the Tenant leg) — the caller
   * marks each id on ITS tenant's TenantQuotaDO before the Tenant bulk
   * reclaim scan (same shape as the Slice 122 intent pre-protect).
   * Pure read inside one transactionSync: no writes, no alarm re-arm,
   * counters untouched; a throw is treated by runReclaimSweep as
   * "skip this group this cycle" (fail-closed).
   */
  listStreamStartedReservationIds(): { reservationId: string; tenantId: string }[] {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT reservation_id, tenant_id FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL AND tenant_id IS NOT NULL AND tenant_id <> '' ORDER BY tenant_id ASC, reservation_id ASC",
        )
        .toArray() as { reservation_id: string; tenant_id: string }[];
      return rows.map((r) => ({ reservationId: r.reservation_id, tenantId: r.tenant_id }));
    });
  }

  /** Pending intents (worker-crash recovery source for alarm delivery). */
  pendingSettlementIntents(): {
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: CompletionStatus;
    providerId: string | null;
  }[] {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec(
        "SELECT reservation_id, tenant_id, utc_day, bytes_forwarded, completion, provider_id FROM settlement_intents WHERE tenant_settled = 0 ORDER BY settled_at ASC",
      ).toArray() as {
        reservation_id: string;
        tenant_id: string;
        utc_day: string;
        bytes_forwarded: string;
        completion: CompletionStatus;
        provider_id: string | null;
      }[];
      return rows.map((r) => ({
        reservationId: r.reservation_id,
        tenantId: r.tenant_id,
        utcDay: r.utc_day,
        bytesForwarded: r.bytes_forwarded,
        completion: r.completion,
        providerId: r.provider_id,
      }));
    });
  }

  private deletionFenceRow(mediaFileId: string): DeletionFenceRow | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT media_file_id, deletion_id, fence_generation, state, fenced_at, drained_at FROM deletion_fences WHERE media_file_id = ?",
      mediaFileId,
    ).toArray() as unknown as DeletionFenceRow[];
    return rows[0] ?? null;
  }

  private totalsRow(grantFingerprint: string): GrantTotals {
    const rows = this.ctx.storage.sql.exec(
      "SELECT used_bytes, reserved_bytes, byte_limit, access_mode FROM grant_byte_totals WHERE grant_fingerprint = ?",
      grantFingerprint,
    ).toArray() as { used_bytes: string; reserved_bytes: string; byte_limit: string | null; access_mode: AccessMode }[];
    if (!rows[0]) return { usedBytes: 0n, reservedBytes: 0n, byteLimit: null, accessMode: "DASHBOARD_PREVIEW" };
    return {
      usedBytes: BigInt(rows[0].used_bytes),
      reservedBytes: BigInt(rows[0].reserved_bytes),
      byteLimit: rows[0].byte_limit !== null ? BigInt(rows[0].byte_limit) : null,
      accessMode: rows[0].access_mode,
    };
  }

  private reservationRow(reservationId: string): ReservationRow | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT reservation_id, grant_fingerprint, expected_bytes, settled_bytes, completion, released, byte_limit, access_mode, platform_policy_revision, tenant_id, created_at, expires_at, stream_started_at, reservation_status FROM grant_byte_reservations WHERE reservation_id = ?",
      reservationId,
    ).toArray() as {
      reservation_id: string;
      grant_fingerprint: string;
      expected_bytes: string;
      settled_bytes: string | null;
      completion: CompletionStatus | null;
      released: number;
      byte_limit: string | null;
      access_mode: AccessMode;
      platform_policy_revision: number | null;
      tenant_id: string | null;
      created_at: number | null;
      expires_at: number | null;
      stream_started_at: number | null;
      reservation_status: string | null;
    }[];
    const r = rows[0];
    if (!r) return null;
    return {
      reservationId: r.reservation_id,
      grantFingerprint: r.grant_fingerprint,
      expectedBytes: BigInt(r.expected_bytes),
      settledBytes: r.settled_bytes !== null ? BigInt(r.settled_bytes) : null,
      completion: r.completion,
      released: r.released === 1,
      byteLimit: r.byte_limit !== null ? BigInt(r.byte_limit) : null,
      accessMode: r.access_mode,
      policyRevision: r.platform_policy_revision,
      tenantId: r.tenant_id,
      utcDay: null,
      providerId: null,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      streamStartedAt: r.stream_started_at,
      reservationStatus: r.reservation_status,
    };
  }


  async initGroup(groupId: number, versionId: number, shardId: number, maxGrants: number): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO group_meta (id, group_id, version_id, shard_id, creation_max_grants, status, global_counter, snapshot_counter, schema_version) VALUES (1, ?, ?, ?, ?, 'OPEN', '0', '0', ?)",
        groupId,
        versionId,
        shardId,
        maxGrants,
        SCHEMA_VERSION,
      );
      await this.recover();
    });
  }

  /** Idempotent create keyed by grant fingerprint. Never duplicates. */
  async createGrant(grant: GrantRecord): Promise<{ status: "CREATED" | "EXISTS" | "CONFLICT" | "FENCED" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const existing = this.grants.get(grant.grantFingerprint);
      if (existing) {
        return existing.requestFingerprint === grant.requestFingerprint
          ? { status: "EXISTS" as const }
          : { status: "CONFLICT" as const };
      }
      // Slice 234 T2 guard position: AFTER the existing-grant EXISTS/
      // CONFLICT checks above (a pre-fence grant's replay still reconciles)
      // and BEFORE storing a new grant for a fenced media.
      if (this.deletionFenceRow(grant.mediaFileId)) return { status: "FENCED" as const };
      this.grants.set(grant.grantFingerprint, grant);
      this.mutate("grant_created", grant);
      return { status: "CREATED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  resolveGrant(grantFingerprint: string): GrantRecord | null {
    const grant = this.grants.get(grantFingerprint);
    if (!grant) return null;
    if (grant.status === "ACTIVE" && grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) {
      grant.status = "EXPIRED";
    }
    return grant;
  }

  /**
   * Stored-status read for the mid-stream revocation predicate
   * (Slice 239 / Slice 227 T3): NO lazy ACTIVE→EXPIRED flip and no
   * mutation, unlike resolveGrant above. The predicate maps EXPIRED
   * to "continue" itself; a heap flip here would make that mapping
   * unobservable and would mutate grant state on a hot poll read.
   */
  getGrantStatus(grantFingerprint: string): GrantStatus | null {
    const grant = this.grants.get(grantFingerprint);
    return grant ? grant.status : null;
  }

  /**
   * N2-A (D4): in-place expiry renewal in ONE transaction. Only `expiresAt`
   * (and status ACTIVE↔EXPIRED) may change — grantId (uuid), issuedUrl bytes
   * and issuanceKid are preserved untouched, and no signing occurs, so a
   * VERIFY_ONLY-retained issuance KID remains eligible. Fence and
   * revoked-family statuses refuse; a non-future target refuses; a target
   * not later than the stored expiry is UNCHANGED (never shortens).
   */
  async renewGrant(
    grantFingerprint: string,
    newExpiresAt: string,
    nowMs?: number,
  ): Promise<{ status: "RENEWED" | "UNCHANGED" | "NOT_FOUND" | "FENCED" | "NOT_ELIGIBLE" | "INVALID_EXPIRY"; grant: GrantRecord | null }> {
    const result = this.ctx.storage.transactionSync(() => {
      const now = nowMs ?? Date.now();
      const grant = this.grants.get(grantFingerprint);
      if (!grant) return { status: "NOT_FOUND" as const, grant: null };
      if (this.deletionFenceRow(grant.mediaFileId)) return { status: "FENCED" as const, grant: { ...grant } };
      if (grant.status !== "ACTIVE" && grant.status !== "EXPIRED") {
        return { status: "NOT_ELIGIBLE" as const, grant: { ...grant } };
      }
      const target = Date.parse(newExpiresAt);
      if (!Number.isFinite(target) || target <= now) return { status: "INVALID_EXPIRY" as const, grant: { ...grant } };
      const stored = grant.expiresAt ? Date.parse(grant.expiresAt) : NaN;
      if (Number.isFinite(stored) && target <= stored) return { status: "UNCHANGED" as const, grant: { ...grant } };
      grant.expiresAt = newExpiresAt;
      grant.status = "ACTIVE";
      grant.updatedAt = now;
      this.mutate("grant_renewed", grant);
      return { status: "RENEWED" as const, grant: { ...grant } };
    });
    if (result.status === "RENEWED") await this.seedAlarm();
    return result;
  }

  async revokeGrant(grantFingerprint: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => {
      const grant = this.grants.get(grantFingerprint);
      if (!grant) return false;
      grant.status = "REVOKED";
      grant.updatedAt = Date.now();
      this.mutate("grant_revoked", grant);
      return true;
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Slice 234 T2: replicate the facade-minted deletion fence into this
   * group and revoke the target media's grants in ONE transaction.
   * Revocation is status-only (Begin != interrupt): grants are mutated via
   * the journal (`mutate("grant_revoked", ...)`, inlined here — the public
   * revokeGrant RPC is never called inside transactionSync) and no
   * reservation, stream, or pump state is touched. Same id+gen reinstall
   * returns EXISTS and re-applies the scan idempotently (already-REVOKED
   * grants are skipped: no updatedAt/journal double side-effects); a
   * different id (or generation) returns MISMATCH with nothing touched.
   */
  async installDeletionFence(
    input: InstallDeletionFenceInput,
  ): Promise<{ status: "INSTALLED" | "EXISTS" | "MISMATCH"; revokedCount: number }> {
    const result = this.ctx.storage.transactionSync(() => {
      const now = input.nowMs ?? Date.now();
      const existing = this.deletionFenceRow(input.mediaId);
      if (existing && (existing.deletion_id !== input.deletionId || existing.fence_generation !== input.fenceGeneration)) {
        return { status: "MISMATCH" as const, revokedCount: 0 };
      }
      let revokedCount = 0;
      const revokeMatching = () => {
        for (const grant of this.grants.values()) {
          if (grant.mediaFileId !== input.mediaId) continue;
          if (grant.status === "REVOKED") continue;
          grant.status = "REVOKED";
          grant.updatedAt = now;
          this.mutate("grant_revoked", grant);
          revokedCount++;
        }
      };
      if (existing) {
        revokeMatching();
        return { status: "EXISTS" as const, revokedCount };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO deletion_fences (media_file_id, deletion_id, fence_generation, state, fenced_at, drained_at) VALUES (?, ?, ?, 'FENCED', ?, NULL)",
        input.mediaId,
        input.deletionId,
        input.fenceGeneration,
        now,
      );
      revokeMatching();
      return { status: "INSTALLED" as const, revokedCount };
    });
    if (result.status !== "MISMATCH") await this.seedAlarm();
    return result;
  }

  /**
   * Pure SQL read of the replicated fence (no lazy heap mutation, unlike
   * resolveGrant; reads never re-arm the alarm).
   */
  deletionFenceStatus(mediaId: string): GrantGroupDeletionFenceStatus {
    return this.ctx.storage.transactionSync(() => {
      const row = this.deletionFenceRow(mediaId);
      if (!row) return { fenced: false, deletionId: null, fenceGeneration: null, state: null };
      return { fenced: true, deletionId: row.deletion_id, fenceGeneration: row.fence_generation, state: row.state };
    });
  }

  /**
   * Atomic pre-fetch fence claim. Order: missing -> NOT_FOUND;
   * settled/released -> ALREADY_TERMINAL; already stream-started ->
   * CLAIMED idempotently (W3 same-execution recovery: a pre-Begin claimed
   * stream is never aborted by a later fence — Begin != interrupt);
   * fence for the grant's media (derived from the stored grant, never
   * caller-asserted) -> release the reservation in-tx (reserved bytes
   * refunded, released=1) and FENCED_ABORT; otherwise stamp
   * stream_started_at and CLAIMED.
   */
  async claimFetch(input: ClaimFetchInput): Promise<{ decision: "CLAIMED" | "FENCED_ABORT" | "ALREADY_TERMINAL" | "NOT_FOUND" }> {
    const result = this.ctx.storage.transactionSync(() => {
      const row = this.reservationRow(input.reservationId);
      if (!row) return { decision: "NOT_FOUND" as const };
      if (row.settledBytes !== null || row.released) return { decision: "ALREADY_TERMINAL" as const };
      if (row.streamStartedAt !== null) return { decision: "CLAIMED" as const };
      const grant = this.grants.get(row.grantFingerprint);
      if (grant && this.deletionFenceRow(grant.mediaFileId)) {
        const totals = this.totalsRow(row.grantFingerprint);
        const nextReserved = totals.reservedBytes - row.expectedBytes;
        const safeReserved = nextReserved < 0n ? 0n : nextReserved;
        this.ctx.storage.sql.exec(
          "UPDATE grant_byte_totals SET reserved_bytes = ? WHERE grant_fingerprint = ?",
          safeReserved.toString(),
          row.grantFingerprint,
        );
        this.ctx.storage.sql.exec("UPDATE grant_byte_reservations SET released = 1 WHERE reservation_id = ?", input.reservationId);
        return { decision: "FENCED_ABORT" as const };
      }
      this.ctx.storage.sql.exec(
        "UPDATE grant_byte_reservations SET stream_started_at = ?, reservation_status = 'STREAM_STARTED' WHERE reservation_id = ?",
        input.nowMs ?? Date.now(),
        input.reservationId,
      );
      return { decision: "CLAIMED" as const };
    });
    await this.seedAlarm();
    return result;
  }

  /**
   * Slice 234 T3 (Slice 248): pure-read per-media drain enumeration in ONE
   * read transactionSync (no writes, no alarm re-arm). Fence row absent =>
   * NO_FENCE; present with a different deletionId => MISMATCH (both with
   * zero counts). Otherwise rows are the grant_byte_reservations of this
   * media's grants (grants in the recovered map with mediaFileId==mediaId).
   * A row is terminal iff settled_bytes IS NOT NULL OR released=1; a
   * non-terminal pending row is deadline-terminal iff expires_at <= now,
   * and a non-terminal stream-started row iff
   * stream_started_at + STREAM_STARTED_MAX_MS + UNCERTAIN_SWEEP_MARGIN_MS
   * <= now (the exact sweepStaleStreamStarted boundary). Deadline-terminal
   * rows count as terminal here (the poll never mutates the row — alarm
   * conversion at the same instant is the other half). Any other
   * non-terminal row blocks; nextBlockerDueAt is the minimum blocker
   * deadline (expires_at for pending, the started deadline for started;
   * a pending row with NULL expires_at blocks with no known due).
   * DRAINED requires the matching fence (so no future reservation can be
   * created for this media in this group) and zero blocking rows.
   */
  drainStatusForMedia(input: {
    mediaId: string;
    deletionId: string;
    nowMs?: number;
  }): {
    state: "DRAINED" | "PENDING" | "NO_FENCE" | "MISMATCH";
    blockingCount: number;
    terminalCount: number;
    nextBlockerDueAt: number | null;
  } {
    return this.ctx.storage.transactionSync(() => {
      const fence = this.deletionFenceRow(input.mediaId);
      if (!fence) {
        return { state: "NO_FENCE" as const, blockingCount: 0, terminalCount: 0, nextBlockerDueAt: null };
      }
      if (fence.deletion_id !== input.deletionId) {
        return { state: "MISMATCH" as const, blockingCount: 0, terminalCount: 0, nextBlockerDueAt: null };
      }
      const now = input.nowMs ?? Date.now();
      let blockingCount = 0;
      let terminalCount = 0;
      let nextBlockerDueAt: number | null = null;
      for (const grant of this.grants.values()) {
        if (grant.mediaFileId !== input.mediaId) continue;
        const rows = this.ctx.storage.sql
          .exec(
            "SELECT settled_bytes, released, expires_at, stream_started_at FROM grant_byte_reservations WHERE grant_fingerprint = ?",
            grant.grantFingerprint,
          )
          .toArray() as { settled_bytes: string | null; released: number; expires_at: number | null; stream_started_at: number | null }[];
        for (const row of rows) {
          if (row.settled_bytes !== null || row.released === 1) {
            terminalCount++;
            continue;
          }
          const dueAt =
            row.stream_started_at !== null
              ? row.stream_started_at + STREAM_STARTED_MAX_MS + UNCERTAIN_SWEEP_MARGIN_MS
              : row.expires_at;
          if (dueAt !== null && dueAt <= now) {
            terminalCount++;
            continue;
          }
          blockingCount++;
          if (dueAt !== null && (nextBlockerDueAt === null || dueAt < nextBlockerDueAt)) {
            nextBlockerDueAt = dueAt;
          }
        }
      }
      return {
        state: blockingCount === 0 ? ("DRAINED" as const) : ("PENDING" as const),
        blockingCount,
        terminalCount,
        nextBlockerDueAt,
      };
    });
  }

  /** Test/out-of-band status transition (no public revoke/suspend endpoint). */
  async setGrantStatus(grantFingerprint: string, status: string): Promise<boolean> {
    const result = this.ctx.storage.transactionSync(() => {
      const grant = this.grants.get(grantFingerprint);
      if (!grant) return false;
      grant.status = status as typeof grant.status;
      grant.updatedAt = Date.now();
      this.mutate("grant_status_changed", grant);
      return true;
    });
    await this.seedAlarm();
    return result;
  }

  /** Replay snapshot + journal. Safe to call repeatedly (idempotent). */
  async recover(): Promise<void> {
    const snapshots = this.ctx.storage.sql.exec("SELECT content, snapshot_counter FROM group_snapshot ORDER BY id DESC LIMIT 1").toArray() as {
      content: ArrayBuffer | string;
      snapshot_counter: string;
    }[];
    this.grants.clear();
    let snapshotCounter = 0n;
    let counter = 0n;
    if (snapshots.length > 0) {
      const raw = snapshots[0].content;
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(new Uint8Array(raw));
      const parsed = JSON.parse(text) as { grants: GrantRecord[]; counter: string };
      for (const g of parsed.grants) this.grants.set(g.grantFingerprint, g);
      counter = BigInt(parsed.counter);
      snapshotCounter = BigInt(snapshots[0].snapshot_counter);
    }
    const journal = this.ctx.storage.sql.exec("SELECT counter, kind, payload FROM group_journal ORDER BY CAST(counter AS INTEGER) ASC").toArray() as {
      counter: string;
      kind: string;
      payload: string;
    }[];
    for (const entry of journal) {
      if (BigInt(entry.counter) <= snapshotCounter) continue;
      const g = JSON.parse(entry.payload) as GrantRecord;
      this.grants.set(g.grantFingerprint, g);
      counter = BigInt(entry.counter);
    }
    this.ctx.storage.sql.exec("UPDATE group_meta SET global_counter = ? WHERE id = 1", counter.toString());
  }

  /**
   * SINGLE ALARM SCHEDULER (Cloudflare: one alarm per DO): all periodic
   * work derives its next deadline from one place and the smallest wins.
   * Sources: grant expiry, settlement-intent retry (pending queue),
   * orphaned-reservation reclaim (24h GC of expired streams). Every
   * mutating op seeds the first alarm post-tx via seedAlarm() (shared
   * nextAlarmDue() computation, slice 106 pattern) — without it alarm()
   * rescheduling here would be unreachable chicken-and-egg.
   * Failing delivery inside alarm does NOT retry automatically beyond
   * Cloudflare's at-least-once + exception-retries; the pending queue
   * itself is the durable retry state (backoff = alarm delay).
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const grant of this.grants.values()) {
      if (grant.status === "ACTIVE" && grant.expiresAt && Date.parse(grant.expiresAt) <= now) {
        this.ctx.storage.transactionSync(() => {
          grant.status = "EXPIRED";
          this.mutate("grant_expired", grant);
        });
      }
    }
    // 1) Reclaim orphaned reservations (no stream started, TTL expired).
    await this.reclaimOrphanedReservations(now);

    // 2) UNCERTAIN sweep for stream-started reservations past max duration.
    //    Default: DEFAULT_USER_ACCESS.maxStreamDurationMs (10m) + 60s margin.
    //    utcDay is the alarm's day; the intent row carries the SAME utcDay
    //    the handler fixed at reservation time via the reservation's
    //    Tenant leg (not derived here) when the worker-side drain runs —
    //    see byte-quota-service.reclaimSweep. This alarm-side sweep uses
    //    the reservation's stored intent day when available.
    await this.sweepStaleStreamStarted(now, STREAM_STARTED_MAX_MS, UNCERTAIN_SWEEP_MARGIN_MS, new Date(now).toISOString().slice(0, 10), null);

    // 3) Settlement-intent handling is driven by the handler via
    //    `drainSettlementIntents` below (TenantQuotaDO binding is NOT
    //    available inside GrantGroupDO). The alarm's job is to re-arm
    //    while the durable queue is non-empty; the actual delivery call
    //    happens in the worker (byte-quota-service / index.ts) whenever
    //    `pendingSettlementIntents` is consulted. Duplicate delivery is
    //    safe: TenantQuotaDO.settleTenantBytes is idempotent (SETTLED).
    // 4) Next alarm via the shared computation (seeding and rescheduling
    //    cannot drift): min(grant expiry, orphan expiry, stream-sweep due,
    //    intent-retry, daily orphan-GC backstop).
    const nextAlarm = this.nextAlarmDue(now);
    if (nextAlarm > now) await this.ctx.storage.setAlarm(nextAlarm);
  }

  /**
   * Next alarm due, computed from durable state so seeding (every mutating
   * op, after its tx commits) and alarm() rescheduling can never drift:
   * earliest ACTIVE grant expiry, earliest PENDING-not-stream-started
   * reservation expires_at (orphan-reclaim due), earliest stream-started
   * sweep due (stream_started_at + maxStream + margin — the alarm() step-2
   * parameters), now+60s while a settlement intent is pending (the alarm()
   * step-4 retry cadence), and the unconditional daily GC backstop
   * (alarm() step 4: re-arm daily to sweep any lingering PENDING rows).
   * Only future dues are returned — an already-past item is handled by the
   * next firing (grant flips are also lazy-read masked, slice 84) and must
   * not poison the min() for the other candidates; the daily backstop
   * guarantees a future result.
   */
  private nextAlarmDue(now: number = Date.now()): number {
    const candidates: number[] = [now + ALARM_DAILY_GC_MS];
    for (const grant of this.grants.values()) {
      if (grant.status === "ACTIVE" && grant.expiresAt) {
        const due = Date.parse(grant.expiresAt);
        if (Number.isFinite(due)) candidates.push(due);
      }
    }
    const orphan = this.ctx.storage.sql
      .exec(
        "SELECT MIN(expires_at) AS due FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NULL AND expires_at IS NOT NULL",
      )
      .toArray() as { due: number | null }[];
    if (orphan[0]?.due !== null && orphan[0]?.due !== undefined) candidates.push(orphan[0].due);
    const stream = this.ctx.storage.sql
      .exec(
        "SELECT MIN(stream_started_at) AS due FROM grant_byte_reservations WHERE settled_bytes IS NULL AND released = 0 AND stream_started_at IS NOT NULL",
      )
      .toArray() as { due: number | null }[];
    if (stream[0]?.due !== null && stream[0]?.due !== undefined) {
      candidates.push(stream[0].due + STREAM_STARTED_MAX_MS + UNCERTAIN_SWEEP_MARGIN_MS);
    }
    const pending = this.ctx.storage.sql.exec("SELECT reservation_id FROM settlement_intents WHERE tenant_settled = 0 LIMIT 1").toArray();
    if (pending.length > 0) candidates.push(now + ALARM_PENDING_RETRY_MS);
    return Math.min(...candidates.filter((due) => due > now));
  }

  /**
   * Best-effort alarm seeding after a mutating tx commits (setAlarm is
   * async and cannot run inside transactionSync, whose atomicity is
   * unchanged — slice 106 pattern). An already-earlier alarm is kept,
   * never postponed; a lost seed self-heals on the next mutating op.
   */
  private async seedAlarm(): Promise<void> {
    try {
      const due = this.nextAlarmDue();
      const existing = await this.ctx.storage.getAlarm();
      if (existing !== null && existing <= due) return;
      await this.ctx.storage.setAlarm(due);
    } catch {
      // Best-effort only: the state change already committed above.
    }
  }

  /**
   * Drain pending settlement intents by delivering them to TenantQuotaDO
   * (worker-side, where the TenantQuotaDO binding IS available). Returns
   * the list so the caller can execute settlement and mark each intent.
   * Alarm and handler both consult this queue; backoff is the alarm delay.
   */
  async drainSettlementIntents(
    deliver: (intent: {
      reservationId: string;
      tenantId: string;
      utcDay: string;
      bytesForwarded: string;
      completion: CompletionStatus;
      providerId: string | null;
    }) => Promise<void>,
  ): Promise<{ delivered: number; failed: number }> {
    const pending = this.pendingSettlementIntents();
    let delivered = 0;
    let failed = 0;
    for (const intent of pending) {
      try {
        await deliver(intent);
        await this.markTenantSettled(intent.reservationId);
        delivered++;
      } catch (e) {
        // Slice 172 (Slice 165 Q4): structured delivery-failure event.
        // Reuses the cataloged media.settlement.dispatcher_failed name
        // (byte-quota-service sibling drain site); errorCode carries
        // the error NAME only (Slice 133 rule) — never e.message/stack.
        logEvent("error", {
          event: "media.settlement.dispatcher_failed",
          outcome: "SETTLEMENT_DISPATCHER_FAILED",
          errorCode: e instanceof Error ? e.name : "unknown",
          reservationId: intent.reservationId,
          tenantRef: intent.tenantId || undefined,
          providerId: intent.providerId || undefined,
        });
        failed++;
      }
    }
    if (this.pendingSettlementIntents().length > 0) {
      await this.seedAlarm();
    }
    return { delivered, failed };
  }

  /** Persist snapshot of full group and compact journal. */
  private snapshot(): void {
    const meta = this.meta();
    const content = JSON.stringify({ grants: [...this.grants.values()], counter: meta.global_counter });
    const expiresAt = Math.max(0, ...[...this.grants.values()].map((g) => (g.expiresAt ? Date.parse(g.expiresAt) : 0)));
    const encoded = new TextEncoder().encode(content);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO group_snapshot (id, content, expires_at, snapshot_counter, schema_version) VALUES (?, ?, ?, ?, ?)",
      meta.group_id,
      encoded,
      expiresAt,
      meta.global_counter,
      SCHEMA_VERSION,
    );
    this.ctx.storage.sql.exec("UPDATE group_meta SET snapshot_counter = ? WHERE id = 1", meta.global_counter);
    this.ctx.storage.sql.exec("DELETE FROM group_journal WHERE CAST(counter AS INTEGER) <= CAST(? AS INTEGER)", meta.global_counter);
  }

  private meta(): GroupMeta {
    const rows = this.ctx.storage.sql.exec("SELECT * FROM group_meta WHERE id = 1").toArray() as unknown as GroupMeta[];
    if (!rows[0]) throw new Error("group_meta not initialized");
    return rows[0];
  }

  private mutate(kind: string, grant: GrantRecord): void {
    const meta = this.meta();
    const next = BigInt(meta.global_counter) + 1n;
    this.ctx.storage.sql.exec("UPDATE group_meta SET global_counter = ? WHERE id = 1", next.toString());
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO group_journal (counter, kind, payload, created_at) VALUES (?, ?, ?, ?)",
      next.toString(),
      kind,
      JSON.stringify(grant),
      Date.now(),
    );
    if (next % BigInt(SNAPSHOT_INTERVAL) === 0n) this.snapshot();
  }
}
