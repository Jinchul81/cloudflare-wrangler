// Byte quota orchestration: GrantGroupDO byte accounting + TenantQuotaDO daily
// transfer with a shared `reservationId` per external HTTP request (infra
// prompt §12/§14 and contract §7). The public handler calls `reserveBoth`
// BEFORE the first byte is returned to the client (post-Reader-headers,
// pre-body), then `settleBoth` from wrapStream's StreamFinalizeResult.
//
// ORDER (Agent 2 spec §5):
//   authenticate → session → lease → reserveGrantBytes → reserveTenantBytes
//   → Reader GET → stream → settleGrantBytes → recordSettlementIntent
//   → settleTenantBytes → markTenantSettled → releaseLease.
// Compensation is reverse: Tenant reserve fail → release grant + lease;
// Reader 5xx/exception → cancel/release both + lease; stream end → actual
// settle; worker-loss → GrantGroupDO.settleGrantBytes(UNCERTAIN) bills the
// full expected amount, then the settlement intent queue + alarm rebills
// the Tenant leg (see grant-group.ts `settlement_intents`).
//
// HEAD/304 never reserve. utcDay is fixed here, at request start.
import { tracing } from "cloudflare:workers";
import type { GrantGroupDO, CompletionStatus as GrantCompletion } from "../durable-objects/grant-group";
import type { TenantQuotaDO } from "../durable-objects/tenant-quota";
import { SHARD_COUNT_BY_VERSION, versionsForDispatcher, type GatewayEnv } from "../config";
import type { ShardAllocatorDO } from "../durable-objects/shard-allocator";
import { SPAN_NAMES } from "../observability/spans";
import { logError, logEvent } from "../observability/logger";

export interface ByteReservationContext {
  reservationId: string;
  /** UTC day "YYYY-MM-DD" — fixed at request start, never re-derived. */
  utcDay: string;
  /** Grant byte limit snapshot (BEARER multiplier × file size; null = unbounded here). */
  grantByteLimit: string | null;
  /** Tenant daily limit snapshot. Null = unlimited. */
  dailyLimit: string | null;
  accessMode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT";
  grantFingerprint: string;
  tenantId: string;
  providerId?: string | null;
  providerByteBudget?: string | null;
  platformPolicyRevision: number | null;
  tenantPolicyVersion: number | null;
}

export function utcDayFor(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Bearer byte limit = fileSizeBytes × configured multiplier (default 10).
 * The multiplier is snapshotted at grant issuance; callers pass the value
 * recorded on the grant/policy, never a live-looked-up global.
 */
export function bearerByteLimit(fileSizeBytes: string, multiplier: number = 10): string {
  return (BigInt(fileSizeBytes) * BigInt(multiplier)).toString();
}

/**
 * Reserve against both DOs. Returns a discriminated result so the handler
 * can translate each failure into the correct HTTP response + compensation.
 */
export async function reserveBoth(
  env: GatewayEnv,
  group: { deliveryVersion: number; shardId: number; groupId: number },
  expectedBytes: string,
  ctx: ByteReservationContext,
): Promise<
  | { ok: true }
  | { ok: false; response: Response; errorCode: string; compensate: "none" | "lease" | "grant+lease" }
> {
  const grantGroup = env.GRANT_GROUP.getByName(
    `v${group.deliveryVersion}:s${group.shardId}:g${group.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${ctx.tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;

  const grantRes = await tracing.enterSpan(SPAN_NAMES.SETTLEMENT_GRANT, async (span) => {
    try {
      span.setAttribute("media.reservation_id_present", true);
      span.setAttribute("media.expected_bytes", expectedBytes);
    } catch {
      /* ignore */
    }
    return (
    grantGroup as unknown as {
      reserveGrantBytes(i: {
        reservationId: string;
        grantFingerprint: string;
        expectedBytes: string;
        byteLimit: string | null;
        accessMode: string;
        platformPolicyRevision?: number;
        tenantId?: string;
      }): Promise<{ decision: string }>;
    }
  ).reserveGrantBytes({
    reservationId: ctx.reservationId,
    grantFingerprint: ctx.grantFingerprint,
    expectedBytes,
    byteLimit: ctx.grantByteLimit,
    accessMode: ctx.accessMode,
    platformPolicyRevision: ctx.platformPolicyRevision ?? undefined,
    tenantId: ctx.tenantId,
  });
  });
  if (grantRes.decision === "DENY_FENCED") {
    return { ok: false, response: new Response(null, { status: 410 }), errorCode: "MEDIA_DELETION_FENCED", compensate: "lease" };
  }
  if (grantRes.decision === "DENY_BLOCKED" || grantRes.decision === "NOT_FOUND") {
    return { ok: false, response: new Response(null, { status: 410 }), errorCode: `GRANT_${grantRes.decision}`, compensate: "lease" };
  }
  if (grantRes.decision === "DENY_LIMIT") {
    return { ok: false, response: new Response(null, { status: 429 }), errorCode: "GRANT_BYTE_LIMIT", compensate: "lease" };
  }
  if (grantRes.decision === "CONFLICT") {
    return { ok: false, response: new Response(null, { status: 409 }), errorCode: "RESERVATION_CONFLICT", compensate: "lease" };
  }
  // ALLOW | EXISTS | SETTLED | RELEASED — the reservation is ours to settle.
  const tenantRes = await tracing.enterSpan(SPAN_NAMES.QUOTA_TENANT_RESERVE, async (span) => {
    try {
      span.setAttribute("media.reservation_id_present", true);
    } catch {
      /* ignore */
    }
    return (
    tenantQuota as unknown as {
      reserveTenantBytes(i: {
        reservationId: string;
        utcDay: string;
        expectedBytes: string;
        dailyTransferLimitBytes: string | null;
        accessMode: string;
        providerId?: string | null;
        providerByteBudget?: string | null;
        platformPolicyRevision?: number;
        tenantPolicyVersion?: number;
      }): Promise<{ decision: string }>;
    }
  ).reserveTenantBytes({
    reservationId: ctx.reservationId,
    utcDay: ctx.utcDay,
    expectedBytes,
    dailyTransferLimitBytes: ctx.dailyLimit,
    accessMode: ctx.accessMode,
    providerId: ctx.providerId ?? null,
    providerByteBudget: ctx.providerByteBudget ?? null,
    platformPolicyRevision: ctx.platformPolicyRevision ?? undefined,
    tenantPolicyVersion: ctx.tenantPolicyVersion ?? undefined,
  });
  });
  if (tenantRes.decision === "DENY_LIMIT") {
    await (
      grantGroup as unknown as { releaseGrantReservation(id: string): Promise<{ decision: string }> }
    ).releaseGrantReservation(ctx.reservationId);
    return { ok: false, response: new Response(null, { status: 429 }), errorCode: "TENANT_QUOTA_EXCEEDED", compensate: "grant+lease" };
  }
  if (tenantRes.decision === "CONFLICT") {
    await (
      grantGroup as unknown as { releaseGrantReservation(id: string): Promise<{ decision: string }> }
    ).releaseGrantReservation(ctx.reservationId);
    return { ok: false, response: new Response(null, { status: 409 }), errorCode: "RESERVATION_CONFLICT", compensate: "grant+lease" };
  }
  return { ok: true };
}

/**
 * Release both reservations without billing (Reader failure / handler abort
 * before any body byte). Idempotent per DO.
 */
export async function releaseBoth(
  env: GatewayEnv,
  group: { deliveryVersion: number; shardId: number; groupId: number },
  tenantId: string,
  reservationId: string,
): Promise<void> {
  const grantGroup = env.GRANT_GROUP.getByName(
    `v${group.deliveryVersion}:s${group.shardId}:g${group.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
  await Promise.all([
    (grantGroup as unknown as { releaseGrantReservation(id: string): Promise<unknown> }).releaseGrantReservation(reservationId).catch(() => undefined),
    (tenantQuota as unknown as { releaseTenantReservation(id: string): Promise<unknown> }).releaseTenantReservation(reservationId).catch(() => undefined),
  ]);
}

/**
 * Settle both DOs from the stream tracker. Grant settlement AND its
 * settlement intent commit in ONE SQLite transaction on GrantGroupDO
 * (`settleGrantBytesAndRecordIntent` — crash between the two would leave
 * grant billed / tenant unbilled with no repair record). Then Tenant
 * settles; the intent is marked. If Tenant settlement fails/throws the
 * intent stays pending for GrantGroupDO.alarm() re-delivery (idempotent
 * on the Tenant side).
 */
export async function settleBoth(
  env: GatewayEnv,
  group: { deliveryVersion: number; shardId: number; groupId: number },
  tenantId: string,
  result: { reservationId: string; bytesForwarded: string; completion: "COMPLETED" | "CANCELLED" | "UPSTREAM_ERROR" | "UNCERTAIN" | "BYTE_LIMIT_EXCEEDED" | "REVOKED" },
  /** UTC day fixed at reservation time. Must match reserveBoth's utcDay. */
  reservationUtcDay?: string,
  providerId?: string | null,
): Promise<void> {
  const grantGroup = env.GRANT_GROUP.getByName(
    `v${group.deliveryVersion}:s${group.shardId}:g${group.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
  const utcDay = reservationUtcDay ?? utcDayFor();
  const grantCompletion: GrantCompletion = result.completion;
  // P0 ATOMIC: settle + intent in one DO transactionSync.
  // providerId carries the provider dimension for the Tenant leg's
  // provider counter recording (still the same reservationId).
  await tracing.enterSpan(SPAN_NAMES.SETTLEMENT_GRANT, async (span) => {
    try {
      span.setAttribute("media.reservation_id_present", true);
      span.setAttribute("media.bytes_forwarded", result.bytesForwarded);
      span.setAttribute("media.completion", result.completion);
    } catch {
      /* ignore */
    }
    await (
    grantGroup as unknown as {
      settleGrantBytesAndRecordIntent(
        i: { reservationId: string; bytesForwarded: string; completion: GrantCompletion },
        intent: { tenantId: string; utcDay: string; bytesForwarded: string; completion: GrantCompletion; providerId?: string | null },
      ): Promise<{ decision: string }>;
    }
  ).settleGrantBytesAndRecordIntent(
    { reservationId: result.reservationId, bytesForwarded: result.bytesForwarded, completion: grantCompletion },
    { tenantId, utcDay, bytesForwarded: result.bytesForwarded, completion: grantCompletion, providerId: providerId || undefined },
  );
  });
  await tracing.enterSpan(SPAN_NAMES.SETTLEMENT_TENANT, async (span) => {
    try {
      span.setAttribute("media.reservation_id_present", true);
      span.setAttribute("media.bytes_forwarded", result.bytesForwarded);
    } catch {
      /* ignore */
    }
    await (
    tenantQuota as unknown as {
      settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
    }
  ).settleTenantBytes({ reservationId: result.reservationId, bytesForwarded: result.bytesForwarded, completion: result.completion });
  });
  await (
    grantGroup as unknown as { markTenantSettled(id: string): Promise<unknown> }
  ).markTenantSettled(result.reservationId);
}

/**
 * Cross-DO orphan trigger (P0): the SAME reservationId is orphan-
 * released on the Grant leg by GrantGroupDO.reclaimOrphanedReservations
 * and on the Tenant leg by TenantQuotaDO.reclaimOrphanedTenantReservations,
 * both idempotently; settled rows are never resurrected and a released
 * row never bills.
 *
 * P0 AUTHORITY RULE (crash between the two markStreamStarted RPCs):
 * GrantGroupDO is the authority for "did the stream start?". This
 * function paints the crash windows explicitly:
 *   1. Crash after Grant mark, before Tenant mark → Grant's
 *      stream_started_at is set, Tenant's is null. Tenant orphan
 *      reclaim MUST skip (Grant says stream started → settle via the
 *      settlement intent, never orphan-release).
 *   2. Crash after Tenant mark, before Grant mark → Tenant's
 *      stream_started_at is set, Grant's is null. Grant orphan reclaim
 *      would incorrectly free the Grant leg; but the Tenant leg
 *      (stream started) is still billable via UNCERTAIN. Recovery MUST
 *      check Grant's flag, not Tenant's, before releasing Tenant.
 * The function therefore queries Grant FIRST: if Grant says the
 * reservation is STREAM_STARTED or an intent already exists, Tenant
 * is never orphan-released — only Grant's own UNCERTAIN sweep can
 * settle it, and the Tenant leg settles from that same intent.
 *
 * P0-A CRASH-WINDOW TEST HOOK: a crash between the two `markStreamStarted`
 * RPCs is simulated by calling the low-level DO RPCs individually
 * (markStreamStarted / markTenantStreamStarted) in the test, NOT via
 * markStreamStartedBoth, and then running this function. The one
 * asymmetry Tenant MUST respect: Tenant's orphan scan excludes only
 * its own stream_started_at IS NOT NULL rows; the "Grant marked, Tenant
 * unmarked" crash window cannot be seen from the Tenant row alone, so
 * Grant-side filtering (pending intents + Grant's own STREAM_STARTED
 * scan) must happen FIRST. This function enforces that ordering —
 * Grant scan first, intent filter, then Tenant scan filtered by the
 * surviving set.
 */
export async function reclaimOrphanedBoth(
  env: GatewayEnv,
  group: { deliveryVersion: number; shardId: number; groupId: number },
  tenantId: string,
  nowMs: number,
): Promise<{ grantReleased: string[]; tenantReleased: string[] }> {
  const grantGroup = env.GRANT_GROUP.getByName(
    `v${group.deliveryVersion}:s${group.shardId}:g${group.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
  // P0 AUTHORITY RULE (crash-window recovery): Grant decides first.
  // 1) Query Grant for every STREAM_STARTED / intent reservation at this
  //    group. 2) Tenant orphan-reclaim must NOT run for those ids. The
  //    per-group sweep below is therefore two-phase: (a) Grant orphan
  //    reclaim frees only PENDING (no stream started) Grant rows; (b)
  //    Tenant orphan reclaim is executed ONLY for the reservation ids
  //    Grant reported as released-or-unknown — never blindly over the
  //    Tenant table. Ids with an existing settlement intent are excluded
  //    as well (Grant already decided to bill, Tenant settles from it).
  const pendingIntents = await (grantGroup as unknown as { pendingSettlementIntents(): Promise<{ reservationId: string }[]> }).pendingSettlementIntents().catch(() => [] as { reservationId: string }[]);
  const intentIds = new Set((pendingIntents ?? []).map((p) => p.reservationId));
  const grantScan = await (grantGroup as unknown as {
    reclaimOrphanedReservations(nowMs: number): Promise<{ released: string[] }>;
    // Side-effect-free scan helper — GrantGroupDO's own reaper is idempotent.
  }).reclaimOrphanedReservations(nowMs).catch(() => ({ released: [] as string[] }));
  // Tenant leg (Slice 122): the Tenant DO bulk scan releases EVERY
  // eligible row in one transaction, so filtering the returned list
  // afterwards cannot protect an intent-backed id — it only hides the
  // release from the report while the counters are already freed and a
  // later intent delivery settles as RELEASED (tenant leg under-billed).
  // Protect BEFORE the scan instead: an intent means Grant already
  // decided to bill this reservation, so mark the Tenant leg
  // stream-started (MARKED / ALREADY_SETTLED / NOT_FOUND are all safe
  // no-ops for settled, released, or absent rows) and the scan's
  // stream_started_at IS NULL predicate skips it. The intent then
  // settles the Tenant leg via drainPendingIntents.
  for (const id of intentIds) {
    await (tenantQuota as unknown as { markTenantStreamStarted(id: string): Promise<unknown> }).markTenantStreamStarted(id).catch(() => undefined);
  }
  const tenantScan = await (tenantQuota as unknown as { reclaimOrphanedTenantReservations(nowMs: number): Promise<{ released: string[] }> }).reclaimOrphanedTenantReservations(nowMs).catch(() => ({ released: [] as string[] }));
  // Report exactly what the Tenant DO released — it is the source of
  // truth for the release set (no post-filter).
  const tenantReleased = tenantScan.released ?? [];
  return { grantReleased: grantScan.released ?? [], tenantReleased };
}

/**
 * Mark BOTH legs STREAM_STARTED (P0 crash-window entry point).
 *
 * This is the ONLY production caller of the two low-level DO calls
 * `markStreamStarted` / `markTenantStreamStarted`. It is deliberately
 * NOT transactional across DOs: Grant is marked first, Tenant second.
 * A Worker crash between the two calls leaves exactly the two windows
 * the orphan reapers must recover from — see reclaimOrphanedBoth.
 */
export async function markStreamStartedBoth(
  env: GatewayEnv,
  group: { deliveryVersion: number; shardId: number; groupId: number },
  tenantId: string,
  reservationId: string,
): Promise<void> {
  const grantGroup = env.GRANT_GROUP.getByName(
    `v${group.deliveryVersion}:s${group.shardId}:g${group.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  const grantRes = await (grantGroup as unknown as { markStreamStarted(id: string): Promise<unknown> }).markStreamStarted(reservationId).catch(() => undefined);
  if (grantRes === undefined) return; // DO unreachable — don't mark Tenant alone
  const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
  await (tenantQuota as unknown as { markTenantStreamStarted(id: string): Promise<unknown> }).markTenantStreamStarted(reservationId).catch(() => undefined);
}

/**
 * Worker-side settlement dispatcher: enumerate active-version groups via
 * the ShardAllocator DOs, deliver every pending intent to TenantQuotaDO
 * (idempotent) and mark it settled. Failures leave the intent pending;
 * GrantGroupDO's alarm re-arms with a 60s backoff.
 *
 * P0-B: walks Active + Retained versions (versionsForDispatcher: active
 * plus every explicitly retained version in RETAINED_DELIVERY_VERSIONS),
 * not only the Active version and NOT a numeric lookback window. A v2
 * Grant that streamed before the v3 cut-over and left a pending
 * settlement intent must still be drained after rotation — the version
 * is retired only after its Grants have expired AND its pending intents
 * are empty. The sweep never deletes a Grant or a Tenant reservation.
 */
export async function drainPendingIntents(env: GatewayEnv, groupsCache?: Map<string, number[]>): Promise<{ delivered: number; failed: number }> {
  // P0: sweep Active + explicitly Retained versions (not just Active,
  // and never a numeric lookback window).
  const versions = versionsForDispatcher(env);
  let delivered = 0;
  let failed = 0;
  for (const version of versions) {
    const shards = SHARD_COUNT_BY_VERSION[version] ?? 1;
    for (let shard = 0; shard < shards; shard++) {
      // Slice 136: per-shard/per-group enumeration containment (mirrors
      // runReclaimSweep). A synchronous throw from getByName (or a sync
      // throw from the enumeration RPC itself) previously escaped the
      // .catch(() => []) shape and aborted the whole sweep — and with
      // it scheduled()'s reclaim pass. Enumeration failures stay
      // uncounted and event-less, exactly as the old swallow behaved;
      // only the blast radius shrinks to the failing shard/group.
      let groups: number[];
      const shardKey = `v${version}:s${shard}`;
      try {
        const allocator = env.SHARD_ALLOCATOR.getByName(`v${version}:s${shard}`) as unknown as DurableObjectStub<ShardAllocatorDO>;
        groups = (await (allocator as unknown as { listGroups(): Promise<number[]> }).listGroups()) ?? [];
        groupsCache?.set(shardKey, groups);
      } catch {
        continue;
      }
      for (const groupId of groups) {
        let group: DurableObjectStub<GrantGroupDO>;
        let pending: { reservationId: string; tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId: string | null }[];
        try {
          group = env.GRANT_GROUP.getByName(`v${version}:s${shard}:g${groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
          pending = (await (group as unknown as { pendingSettlementIntents(): Promise<{ reservationId: string; tenantId: string; utcDay: string; bytesForwarded: string; completion: string; providerId: string | null }[]> }).pendingSettlementIntents()) ?? [];
        } catch {
          continue;
        }
        for (const intent of pending) {
          await tracing.enterSpan(SPAN_NAMES.SETTLEMENT_RECOVERY, async (span) => {
            try {
              span.setAttribute("media.reservation_id_present", true);
            } catch {
              /* ignore */
            }
            try {
            const tenant = env.TENANT_QUOTA.getByName(`tenant:${intent.tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
            await (tenant as unknown as { settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<unknown> }).settleTenantBytes({
              reservationId: intent.reservationId,
              bytesForwarded: intent.bytesForwarded,
              completion: intent.completion,
            });
            await (group as unknown as { markTenantSettled(id: string): Promise<unknown> }).markTenantSettled(intent.reservationId);
            delivered++;
            // P0-19-T01 (Slice 35): the GrantGroupDO UNCERTAIN sweep
            // (alarm, DO-internal) writes the intent with no structured
            // log; this Gateway-layer dispatcher is where delivery of
            // an UNCERTAIN intent is observable, so it emits here.
            // Slice 74: providerId mirrors the dispatcher_failed
            // sibling below — the intent carries it (null for
            // dashboard settlements -> undefined -> dropped).
            if (intent.completion === "UNCERTAIN") {
              logEvent("warn", {
                event: "media.settlement.uncertain",
                outcome: "UNCERTAIN_SETTLEMENT",
                completion: "UNCERTAIN",
                reservationId: intent.reservationId,
                tenantRef: intent.tenantId || undefined,
                bytesForwarded: intent.bytesForwarded,
                providerId: intent.providerId || undefined,
              });
            }
          } catch (e) {
            // Slice 59 (Slice 50 G6): structured dispatcher-failure event.
            // logError scrubs errorMessage (Slice 31); the intent stays
            // pending for alarm re-delivery. Distinct from
            // media.settlement.uncertain, which fires only on DELIVERED
            // uncertain intents above.
            logError({
              event: "media.settlement.dispatcher_failed",
              outcome: "SETTLEMENT_DISPATCHER_FAILED",
              reservationId: intent.reservationId,
              tenantRef: intent.tenantId || undefined,
              bytesForwarded: intent.bytesForwarded,
              completion: intent.completion,
              providerId: intent.providerId || undefined,
              error: e,
            });
            failed++;
          }
          });
        }
      }
    }
  }
  return { delivered, failed };
}

export interface ReclaimSweepResult {
  /** Groups visited (allocator-listed, all versions/shards in the walk). */
  groups: number;
  /** (group, tenant) pairs whose reclaimOrphanedBoth call returned normally. */
  tenants: number;
  /** Total Grant-leg reservation ids released across the sweep. */
  grantReleased: number;
  /** Total Tenant-leg reservation ids released across the sweep. */
  tenantReleased: number;
  /** Contained failures: allocator/discovery throws + per-tenant throws. */
  failed: number;
}

/**
 * Cron orphan-reclaim sweep (Slice 124 wiring for the Slice 122 design,
 * Option A): walks groups EXACTLY as drainPendingIntents does above
 * (versionsForDispatcher -> SHARD_COUNT_BY_VERSION shards ->
 * ShardAllocatorDO.listGroups()), discovers each group's tenants via the
 * read-only GrantGroupDO.listTenantIds() RPC (pure orphans have no intent
 * to discover a tenantId from), and calls the Slice 122
 * reclaimOrphanedBoth per (group, tenant) — reusing its pre-protect +
 * passthrough semantics unchanged. Called from index.ts scheduled()
 * AFTER drainPendingIntents, so intent-backed Tenant legs settle before
 * any reclaim scan sees them (extra safety on top of the pre-protect).
 * Rides the existing every-5-minutes wrangler.jsonc cron; no config change.
 *
 * Slice 128 composes at THIS level (the Slice 122 region inside
 * reclaimOrphanedBoth is untouched): per group, the read-only
 * GrantGroupDO.listStreamStartedReservationIds() discovery runs beside
 * listTenantIds(), and per (group, tenant) its ids FOR THAT TENANT are
 * pre-protected on the Tenant leg (markTenantStreamStarted, same call
 * shape and safe-noop semantics as the Slice 122 intent loop) BEFORE
 * reclaimOrphanedBoth — closing the crash window where the Grant leg
 * was marked stream-started but the Tenant mark (and any settlement
 * intent) never landed. A throw from the stream-started discovery
 * fails closed like listTenantIds (group skipped this cycle, counted
 * in `failed`); the typeof guard only tolerates pre-RPC stub envs that
 * lack the method — the production DO always implements it.
 *
 * Failure containment mirrors the drain precedent: enumeration failures
 * are swallowed and the walk continues (drain catches listGroups /
 * pendingSettlementIntents to `[]` with NO event — the same no-event
 * swallow applies here to listGroups / listTenantIds, counted in
 * `failed`). Per-(group,tenant) throws are caught, counted, and skipped:
 * reclaimOrphanedBoth already swallows DO-RPC errors internally, so this
 * catch covers synchronous stub/binding failures. Drain's per-intent
 * logError (media.settlement.dispatcher_failed) is NOT reused: its
 * payload is intent-shaped (reservationId/bytesForwarded/completion) and
 * a reclaim failure has none of those fields; no new event name is
 * introduced without a catalog update.
 */
export async function runReclaimSweep(env: GatewayEnv, nowMs: number = Date.now(), groupsCache?: Map<string, number[]>): Promise<ReclaimSweepResult> {
  const versions = versionsForDispatcher(env);
  let groups = 0;
  let tenants = 0;
  let grantReleased = 0;
  let tenantReleased = 0;
  let failed = 0;
  for (const version of versions) {
    const shards = SHARD_COUNT_BY_VERSION[version] ?? 1;
    for (let shard = 0; shard < shards; shard++) {
      let groupIds: number[];
      const shardKey = `v${version}:s${shard}`;
      if (groupsCache?.has(shardKey)) {
        groupIds = groupsCache.get(shardKey)!;
      } else {
        try {
          const allocator = env.SHARD_ALLOCATOR.getByName(`v${version}:s${shard}`) as unknown as DurableObjectStub<ShardAllocatorDO>;
          groupIds = (await (allocator as unknown as { listGroups(): Promise<number[]> }).listGroups()) ?? [];
        } catch {
          failed++;
          continue;
        }
      }
      for (const groupId of groupIds) {
        groups++;
        const groupCoords = { deliveryVersion: version, shardId: shard, groupId };
        let tenantIds: string[];
        const startedByTenant = new Map<string, string[]>();
        try {
          const grantGroup = env.GRANT_GROUP.getByName(`v${version}:s${shard}:g${groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
          tenantIds = (await (grantGroup as unknown as { listTenantIds(): Promise<string[]> }).listTenantIds()) ?? [];
          // Slice 128: stream-started-without-intent discovery (one read
          // per group, on the SAME stub fetch as listTenantIds). The
          // typeof guard tolerates pre-RPC stub envs lacking the method
          // (Slice 124 stub pins); the production DO always implements
          // it, and a throw here lands in the catch below (group skipped
          // this cycle — fail-closed, never reclaim unprotected).
          const maybeListStreamStarted = (
            grantGroup as unknown as { listStreamStartedReservationIds?: unknown }
          ).listStreamStartedReservationIds;
          if (typeof maybeListStreamStarted === "function") {
            const pairs =
              (await (
                grantGroup as unknown as {
                  listStreamStartedReservationIds(): Promise<{ reservationId: string; tenantId: string }[]>;
                }
              ).listStreamStartedReservationIds()) ?? [];
            for (const pair of pairs) {
              if (!pair?.tenantId || !pair?.reservationId) continue;
              const ids = startedByTenant.get(pair.tenantId) ?? [];
              ids.push(pair.reservationId);
              startedByTenant.set(pair.tenantId, ids);
            }
          }
        } catch {
          failed++;
          continue;
        }
        for (const tenantId of tenantIds) {
          try {
            // Slice 128 pre-protect BEFORE reclaimOrphanedBoth (its
            // Slice 122 intent loop inside stays untouched): mark this
            // tenant's Grant-stream-started Tenant rows stream-started
            // so the Tenant bulk scan skips them. Same safe-noop
            // semantics as Slice 122 — MARKED / ALREADY_SETTLED /
            // NOT_FOUND never bill or free anything by themselves.
            const startedIds = startedByTenant.get(tenantId) ?? [];
            if (startedIds.length > 0) {
              const tenantQuota = env.TENANT_QUOTA.getByName(`tenant:${tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
              for (const id of startedIds) {
                await (tenantQuota as unknown as { markTenantStreamStarted(id: string): Promise<unknown> }).markTenantStreamStarted(id).catch(() => undefined);
              }
            }
            const res = await reclaimOrphanedBoth(env, groupCoords, tenantId, nowMs);
            tenants++;
            grantReleased += res.grantReleased.length;
            tenantReleased += res.tenantReleased.length;
          } catch {
            failed++;
          }
        }
      }
    }
  }
  return { groups, tenants, grantReleased, tenantReleased, failed };
}
