// OwnerMediaDO — one per user (P0-05 storage contract, P0-09-R01 admission).
// admit() runs in one sync transaction: replay checks (settled marker,
// then already-active), grant-status + immutable-metadata validation,
// ceiling + quota checks, then reservation + active-row + usage-revision
// together. Quota arithmetic and settlement now live in this same file
// against the in-memory store below (persistent P0-05 tables have not
// landed — see the mirrors note at the field declarations).
import { DurableObject } from "cloudflare:workers";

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

export class OwnerMediaDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
  }
  async admit(args: AdmitArgs): Promise<AdmissionResult> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      // Replay precedence (P0-10-R07, P0-09-R01): the settled-marker check
      // precedes any new reservation — a replayed reserve for a settled
      // stream ID is a no-op rejection. A repeated internal RPC for an
      // already-active stream (same live execution, P0-11-R03) recovers
      // proof of the original admission without a second charge, a second
      // revision advance, or a second active row.
      if (this.settledMarkers.has(args.streamId)) {
        return { status: "REJECTED", reason: "ALREADY_SETTLED" } as AdmissionResult;
      }
      if (this.active.has(args.streamId)) {
        return {
          status: "ADMITTED",
          reservationId: args.streamId,
          usageRevision: this.lastDay?.revision ?? 0,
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
      if (args.forceRollback) {
        // Simulate a store failure BEFORE any write in this transaction:
        // this throw runs ahead of usageFor() and every mutation below,
        // so there is no reservation/day/active-row change to roll back.
        throw new Error("STORE_FAILURE");
      }
      const day = this.usageFor(args.utcDate);
      // P0-09-R03 concurrency ceilings. Only Dashboard requests are
      // checked against / rejected by BOTH ceilings below; Provider
      // requests are never rejected by them. Counting is NOT
      // dashboard-only, though: every admitted stream (either access
      // type) increments active / activeByMedia (below), so active
      // Provider streams count in both numerators for a later
      // Dashboard admit. OPEN QUESTION (Slices 52/54, undecided):
      // whether dashboard-only counting is intended — do not read the
      // exemption above as settling that. Provider and Dashboard
      // admits share the same daily quota row (check below).
      if (args.accessType === "DASHBOARD_PREVIEW") {
        if (this.active.size >= args.maxDashboardStreamsPerUser) {
          return { status: "REJECTED", reason: "CONCURRENCY_LIMIT" } as AdmissionResult;
        }
        let perMedia = 0;
        for (const id of this.activeByMedia.keys()) {
          if (id === args.mediaId) perMedia = this.activeByMedia.get(id) ?? 0;
        }
        if (perMedia >= args.maxDashboardStreamsPerMedia) {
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
      this.active.add(args.streamId);
      this.activeByMedia.set(args.mediaId, (this.activeByMedia.get(args.mediaId) ?? 0) + 1);
      this.mediaByStream.set(args.streamId, args.mediaId);
      this.reservationByStream.set(args.streamId, args.expectedBytes);
      // P0-10-R04: record per-stream deadlines at admission. Both are
      // anchored at admission time and are distinct clocks: the
      // maximum-duration deadline ends delivery (normal measured
      // settlement); the lease deadline arms lease recovery. Values come
      // from the P0-03 catalog via AdmitArgs overrides when supplied
      // (Gateway HTTP path); the provisional constants are the
      // direct-DO-test fallback only.
      const admittedAtMs = args.nowMs ?? Date.now();
      this.deadlineByStream.set(args.streamId, {
        leaseDeadlineMs: admittedAtMs + (args.leaseTtlMs ?? STREAM_LEASE_TTL_MS),
        maxDeadlineMs: admittedAtMs + (args.maxStreamDurationMs ?? MAX_STREAM_DURATION_MS),
      });
      return {
        status: "ADMITTED",
        reservationId: args.streamId,
        usageRevision: day.revision,
      } as AdmissionResult;
    });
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
    return this.ctx.storage.transactionSync(() => {
      // Controlled clock (P0-10-T04): accepted for timeline tests;
      // settlement itself does not depend on it (measured bytes only).
      void nowMs;
      if (this.settledMarkers.has(streamId)) return { status: "ALREADY_SETTLED" } as const;
      const reservation = this.reservationByStream.get(streamId) ?? 0;
      if (!this.active.has(streamId)) return { status: "ALREADY_SETTLED" } as const;
      this.active.delete(streamId);
      this.reservationByStream.delete(streamId);
      this.deadlineByStream.delete(streamId);
      this.releaseMediaSlot(streamId);
      if (!this.lastDay) {
        this.settledMarkers.add(streamId);
        return { status: "SETTLED", deliveredBytes: 0 } as const;
      }
      this.lastDay.reservedBytes -= reservation;
      this.lastDay.deliveredBytes += enqueuedBytes;
      this.lastDay.revision += 1;
      this.settledMarkers.add(streamId);
      return { status: "SETTLED", deliveredBytes: enqueuedBytes } as const;
    });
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
    return this.ctx.storage.transactionSync(() => {
      if (this.settledMarkers.has(streamId)) return { status: "ALREADY_SETTLED" } as const;
      if (!this.active.has(streamId)) return { status: "ALREADY_SETTLED" } as const;
      const dl = this.deadlineByStream.get(streamId);
      const now = nowMs ?? Date.now();
      if (dl && now < dl.leaseDeadlineMs) return { status: "TOO_EARLY" } as const;
      const reservation = this.reservationByStream.get(streamId) ?? 0;
      this.active.delete(streamId);
      this.reservationByStream.delete(streamId);
      this.deadlineByStream.delete(streamId);
      this.releaseMediaSlot(streamId);
      if (!this.lastDay) {
        this.settledMarkers.add(streamId);
        return { status: "UNCERTAIN", uncertainBytes: reservation } as const;
      }
      this.lastDay.reservedBytes -= reservation;
      this.lastDay.uncertainBytes += reservation;
      this.lastDay.revision += 1;
      this.settledMarkers.add(streamId);
      return { status: "UNCERTAIN", uncertainBytes: reservation } as const;
    });
  }

  async snapshot(): Promise<{
    activeRows: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
    settledMarkers: number;
  }> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const day = this.lastDay;
      return {
        activeRows: this.active.size,
        settledMarkers: this.settledMarkers.size,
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
   * boundary in pendingCapture before any network call (in-memory
   * pending P0-05). The boundary is per-date.
   *
   * Ordering invariant: the boundary is recorded before the network call;
   * acknowledgements may only advance watermarks for revisions that were
   * captured (and therefore bounded) here — never to a later mutation, and
   * the watermark never moves backward.
   */
  async capturePendingSubmissions(): Promise<{ date: string; revision: number }[]> {
    return this.ctx.storage.transactionSync(() => {
      if (!this.lastDay) return [] as { date: string; revision: number }[];
      const synced = this.syncedRevisionFor(this.lastDay.date);
      if (this.lastDay.revision <= synced) return [] as { date: string; revision: number }[];
      this.pendingCapture.set(this.lastDay.date, this.lastDay.revision);
      return [{ date: this.lastDay.date, revision: this.lastDay.revision }];
    });
  }

  /**
   * Interpret a U-05 acknowledgement: advance the watermark only for
   * (date, revision) pairs that were captured in capturePendingSubmissions,
   * never beyond the captured revision. An unseen revision advances nothing.
   */
  async ackSubmissions(acks: { date: string; revision: number }[]): Promise<{ acked: number; watermark: number }> {
    return this.ctx.storage.transactionSync(() => {
      let acked = 0;
      let watermark = 0;
      for (const a of acks) {
        const captured = this.pendingCapture.get(a.date);
        if (captured === undefined) continue;
        if (a.revision > captured) continue;
        const cur = this.syncedRevisionFor(a.date);
        if (a.revision > cur) {
          this.syncedRevisions.set(a.date, Math.max(cur, a.revision));
          acked += 1;
        }
        this.pendingCapture.delete(a.date);
        watermark = Math.max(watermark, this.syncedRevisionFor(a.date) || 0);
      }
      return { acked, watermark: this.lastDay ? this.syncedRevisionFor(this.lastDay.date) : watermark };
    });
  }

  async syncWatermark(): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      if (!this.lastDay) return 0;
      return this.syncedRevisionFor(this.lastDay.date);
    });
  }

  /**
   * P0-10-R04 read surface: return the recorded lease and maximum-
   * duration deadlines for one stream (distinct clocks, both anchored at
   * admission). Null when the stream was never admitted or has settled.
   */
  async streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null> {
    return this.ctx.storage.transactionSync(() => {
      const dl = this.deadlineByStream.get(streamId);
      if (!dl) return null;
      return { leaseDeadlineMs: dl.leaseDeadlineMs, maxDeadlineMs: dl.maxDeadlineMs };
    });
  }

  private syncedRevisionFor(date: string): number {
    return this.syncedRevisions.get(date) ?? 0;
  }

  // Free the per-media concurrency slot taken at admission for every
  // admitted stream (Dashboard and Provider alike — see the ceiling
  // counting note in admit()). Called exactly once per terminal
  // outcome (settle / lease recovery); the mediaByStream entry's
  // absence makes any repeat call a no-op.
  private releaseMediaSlot(streamId: string): void {
    const mediaId = this.mediaByStream.get(streamId);
    if (mediaId === undefined) return;
    this.mediaByStream.delete(streamId);
    const count = this.activeByMedia.get(mediaId) ?? 0;
    if (count <= 1) this.activeByMedia.delete(mediaId);
    else this.activeByMedia.set(mediaId, count - 1);
  }

  private ensureSchema(): void {
    // No-op placeholder: this file provisions no SQLite tables.
    // State is the in-memory mirrors below (pending P0-05), so
    // nothing here survives DO eviction.
  }

  // In-memory mirrors for slice 3a; persistent tables arrive with P0-05
  // schema work. Kept in the DO instance so multiple test cases share one
  // owner identity per test user.
  private active = new Set<string>();
  private activeByMedia = new Map<string, number>();
  private mediaByStream = new Map<string, string>();
  private reservationByStream = new Map<string, number>();
  private deadlineByStream = new Map<string, { leaseDeadlineMs: number; maxDeadlineMs: number }>();
  private settledMarkers = new Set<string>();
  private lastDay: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null = null;
  private pendingCapture = new Map<string, number>();
  private syncedRevisions = new Map<string, number>();

  // Single-row in-memory day binding (pending P0-05): only the most
  // recent date is kept in lastDay. A date change discards the
  // previous row's counters/revision and starts a fresh zero row at
  // revision 0 — prior-day rows are not retained in this mirror.
  // admit() calls this BEFORE the ceiling/quota checks, so a
  // rejection on a new date still persists the switch (no throw,
  // hence no rollback of this JS mutation); the forceRollback
  // throw is the exception — it precedes usageFor(). settle() /
  // recoverLease() then book against whatever lastDay is current,
  // not necessarily the admission-date row. Whether
  // switch-on-rejection / cross-day booking is intended is
  // unresolved (Slice 53 observation; P0-05 redesign).
  private usageFor(date: string): { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } {
    if (!this.lastDay || this.lastDay.date !== date) {
      this.lastDay = { date, revision: 0, reservedBytes: 0, deliveredBytes: 0, uncertainBytes: 0 };
    }
    return this.lastDay;
  }
}
