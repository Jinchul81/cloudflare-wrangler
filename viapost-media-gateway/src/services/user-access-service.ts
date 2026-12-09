// User access orchestration: AccessMode separation + atomic authorize (Phase 4 prep).
// DASHBOARD_PREVIEW → atomic session token + (optional) stream lease in UserAccessDO.
// PROVIDER_FETCH / BEARER_DIRECT → never touch UserAccessDO (quota stays in TenantQuotaDO).
// `authorizeDashboardAccess` commits token + lease in one transactionSync; when the
// stream cap is full the token is consumed by design (full-stream requests still count
// toward session rate limit). No compensation transaction is needed or used.
//
// DO ID: `user:{tenantId}:{authenticatedUserId}:access` — DO IS PER USER (not
// per tenant). One UserAccessDO per (tenantId, authenticatedUserId) pair so
// Session Token Bucket + concurrent-stream cap are per-user; TenantQuotaDO
// (`tenant:{tenantId}:quota`) stays per-tenant for Daily Transfer. The public
// handler resolves the pair from a grant-bound authenticatedUserId; using the
// tenantId alone would share one bucket and one stream cap across every user
// of the tenant, which contradicts contract §8/§9 (`maxConcurrentStreamsPerUser`).
// Until the Backend ships that field, `resolveDashboardDoId` returns null and
// the handler must fail closed for dashboard previews.
import { DEFAULT_USER_ACCESS, userAccessConfigFromPolicy, type UserAccessConfig } from "../durable-objects/user-access";

export type AccessMode = "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT";

/**
 * Per-user DO identity: `user:{tenantId}:{authenticatedUserId}:access`.
 * Do NOT use `tenantId` alone — that shares one bucket/cap across all
 * users of the tenant (see header comment). Returns null when the
 * authenticated user cannot be established (fail closed).
 */
export function resolveDashboardDoId(
  tenantId: string | null | undefined,
  authenticatedUserId: string | null | undefined,
): string | null {
  if (!tenantId || !authenticatedUserId) return null;
  return `user:${tenantId}:${authenticatedUserId}:access`;
}

export interface SessionCheck {
  allowed: boolean;
  reason?: string;
  leaseId?: string;
  needsLease?: boolean;
}

export async function checkDashboardAccess(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  cfg: UserAccessConfig = DEFAULT_USER_ACCESS,
  opts: { startStream?: boolean; leaseId?: string; requestFingerprint?: string } = {},
): Promise<SessionCheck> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    authorizeDashboardAccess(
      leaseId: string | null,
      now: number,
      c: UserAccessConfig,
      fp?: string,
    ): Promise<{ decision: string; lease: unknown }>;
  };
  const now = Date.now();
  const leaseId = opts.startStream ? opts.leaseId ?? CryptoRandom() : null;
  const result = await stub.authorizeDashboardAccess(leaseId, now, cfg, opts.requestFingerprint);
  if (result.decision === "RATE_LIMITED") return { allowed: false, reason: "RATE_LIMITED" };
  if (result.decision === "FULL") return { allowed: false, reason: "STREAM_FULL", needsLease: true };
  if (result.decision === "CONFLICT") return { allowed: false, reason: "LEASE_FINGERPRINT_MISMATCH" };
  return { allowed: true, leaseId: leaseId ?? undefined, needsLease: opts.startStream ?? false };
}

/**
 * Release a lease (idempotent no-op if not held). After a 304 that was served
 * without a lease, this is a safe no-op. After a 200/206 body, the lease is
 * released here so capacity is not held beyond the response.
 */
export async function releaseDashboardLease(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  leaseId: string,
): Promise<boolean> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    releaseLease(id: string, now: number): Promise<boolean>;
  };
  return stub.releaseLease(leaseId, Date.now());
}

/**
 * Lease heartbeat while a response body is streaming. Extends expiry by TTL,
 * never beyond maxStreamDurationMs. Returns the new expiry or null if the
 * lease is gone/expired. Fire-and-forget from the stream pump.
 */
/**
 * Lease heartbeat while a response body is streaming. Extends expiry by
 * TTL, never beyond maxStreamDurationMs. Returns the heartbeat result
 * with DO-side timestamps so the caller can compute a lease-anchored
 * deadline (`leaseExpiresAt - now - safetyMargin`) instead of a static
 * TTL/2 guess.
 *
 * DO re-validates the lease's actual execution time before responding:
 * `UserAccessDO.heartbeat` checks expiry/released/maxDuration against
 * the persisted row, so a late-arriving RPC can never resurrect an
 * expired lease.
 */
export async function heartbeatDashboardLease(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  leaseId: string,
  cfg: UserAccessConfig = DEFAULT_USER_ACCESS,
): Promise<{ expiresAt: number; startedAt: number } | null> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    heartbeat(id: string, now: number, c: UserAccessConfig): Promise<{ expiresAt: number; startedAt: number } | null>;
  };
  const lease = await stub.heartbeat(leaseId, Date.now(), cfg);
  return lease ? { expiresAt: lease.expiresAt, startedAt: lease.startedAt } : null;
}

/**
 * Deadline anchored to the actual lease expiry, not a static TTL/2.
 * Returns null when the lease should no longer be trusted (remaining
 * budget is exhausted or below the safety margin) — callers must fail
 * closed (cancelUpstream) without issuing another RPC.
 */
export function heartbeatDeadlineMs(
  leaseExpiresAt: number,
  now: number,
  configuredRpcTimeoutMs: number,
  safetyMarginMs: number,
): number | null {
  const remainingLeaseMs = leaseExpiresAt - now;
  const deadline = Math.min(configuredRpcTimeoutMs, remainingLeaseMs - safetyMarginMs);
  return deadline <= 0 ? null : deadline;
}

/** @deprecated Use `releaseDashboardLease`. Kept for backward compatibility. */
export async function refundLease(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  leaseId: string,
): Promise<boolean> {
  return releaseDashboardLease(env, userId, leaseId);
}

export function isDashboardMode(mode: string): boolean {
  return mode === "DASHBOARD_PREVIEW";
}

/** user-access-service와 같은 모듈의 재수출 — index.ts 정책 스냅샷 매핑용 */
export { userAccessConfigFromPolicy };

/**
 * Dashboard session token step (no lease). Must be the first UserAccessDO call
 * in the conditional flow. Returns the consume decision ("ALLOW"/"RATE_LIMITED").
 */
export async function consumeDashboardSession(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  cfg: UserAccessConfig = DEFAULT_USER_ACCESS,
): Promise<string> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    consumeDashboardSessionToken(now: number, c: UserAccessConfig): Promise<string>;
  };
  return stub.consumeDashboardSessionToken(Date.now(), cfg);
}

/**
 * Dashboard stream lease step (no token consumption). Call only when the HEAD
 * preflight returned a non-304 (200/206) and a body will actually be served.
 * For HEAD itself, callers must pass useLease=false (never take a lease).
 */
export async function acquireDashboardLease(
  env: { USER_ACCESS: DurableObjectNamespace },
  userId: string,
  cfg: UserAccessConfig = DEFAULT_USER_ACCESS,
  opts: { leaseId?: string; requestFingerprint?: string } = {},
): Promise<{ status: string; leaseId: string }> {
  // `userId` is the COMPOSITE `{tenantId}:{authenticatedUserId}` —
  // `resolveDashboardDoId` is the only correct way to build it.
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    acquireDashboardStreamLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{ status: string }>;
  };
  const leaseId = opts.leaseId ?? CryptoRandom();
  const result = await stub.acquireDashboardStreamLease(leaseId, Date.now(), cfg, opts.requestFingerprint);
  return { status: result.status, leaseId };
}

export function CryptoRandom(): string {
  return `lease-${crypto.randomUUID()}`;
}
