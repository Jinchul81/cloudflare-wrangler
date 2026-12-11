// OwnerMediaDO — one per user (P0-05 storage contract, P0-09-R01 admission).
// admit() runs in one sync transaction: replay checks (settled marker,
// then already-active), grant-status + immutable-metadata validation,
// ceiling + quota checks, then reservation + active-row + usage-revision
// together. State is persistent SQLite (`this.ctx.storage.sql`, B6): the
// active/settled/usage-day/sync tables below replace the former in-memory
// mirrors, so every mutation inside transactionSync commits — or, on a
// throw such as forceRollback's STORE_FAILURE, rolls back — atomically.
import { DurableObject } from "cloudflare:workers";
import {
  sendUsageSnapshotBatch,
  type UsageSnapshotBatchDeps,
  type UsageSnapshotBatchOutcome,
} from "../services/usage-batch-service";

export type GrantStatus = "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";

// Slice 72: single source of truth for the admit() rejection reasons.
// The DO returns only these codes; AdmissionResult's REJECTED reason is
// narrowed to this union, and the Gateway's closed errorCode mapping
// (Slice 47, src/index.ts) consumes ADMISSION_REJECTION_REASON_SET
// instead of duplicating the literals — a rename here cannot silently
// drift from the mapping site. Order = admit() check order.
export const ADMISSION_REJECTION_REASONS = [
  "ALREADY_SETTLED",
  // Slice 259 (Slice 234 Task 6 / W3): facade-fenced media. Checked after
  // already-active recovery and before GRANT_NOT_ACTIVE in admit().
  "MEDIA_DELETION_FENCED",
  "GRANT_NOT_ACTIVE",
  "METADATA_MISMATCH",
  "CONCURRENCY_LIMIT",
  "QUOTA_EXCEEDED",
] as const;

export type AdmissionRejectionReason = (typeof ADMISSION_REJECTION_REASONS)[number];

/** Membership set for the closed mapping; typed string so an arbitrary
 *  (e.g. future/unknown) reason string can be tested without a cast. */
export const ADMISSION_REJECTION_REASON_SET: ReadonlySet<string> = new Set(ADMISSION_REJECTION_REASONS);

export type AdmissionResult =
  | {
      status: "ADMITTED";
      reservationId: string;
      usageRevision: number;
    }
  | { status: "REJECTED"; reason: AdmissionRejectionReason };

export interface Snapshot {
  activeRows: number;
  usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  settledMarkers: number;
}

export interface AdmitArgs {
  grantId: string;
  streamId: string;
  expectedBytes: number;
  fileSizeBytes: number;
  grantStatus: GrantStatus;
  includeQuotaInTx: boolean;
  utcDate: string;
  forceRollback: boolean;
  dailyLimitBytes: number | null;
  accessType: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH";
  mediaId: string;
  maxDashboardStreamsPerUser: number;
  maxDashboardStreamsPerMedia: number;
  /** Controlled clock (P0-10-T04): explicit admission time; defaults to Date.now(). */
  nowMs?: number;
  /**
   * Catalog timing overrides (Slice 19): STREAM_LEASE_TTL_SECONDS /
   * MAX_STREAM_DURATION_SECONDS converted to ms by the Gateway HTTP path.
   * When absent, admit() falls back to the provisional constants below —
   * that fallback exists only for direct-DO tests.
   */
  leaseTtlMs?: number;
  maxStreamDurationMs?: number;
  /**
   * Slice 259 (Slice 234 Task 6 / W3): fresh MediaDeletionDO facade result
   * for the grant's media, read by the Gateway immediately before admit().
   * When true, a NEW stream is rejected MEDIA_DELETION_FENCED — checked
   * after the already-active recovery above, so a same-execution re-admit
   * of a live stream still returns ADMITTED. Absent = unfenced (direct-DO
   * callers and pre-W3 stub shapes unchanged).
   */
  deletionFenced?: boolean;
}

export interface OwnerGrantRecord {
  grantId: string; idempotencyKey: string; requestFingerprint: string; tenantId: string;
  mediaId: string; objectKey: string; accessType: string; contentType: string; sizeBytes: number;
  status: string; signedUrl: string; expiresAtMs: number; createdAtMs: number; updatedAtMs: number;
  renewedCount: number; revokedReason: string | null;
}
export interface EnsureGrantInput {
  grantId: string; idempotencyKey: string; requestFingerprint: string; tenantId: string; mediaId: string;
  objectKey: string; accessType: string; contentType: string; sizeBytes: number; signedUrl: string;
  ttlMs?: number; expiresAtMs?: number; nowMs?: number; renewBeforeMs?: number;
}
export type EnsureGrantResult =
  | { status: "CREATED" | "EXISTS" | "RENEWED"; grant: OwnerGrantRecord }
  | { status: "REJECTED"; reason: "IDEMPOTENCY_CONFLICT" | "MEDIA_DELETED" };
export interface AdmitGrantArgs {
  grantId: string; streamId: string; expectedBytes?: number; utcDate?: string;
  dailyLimitBytes?: number | null; mediaId?: string; accessType?: string;
  maxDashboardStreamsPerUser?: number; maxDashboardStreamsPerMedia?: number;
  nowMs?: number; leaseTtlMs?: number; maxStreamDurationMs?: number; forceRollback?: boolean;
}
export type AdmitGrantResult =
  | { status: "ADMITTED"; reservationId: string; usageRevision: number; objectKey: string; sizeBytes: number; tenantId: string }
  | { status: "REJECTED"; reason: "ALREADY_SETTLED" | "MEDIA_DELETED" | "GRANT_NOT_FOUND" | "GRANT_NOT_ACTIVE" | "METADATA_MISMATCH" | "CONCURRENCY_LIMIT" | "QUOTA_EXCEEDED" };

// P0-10 lease/duration constants. Canonical values are P0-03 inputs
// (STREAM_LEASE_TTL_SECONDS / MAX_STREAM_DURATION_SECONDS). Since
// Slice 19 the Gateway HTTP path MUST supply catalog values via
// AdmitArgs.leaseTtlMs / maxStreamDurationMs (fail-loud, no fallback);
// these provisional constants remain ONLY as the direct-DO-test
// fallback when a caller omits the overrides. Do not delete: direct-DO
// unit tests pin this fallback behavior.
//
// T04 precondition ordering: the lease (recovery) deadline MUST be
// later than the maximum-duration (delivery-end) deadline — otherwise
// uncertain lease recovery would trip before delivery ever ends. The
// lease TTL is therefore provisional-larger than the max duration.
//
// Safety margin: STREAM_LEASE_TTL_MS >= MAX_STREAM_DURATION_MS + 300s.
// This guarantees the lease never fires first; the max-duration abort
// always has a >=300s measured-settlement window before lease recovery
// could even arm.
export const STREAM_LEASE_TTL_MS = 900_000;
export const MAX_STREAM_DURATION_MS = 600_000;

/** Arguments for the DO-level usage-batch seam (T10/T11 Task 4): the
 *  owner id plus the injected transport dependencies for the one-attempt
 *  sender. No route, scheduler, or production configuration is added —
 *  callers (future alarm wiring, tests) supply `deps` explicitly. */
export interface UsageBatchSyncArgs {
  userId: string;
  deps: UsageSnapshotBatchDeps;
}

export type UsageBatchSyncResult =
  | { kind: "completed"; outcome: UsageSnapshotBatchOutcome; acked: number; watermark: number }
  | { kind: "no-pending"; acked: 0; watermark: number }
  | { kind: "already-in-flight"; acked: 0; watermark: number }
  | { kind: "stale"; outcome: UsageSnapshotBatchOutcome; acked: 0; watermark: number };

interface CapturedSubmission {
  date: string;
  revision: number;
  deliveredBytes: number;
  reservedBytes: number;
  uncertainBytes: number;
}

interface DayRow {
  date: string;
  revision: number;
  reservedBytes: number;
  deliveredBytes: number;
  uncertainBytes: number;
}

/** B7: authenticated grantId -> routing lookup for V2 binary tokens. */
export interface GrantRoute {
  grantId: string;
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  issuanceKid: number;
  accessType: number;
}

interface ActiveRow {
  streamId: string;
  mediaId: string;
  expectedBytes: number;
  leaseDeadlineMs: number;
  maxDeadlineMs: number;
}

/** B10: usage-batch sync env read by alarm(). All keys optional: when the
 *  batch URL or keyring is absent the alarm-side sync is a safe no-op.
 *  `MEDIA_USAGE_BATCH_HMAC_KEYRING` is the secret name the sender asserts
 *  (usage-batch-service.ts); it accepts the keyring.ts JSON-map or
 *  single-secret forms, with `MEDIA_USAGE_BATCH_KEY_ID` selecting the key
 *  (default: first map entry / "1"). */
export interface OwnerMediaEnv {
  BACKEND_USAGE_BATCH_URL?: string;
  MEDIA_USAGE_BATCH_HMAC_KEYRING?: string;
  MEDIA_USAGE_BATCH_KEY_ID?: string;
  VIAPOST_MEDIA_ENVIRONMENT?: string;
  USAGE_SYNC_BATCH_DELAY_SECONDS?: string;
}

const DEFAULT_SYNC_RETRY_MS = 60_000;
const MIN_SYNC_RETRY_MS = 1_000;
const MAX_SYNC_RETRY_MS = 3_600_000;

export class OwnerMediaDO extends DurableObject<OwnerMediaEnv> {
  /** B18/F-01: isolate-scoped in-flight usage-sync guard. A DO runs in a
   *  single isolate per id, so this prevents concurrent in-isolate syncs;
   *  isolate eviction/crash inherently terminates any suspended fetch, so
   *  the guard automatically recovers with zero delay on the fresh
   *  isolate — unlike the former persistent `owner_media_flight` SQLite
   *  row, which wedged every later sync after a mid-flight crash. */
  private activeFlight: { date: string; revision: number } | null = null;
  /** Task 2: DDL/PRAGMA run once per isolate; reset only on error before completion. */
  private schemaReady = false;

  constructor(ctx: DurableObjectState<OwnerMediaEnv>, env: OwnerMediaEnv) {
    super(ctx, env);
    this.ensureSchema();
  }
  /** B7: idempotently register the authenticated route for a grantId. */
  async registerGrantRoute(route: GrantRoute): Promise<void> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      this.rawExec(
        "INSERT OR IGNORE INTO owner_media_grant_routes (grant_id, delivery_version, shard_id, group_id, issuance_kid, access_type) VALUES (?, ?, ?, ?, ?, ?)",
        route.grantId,
        route.deliveryVersion,
        route.shardId,
        route.groupId,
        route.issuanceKid,
        route.accessType,
      );
    });
  }

  /** B7: route for an already-authenticated grantId, or null when absent. */
  async lookupGrantRoute(grantId: string): Promise<GrantRoute | null> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const rows = this.ctx.storage.sql.exec(
        "SELECT grant_id, delivery_version, shard_id, group_id, issuance_kid, access_type FROM owner_media_grant_routes WHERE grant_id = ?",
        grantId,
      ).toArray() as { grant_id: string; delivery_version: number; shard_id: number; group_id: number; issuance_kid: number; access_type: number }[];
      const r = rows[0];
      if (!r) return null;
      return {
        grantId: r.grant_id,
        deliveryVersion: r.delivery_version,
        shardId: r.shard_id,
        groupId: r.group_id,
        issuanceKid: r.issuance_kid,
        accessType: r.access_type,
      };
    });
  }

  async admit(args: AdmitArgs): Promise<AdmissionResult> {
    const result = this.ctx.storage.transactionSync((): AdmissionResult => {
      this.ensureSchema();
      // Replay precedence (P0-10-R07, P0-09-R01): the settled-marker check
      // precedes any new reservation — a replayed reserve for a settled
      // stream ID is a no-op rejection. A repeated internal RPC for an
      // already-active stream (same live execution, P0-11-R03) recovers
      // proof of the original admission without a second charge, a second
      // revision advance, or a second active row.
      if (this.isSettled(args.streamId)) {
        return { status: "REJECTED", reason: "ALREADY_SETTLED" } as AdmissionResult;
      }
      if (this.activeRow(args.streamId)) {
        return {
          status: "ADMITTED",
          reservationId: args.streamId,
          usageRevision: this.dayRow()?.revision ?? 0,
        } as AdmissionResult;
      }
      // Slice 259 (Task 6 / W3): the deletion-fence check sits AFTER the
      // already-active recovery above (a live same-execution stream is
      // never fenced out) and BEFORE the grant-status check (a fenced
      // media's grants are REVOKED by fan-out, which would otherwise mask
      // the fence reason).
      if (args.deletionFenced) {
        return { status: "REJECTED", reason: "MEDIA_DELETION_FENCED" } as AdmissionResult;
      }
      if (args.grantStatus !== "ACTIVE") {
        return { status: "REJECTED", reason: "GRANT_NOT_ACTIVE" } as AdmissionResult;
      }
      if (args.expectedBytes > args.fileSizeBytes) {
        return { status: "REJECTED", reason: "METADATA_MISMATCH" } as AdmissionResult;
      }
      // Day binding runs BEFORE the forceRollback throw (unlike the old
      // in-memory mirror, where the switch was simply not yet applied):
      // usageFor() writes the (possibly switched) day row inside this
      // transaction, so the throw below genuinely rolls that SQLite write
      // back — the previous day row is restored unchanged.
      const day = this.usageFor(args.utcDate);
      if (args.forceRollback) {
        // Simulate a store failure AFTER the day-row write above and
        // BEFORE any reservation/active-row write: throwing here rolls
        // the whole transaction back, schema writes included.
        throw new Error("STORE_FAILURE");
      }
      // P0-09-R03 concurrency ceilings. Only Dashboard requests are
      // checked against / rejected by BOTH ceilings below; Provider
      // requests are never rejected by them. DASHBOARD-ONLY counting
      // (settled policy, B21 — the open question from Slices 52/54 is
      // now closed): only DASHBOARD_PREVIEW active rows count in either
      // numerator, so active Provider streams never block a Dashboard
      // admit. Provider and Dashboard admits still share the same daily
      // quota row (check below); activeCount() (all rows) remains the
      // snapshot()/alarm() lease-recovery surface.
      if (args.accessType === "DASHBOARD_PREVIEW") {
        if (this.dashboardActiveCount() >= args.maxDashboardStreamsPerUser) {
          return { status: "REJECTED", reason: "CONCURRENCY_LIMIT" } as AdmissionResult;
        }
        if (this.dashboardActiveCountForMedia(args.mediaId) >= args.maxDashboardStreamsPerMedia) {
          return { status: "REJECTED", reason: "CONCURRENCY_LIMIT" } as AdmissionResult;
        }
      }
      // P0-09-R02 quota occupancy arithmetic: delivered + reserved + uncertain
      // against the daily limit. Committed only when the sum fits; oversize is
      // rejected whole, never partially. A null limit means quota-unbounded
      // (the U-07 explicit-unlimited representation is a separate, later gate).
      if (args.dailyLimitBytes !== null) {
        const occupied = day.deliveredBytes + day.reservedBytes + day.uncertainBytes;
        if (occupied + args.expectedBytes > args.dailyLimitBytes) {
          return { status: "REJECTED", reason: "QUOTA_EXCEEDED" } as AdmissionResult;
        }
      }
      day.reservedBytes += args.expectedBytes;
      day.revision += 1;
      this.persistDay(day);
      // P0-10-R04: record per-stream deadlines at admission. Both are
      // anchored at admission time and are distinct clocks: the
      // maximum-duration deadline ends delivery (normal measured
      // settlement); the lease deadline arms lease recovery. Values come
      // from the P0-03 catalog via AdmitArgs overrides when supplied
      // (Gateway HTTP path); the provisional constants are the
      // direct-DO-test fallback only.
      const admittedAtMs = args.nowMs ?? Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO owner_media_active (stream_id, media_id, access_type, expected_bytes, lease_deadline_ms, max_deadline_ms) VALUES (?, ?, ?, ?, ?, ?)",
        args.streamId,
        args.mediaId,
        args.accessType,
        args.expectedBytes,
        admittedAtMs + (args.leaseTtlMs ?? STREAM_LEASE_TTL_MS),
        admittedAtMs + (args.maxStreamDurationMs ?? MAX_STREAM_DURATION_MS),
      );
      return {
        status: "ADMITTED",
        reservationId: args.streamId,
        usageRevision: day.revision,
      } as AdmissionResult;
    });
    if (result.status === "ADMITTED") await this.seedAlarm();
    return result;
  }

  /**
   * P0-10-R01/R02/R03 single-outcome normal settlement: reserved -= original
   * reservation; delivered += enqueued; active row removed; one marker; one
   * revision advance. If a marker exists already → no-op.
   *
   * Controlled clock (P0-10-T04): `nowMs` is accepted for timeline tests;
   * settlement itself does not depend on it (measured bytes only).
   */
  async settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }> {
    const result = this.ctx.storage.transactionSync((): { status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number } => {
      this.ensureSchema();
      // Controlled clock (P0-10-T04): accepted for timeline tests;
      // settlement itself does not depend on it (measured bytes only).
      const settledAtMs = nowMs ?? Date.now();
      if (this.isSettled(streamId)) return { status: "ALREADY_SETTLED" } as const;
      const row = this.activeRow(streamId);
      if (!row) return { status: "ALREADY_SETTLED" } as const;
      this.rawExec("DELETE FROM owner_media_active WHERE stream_id = ?", streamId);
      const day = this.dayRow();
      if (!day) {
        this.markSettled(streamId, settledAtMs);
        return { status: "SETTLED", deliveredBytes: 0 } as const;
      }
      day.reservedBytes -= row.expectedBytes;
      day.deliveredBytes += enqueuedBytes;
      day.revision += 1;
      this.persistDay(day);
      this.markSettled(streamId, settledAtMs);
      return { status: "SETTLED", deliveredBytes: enqueuedBytes } as const;
    });
    // B10: a settlement advances usage_revision -> pending submission.
    if (result.status === "SETTLED") await this.seedAlarm();
    return result;
  }

  /**
   * P0-10-R05 lease uncertain settlement: full original reservation moves
   * reserved → uncertain. Marker + single revision advance. If settle
   * already won, no-op (already-settled check above).
   *
   * Timing (P0-10-R04): recovery only fires when the stream's recorded
   * lease deadline has passed. Called before the deadline, it is a
   * TOO_EARLY no-op: the lease deadline does not extend delivery, and
   * nothing moves until the stream is actually past its lease.
   */
  async recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }> {
    const result = this.ctx.storage.transactionSync((): { status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number } => {
      this.ensureSchema();
      if (this.isSettled(streamId)) return { status: "ALREADY_SETTLED" } as const;
      const row = this.activeRow(streamId);
      if (!row) return { status: "ALREADY_SETTLED" } as const;
      const now = nowMs ?? Date.now();
      const settledAtMs = now;
      if (now < row.leaseDeadlineMs) return { status: "TOO_EARLY" } as const;
      const reservation = row.expectedBytes;
      this.rawExec("DELETE FROM owner_media_active WHERE stream_id = ?", streamId);
      const day = this.dayRow();
      if (!day) {
        this.markSettled(streamId, settledAtMs);
        return { status: "UNCERTAIN", uncertainBytes: reservation } as const;
      }
      day.reservedBytes -= reservation;
      day.uncertainBytes += reservation;
      day.revision += 1;
      this.persistDay(day);
      this.markSettled(streamId, settledAtMs);
      return { status: "UNCERTAIN", uncertainBytes: reservation } as const;
    });
    if (result.status === "UNCERTAIN") await this.seedAlarm();
    return result;
  }

  async snapshot(): Promise<{
    activeRows: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
    settledMarkers: number;
  }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const day = this.dayRow();
      return {
        activeRows: this.activeCount(),
        settledMarkers: this.settledCount(),
        usageRow: day
          ? {
              date: day.date,
              revision: day.revision,
              reservedBytes: day.reservedBytes,
              deliveredBytes: day.deliveredBytes,
              uncertainBytes: day.uncertainBytes,
            }
          : null,
      };
    });
  }

  /**
   * P0-18-R03 capture: return the exact (date, revision) pairs with
   * usage_revision > synced_revision, and record the submission
   * boundary in pendingCapture before any network call (persisted in
   * owner_media_sync_state.pending_revision). The boundary is per-date.
   *
   * Ordering invariant: the boundary is recorded before the network call;
   * acknowledgements may only advance watermarks for revisions that were
   * captured (and therefore bounded) here — never to a later mutation, and
   * the watermark never moves backward.
   *
   * T10/T11 usage batch: the returned counters are copied from the same
   * day row inside this same transactionSync as the (date, revision)
   * boundary, so a captured entry is a consistent same-revision snapshot.
   * The pending boundary itself remains revision-only (unchanged
   * acknowledgement rules); counters are primitives copied by value, so
   * later row mutation cannot change an already-captured entry.
   */
  async capturePendingSubmissions(): Promise<CapturedSubmission[]> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const captured = this.captureLocked();
      return captured ? [captured] : [];
    });
  }

  /**
   * T10/T11 Task 4 seam: one capture -> decimal-string DTO -> injected
   * one-attempt sender -> selective acknowledgement. Exactly one attempt
   * runs per call; there is no retry loop, scheduler, or trigger here.
   *
   * Overlap invariant: at most one attempt is in flight at a time
   * (in-memory `activeFlight` guard, claimed synchronously in the same
   * transaction as the capture before any await — B18/F-01; isolate
   * eviction terminates the suspended fetch and the fresh isolate's
   * guard starts null, so crash recovery is immediate). A concurrent
   * call returns `already-in-flight` without capturing or sending. When
   * the transport resolves, the outcome is applied only if this attempt
   * still owns the flight guard AND the pending boundary still equals
   * this attempt's captured (date, revision); otherwise the outcome is
   * `stale` — it advances no watermark and deletes no pending boundary,
   * so a stale result can never advance (or erase) a different capture.
   * Acks additionally re-check exact (date, revision) equality against
   * the captured entry before advancing synced revisions. Omitted/
   * fenced, malformed, rejected, and failed outcomes carry no acks and
   * leave the watermark unchanged (the pending boundary is cleared
   * only when it is still this attempt's own, so the revision remains
   * re-capturable).
   */
  async syncUsageBatchOnce(args: UsageBatchSyncArgs): Promise<UsageBatchSyncResult> {
    type Start =
      | { kind: "already-in-flight"; watermark: number }
      | { kind: "no-pending"; watermark: number }
      | { kind: "start"; captured: CapturedSubmission; flight: { date: string; revision: number } };
    const start = this.ctx.storage.transactionSync((): Start => {
      this.ensureSchema();
      const watermark = () => {
        const day = this.dayRow();
        return day ? this.syncedRevisionFor(day.date) : 0;
      };
      if (this.activeFlight !== null) return { kind: "already-in-flight", watermark: watermark() };
      const captured = this.captureLocked();
      if (!captured) return { kind: "no-pending", watermark: watermark() };
      const flight = { date: captured.date, revision: captured.revision };
      // Claimed synchronously inside this transaction, before the
      // `await sendUsageSnapshotBatch(...)` below — a concurrent call
      // therefore observes the guard immediately.
      this.activeFlight = flight;
      return { kind: "start", captured, flight };
    });
    if (start.kind === "already-in-flight") return { kind: "already-in-flight", acked: 0, watermark: start.watermark };
    if (start.kind === "no-pending") return { kind: "no-pending", acked: 0, watermark: start.watermark };

    const { captured, flight } = start;
    let outcome: UsageSnapshotBatchOutcome;
    try {
      outcome = await sendUsageSnapshotBatch(
        {
          userId: args.userId,
          items: [{
            usageDate: captured.date,
            deliveredBytes: String(captured.deliveredBytes),
            reservedBytes: String(captured.reservedBytes),
            uncertainBytes: String(captured.uncertainBytes),
            revision: String(captured.revision),
          }],
        },
        args.deps,
      );
    } catch {
      // The sender contract never throws for receiver/transport/config
      // failures; this guard only ensures the flight guard is released
      // as a failed outcome if that contract is ever broken.
      outcome = { kind: "failed", status: null, code: null, retryable: true, acks: [] };
    }

    try {
      return this.ctx.storage.transactionSync((): UsageBatchSyncResult => {
        this.ensureSchema();
        const isMine = this.activeFlight === flight;
        const watermark = this.syncedRevisionFor(captured.date);
        if (!isMine || this.pendingRevisionFor(captured.date) !== captured.revision) {
          return { kind: "stale", outcome, acked: 0, watermark };
        }
        let acked = 0;
        if (outcome.kind === "results") {
          for (const ack of outcome.acks) {
            if (ack.date !== captured.date || ack.revision !== captured.revision) continue;
            const cur = this.syncedRevisionFor(ack.date);
            if (ack.revision > cur) {
              this.setSyncedRevision(ack.date, ack.revision);
              acked += 1;
            }
          }
        }
        this.clearPendingRevision(captured.date);
        return { kind: "completed", outcome, acked, watermark: this.syncedRevisionFor(captured.date) };
      });
    } finally {
      // Cleared on every path (completed, stale, or a throwing
      // completion transaction); identity-checked so a newer flight is
      // never cleared by an older attempt's finally.
      if (this.activeFlight === flight) this.activeFlight = null;
    }
  }

  /** Capture body shared by capturePendingSubmissions/syncUsageBatchOnce;
   *  must run inside transactionSync (the caller owns the transaction). */
  private captureLocked(): CapturedSubmission | null {
    const day = this.dayRow();
    if (!day) return null;
    const synced = this.syncedRevisionFor(day.date);
    if (day.revision <= synced) return null;
    this.setPendingRevision(day.date, day.revision);
    return {
      date: day.date,
      revision: day.revision,
      deliveredBytes: day.deliveredBytes,
      reservedBytes: day.reservedBytes,
      uncertainBytes: day.uncertainBytes,
    };
  }

  /**
   * Interpret a U-05 acknowledgement: advance the watermark only for
   * (date, revision) pairs that were captured in capturePendingSubmissions,
   * never beyond the captured revision. An unseen revision advances nothing.
   */
  async ackSubmissions(acks: { date: string; revision: number }[]): Promise<{ acked: number; watermark: number }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      let acked = 0;
      let watermark = 0;
      for (const a of acks) {
        const captured = this.pendingRevisionFor(a.date);
        if (captured === undefined) continue;
        if (a.revision > captured) continue;
        const cur = this.syncedRevisionFor(a.date);
        if (a.revision > cur) {
          this.setSyncedRevision(a.date, Math.max(cur, a.revision));
          acked += 1;
        }
        this.clearPendingRevision(a.date);
        watermark = Math.max(watermark, this.syncedRevisionFor(a.date) || 0);
      }
      const day = this.dayRow();
      return { acked, watermark: day ? this.syncedRevisionFor(day.date) : watermark };
    });
  }

  async syncWatermark(): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const day = this.dayRow();
      if (!day) return 0;
      return this.syncedRevisionFor(day.date);
    });
  }

  /**
   * B10 alarm: lease recovery sweep, then (when usage-sync env is
   * configured and submissions are pending) one usage-batch sync attempt
   * over the global fetch. Never throws out of alarm(): every step is
   * guarded, and while work remains (pending submissions after a
   * retryable failure, or active leases) the alarm is rescheduled with a
   * bounded delay. Seeding (seedAlarm, shared nextAlarmDue) happens after
   * the mutating tx commits in admit/settle/recoverLease — setAlarm is
   * async and cannot run inside transactionSync.
   */
  async alarm(): Promise<void> {
    try {
      this.ctx.storage.transactionSync(() => {
        this.ensureSchema();
        this.rawExec("DELETE FROM owner_media_settled WHERE settled_at_ms IS NOT NULL AND settled_at_ms < ?", Date.now() - 86_400_000);
      });
    } catch { /* best-effort prune; rescheduling below re-arms */ }
    try {
      await this.recoverExpiredLeases();
    } catch {
      // Lease work is best-effort per firing; rescheduling below re-arms.
    }
    try {
      await this.syncPendingUsageOnce();
    } catch {
      // syncUsageBatchOnce already converts transport failures to
      // outcomes; this guard keeps alarm() itself from ever throwing.
    }
    try {
      const due = this.nextAlarmDue();
      if (due !== null) await this.ctx.storage.setAlarm(due);
    } catch {
      // A lost reschedule self-heals on the next mutating op's seed.
    }
  }

  private async recoverExpiredLeases(): Promise<void> {
    const now = Date.now();
    const expired = this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const rows = this.ctx.storage.sql.exec(
        "SELECT stream_id FROM owner_media_active WHERE lease_deadline_ms <= ?", now,
      ).toArray() as { stream_id: string }[];
      return rows.map((r) => r.stream_id);
    });
    for (const streamId of expired) {
      await this.recoverLease(streamId, now);
    }
  }

  private async syncPendingUsageOnce(): Promise<void> {
    const cfg = this.usageSyncConfig();
    if (!cfg) return;
    // B18/F-03: do NOT capturePendingSubmissions() here first — that would
    // overwrite pending_revision to the newest revision while an earlier
    // revision's sync is in flight, forcing its ACK to be discarded as
    // stale. syncUsageBatchOnce() checks the flight guard first and
    // captures inside its own transaction (no-pending when idle).
    await this.syncUsageBatchOnce({
      userId: this.ownerUserId(),
      deps: {
        fetchFn: (req: Request) => fetch(req),
        baseUrl: cfg.baseUrl,
        keyId: cfg.keyId,
        secret: cfg.secret,
        environment: cfg.environment,
        timestampSeconds: String(Math.floor(Date.now() / 1000)),
      },
    });
  }

  /** Configured usage-sync env, or null (alarm sync is then a no-op). */
  private usageSyncConfig(): { baseUrl: string; keyId: string; secret: string; environment: string } | null {
    const env = (this.env ?? {}) as OwnerMediaEnv;
    const baseUrl = env.BACKEND_USAGE_BATCH_URL?.trim();
    const raw = env.MEDIA_USAGE_BATCH_HMAC_KEYRING?.trim();
    if (!baseUrl || !raw) return null;
    const environment = env.VIAPOST_MEDIA_ENVIRONMENT?.trim() ?? "";
    if (environment !== "local" && environment !== "staging" && environment !== "production") return null;
    const wanted = env.MEDIA_USAGE_BATCH_KEY_ID?.trim() || undefined;
    let keyId: string;
    let secret: string;
    if (raw.startsWith("{")) {
      let entries: [string, string][];
      try {
        entries = Object.entries(JSON.parse(raw) as Record<string, unknown>)
          .filter((e): e is [string, string] => typeof e[1] === "string" && e[1].length > 0);
      } catch {
        return null;
      }
      const picked = entries.find(([k]) => k === wanted) ?? entries[0];
      if (!picked) return null;
      [keyId, secret] = picked;
    } else {
      keyId = wanted ?? "1";
      secret = raw;
    }
    return { baseUrl, keyId, secret, environment };
  }

  private syncRetryDelayMs(): number {
    const raw = (this.env as OwnerMediaEnv | undefined)?.USAGE_SYNC_BATCH_DELAY_SECONDS;
    const secs = Number(raw);
    if (!raw || !Number.isSafeInteger(secs) || secs <= 0) return DEFAULT_SYNC_RETRY_MS;
    return Math.min(MAX_SYNC_RETRY_MS, Math.max(MIN_SYNC_RETRY_MS, secs * 1000));
  }

  /** userId for the batch DTO, derived from the DO name (`user:<id>:owner`
   *  / `grant:<id>:owner` / bare id); falls back to the DO id string. */
  private ownerUserId(): string {
    const name = this.ctx.id.name;
    if (name) {
      const m = /^(?:user|grant):(.+):owner$/.exec(name);
      return m ? m[1] : name;
    }
    return this.ctx.id.toString();
  }

  /** Next alarm due from durable state (shared by seedAlarm and alarm()
   *  rescheduling so they cannot drift): earliest active lease deadline,
   *  plus now+bounded-delay while configured usage sync has pending
   *  submissions. Null when neither candidate exists. */
  private nextAlarmDue(now: number = Date.now()): number | null {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const candidates: number[] = [];
      const leases = this.ctx.storage.sql.exec(
        "SELECT MIN(lease_deadline_ms) AS due FROM owner_media_active",
      ).toArray() as { due: number | null }[];
      const leaseDue = leases[0]?.due;
      if (leaseDue !== null && leaseDue !== undefined) {
        candidates.push(leaseDue > now ? leaseDue : now + 1_000);
      }
      if (this.usageSyncConfig()) {
        const day = this.dayRow();
        if (day && day.revision > this.syncedRevisionFor(day.date)) {
          candidates.push(now + this.syncRetryDelayMs());
        }
      }
      // Future-only settled-prune candidate (Task 2): oldest settled marker
      // +24h, only when strictly future — never arms a past instant.
      const settled = this.ctx.storage.sql.exec(
        "SELECT MIN(settled_at_ms) AS due FROM owner_media_settled WHERE settled_at_ms IS NOT NULL",
      ).toArray() as { due: number | null }[];
      const settledDue = settled[0]?.due;
      if (settledDue !== null && settledDue !== undefined) {
        const pruneDue = settledDue + 86_400_000;
        if (pruneDue > now) candidates.push(pruneDue);
      }
      return candidates.length > 0 ? Math.min(...candidates) : null;
    });
  }

  /** Best-effort alarm seeding after a mutating tx commits. An
   *  already-earlier alarm is kept, never postponed. */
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

  /**
   * P0-10-R04 read surface: return the recorded lease and maximum-
   * duration deadlines for one stream (distinct clocks, both anchored at
   * admission). Null when the stream was never admitted or has settled.
   */
  async streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const row = this.activeRow(streamId);
      if (!row) return null;
      return { leaseDeadlineMs: row.leaseDeadlineMs, maxDeadlineMs: row.maxDeadlineMs };
    });
  }

  // ---- Task 2 V2 grants/fences (atomic RPCs) ----

  async ensureGrant(input: EnsureGrantInput): Promise<EnsureGrantResult> {
    return this.ctx.storage.transactionSync((): EnsureGrantResult => {
      this.ensureSchema();
      const now = input.nowMs ?? Date.now();
      if (this.fenceLocked(input.mediaId)) return { status: "REJECTED", reason: "MEDIA_DELETED" } as const;
      const byKey = this.grantByIdempotencyKeyLocked(input.idempotencyKey);
      const byId = this.grantRowLocked(input.grantId);
      const existing = byKey ?? byId;
      const expiresAtMs = input.expiresAtMs ?? now + (input.ttlMs ?? 0);
      if (existing) {
        if (existing.requestFingerprint !== input.requestFingerprint || (byKey && byId && byId.grantId !== existing.grantId && existing.idempotencyKey !== input.idempotencyKey)) {
          return { status: "REJECTED", reason: "IDEMPOTENCY_CONFLICT" } as const;
        }
        if (input.idempotencyKey && existing.idempotencyKey && existing.idempotencyKey !== input.idempotencyKey) {
          return { status: "REJECTED", reason: "IDEMPOTENCY_CONFLICT" } as const;
        }
        if (existing.status === "REVOKED") return { status: "EXISTS", grant: existing } as const;
        const renewBefore = input.renewBeforeMs ?? 0;
        const nearExpiry = existing.expiresAtMs - now <= renewBefore;
        const expired = existing.expiresAtMs <= now;
        if ((existing.status === "ACTIVE" && nearExpiry) || expired) {
          const renewed: OwnerGrantRecord = {
            ...existing, status: "ACTIVE",
            signedUrl: input.signedUrl ?? existing.signedUrl,
            expiresAtMs, updatedAtMs: now, renewedCount: existing.renewedCount + 1, revokedReason: null,
          };
          this.persistGrantLocked(renewed);
          return { status: "RENEWED", grant: renewed } as const;
        }
        return { status: "EXISTS", grant: existing } as const;
      }
      const grant: OwnerGrantRecord = {
        grantId: input.grantId, idempotencyKey: input.idempotencyKey, requestFingerprint: input.requestFingerprint,
        tenantId: input.tenantId, mediaId: input.mediaId, objectKey: input.objectKey, accessType: input.accessType,
        contentType: input.contentType, sizeBytes: input.sizeBytes, status: "ACTIVE", signedUrl: input.signedUrl,
        expiresAtMs, createdAtMs: now, updatedAtMs: now, renewedCount: 0, revokedReason: null,
      };
      this.persistGrantLocked(grant);
      return { status: "CREATED", grant } as const;
    });
  }

  async getGrant(grantId: string, nowMs?: number): Promise<{ grant: OwnerGrantRecord | null; fenced: boolean }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema(); void nowMs;
      const grant = this.grantRowLocked(grantId);
      return { grant, fenced: grant ? this.fenceLocked(grant.mediaId) !== null : false };
    });
  }

  async admitGrant(args: AdmitGrantArgs): Promise<AdmitGrantResult> {
    const result = this.ctx.storage.transactionSync((): AdmitGrantResult => {
      this.ensureSchema();
      const now = args.nowMs ?? Date.now();
      if (this.isSettled(args.streamId)) return { status: "REJECTED", reason: "ALREADY_SETTLED" } as const;
      if (this.activeRow(args.streamId)) {
        const existingGrant = this.grantRowLocked(args.grantId);
        return { status: "ADMITTED", reservationId: args.streamId, usageRevision: this.dayRow()?.revision ?? 0, objectKey: existingGrant?.objectKey ?? "", sizeBytes: existingGrant?.sizeBytes ?? 0, tenantId: existingGrant?.tenantId ?? "" } as const;
      }
      const grant = this.grantRowLocked(args.grantId);
      const mediaId = grant?.mediaId ?? args.mediaId;
      if (mediaId && (this.fenceLocked(mediaId) || (args.mediaId && this.fenceLocked(args.mediaId)))) {
        return { status: "REJECTED", reason: "MEDIA_DELETED" } as const;
      }
      if (!grant) return { status: "REJECTED", reason: "GRANT_NOT_FOUND" } as const;
      if (grant.status !== "ACTIVE" || grant.expiresAtMs <= now) return { status: "REJECTED", reason: "GRANT_NOT_ACTIVE" } as const;
      const expectedBytes = args.expectedBytes ?? grant.sizeBytes;
      if (!Number.isFinite(expectedBytes) || expectedBytes < 0 || expectedBytes > grant.sizeBytes) return { status: "REJECTED", reason: "METADATA_MISMATCH" } as const;
      const utcDate = args.utcDate ?? new Date(now).toISOString().slice(0, 10);
      const day = this.usageFor(utcDate);
      if (args.forceRollback) throw new Error("STORE_FAILURE");
      const accessType = grant.accessType;
      if (accessType === "DASHBOARD_PREVIEW") {
        if (this.dashboardActiveCount() >= (args.maxDashboardStreamsPerUser ?? Number.MAX_SAFE_INTEGER)) {
          return { status: "REJECTED", reason: "CONCURRENCY_LIMIT" } as const;
        }
        if (this.dashboardActiveCountForMedia(grant.mediaId) >= (args.maxDashboardStreamsPerMedia ?? Number.MAX_SAFE_INTEGER)) {
          return { status: "REJECTED", reason: "CONCURRENCY_LIMIT" } as const;
        }
      }
      if (args.dailyLimitBytes !== null && args.dailyLimitBytes !== undefined) {
        const occupied = day.deliveredBytes + day.reservedBytes + day.uncertainBytes;
        if (occupied + expectedBytes > args.dailyLimitBytes) return { status: "REJECTED", reason: "QUOTA_EXCEEDED" } as const;
      }
      day.reservedBytes += expectedBytes; day.revision += 1; this.persistDay(day);
      this.ctx.storage.sql.exec(
        "INSERT INTO owner_media_active (stream_id, media_id, access_type, expected_bytes, lease_deadline_ms, max_deadline_ms) VALUES (?, ?, ?, ?, ?, ?)",
        args.streamId, grant.mediaId, accessType, expectedBytes,
        now + (args.leaseTtlMs ?? STREAM_LEASE_TTL_MS), now + (args.maxStreamDurationMs ?? MAX_STREAM_DURATION_MS),
      );
      return { status: "ADMITTED", reservationId: args.streamId, usageRevision: day.revision, objectKey: grant.objectKey, sizeBytes: grant.sizeBytes, tenantId: grant.tenantId } as const;
    });
    if (result.status === "ADMITTED") await this.seedAlarm();
    return result;
  }

  async installDeletionFence(input: { mediaId: string; deletionId: string; fenceGeneration: number; nowMs?: number }): Promise<{ fenced: true; mediaId: string; deletionId: string; fenceGeneration: number; revoked: number }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const now = input.nowMs ?? Date.now();
      this.rawExec(
        "INSERT INTO owner_media_fences (media_id, deletion_id, fence_generation, fenced_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(media_id) DO UPDATE SET deletion_id = excluded.deletion_id, fence_generation = excluded.fence_generation, fenced_at_ms = excluded.fenced_at_ms",
        input.mediaId, input.deletionId, input.fenceGeneration, now,
      );
      const revoked = this.revokeMediaGrantsLocked(input.mediaId, "MEDIA_DELETED", now);
      return { fenced: true as const, mediaId: input.mediaId, deletionId: input.deletionId, fenceGeneration: input.fenceGeneration, revoked };
    });
  }

  async drainStatusForMedia(input: { mediaId: string; deletionId: string; nowMs?: number }): Promise<{ fenced: boolean; activeStreams: number; drainComplete: boolean }> {
    const result = this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const now = input.nowMs ?? Date.now();
      const recovered = this.recoverExpiredLeasesLocked(now, input.mediaId);
      const fence = this.fenceLocked(input.mediaId);
      const fenced = fence !== null && fence.deletionId === input.deletionId;
      const activeStreams = this.activeCountForMedia(input.mediaId);
      return { recovered, result: { fenced, activeStreams, drainComplete: fenced && activeStreams === 0 } };
    });
    if (result.recovered > 0) await this.seedAlarm();
    return result.result;
  }

  async revokeMediaGrants(mediaId: string, reason: string, nowMs?: number): Promise<{ revoked: number }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      return { revoked: this.revokeMediaGrantsLocked(mediaId, reason, nowMs ?? Date.now()) };
    });
  }

  private grantCols = "grant_id, idempotency_key, request_fingerprint, tenant_id, media_id, object_key, access_type, content_type, size_bytes, status, signed_url, expires_at_ms, created_at_ms, updated_at_ms, renewed_count, revoked_reason";

  private mapGrant(r: Record<string, unknown>): OwnerGrantRecord {
    return {
      grantId: r.grant_id as string, idempotencyKey: r.idempotency_key as string, requestFingerprint: r.request_fingerprint as string,
      tenantId: r.tenant_id as string, mediaId: r.media_id as string, objectKey: r.object_key as string,
      accessType: r.access_type as string, contentType: r.content_type as string, sizeBytes: r.size_bytes as number,
      status: r.status as string, signedUrl: r.signed_url as string, expiresAtMs: r.expires_at_ms as number,
      createdAtMs: r.created_at_ms as number, updatedAtMs: r.updated_at_ms as number,
      renewedCount: r.renewed_count as number, revokedReason: (r.revoked_reason as string | null) ?? null,
    };
  }
  private grantRowLocked(grantId: string): OwnerGrantRecord | null {
    const rows = this.ctx.storage.sql.exec(`SELECT ${this.grantCols} FROM owner_media_grants WHERE grant_id = ?`, grantId).toArray() as Record<string, unknown>[];
    return rows[0] ? this.mapGrant(rows[0]) : null;
  }
  private grantByIdempotencyKeyLocked(key: string): OwnerGrantRecord | null {
    const rows = this.ctx.storage.sql.exec(`SELECT ${this.grantCols} FROM owner_media_grants WHERE idempotency_key = ?`, key).toArray() as Record<string, unknown>[];
    return rows[0] ? this.mapGrant(rows[0]) : null;
  }
  private persistGrantLocked(g: OwnerGrantRecord): void {
    this.rawExec(
      `INSERT INTO owner_media_grants (${this.grantCols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(grant_id) DO UPDATE SET signed_url=excluded.signed_url, status=excluded.status, expires_at_ms=excluded.expires_at_ms, updated_at_ms=excluded.updated_at_ms, renewed_count=excluded.renewed_count, revoked_reason=excluded.revoked_reason`,
      g.grantId, g.idempotencyKey, g.requestFingerprint, g.tenantId, g.mediaId, g.objectKey, g.accessType, g.contentType,
      g.sizeBytes, g.status, g.signedUrl, g.expiresAtMs, g.createdAtMs, g.updatedAtMs, g.renewedCount, g.revokedReason,
    );
  }
  private fenceLocked(mediaId: string): { mediaId: string; deletionId: string; fenceGeneration: number; fencedAtMs: number } | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT media_id, deletion_id, fence_generation, fenced_at_ms FROM owner_media_fences WHERE media_id = ?", mediaId,
    ).toArray() as { media_id: string; deletion_id: string; fence_generation: number; fenced_at_ms: number }[];
    const r = rows[0];
    return r ? { mediaId: r.media_id, deletionId: r.deletion_id, fenceGeneration: r.fence_generation, fencedAtMs: r.fenced_at_ms } : null;
  }
  private revokeMediaGrantsLocked(mediaId: string, reason: string, now: number): number {
    const before = this.countRows("SELECT COUNT(*) AS n FROM owner_media_grants WHERE media_id = ? AND status = 'ACTIVE'", mediaId);
    this.rawExec("UPDATE owner_media_grants SET status='REVOKED', revoked_reason=?, updated_at_ms=? WHERE media_id=? AND status='ACTIVE'", reason, now, mediaId);
    return before;
  }
  private recoverExpiredLeasesLocked(now: number, mediaId?: string): number {
    const rows = this.ctx.storage.sql.exec(
      mediaId
        ? "SELECT stream_id, expected_bytes FROM owner_media_active WHERE lease_deadline_ms <= ? AND media_id = ?"
        : "SELECT stream_id, expected_bytes FROM owner_media_active WHERE lease_deadline_ms <= ?",
      ...(mediaId ? [now, mediaId] as never[] : [now] as never[]),
    ).toArray() as { stream_id: string; expected_bytes: number }[];
    for (const row of rows) {
      this.rawExec("DELETE FROM owner_media_active WHERE stream_id = ?", row.stream_id);
      const day = this.dayRow();
      if (day) { day.reservedBytes -= row.expected_bytes; day.uncertainBytes += row.expected_bytes; day.revision += 1; this.persistDay(day); }
      this.markSettled(row.stream_id, now);
    }
    return rows.length;
  }

  // ---- SQLite helpers (all must run inside transactionSync, except the
  // constructor's ensureSchema which follows the TenantQuotaDO pattern). ----

  private rawExec(sql: string, ...binds: unknown[]): void {
    this.ctx.storage.sql.exec(sql, ...(binds as never[]));
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    try {
      this.ensureSchemaLocked();
      this.schemaReady = true;
    } catch (err) {
      this.schemaReady = false;
      throw err;
    }
  }

  private ensureSchemaLocked(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner_media_active (
        stream_id TEXT PRIMARY KEY,
        media_id TEXT NOT NULL,
        access_type TEXT NOT NULL DEFAULT 'DASHBOARD_PREVIEW',
        expected_bytes INTEGER NOT NULL,
        lease_deadline_ms INTEGER NOT NULL,
        max_deadline_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_media_active_media ON owner_media_active (media_id);
      CREATE TABLE IF NOT EXISTS owner_media_settled (
        stream_id TEXT PRIMARY KEY,
        settled_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS owner_media_usage_day (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        date TEXT NOT NULL,
        revision INTEGER NOT NULL,
        reserved_bytes INTEGER NOT NULL,
        delivered_bytes INTEGER NOT NULL,
        uncertain_bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_media_sync_state (
        date TEXT PRIMARY KEY,
        synced_revision INTEGER NOT NULL DEFAULT 0,
        pending_revision INTEGER
      );
      -- Task 3 removes V1 grant_routes callers; kept in Task 2 so the
      -- current index/grant-service RPCs stay green mid-slice.
      CREATE TABLE IF NOT EXISTS owner_media_grant_routes (
        grant_id TEXT PRIMARY KEY,
        delivery_version INTEGER NOT NULL,
        shard_id INTEGER NOT NULL,
        group_id INTEGER NOT NULL,
        issuance_kid INTEGER NOT NULL,
        access_type INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_media_grants (
        grant_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        request_fingerprint TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        media_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        access_type TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        status TEXT NOT NULL,
        signed_url TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        renewed_count INTEGER NOT NULL DEFAULT 0,
        revoked_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_owner_media_grants_media ON owner_media_grants (media_id, status);
      CREATE TABLE IF NOT EXISTS owner_media_fences (
        media_id TEXT PRIMARY KEY,
        deletion_id TEXT NOT NULL,
        fence_generation INTEGER NOT NULL,
        fenced_at_ms INTEGER NOT NULL
      );
    `);
    // B21 idempotent migration: pre-existing DO databases created
    // owner_media_active without access_type. DEFAULT backfills any
    // already-active rows as DASHBOARD_PREVIEW (the historic counting
    // assumption); new rows always store args.accessType explicitly.
    const cols = this.ctx.storage.sql.exec(
      "PRAGMA table_info(owner_media_active)",
    ).toArray() as { name: string }[];
    if (!cols.some((c) => c.name === "access_type")) {
      this.ctx.storage.sql.exec(
        "ALTER TABLE owner_media_active ADD COLUMN access_type TEXT NOT NULL DEFAULT 'DASHBOARD_PREVIEW'",
      );
    }
    const settledCols = this.ctx.storage.sql.exec(
      "PRAGMA table_info(owner_media_settled)",
    ).toArray() as { name: string }[];
    if (!settledCols.some((c) => c.name === "settled_at_ms")) {
      this.ctx.storage.sql.exec(
        "ALTER TABLE owner_media_settled ADD COLUMN settled_at_ms INTEGER",
      );
    }
  }

  private activeRow(streamId: string): ActiveRow | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT stream_id, media_id, expected_bytes, lease_deadline_ms, max_deadline_ms FROM owner_media_active WHERE stream_id = ?",
      streamId,
    ).toArray() as { stream_id: string; media_id: string; expected_bytes: number; lease_deadline_ms: number; max_deadline_ms: number }[];
    const r = rows[0];
    if (!r) return null;
    return {
      streamId: r.stream_id,
      mediaId: r.media_id,
      expectedBytes: r.expected_bytes,
      leaseDeadlineMs: r.lease_deadline_ms,
      maxDeadlineMs: r.max_deadline_ms,
    };
  }

  private countRows(sql: string, ...binds: unknown[]): number {
    const rows = this.ctx.storage.sql.exec(sql, ...(binds as never[])).toArray() as { n: number }[];
    return rows[0]?.n ?? 0;
  }

  private activeCount(): number {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_active");
  }

  private activeCountForMedia(mediaId: string): number {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_active WHERE media_id = ?", mediaId);
  }

  /** B21: dashboard-only numerators for the Dashboard concurrency
   *  ceilings. activeCount()/activeCountForMedia() above stay total-row
   *  counts for snapshot().activeRows and alarm() lease recovery. */
  private dashboardActiveCount(): number {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_active WHERE access_type = 'DASHBOARD_PREVIEW'");
  }

  private dashboardActiveCountForMedia(mediaId: string): number {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_active WHERE media_id = ? AND access_type = 'DASHBOARD_PREVIEW'", mediaId);
  }

  private isSettled(streamId: string): boolean {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_settled WHERE stream_id = ?", streamId) > 0;
  }

  private settledCount(): number {
    return this.countRows("SELECT COUNT(*) AS n FROM owner_media_settled");
  }

  private markSettled(streamId: string, settledAtMs: number = Date.now()): void {
    this.rawExec(
      "INSERT OR IGNORE INTO owner_media_settled (stream_id, settled_at_ms) VALUES (?, ?)",
      streamId, settledAtMs,
    );
  }

  private dayRow(): DayRow | null {
    const rows = this.ctx.storage.sql.exec(
      "SELECT date, revision, reserved_bytes, delivered_bytes, uncertain_bytes FROM owner_media_usage_day WHERE id = 1",
    ).toArray() as { date: string; revision: number; reserved_bytes: number; delivered_bytes: number; uncertain_bytes: number }[];
    const r = rows[0];
    if (!r) return null;
    return {
      date: r.date,
      revision: r.revision,
      reservedBytes: r.reserved_bytes,
      deliveredBytes: r.delivered_bytes,
      uncertainBytes: r.uncertain_bytes,
    };
  }

  private persistDay(day: DayRow): void {
    this.rawExec(
      "INSERT OR REPLACE INTO owner_media_usage_day (id, date, revision, reserved_bytes, delivered_bytes, uncertain_bytes) VALUES (1, ?, ?, ?, ?, ?)",
      day.date,
      day.revision,
      day.reservedBytes,
      day.deliveredBytes,
      day.uncertainBytes,
    );
  }

  private syncRow(date: string): { syncedRevision: number; pendingRevision: number | undefined } {
    const rows = this.ctx.storage.sql.exec(
      "SELECT synced_revision, pending_revision FROM owner_media_sync_state WHERE date = ?",
      date,
    ).toArray() as { synced_revision: number; pending_revision: number | null }[];
    const r = rows[0];
    if (!r) return { syncedRevision: 0, pendingRevision: undefined };
    return {
      syncedRevision: r.synced_revision,
      pendingRevision: r.pending_revision === null ? undefined : r.pending_revision,
    };
  }

  private syncedRevisionFor(date: string): number {
    return this.syncRow(date).syncedRevision;
  }

  private pendingRevisionFor(date: string): number | undefined {
    return this.syncRow(date).pendingRevision;
  }

  private setSyncedRevision(date: string, revision: number): void {
    this.rawExec(
      "INSERT INTO owner_media_sync_state (date, synced_revision, pending_revision) VALUES (?, ?, NULL) ON CONFLICT(date) DO UPDATE SET synced_revision = excluded.synced_revision",
      date,
      revision,
    );
  }

  private setPendingRevision(date: string, revision: number): void {
    this.rawExec(
      "INSERT INTO owner_media_sync_state (date, synced_revision, pending_revision) VALUES (?, 0, ?) ON CONFLICT(date) DO UPDATE SET pending_revision = excluded.pending_revision",
      date,
      revision,
    );
  }

  private clearPendingRevision(date: string): void {
    this.rawExec("UPDATE owner_media_sync_state SET pending_revision = NULL WHERE date = ?", date);
  }

  // Single-row day binding (Slice 63 characterization, preserved verbatim
  // by B6): only the most recent date is kept (owner_media_usage_day id=1).
  // A date change discards the previous row's counters/revision and starts
  // a fresh zero row at revision 0 — prior-day rows are not retained.
  // admit() calls this BEFORE the ceiling/quota checks, so a rejection on
  // a new date still persists the switch (no throw, hence no rollback of
  // the SQL write); the forceRollback throw now follows this write and
  // rolls it back in SQLite. settle() / recoverLease() then book against
  // whatever day row is current, not necessarily the admission-date row.
  // Whether switch-on-rejection / cross-day booking is intended is
  // unresolved (Slice 53 observation; P0-05 redesign).
  private usageFor(date: string): DayRow {
    const current = this.dayRow();
    if (current && current.date === date) return current;
    const fresh: DayRow = { date, revision: 0, reservedBytes: 0, deliveredBytes: 0, uncertainBytes: 0 };
    this.persistDay(fresh);
    return fresh;
  }
}
