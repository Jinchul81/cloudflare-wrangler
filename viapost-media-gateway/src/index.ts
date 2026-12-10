/**
 * Viapost Media Gateway — Phase 1+2.
 * Grant issuance (HMAC, fingerprint, version-independent idempotency) and
 * DO persistence/recovery. Contract: docs/contracts/media-delivery-v1.md.
 * Public delivery resolves the grant from GrantGroupDO and proxies to Reader.
 */
import { tracing } from "cloudflare:workers";
import { activeDeliveryVersion, allowedHostnames, allowLoopbackDev, authClockSkewSeconds, browserCacheTtlSeconds, isLoopbackHost, maxGrantTtlSeconds, publicHostname, revocationGraceMs, revocationPollBytes, revocationPollMs, type GatewayEnv } from "./config";
import { ConfigError, admissionInputsFromEnv, debugGrantRenewalLogFromEnv, type AdmissionInputs } from "./config/settings-catalog";
import { logEvent, logError } from "./observability/logger";
import { emitGrantRenewalDebugLog } from "./observability/grant-debug-log";
import { SPAN_NAMES, startStreamForwardSpan } from "./observability/spans";
import { deriveAudience, verifyBackendSignature } from "./crypto/backend-hmac";
import { verifyToken } from "./crypto/grant-token";
import { decodeGrantTokenV2, verifyTokenV2, V2_TOKEN_FORMAT_VERSION, V2_TOKEN_TEXT_LENGTH } from "./crypto/grant-token-v2";
import { backendKeyring, isBackendKeyRevoked, signingKeyring, lookupKeys } from "./crypto/keyring";
import { grantLookupFingerprint } from "./crypto/fingerprint";
import { issueGrant } from "./services/grant-service";
import { syncPolicy } from "./services/policy-service";
import { proxyToReader, readMode, browserCacheHeaders, FORWARDED_HEADERS } from "./services/reader-service";
import { applyCors, internalMethodNotAllowed, isRecord, json, jsonError, jsonInternalError, methodNotAllowed, noStoreHeaders, preflight } from "./http";
import { MAX_BODY_BYTES, validateDeletionBody, validateDrainStatusPath, validateFinalizeDeletionBody, validateGrantBody } from "./validate";
import { beginDeletionFlow, drainStatusFlow, finalizeDeletionFlow } from "./services/deletion-service";
import {
  consumeDashboardSession,
  acquireDashboardLease,
  releaseDashboardLease,
  heartbeatDashboardLease,
  isDashboardMode,
  resolveDashboardDoId,
  heartbeatDeadlineMs,
  userAccessConfigFromPolicy,
} from "./services/user-access-service";
import { DEFAULT_USER_ACCESS } from "./durable-objects/user-access";
import { ADMISSION_REJECTION_REASON_SET } from "./durable-objects/owner-media";
import { wrapStream, type RevocationInterruptReason } from "./services/stream-wrap";
import { validateReaderResponse } from "./services/admitted-contract";

function totalSizeFromReader(res: Response): number | null {
  // Reader does not expose a first-class total; fall back to Content-Range
  // parsing when present, otherwise Content-Length.
  const cr = res.headers.get("Content-Range");
  if (cr) {
    const m = /^bytes \d+-\d+\/(\d+)$/.exec(cr.trim());
    if (m) return Number(m[1]);
  }
  const cl = res.headers.get("Content-Length");
  return cl !== null ? Number(cl) : null;
}

function readContentLength(res: Response): number | null {
  const cl = res.headers.get("Content-Length");
  return cl !== null ? Number(cl) : null;
}
import { drainPendingIntents as drainFromService, runReclaimSweep, markStreamStartedBoth, reserveBoth, releaseBoth, settleBoth, utcDayFor, bearerByteLimit } from "./services/byte-quota-service";
import { canonicalJson } from "./crypto/fingerprint";
import type { GrantGroupDO } from "./durable-objects/grant-group";
import type { TenantQuotaDO } from "./durable-objects/tenant-quota";
import type { DeletionOp, GrantRecord, GrantStatus } from "./types";

/**
 * Provider-correlating id for structured error events (Slice 44):
 * the grant's top-level providerId, falling back to the policy-snapshot
 * copy — the same derivation the byte reservation uses below. Undefined
 * for non-provider grants (the logger sanitizer drops it).
 */
function providerIdFor(grant: GrantRecord): string | undefined {
  if (typeof grant.providerId === "string" && grant.providerId) return grant.providerId;
  try {
    const snap = grant.policySnapshotCanonical ? (JSON.parse(grant.policySnapshotCanonical) as Record<string, unknown>) : null;
    return typeof snap?.providerId === "string" && snap.providerId ? (snap.providerId as string) : undefined;
  } catch {
    return undefined;
  }
}

/** Bearer byte budget snapshotted from the grant's policy at issuance (C). */
function bearerLimitFor(grant: GrantRecord): string | null {
  if (grant.accessMode !== "BEARER_DIRECT") return null;
  const multiplier = (() => {
    try {
      const snap = grant.policySnapshotCanonical ? (JSON.parse(grant.policySnapshotCanonical) as Record<string, unknown>) : null;
      const v = typeof snap?.bearerByteMultiplier === "number" ? snap.bearerByteMultiplier : 10;
      return Number.isFinite(v) && v > 0 ? v : 10;
    } catch {
      return 10;
    }
  })();
  return bearerByteLimit(grant.fileSizeBytes, multiplier /* preserves integer × decimal semantics via BigInt */);
}

/**
 * Slice 259 (Slice 234 Task 6 / W3): MediaDeletionDO facade tombstone read
 * for one media (`media:{mediaId}:deletion`, Slice 240). Any fence state
 * (FENCED/DRAINED/FINALIZED) reads `fenced: true` and is terminal-retained.
 * A read THROW propagates to the caller sites in handlePublic, which map
 * it fail-closed to 503 MEDIA_DELETION_CHECK_FAILED (facade-down must
 * never admit into the unknown) — never swallowed here.
 */
async function mediaDeletionFenced(env: GatewayEnv, mediaId: string): Promise<boolean> {
  const stub = env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as {
    fenceStatus(): Promise<{ fenced: boolean }>;
  };
  return (await stub.fenceStatus()).fenced === true;
}

export { IdempotencyIndexDO } from "./durable-objects/idempotency-index";
export { ShardAllocatorDO } from "./durable-objects/shard-allocator";
export { GrantGroupDO } from "./durable-objects/grant-group";
export { TenantQuotaDO } from "./durable-objects/tenant-quota";
export { UserAccessDO } from "./durable-objects/user-access";
export { OwnerMediaDO } from "./durable-objects/owner-media";
export { RevocationStoreDO } from "./durable-objects/revocation-store";
export { MediaDeletionDO } from "./durable-objects/media-deletion";

const PUBLIC_ROUTE = /^\/([A-Za-z0-9_-]+)\/(.+)$/;

// T8: finalize identity rides signed URL segments. Captured RAW (still
// percent-encoded) — decode happens only after authentication inside
// handleDeletionPost, so encoded bytes are exactly the signed bytes.
const FINALIZE_ROUTE = /^\/_internal\/v1\/deletions\/([^/]+)\/([^/]+)\/finalize$/;

// U-03 T9: drain-status identity rides signed URL segments on an
// empty-body GET. Captured RAW (still percent-encoded) like FINALIZE_ROUTE;
// decode happens only after authentication.
const DRAIN_ROUTE = /^\/_internal\/v1\/deletions\/([^/]+)\/([^/]+)\/drain-status$/;

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    return tracing.enterSpan(SPAN_NAMES.GRANT_ISSUE, async (span) => {
      span.setAttribute("media.request_id", requestId);
      span.setAttribute("media.method", request.method);
      const url = new URL(request.url);
      span.setAttribute(
        "media.path",
        FINALIZE_ROUTE.test(url.pathname)
          ? "/_internal/v1/deletions/{mediaId}/{deletionId}/finalize"
          : DRAIN_ROUTE.test(url.pathname)
            ? "/_internal/v1/deletions/{mediaId}/{deletionId}/drain-status"
            : url.pathname,
      );
      try {
        const res = await handleFetch(request, env, ctx, requestId);
        span.setAttribute("media.status", res.status);
        return res;
      } catch (error) {
        span.recordException(error instanceof Error ? error.message : String(error));
        span.setStatus({ code: "error", message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    });
  },

  async scheduled(_controller: ScheduledController, env: GatewayEnv, ctx: ExecutionContext): Promise<void> {
    const cronStartedAt = Date.now();
    void ctx;
    await tracing.enterSpan(SPAN_NAMES.DISPATCHER_DRAIN, async (span) => {
      span.setAttribute("media.dispatcher.scheduled", true);
      // Slice 159: phase isolation. The drain and reclaim phases are
      // independent cron jobs sharing one tick; a drain-phase throw (e.g.
      // from versionsForDispatcher before Slice 136's per-shard containment
      // engages) previously skipped runReclaimSweep entirely and swallowed
      // the dispatcher.completed event for that tick. Each phase now runs
      // behind its own containment: a phase failure is logged
      // (media.dispatcher.phase_failed, scrubbed via logError) and the
      // other phase still runs. Handler-level behavior is otherwise
      // byte-identical (counts, event fields, ordering drain→reclaim).
      let drained = { delivered: 0, failed: 0 };
      const groupsCache = new Map<string, number[]>();
      try {
        drained = await drainPendingIntents(env, groupsCache);
      } catch (e) {
        logError({
          event: "media.dispatcher.phase_failed",
          outcome: "DRAIN_PHASE_FAILED",
          error: e,
        });
      }
      span.setAttribute("media.dispatcher.delivered", drained.delivered);
      span.setAttribute("media.dispatcher.failed", drained.failed);
      // Slice 124: orphan-reclaim sweep AFTER drain (Slice 122 Option A) —
      // intents settle first, then reclaimOrphanedBoth scans per
      // (group, tenant) on the existing */5 cron (no wrangler change).
      // Contained inside runReclaimSweep: failures count, never throw.
      try {
        await runReclaimSweep(env, undefined, groupsCache);
      } catch (e) {
        logError({
          event: "media.dispatcher.phase_failed",
          outcome: "RECLAIM_PHASE_FAILED",
          error: e,
        });
      }
      logEvent("info", {
        event: "media.dispatcher.completed",
        durationMs: Date.now() - cronStartedAt,
        outcome: "DISPATCHER_COMPLETED",
      });
    });
  },
};

async function handleFetch(request: Request, env: GatewayEnv, ctx: ExecutionContext, requestId: string): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/healthz") {
        if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
        return new Response(request.method === "HEAD" ? null : "OK", {
          status: 200,
          headers: noStoreHeaders({ "Content-Type": "text/plain" }),
        });
      }
      // Internal dispatcher trigger (DO alarm re-arm → worker drain).
      // Not public: requires the same Backend HMAC the other internal
      // routes use (X-Viapost-*, Idempotency-Key, ±5min window), so an
      // unauthenticated caller can never trigger cross-tenant / cross-group
      // settlement of intents it does not own. In tests the route is
      // exercised exclusively via `scheduled` or a signed fetch.
      if (url.pathname === "/_internal/v1/settle-drain") {
        if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
        const auth = await authenticate(request, env, requestId);
        if (!auth.ok) return auth.response;
        const drained = await drainPendingIntents(env);
        return json(200, { success: true, ...drained });
      }
      if (url.pathname === "/_internal/v1/grants/ensure") {
        if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
        return await handleGrantPost(request, env, requestId);
      }
      if (url.pathname === "/_internal/v1/deletions/begin") {
        if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
        return await handleDeletionPost(request, env, "begin", requestId);
      }
      const drainMatch = url.pathname.match(DRAIN_ROUTE);
      if (drainMatch) {
        if (request.method !== "GET") return internalMethodNotAllowed(["GET"], requestId);
        return await handleDeletionPost(request, env, "drain", requestId, undefined, { mediaSegment: drainMatch[1], deletionSegment: drainMatch[2] });
      }
      const finalizeMatch = url.pathname.match(FINALIZE_ROUTE);
      if (finalizeMatch) {
        if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
        return await handleDeletionPost(request, env, "finalize", requestId, { mediaSegment: finalizeMatch[1], deletionSegment: finalizeMatch[2] });
      }
      const policyMatch = url.pathname.match(/^\/_internal\/v1\/tenants\/([^/]+)\/media-policy$/);
      if (policyMatch) {
        if (request.method !== "PUT") return internalMethodNotAllowed(["PUT"], requestId);
        return await handlePolicyPut(request, env, decodeURIComponent(policyMatch[1]), requestId);
      }
      // Public delivery: /{token}/{filename}
      if (!url.pathname.startsWith("/_internal")) {
        if (request.method === "OPTIONS") return preflight(request, env);
        if (request.method === "GET" || request.method === "HEAD") return await handlePublic(request, env, ctx, requestId);
        return methodNotAllowed(["GET", "HEAD"]);
      }
      return jsonInternalError(404, "NOT_FOUND", requestId);
    } catch (error) {
      logError({ event: "media.gateway.unhandled_error", requestId, error, errorCode: "INTERNAL_ERROR" });
      return jsonInternalError(500, "INTERNAL_ERROR", requestId);
    }
  }

/// GrantPost pre-observability instrumented entry
async function handleGrantPost(request: Request, env: GatewayEnv, requestId: string): Promise<Response> {
  const startedAt = Date.now();
  const auth = await tracing.enterSpan(SPAN_NAMES.GRANT_AUTHENTICATE, async () => authenticate(request, env, requestId));
  if (!auth.ok) {
    logEvent("warn", { event: "media.grant.auth_failed", status: auth.response.status, outcome: "GRANT_AUTH_FAILED", durationMs: Date.now() - startedAt });
    return auth.response;
  }
  const body = await readJson(request, auth.rawBody, requestId);
  if (!body.ok) return body.response;
  const validated = validateGrantBody(body.value, auth.idempotencyKey);
  if (!validated.ok) return jsonInternalError(validated.code === "IDEMPOTENCY_KEY_MISMATCH" ? 409 : 400, validated.code, requestId);
  const grant = validated.grant;

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expSeconds = Math.floor(Date.parse(grant.expiresAt) / 1000);
  if (expSeconds <= nowSeconds) return jsonInternalError(400, "GRANT_ALREADY_EXPIRED", requestId);
  if (expSeconds > nowSeconds + maxGrantTtlSeconds(env)) return jsonInternalError(400, "GRANT_TTL_TOO_LONG", requestId);

  // Slice 34 (P0-19-R05): derive the DEBUG_GRANT_RENEWAL_LOG toggle from
  // the canonical full-catalog parse BEFORE any issuance side effect.
  // An invalid/missing toggle fails loud — 503 CONFIG_ERROR with the
  // typed code logged (never the raw value), zero debug events, and no
  // idempotency claim taken — mirroring the admission ConfigError
  // handling in handlePublic. It never silently enables or disables
  // verbose logging; production default off is via explicit ops
  // provisioning of the catalog-required value.
  let debugGrantRenewalLog: boolean;
  try {
    debugGrantRenewalLog = debugGrantRenewalLogFromEnv(
      env as unknown as Readonly<Record<string, string | undefined>>,
    );
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    logError({
      event: "media.config.error",
      status: 503,
      outcome: "CONFIG_ERROR",
      errorCode: error.code,
      accessMode: grant.accessMode,
      tenantRef: grant.tenantId || undefined,
      error,
    });
    return jsonInternalError(503, "CONFIG_ERROR", requestId);
  }

  const result = await tracing.enterSpan(SPAN_NAMES.GRANT_ISSUE, async (span) => {
    span.setAttribute("media.idempotency_key_present", true);
    span.setAttribute("media.access_mode", grant.accessMode);
    return issueGrant(env, grant);
  });
  if (result.status === "CONFLICT") {
    logEvent("warn", { event: "media.grant.conflict", status: 409, outcome: result.error ?? "IDEMPOTENCY_KEY_MISMATCH", durationMs: Date.now() - startedAt });
    return jsonInternalError(409, result.error ?? "IDEMPOTENCY_KEY_MISMATCH", requestId, undefined, result.errorReason);
  }
  logEvent("info", {
    event: "media.grant.issued",
    status: 200,
    outcome: "GRANT_ISSUED",
    deliveryVersion: result.deliveryVersion,
    accessMode: grant.accessMode,
    tenantRef: grant.tenantId || undefined,
    durationMs: Date.now() - startedAt,
  });
  // Slice 34 (P0-19-R05/T05): the ONE verbose Grant detail event —
  // emitted only when DEBUG_GRANT_RENEWAL_LOG derived true above;
  // allowlisted pseudonymous fields only (see grant-debug-log.ts).
  emitGrantRenewalDebugLog(debugGrantRenewalLog, {
    status: 200,
    outcome: "GRANT_DEBUG_RENEWAL",
    deliveryVersion: result.deliveryVersion,
    accessMode: grant.accessMode,
    tenantRef: grant.tenantId || undefined,
    durationMs: Date.now() - startedAt,
  });
  return json(200, {
    success: true,
    grantId: grant.uuid,
    generation: grant.generation,
    deliveryVersion: result.deliveryVersion,
    shardId: result.shardId,
    groupId: result.groupId,
    url: result.url,
    expiresAt: grant.expiresAt,
    readMode: readMode(env),
  });
}

/**
 * W1/W2/W2b deletion drain routes (Slice 234 Task 4 / Slice 251): the
 * Slice 229 wire contract, byte-compatible with the Backend client's
 * BeginDeletionAck / DrainStatusResult / FinalizeDeletionAck shapes.
 * Handler shape per op: authenticate -> readJson -> validateDeletionBody
 * -> idempotency-key equality (`${mediaId}:${deletionId}:<suffix>`) ->
 * deletion-service flow -> error-map status. Logs are media.deletion.*
 * with allowlisted fields only (event/status/outcome/errorCode/durationMs
 * per logger.ts) — no ids, bodies, or raw input.
 */
async function handleDeletionPost(
  request: Request,
  env: GatewayEnv,
  op: DeletionOp,
  requestId: string,
  finalizeSegments?: { mediaSegment: string; deletionSegment: string },
  drainSegments?: { mediaSegment: string; deletionSegment: string },
): Promise<Response> {
  const startedAt = Date.now();
  const respond = (status: number, outcome: string, response: Response): Response => {
    const level: "info" | "warn" | "error" = status < 400 ? "info" : status < 500 ? "warn" : "error";
    const fields = {
      status,
      outcome,
      ...(status >= 400 ? { errorCode: outcome } : {}),
      durationMs: Date.now() - startedAt,
    };
    // Slice 267: one statically resolvable literal per op — the Slice 82
    // catalog scanner resolves only a literal (or UPPER_CONST) `event:`
    // token, never a template/identifier/ternary. The three strings are
    // byte-identical to the former `media.deletion.${op}` interpolation
    // (DeletionOp = begin | drain | finalize), fields unchanged.
    if (op === "begin") {
      logEvent(level, { event: "media.deletion.begin", ...fields });
    } else if (op === "drain") {
      logEvent(level, { event: "media.deletion.drain", ...fields });
    } else {
      logEvent(level, { event: "media.deletion.finalize", ...fields });
    }
    return response;
  };
  // U-03 T9: the drain GET is the only GET admitted to authenticate();
  // it carries no body (a nonempty body is rejected after auth, below).
  const isDrainGet = op === "drain" && drainSegments !== undefined;
  const auth = await authenticate(request, env, requestId, isDrainGet);
  if (!auth.ok) return respond(auth.response.status, "DELETION_AUTH_FAILED", auth.response);
  if (isDrainGet && auth.rawBody !== "") {
    return respond(400, "INVALID_DELETION", jsonInternalError(400, "INVALID_DELETION", requestId));
  }
  // T8 finalize / T9 drain: authentication above ran over the serialized
  // (encoded) pathname; only now are the captured segments decoded and
  // validated against the existing deletion validators (see validate.ts).
  let validated: ReturnType<typeof validateDeletionBody>;
  if (isDrainGet) {
    validated = validateDrainStatusPath(drainSegments.mediaSegment, drainSegments.deletionSegment);
  } else {
    const body = await readJson(request, auth.rawBody, requestId);
    if (!body.ok) return respond(body.response.status, "INVALID_JSON", body.response);
    validated =
      op === "finalize" && finalizeSegments
        ? validateFinalizeDeletionBody(body.value, finalizeSegments.mediaSegment, finalizeSegments.deletionSegment)
        : validateDeletionBody(body.value, op);
  }
  if (!validated.ok) return respond(400, validated.code, jsonInternalError(400, validated.code, requestId));
  const { mediaId, deletionId } = validated.deletion;
  if (auth.idempotencyKey !== `${mediaId}:${deletionId}:${op}`) {
    return respond(409, "IDEMPOTENCY_KEY_MISMATCH", jsonInternalError(409, "IDEMPOTENCY_KEY_MISMATCH", requestId));
  }
  try {
    if (op === "begin") {
      const result = await beginDeletionFlow(env, {
        mediaId,
        deletionId,
        grantRoutings: validated.deletion.grantRoutings,
      });
      if (result.kind === "ACK") {
        return respond(
          200,
          "BEGIN_ACK",
          json(200, { success: true, fenceGeneration: result.fenceGeneration, tombstoneInstalledAt: result.tombstoneInstalledAt }),
        );
      }
      if (result.kind === "MISMATCH") {
        return respond(409, "DELETION_FENCE_MISMATCH", jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId));
      }
      return respond(503, "DELETION_FANOUT_FAILED", jsonInternalError(503, "DELETION_FANOUT_FAILED", requestId));
    }
    if (op === "drain") {
      const result = await drainStatusFlow(env, { mediaId, deletionId });
      if (result.kind === "COMPLETED") {
        return respond(
          200,
          "DRAIN_COMPLETED",
          json(200, {
            success: true,
            state: "COMPLETED",
            deletionId,
            evidence: {
              generation: result.evidence.generation,
              seq: result.evidence.seq,
              kind: result.evidence.kind,
              drainedAt: result.evidence.drainedAt,
            },
          }),
        );
      }
      if (result.kind === "PENDING") {
        return respond(200, "DRAIN_PENDING", json(200, { success: true, state: "PENDING", fenceGeneration: result.fenceGeneration }));
      }
      if (result.kind === "NOT_FOUND") {
        return respond(404, "NOT_FOUND", jsonInternalError(404, "NOT_FOUND", requestId));
      }
      return respond(409, "DELETION_FENCE_MISMATCH", jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId));
    }
    const deletedAt = validated.deletion.deleteAttestation?.deletedAt as string;
    const result = await finalizeDeletionFlow(env, { mediaId, deletionId, deletedAt });
    if (result.status === "FINALIZED" || result.status === "ALREADY_FINALIZED") {
      return respond(200, "FINALIZED", json(200, { success: true, state: "FINALIZED", deletionId }));
    }
    if (result.status === "MISMATCH") {
      return respond(409, "DELETION_FENCE_MISMATCH", jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId));
    }
    if (result.status === "NOT_DRAINED") {
      return respond(409, "DELETION_NOT_DRAINED", jsonInternalError(409, "DELETION_NOT_DRAINED", requestId));
    }
    if (result.status === "NOT_FOUND") {
      return respond(404, "NOT_FOUND", jsonInternalError(404, "NOT_FOUND", requestId));
    }
    return respond(400, "INVALID_DELETE_ATTESTATION", jsonInternalError(400, "INVALID_DELETE_ATTESTATION", requestId));
  } catch {
    return respond(503, "DELETION_FANOUT_FAILED", jsonInternalError(503, "DELETION_FANOUT_FAILED", requestId));
  }
}

async function handlePolicyPut(request: Request, env: GatewayEnv, tenantId: string, requestId: string): Promise<Response> {
  const auth = await authenticate(request, env, requestId);
  if (!auth.ok) return auth.response;
  const body = await readJson(request, auth.rawBody, requestId);
  if (!body.ok) return body.response;
  const value = body.value;
  if (!isRecord(value) || !isRecord(value.effectivePolicy)) return jsonInternalError(400, "INVALID_POLICY", requestId);
  if (!Number.isSafeInteger(value.platformPolicyRevision) || !Number.isSafeInteger(value.tenantPolicyVersion)) {
    return jsonInternalError(400, "INVALID_POLICY_REVISION", requestId);
  }
  const { decision } = await tracing.enterSpan(SPAN_NAMES.POLICY_SYNC, async (span) => {
    span.setAttribute("media.tenant_ref_present", true);
    span.setAttribute("media.platform_policy_revision", value.platformPolicyRevision as number);
    span.setAttribute("media.tenant_policy_version", value.tenantPolicyVersion as number);
    return syncPolicy(env, {
      tenantId,
      platformPolicyRevision: value.platformPolicyRevision as number,
      tenantPolicyVersion: value.tenantPolicyVersion as number,
      effectivePolicyHash: typeof value.effectivePolicyHash === "string" ? value.effectivePolicyHash : undefined,
      effectivePolicy: value.effectivePolicy as Record<string, unknown>,
      effectiveAt: typeof value.effectiveAt === "string" ? value.effectiveAt : undefined,
    });
  });
  logEvent("info", { event: "media.policy.synced", status: 200, outcome: decision, tenantRef: tenantId || undefined });
  return json(200, { success: true, decision });
}

async function handlePublic(request: Request, env: GatewayEnv, ctx: ExecutionContext | undefined, requestId?: string): Promise<Response> {
  const startedAt = Date.now();
  return tracing.enterSpan(SPAN_NAMES.GRANT_AUTHENTICATE, async (span) => {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    const loopbackAdmitted = allowLoopbackDev(env) && isLoopbackHost(host);
    if (!allowedHostnames(env).has(host) && !loopbackAdmitted) return jsonError(404, "NOT_FOUND");
    if (url.protocol !== "https:" && !(loopbackAdmitted && url.protocol === "http:")) return jsonError(400, "INVALID_PROTOCOL");
    if (url.searchParams.has("exp") && url.searchParams.has("sig")) {
      return jsonError(410, "LEGACY_URL_RETIRED");
    }
    const match = url.pathname.match(PUBLIC_ROUTE);
    if (!match) return jsonError(404, "INVALID_MEDIA_URL");
    const [, token, rawFile] = match;
    span.setAttribute("media.file_name_present", true);
    // B7: 68-byte binary U-02 (V2) tokens are detected by exact text length
    // + format version, authenticated FIRST (raw filename segment, hostname
    // audience), and only then routed via OwnerMediaDO's grant-route table.
    // signingKeyring(env) excludes revoked kids, so a revoked payload.keyId
    // fails verifyTokenV2 as UNKNOWN_SIGNING_KEY (-> 401) exactly like V1.
    // All other tokens take the untouched V1 path below.
    const decodedV2 = token.length === V2_TOKEN_TEXT_LENGTH ? decodeGrantTokenV2(token) : null;
    let fileName: string;
    let deliveryVersion: number;
    let shardId: number;
    let groupId: number;
    let uuid: string;
    let signingKeyId: number;
    if (decodedV2?.formatVersion === V2_TOKEN_FORMAT_VERSION) {
      const verifiedV2 = await verifyTokenV2(token, signingKeyring(env), host, rawFile);
      if (!verifiedV2.ok) return jsonError(401, "INVALID_GRANT");
      const payload = verifiedV2.payload;
      fileName = payload.filename;
      const route = await (env.OWNER_MEDIA.getByName(payload.userUuid) as unknown as {
        lookupGrantRoute(grantId: string): Promise<{ deliveryVersion: number; shardId: number; groupId: number; issuanceKid: number; accessType: number } | null>;
      }).lookupGrantRoute(payload.grantId);
      if (!route) return jsonError(404, "GRANT_NOT_FOUND");
      if (route.issuanceKid !== payload.keyId || route.accessType !== payload.accessType) {
        return jsonError(401, "INVALID_GRANT");
      }
      deliveryVersion = route.deliveryVersion;
      shardId = route.shardId;
      groupId = route.groupId;
      uuid = payload.grantId;
      signingKeyId = payload.keyId;
    } else {
      try {
        fileName = decodeURIComponent(rawFile);
      } catch {
        return jsonError(400, "INVALID_FILE_NAME");
      }
      const verified = await verifyToken(token, signingKeyring(env), publicHostname(env), fileName);
      // V2 §4.6: bad token / invalid signature → 401; unknown grant → 404.
      if (!verified.ok) {
        // B12: UNKNOWN_SIGNING_KEY (incl. emergency-revoked kid, excluded
        // at the keyring layer) is an authentication failure like a bad
        // signature -> 401. Other reasons keep legacy 404.
        return jsonError(verified.reason === "INVALID_SIGNATURE" || verified.reason === "UNKNOWN_SIGNING_KEY" ? 401 : 404, "INVALID_GRANT");
      }
      deliveryVersion = verified.routing.deliveryVersion;
      shardId = verified.routing.shardId;
      groupId = verified.routing.groupId;
      uuid = verified.routing.uuid;
      // Slice 239: the verified signing key id, bound to this stream's
      // revocation predicate (KID selectivity — see shouldInterrupt).
      signingKeyId = verified.keyId;
    }
    // F-04: emergency KID revocation (RevocationStoreDO) is checked at entry,
    // for both V1 and V2, before grant lookup / Reader dispatch. The
    // mid-stream shouldInterrupt() check alone let small objects (<1 MiB,
    // never hitting a poll point) and HEAD requests signed under an
    // already-revoked KID through with 200. Fail closed: revoked -> 401
    // INVALID_GRANT (same surface as a keyring-revoked KID); a store error
    // -> 503. Harnesses without the REVOCATION_STORE binding skip the check
    // (pre-existing behavior for unbound envs).
    if (env.REVOCATION_STORE) {
      let entryKidRevoked: boolean;
      try {
        entryKidRevoked = await (
          env.REVOCATION_STORE.getByName("global") as unknown as { isKeyRevoked(keyId: number): Promise<boolean> }
        ).isKeyRevoked(signingKeyId);
      } catch {
        return jsonError(503, "REVOCATION_CHECK_FAILED");
      }
      if (entryKidRevoked) return jsonError(401, "INVALID_GRANT");
    }
    span.setAttribute("media.delivery_version", deliveryVersion);
    const group = env.GRANT_GROUP.getByName(`v${deliveryVersion}:s${shardId}:g${groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
    const keys = lookupKeys(env);
    let grant: GrantRecord | null = null;
    let fingerprint = "";
    for (const { secret } of keys) {
      const fp = await grantLookupFingerprint(secret, uuid);
      const found = await (group as unknown as { resolveGrant(f: string): Promise<GrantRecord | null> }).resolveGrant(fp);
      if (found) {
        grant = found;
        fingerprint = fp;
        break;
      }
      fingerprint = fp;
    }
    void startedAt;
    void logEvent;
    if (!grant) return jsonError(404, "INVALID_GRANT");
    // B1: strict token↔grant kid binding. When the stored grant carries its
    // issuanceKid (all newly issued grants), the presented token must have
    // been signed under exactly that key — a valid signature under a
    // different retained ring key is not this grant's issuance binding and
    // fails closed as an invalid-grant token (401, mirroring the
    // INVALID_SIGNATURE denial above). Legacy records without issuanceKid
    // keep V1 behavior and are not rejected here.
    if (grant.issuanceKid !== undefined && grant.issuanceKid !== signingKeyId) return jsonError(401, "INVALID_GRANT");
    if (grant.deliveryFileName !== fileName) return jsonError(404, "INVALID_GRANT");
    if (grant.status === "EXPIRED") return jsonError(410, "GRANT_EXPIRED");
    // Slice 259 (Task 6 / W3) entry tombstone read: after grant resolution
    // and the expiry gate, immediately BEFORE the revoked/suspended gate.
    // Placement is load-bearing: Begin fan-out revokes the media's grants
    // group-side (Slice 244 installDeletionFence), so a read placed after
    // the revoked gate would surface the fan-out's own 403 GRANT_REVOKED
    // instead of the tombstone 410 MEDIA_DELETION_FENCED the W3 pin
    // requires for post-Begin GETs (registered groups). For legacy groups
    // the fan-out never reached, the grant is still ACTIVE here and this
    // facade read is the only fence that can 410 (plan cell 5). No
    // dashboard session/lease exists yet at this site, so a facade throw
    // needs no lease release. Unfenced media fall through byte-unchanged
    // (revoked_attempted event and gates below preserved verbatim).
    const deletionMediaId = grant.mediaFileId ?? grant.uuid ?? uuid;
    let entryDeletionFenced: boolean;
    try {
      entryDeletionFenced = await mediaDeletionFenced(env, deletionMediaId);
    } catch {
      return jsonError(503, "MEDIA_DELETION_CHECK_FAILED");
    }
    if (entryDeletionFenced) return jsonError(410, "MEDIA_DELETION_FENCED");
    // V2 §4.6: revoked/suspended grant → 403-class (was 410 in V1).
    // Slice 55 (Slice 44 GAP (b)): emit exactly one operator event at
    // this single rejection site (all accessModes reach it, before any
    // mode-specific logic); HTTP status/body are unchanged. Allowlisted
    // fields only — no token, signed URL, or secret.
    if (grant.status === "REVOKED" || grant.status === "SUSPENDED") {
      logEvent("warn", { event: "media.grant.revoked_attempted", requestId, deliveryId: requestId, status: 403, outcome: `GRANT_${grant.status}`, errorCode: `GRANT_${grant.status}`, accessMode: grant.accessMode, tenantRef: grant.tenantId || undefined, providerId: providerIdFor(grant) });
      return jsonError(403, `GRANT_${grant.status}`);
    }
    if (grant.status !== "ACTIVE") return jsonError(410, `GRANT_${grant.status}`);

    // V2 §4.6 range classes: multipart range → 416-class; single range
    // unsatisfiable against the grant's declared total → 416. Both are
    // answered before Reader and reserve nothing. If-Range is not
    // evaluated here (Reader owns it, P0-12/P0-13); malformed Range
    // values fall through to the Reader unchanged.
    const rangeHeader = request.headers.get("Range");
    if (request.method === "GET" && rangeHeader) {
      if (rangeHeader.includes(",")) return jsonError(416, "MULTIPART_RANGE_UNSUPPORTED");
      const total = Number(grant.fileSizeBytes);
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
      if (m && Number.isFinite(total) && total >= 0) {
        const start = Number(m[1]);
        const end = m[2] === "" ? total - 1 : Number(m[2]);
        if (start >= total || end < start) return jsonError(416, "RANGE_NOT_SATISFIABLE");
      }
    }

  // Dashboard-only access control (UserAccessDO). Provider/Bearer flows skip it.
  // DO ID is PER USER: `user:{tenantId}:{authenticatedUserId}:access`, resolved
  // from a grant-bound authenticated user. The grant/record has no such field
  // yet (Backend TODO — IssueGrantInput has no authenticatedUserId), so
  // resolveDashboardDoId returns null today and Dashboard Preview fails closed
  // until the Backend ships it. NEVER fall back to tenantId/mediaFileId/uuid
  // as "userId" — that shares one bucket/cap across every user of the tenant,
  // contradicting contract §8/§9 (maxConcurrentStreamsPerUser).
  const isDashboard = isDashboardMode(grant.accessMode);
  const dashboardDoId = resolveDashboardDoId(grant.tenantId ?? null, grant.authenticatedUserId ?? null);
  if (isDashboard && !dashboardDoId) {
    return jsonError(400, "DASHBOARD_USER_UNRESOLVED");
  }
  // userId param is the composite the service wraps as
  // `user:{userId}:access` → DO `user:{tenantId}:{authenticatedUserId}:access`.
  const userId = dashboardDoId ? `${grant.tenantId}:${grant.authenticatedUserId}` : "";
  let acquiredLeaseId: string | null = null;
  if (isDashboard) {
    // Policy-driven per-user caps (DASHBOARD_PREVIEW only): the grant's
    // effective-policy snapshot carries maxConcurrentStreamsPerUser /
    // sessionRefillPerSecond / sessionBurstCapacity. PROVIDER_FETCH never
    // reaches this block — its quotas are Tenant/Grant bytes only.
    const dashPolicy = grant.policySnapshotCanonical
      ? (JSON.parse(grant.policySnapshotCanonical) as Record<string, unknown>)
      : null;
    const userAccessCfg = userAccessConfigFromPolicy(dashPolicy);
    const session = await tracing.enterSpan(SPAN_NAMES.ACCESS_CONSUME_SESSION, async () => consumeDashboardSession(env, userId, userAccessCfg));
    if (session === "RATE_LIMITED") {
      logEvent("warn", { event: "media.delivery.session_rate_limited", requestId, deliveryId: requestId, status: 429, outcome: "SESSION_RATE_LIMITED", accessMode: grant.accessMode, deliveryVersion, tenantRef: grant.tenantId || undefined });
      return jsonError(429, "SESSION_RATE_LIMITED");
    }
    if (request.method === "GET" && request.headers.has("If-None-Match")) {
      // Slice 259 (Task 6 / W3): re-read the facade fence immediately
      // before the conditional preflight Reader call — a fence landing
      // after the entry read must still block the preflight (Reader
      // uncalled). The dashboard lease is acquired only after the
      // preflight today, so the release below is normally a no-op and
      // keeps the fail-closed contract if that ordering ever changes.
      let preflightDeletionFenced: boolean;
      try {
        preflightDeletionFenced = await mediaDeletionFenced(env, grant.mediaFileId);
      } catch {
        if (acquiredLeaseId) {
          try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
        }
        return jsonError(503, "MEDIA_DELETION_CHECK_FAILED");
      }
      if (preflightDeletionFenced) {
        if (acquiredLeaseId) {
          try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
        }
        return jsonError(410, "MEDIA_DELETION_FENCED");
      }
      // Conditional GET: HEAD preflight first — 304 needs no Lease / Byte.
      const preflight = await tracing.enterSpan(SPAN_NAMES.READER_PREFLIGHT, async () =>
        proxyToReader(env, request, grant.r2ObjectKey, {
          grantFingerprint: fingerprint,
          uuid,
          requestId,
          tenantRef: grant.tenantId || undefined,
          providerId: providerIdFor(grant),
        }));
      if (preflight.status === 304) {
        const etag = preflight.headers.get("etag");
        // V2 §6.9 Browser Cache: public, max-age=<BROWSER_CACHE_TTL_SECONDS>, immutable + ETag.
        // Reader's `public, max-age=<READER_CACHE_TTL_SECONDS>` is NOT forwarded.
        const headers = new Headers(browserCacheHeaders(etag, browserCacheTtlSeconds(env)));
        headers.set("X-Content-Type-Options", "nosniff");
        applyCors(request, headers, env);
        logEvent("info", { event: "media.delivery.not_modified", requestId, deliveryId: requestId, status: 304, outcome: "NOT_MODIFIED", accessMode: grant.accessMode, deliveryVersion, tenantRef: grant.tenantId || undefined });
        return new Response(null, { status: 304, headers });
      }
      if (preflight.status >= 500) return jsonError(503, "READER_UNAVAILABLE");
    }
    if (request.method === "GET") {
      const lease = await tracing.enterSpan(SPAN_NAMES.ACCESS_ACQUIRE_LEASE, async () =>
        acquireDashboardLease(env, userId, userAccessCfg, {
          requestFingerprint: fingerprint,
        }));
      if (lease.status === "FULL") {
        logEvent("warn", { event: "media.delivery.stream_capacity_exceeded", requestId, deliveryId: requestId, status: 429, outcome: "STREAM_CAPACITY_EXCEEDED", accessMode: grant.accessMode, tenantRef: grant.tenantId || undefined });
        return jsonError(429, "STREAM_CAPACITY_EXCEEDED");
      }
      if (lease.status === "CONFLICT") return jsonError(409, "LEASE_FINGERPRINT_MISMATCH");
      acquiredLeaseId = lease.leaseId;
    }
    // HEAD: session only (no lease), per contract.
  }

  // P0-11-R02: atomic OwnerMediaDO admission is the authorization point for
  // body-carrying requests. Only after a successful admission commit may
  // the Gateway call the Reader. Metadata-only paths (HEAD, 304, 416,
  // OPTIONS) never come here — they already returned or never reserve.
  //
  // Provisional wiring: OwnerMedia admission (P0-09) is invoked before the
  // Reader fetch with the grant's immutable totals. Owner identity is
  // grant-scoped until D-ACCOUNT/U-14 closes the user-scoped identity; the
  // DO name is namespaced per grant so admission state is never shared
  // across grants. A rejection is fail-closed with no reservation and no
  // Reader call.
  //
  // Lease/max timing (Slice 19) and Dashboard ceilings (Slice 22) are
  // catalog-wired: the full P0-03 catalog is parsed ONCE fail-loud
  // before admission and only those four values are consumed here.
  // The daily limit stays null (unlimited) until the U-07 representation
  // gate lands (do NOT wire USER_DAILY_TRANSFER_LIMIT_MB here). The
  // skeleton proves atomicity and the grant barrier; the V1 two-tier
  // quota DOs below still do the actual byte accounting.
  // F-02: OwnerMediaDO admission (below) creates an `owner_media_active` row
  // per GET; every post-admission exit must settle it exactly once, or the
  // row leaks until lease expiry (false 429 CONCURRENCY_LIMIT). The stub is
  // captured on ADMITTED; settleOwnerOnce is guarded so the finalize path
  // and the pre-stream early-return paths cannot double-settle, and a settle
  // failure never breaks the response.
  let admittedOwnerStub: { settle(streamId: string, enqueuedBytes: number): Promise<unknown> } | null = null;
  let ownerSettled = false;
  const settleOwnerOnce = async (enqueuedBytes: number): Promise<void> => {
    if (ownerSettled || !admittedOwnerStub || !requestId) return;
    ownerSettled = true;
    try {
      await admittedOwnerStub.settle(requestId, enqueuedBytes);
    } catch { /* ignore — settlement failure must not break the response */ }
  };
  if (request.method === "GET") {
    let admissionInputs: AdmissionInputs;
    try {
      admissionInputs = admissionInputsFromEnv(
        env as unknown as Readonly<Record<string, string | undefined>>,
      );
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      // Fail loud, never fall back to the DO provisional constants on this
      // path and never call admit()/Reader. The log carries the typed
      // code (errorCode) and the setting name (in the ConfigError
      // message, surfaced as errorMessage) — never any raw env value.
      logError({
        event: "media.config.error",
        requestId,
        deliveryId: requestId,
        status: 503,
        outcome: "CONFIG_ERROR",
        errorCode: error.code,
        accessMode: grant.accessMode,
        tenantRef: grant.tenantId || undefined,
        error,
      });
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      return jsonError(503, "CONFIG_ERROR");
    }
    // Slice 259 (Task 6 / W3): fresh facade read immediately before the
    // admit call — the deletionFenced arg is never staler than this read.
    // A throw fails closed (503 + lease release, no admit, no reservation,
    // Reader uncalled); a fenced result is passed to OwnerMediaDO, whose
    // already-active recovery still precedes its fence check.
    let deletionFenced: boolean;
    try {
      deletionFenced = await mediaDeletionFenced(env, grant.mediaFileId);
    } catch {
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      return jsonError(503, "MEDIA_DELETION_CHECK_FAILED");
    }
    const ownerName = `grant:${grant.uuid ?? uuid}:owner`;
    const ownerStub = env.OWNER_MEDIA.getByName(ownerName);
    const admitted = await (ownerStub as unknown as { admit(args: unknown): Promise<{ status: string; reason?: string }> }).admit({
      grantId: grant.uuid ?? uuid,
      streamId: requestId,
      expectedBytes: 0,
      fileSizeBytes: 0,
      grantStatus: grant.status,
      deletionFenced,
      includeQuotaInTx: true,
      utcDate: utcDayFor(),
      forceRollback: false,
      dailyLimitBytes: null,
      accessType: grant.accessMode === "DASHBOARD_PREVIEW" ? "DASHBOARD_PREVIEW" : "PROVIDER_FETCH",
      mediaId: grant.mediaFileId ?? grant.uuid ?? uuid,
      maxDashboardStreamsPerUser: admissionInputs.maxDashboardStreamsPerUser,
      maxDashboardStreamsPerMedia: admissionInputs.maxDashboardStreamsPerMedia,
      leaseTtlMs: admissionInputs.leaseTtlMs,
      maxStreamDurationMs: admissionInputs.maxStreamDurationMs,
    });
    if (admitted.status !== "ADMITTED") {
      // Slice 47: closed DO-reason -> errorCode mapping. Only the stable
      // machine codes OwnerMediaDO.admit() returns pass through as
      // themselves; any unknown/unexpected reason collapses to the
      // generic ADMISSION_REJECTED so raw arbitrary strings never reach
      // the log. HTTP body below still carries the raw reason, unchanged.
      // Slice 72: the known set is the single source exported from
      // owner-media.ts (ADMISSION_REJECTION_REASON_SET), not duplicated
      // literals here.
      const admissionErrorCode =
        admitted.reason !== undefined && ADMISSION_REJECTION_REASON_SET.has(admitted.reason)
          ? admitted.reason
          : "ADMISSION_REJECTED";
      // Slice 259 (Task 6 / W3): a fence rejection is terminal-gone (410),
      // not a retryable capacity rejection (429) like the other reasons.
      const admissionHttpStatus = admitted.reason === "MEDIA_DELETION_FENCED" ? 410 : 429;
      logEvent("warn", { event: "media.admission.rejected", requestId, deliveryId: requestId, status: admissionHttpStatus, outcome: "ADMISSION_REJECTED", errorCode: admissionErrorCode, accessMode: grant.accessMode, tenantRef: grant.tenantId || undefined, providerId: providerIdFor(grant) });
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      return jsonError(admissionHttpStatus, admitted.reason ?? "ADMISSION_REJECTED");
    }
    admittedOwnerStub = ownerStub as unknown as { settle(streamId: string, enqueuedBytes: number): Promise<unknown> };
  }

  // Slice 254 (Slice 234 Task 5): reservation-at-admission reorder. The
  // unified reservationId (= requestId = OwnerMedia streamId) is minted
  // once here (replacing the post-headers random UUID) and the durable
  // byte reservation is taken BEFORE proxyToReader with
  // expectedBytes = grant.fileSizeBytes, so every body-carrying admission
  // is enumerable by drain before its first Reader fetch. claimFetch is
  // the atomic pre-fetch fence gate: FENCED_ABORT (grant leg already
  // released in-tx) / ALREADY_TERMINAL / NOT_FOUND abort with NO Reader
  // call; CLAIMED proceeds. HEAD never reserves (metadata path).
  const reservationId = requestId ?? crypto.randomUUID();
  const utcDay = utcDayFor();
  const groupRef = { deliveryVersion, shardId, groupId };
  let reservationMade = false;
  let expectedBytesRef: string | null = null;
  if (request.method === "GET") {
    const expectedBytes = grant.fileSizeBytes;
    const policySnap = (() => {
      try {
        return grant.policySnapshotCanonical ? (JSON.parse(grant.policySnapshotCanonical) as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })() as Record<string, unknown>;
    const dailyLimit = typeof policySnap.dailyTransferLimitBytes === "string"
      ? (policySnap.dailyTransferLimitBytes as string)
      : null;
    const providerId = typeof grant.providerId === "string" && grant.providerId ? grant.providerId
      : (typeof policySnap.providerId === "string" && policySnap.providerId ? policySnap.providerId as string : null);
    const providerByteBudget = typeof grant.providerByteBudget === "string"
      ? grant.providerByteBudget
      : (typeof policySnap.providerByteBudget === "string" ? policySnap.providerByteBudget as string : null);
    const reserveResult = await tracing.enterSpan(SPAN_NAMES.QUOTA_GRANT_RESERVE, async (span) => {
      span.setAttribute("media.reservation_id_present", true);
      span.setAttribute("media.expected_bytes", expectedBytes);
      return reserveBoth(env, groupRef, expectedBytes, {
        reservationId,
        utcDay,
        grantByteLimit: bearerLimitFor(grant),
        dailyLimit,
        accessMode: grant.accessMode as "DASHBOARD_PREVIEW" | "PROVIDER_FETCH" | "BEARER_DIRECT",
        grantFingerprint: fingerprint,
        tenantId: grant.tenantId,
        providerId,
        providerByteBudget,
        platformPolicyRevision: null,
        tenantPolicyVersion: null,
      });
    });
    if (!reserveResult.ok) {
      logEvent("warn", {
        event: "media.quota.denied",
        requestId,
        deliveryId: requestId,
        status: reserveResult.response.status,
        outcome: "QUOTA_DENIED",
        errorCode: reserveResult.errorCode,
        accessMode: grant.accessMode,
        reservationId,
        bytesReserved: expectedBytes,
        tenantRef: grant.tenantId || undefined,
        providerId: providerId ?? undefined,
      });
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      await settleOwnerOnce(0);
      const res = await reserveResult.response.clone();
      const body = await res.text();
      const headersOut = new Headers(res.headers);
      headersOut.set("Content-Type", "application/json");
      headersOut.set("Cache-Control", "private, no-store, max-age=0");
      applyCors(request, headersOut, env);
      return new Response(body ? body : JSON.stringify({ error: reserveResult.errorCode }), { status: reserveResult.response.status, headers: headersOut });
    }
    reservationMade = true;
    const claim = await (group as unknown as { claimFetch(i: { reservationId: string }): Promise<{ decision: string }> }).claimFetch({ reservationId });
    if (claim.decision === "FENCED_ABORT") {
      await releaseBoth(env, groupRef, grant.tenantId, reservationId);
      reservationMade = false;
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      await settleOwnerOnce(0);
      return jsonError(410, "MEDIA_DELETION_FENCED");
    }
    if (claim.decision === "ALREADY_TERMINAL" || claim.decision === "NOT_FOUND") {
      await releaseBoth(env, groupRef, grant.tenantId, reservationId);
      reservationMade = false;
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      await settleOwnerOnce(0);
      return jsonError(409, "RESERVATION_CONFLICT");
    }
  }

  let readerResponse: Response;
  try {
    readerResponse = await tracing.enterSpan(SPAN_NAMES.READER_FETCH, async (span) => {
      span.setAttribute("media.reader.method", request.method);
      const res = await proxyToReader(env, request, grant.r2ObjectKey, {
        grantFingerprint: fingerprint,
        uuid,
        requestId,
        tenantRef: grant.tenantId || undefined,
        providerId: providerIdFor(grant),
      });
      span.setAttribute("media.reader.status", res.status);
      return res;
    });
  } catch (e) {
    if (reservationMade) {
      try { await releaseBoth(env, groupRef, grant.tenantId, reservationId); } catch { /* ignore */ }
      reservationMade = false;
    }
    if (acquiredLeaseId) {
      try {
        await releaseDashboardLease(env, userId, acquiredLeaseId);
      } catch {
        /* ignore */
      }
    }
    await settleOwnerOnce(0);
    throw e;
  }
  if (readerResponse.status >= 500) {
    logEvent("error", { event: "media.reader.unavailable", requestId, deliveryId: requestId, status: readerResponse.status, outcome: "READER_UNAVAILABLE", accessMode: grant.accessMode, tenantRef: grant.tenantId || undefined, providerId: providerIdFor(grant) });
    if (reservationMade) {
      try { await releaseBoth(env, groupRef, grant.tenantId, reservationId); } catch { /* ignore */ }
      reservationMade = false;
    }
    if (acquiredLeaseId) {
      try {
        await releaseDashboardLease(env, userId, acquiredLeaseId);
      } catch {
        /* ignore */
      }
    }
    await settleOwnerOnce(0);
    return jsonError(503, "READER_UNAVAILABLE");
  }

  // P0-13-R02 preheader validation: validate the Reader response against the
  // admitted contract before any byte moves / headers commit. A mismatch is a
  // pre-byte rejection: release the lease (if held) and release the
  // pre-Reader reservation (Slice 254) so no bytes are counted against
  // quota for this request. Range
  // satisfaction (416 vs 206) is owned by the Reader and the range-classes
  // block above; this validator covers every other expected-status /
  // interval / length disagreement.
  // Only body-carrying 200/206 are validated. Metadata responses (304/204/412)
  // and HEAD are not transfers and never validate.
  //
  // Strictness (P0-13-T02): the admitted range decides expected status.
  // A ranged admission (single satisfiable Range) must be answered with a
  // 206 describing exactly the admitted interval when the Reader is the
  // direct range path. On the CACHE_FIRST path (local workerd has no
  // Workers Cache slicing — production caches do), a ranged request may be
  // answered by a full 200 that the deployed edge would slice; a clean
  // 200 is passed through so local/standalone deployments keep working.
  // A full 200 answered to a ranged request WITH a Content-Range header
  // (partial-as-full) and a 206 answering the wrong interval/total are
  // unambiguous violations and are rejected.
  if (request.method === "GET" && (readerResponse.status === 200 || readerResponse.status === 206)) {
    const admittedContract: { expectedStatus: 200 | 206; totalSize: number; rangeStart: number | null; rangeEnd: number | null; reservedBytes: number } = (() => {
      const readerLen = readContentLength(readerResponse);
      // Slice 254: the pre-Reader reservation sized against
      // grant.fileSizeBytes; the contract's reservedBytes here remains
      // the Reader-declared length (validator authority only).
      const rangeH = request.headers.get("Range");
      // Ranged admission → expected status is 206 with the exact interval,
      // except on CACHE_FIRST local (see comment above) where a clean 200
      // is the Reader's range answer. A ranged admission answered by 206
      // with the wrong interval fails; a clean 200 passes (local
      // cache-miss), and a 200 WITH a partial Content-Range (partial-as-
      // full) is still a violation (the downstream validator rejects a
      // Content-Range carrying a 200).
      if (rangeH && !rangeH.includes(",") && readerResponse.status === 206) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeH.trim());
        if (m) {
          const total = totalSizeFromReader(readerResponse) ?? Number(grant.fileSizeBytes);
          return {
            expectedStatus: 206 as const,
            totalSize: total,
            rangeStart: Number(m[1]),
            rangeEnd: m[2] === "" ? total - 1 : Number(m[2]),
            reservedBytes: readerLen ?? Number(grant.fileSizeBytes),
          };
        }
      }
      const declaredTotal = totalSizeFromReader(readerResponse) ?? readerLen ?? Number(grant.fileSizeBytes);
      return {
        expectedStatus: 200 as const,
        totalSize: declaredTotal,
        rangeStart: null,
        rangeEnd: null,
        reservedBytes: readerLen ?? Number(grant.fileSizeBytes),
      };
    })();
    const validation = validateReaderResponse(admittedContract, {
      status: readerResponse.status,
      totalSize: totalSizeFromReader(readerResponse),
      contentRange: readerResponse.headers.get("Content-Range"),
      contentLength: readContentLength(readerResponse),
    });
    if (!validation.ok) {
      logEvent("warn", { event: "media.reader.contract_violation", requestId, deliveryId: requestId, status: 502, outcome: "CONTRACT_VIOLATION", accessMode: grant.accessMode, tenantRef: grant.tenantId || undefined, providerId: providerIdFor(grant) });
      if (reservationMade) {
        try { await releaseBoth(env, groupRef, grant.tenantId, reservationId); } catch { /* ignore */ }
        reservationMade = false;
      }
      if (acquiredLeaseId) {
        try { await releaseDashboardLease(env, userId, acquiredLeaseId); } catch { /* ignore */ }
      }
      await settleOwnerOnce(0);
      return jsonError(502, "READER_CONTRACT_VIOLATION");
    }
  }

  // BYTE RESERVATION (Slice 254 reorder): the reservation was already
  // taken pre-Reader (expectedBytes = grant.fileSizeBytes, unified id).
  // The Reader's Content-Length now feeds ONLY expectedBytesRef — the
  // wrapStream byteCap and the settlement-failure log — never the
  // reservation size. Metadata statuses (304/204/412) never settle:
  // release the pre-Reader reservation and keep expectedBytesRef null
  // so their logs carry no bytesReserved (unchanged). HEAD never
  // reserved (reservationMade false; dashboard 304 preflight returned
  // before admission entirely).
  if (request.method === "GET" && readerResponse.status !== 304 && readerResponse.status !== 204 && readerResponse.status !== 412) {
    expectedBytesRef = readerResponse.headers.get("Content-Length") ?? grant.fileSizeBytes;
  } else if (reservationMade) {
    // Metadata statuses (304/204/412): no bytes settle against quota, but the
    // OwnerMedia admission row must still be settled (F-02) — zero bytes.
    try { await releaseBoth(env, groupRef, grant.tenantId, reservationId); } catch { /* ignore */ }
    reservationMade = false;
    await settleOwnerOnce(0);
  }
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const v = readerResponse.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  // V2 §6.9 Browser Cache: public, max-age=<BROWSER_CACHE_TTL_SECONDS>, immutable + ETag.
  // Do NOT forward Reader's `public, max-age=<READER_CACHE_TTL_SECONDS>`.
  for (const [name, value] of new Headers(browserCacheHeaders(headers.get("etag"), browserCacheTtlSeconds(env))).entries()) {
    headers.set(name, value);
  }
  headers.set("X-Content-Type-Options", "nosniff");
  applyCors(request, headers, env);
  // The lease must live until the response BODY has been fully streamed.
  // Service-binding fetch() resolves at headers — releasing there would
  // free the concurrent-stream slot while bytes are still in flight.
  // Wrap the body so release happens at EOF/error/cancel (and heartbeat
  // periodically while the stream is alive). DO alarm/TTL is the final
  // safety net if the Worker dies mid-stream.
  const rawBody = request.method === "HEAD" ? null : readerResponse.body;
  if (rawBody) {
    const leaseId = acquiredLeaseId; // null for PROVIDER_FETCH / BEARER_DIRECT
    let finalized = false;
    let heartbeatInFlight = false;
    let heartbeatPromise: Promise<unknown> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let cancelUpstream: (reason: unknown) => void = () => undefined;
    const finalizeOnce = async (result: { reservationId: string; bytesForwarded: string; completion: string }) => {
      if (finalized) return;
      finalized = true;
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      if (heartbeatPromise) {
        try { await heartbeatPromise; } catch { /* ignore */ }
      }
      // BYTE SETTLEMENT: Grant settles first (durable), intent recorded,
      // Tenant settles, intent marked. Same reservationId across both DOs.
      // Uses the per-request reservationId created above (not a fresh UUID),
      // so retries/recovery reconcile to the same logical request.
      // Order: settle (Grant → intent → Tenant → mark) then release lease,
      // per agent-2 spec. Both are awaited so SELF-fetch draining observes
      // the lease freed; waitUntil keeps them alive in production as well.
      // Non-lease modes (PROVIDER_FETCH / BEARER_DIRECT) run settleBoth
      // identically WITHOUT a lease — compensation is the same DO
      // settlement, only the lease-release leg is skipped.
      const settlePromise = settleBoth(env, groupRef, grant.tenantId, {
        reservationId,
        bytesForwarded: result.bytesForwarded,
        completion: result.completion as "COMPLETED" | "CANCELLED" | "UPSTREAM_ERROR" | "UNCERTAIN" | "BYTE_LIMIT_EXCEEDED" | "REVOKED",
      }, utcDay, grant.providerId ?? null).catch((e) => {
        // Slice 70 (Slice 50 G6): structured byte-settlement failure.
        // logError scrubs errorMessage (Slice 31). Distinct from
        // media.settlement.dispatcher_failed (byte-quota-service drain
        // site): this is the inline settleBoth failure at stream
        // finalize; a Grant-leg-committed intent still drains via the
        // dispatcher. Response was already delivered — unchanged.
        logError({
          event: "media.settlement.byte_settlement_failed",
          outcome: "BYTE_SETTLEMENT_FAILED",
          errorCode: "BYTE_SETTLEMENT_FAILED",
          requestId,
          deliveryId: requestId,
          reservationId: result.reservationId,
          tenantRef: grant.tenantId || undefined,
          providerId: providerIdFor(grant),
          accessMode: grant.accessMode,
          deliveryVersion,
          status: readerResponse.status,
          bytesForwarded: result.bytesForwarded,
          bytesReserved: expectedBytesRef ?? undefined,
          completion: result.completion,
          error: e,
        });
      });
      const releasePromise = leaseId
        ? releaseDashboardLease(env, userId, leaseId).catch(() => undefined)
        : Promise.resolve();
      // F-02: settle the OwnerMediaDO admission with the measured forwarded
      // bytes so the active row does not leak until lease expiry.
      const forwarded = Number(result.bytesForwarded);
      const ownerSettlePromise = settleOwnerOnce(Number.isFinite(forwarded) && forwarded > 0 ? forwarded : 0);
      ctx?.waitUntil(settlePromise);
      ctx?.waitUntil(releasePromise);
      ctx?.waitUntil(ownerSettlePromise);
      await Promise.all([settlePromise, releasePromise, ownerSettlePromise]);
    };
    // Fail-closed: heartbeat RPC error, lease expired/released, or max
    // stream duration reached ⇒ the lease is no longer guaranteed, so
    // abort the upstream stream. The wrapper's cancel/error path then
    // runs finalizeOnce exactly once. The failed heartbeat NEVER awaits
    // finalize — abort responsibility is separated to avoid a circular
    // wait (heartbeat ←→ finalize).
    //
    // Deadline contract (TTL-anchored): a heartbeat that does not settle
    // before `leaseExpiresAt - safetyMargin` is treated as failure.
    // The static `TTL/2` guess is NOT used — it ignores the real expiry.
    //
    // RPC cancellation semantics: Promise.race only stops the CALLER from
    // waiting; it does not cancel the DO-side work (default-compat). With
    // compatibility flag `rpc_dispose_cancels_call`, disposing a DO stub
    // promise cancels the in-flight call. We deliberately do NOT rely on
    // that — fail-closed behavior (cancelUpstream) is our safety net, and
    // DO.heartbeat re-validates expiry at execution time so a late RPC
    // cannot resurrect an expired lease regardless of race outcome.
    const safetyMarginMs = 5_000;
    const configuredRpcTimeoutMs = Math.max(1, Math.floor(DEFAULT_USER_ACCESS.streamLeaseTtlMs / 2));
    const onHeartbeatFailure = (error: unknown) => {
      // Slice 70 (Slice 50 G6): structured heartbeat failure.
      // logError scrubs errorMessage (Slice 31); the fail-closed
      // cancelUpstream below is unchanged.
      logError({
        event: "media.stream.heartbeat_failed",
        outcome: "HEARTBEAT_FAILED",
        errorCode: "HEARTBEAT_FAILED",
        requestId,
        deliveryId: requestId,
        reservationId,
        tenantRef: grant.tenantId || undefined,
        providerId: providerIdFor(grant),
        accessMode: grant.accessMode,
        deliveryVersion,
        status: readerResponse.status,
        error,
      });
      cancelUpstream(error);
    };
    let lastLeaseExpiresAt: number | null = null;
    const heartbeat = () => {
      if (finalized || heartbeatInFlight || !leaseId) return;
      heartbeatInFlight = true;
      const rpcPromise = heartbeatDashboardLease(env, userId, leaseId);
      // If we already track an expiry, derive the bound immediately
      // (strictly before expiry minus margin). If the bound is already
      // exhausted, fail closed without another RPC.
      const bound = lastLeaseExpiresAt !== null
        ? heartbeatDeadlineMs(lastLeaseExpiresAt, Date.now(), configuredRpcTimeoutMs, safetyMarginMs)
        : configuredRpcTimeoutMs;
      if (bound === null) {
        heartbeatInFlight = false;
        onHeartbeatFailure(new Error("lease-remaining-budget-exhausted"));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("heartbeat-deadline-exceeded")), bound);
      });
      const p = Promise.race([rpcPromise, deadline])
        .then((result) => {
          if (timer !== undefined) clearTimeout(timer);
          // DO returns null after lease expiry/maxDuration/released — the
          // lease is no longer guaranteed. Fail closed.
          if (result === null) {
            onHeartbeatFailure(new Error("lease-expired-or-max-duration"));
            return;
          }
          lastLeaseExpiresAt = result.expiresAt;
        })
        .catch((error) => {
          if (timer !== undefined) clearTimeout(timer);
          onHeartbeatFailure(error);
        })
        .finally(() => { heartbeatInFlight = false; });
      heartbeatPromise = p;
    };
    heartbeatTimer = leaseId ? setInterval(heartbeat, Math.max(1, Math.floor(DEFAULT_USER_ACCESS.streamLeaseTtlMs / 2))) : undefined;
    try {
      // Mark stream started (crash-point distinction §5): reservations with
      // no stream-started at TTL are reclaimable orphans; started ones settle
      // as UNCERTAIN. Byte cap enforces the reservation ceiling in real time.
      try {
        // Single cross-DO entry point — Grant first, Tenant second.
        // A crash between the two marks is the crash-window recovery
        // path, enforced by byte-quota-service.reclaimOrphanedBoth.
        await markStreamStartedBoth(env, { deliveryVersion, shardId, groupId }, grant.tenantId, reservationId);
      } catch { /* non-fatal */ }
      const streamSpan = startStreamForwardSpan();
      try {
        streamSpan?.setAttribute("media.request_id", reservationId);
        streamSpan?.setAttribute("media.access_mode", grant.accessMode);
        streamSpan?.setAttribute("media.reader_status", readerResponse.status);
      } catch {
        /* ignore */
      }
      // Slice 239 (Slice 227 T3): mid-stream revocation predicate.
      // Grant status via the held group stub (cast idiom at the
      // resolveGrant call above) using the no-flip getGrantStatus
      // read — resolveGrant lazy-flips ACTIVE->EXPIRED on read and
      // must not be used in the hot poll. KID membership via the
      // singleton RevocationStoreDO, bound to THIS request's captured
      // signing keyId (selectivity: revoking a different retained key
      // never interrupts this stream). Semantics: REVOKED ->
      // GRANT_REVOKED unless fence-caused (Slice 277: the group
      // deletion fence for this grant's mediaFileId is consulted
      // lazily; fenced REVOKED is a successful check that continues
      // to the KID check, never a failed check), SUSPENDED ->
      // GRANT_SUSPENDED, ACTIVE/EXPIRED -> continue to the KID check;
      // a null grant, any other stored status, or a thrown RPC is a
      // failed check. Slice 243 (Slice
      // 227 T4, Decision #6 CONFIRMED): failed checks ride a
      // time-based bounded grace — continue (null) while
      // now - lastGoodAt <= graceMs, abort as
      // REVALIDATION_UNAVAILABLE once it trips. Definitive reads
      // (REVOKED/SUSPENDED/KID_REVOKED, and a clean ACTIVE/EXPIRED +
      // KID-clear check) are successful checks and reset both
      // lastGoodAt and consecutiveFailures; they are never graced or
      // delayed. graceMs comes from the revocationGraceMs env helper
      // (5000 ms default; env-mutable per request — config home is
      // finalized by T5, consumed here as-is). lastGoodAt starts at
      // predicate construction (admission just revalidated the grant),
      // so the bound measures time since the last proven-good check,
      // not since the first failure. The closure never throws into
      // the pump.
      const graceMs = revocationGraceMs(env);
      let lastGoodAt = Date.now();
      let consecutiveFailures = 0;
      const failedCheck = (): RevocationInterruptReason | null => {
        consecutiveFailures += 1;
        return Date.now() - lastGoodAt > graceMs ? "REVALIDATION_UNAVAILABLE" : null;
      };
      const successfulCheck = (): void => {
        lastGoodAt = Date.now();
        consecutiveFailures = 0;
      };
      const shouldInterrupt = async (): Promise<RevocationInterruptReason | null> => {
        try {
          const status = await (
            group as unknown as { getGrantStatus(f: string): Promise<GrantStatus | null> }
          ).getGrantStatus(fingerprint);
          if (status === "REVOKED") {
            // Slice 277 (Slice 274 leak): installDeletionFence writes
            // REVOKED for every grant of the fenced media, but Begin
            // must never interrupt an already-started stream (the
            // Slice 244 claimFetch precedent). A fence-caused REVOKED
            // therefore counts as a successful check and continues to
            // the KID check below (key compromise supersedes
            // deletion); an unfenced REVOKED is an explicit revoke
            // and interrupts as before. The fence read is lazy (only
            // on REVOKED) and uses the grant's own mediaFileId from
            // the stored grant record in scope — never caller
            // asserted. A fence-read throw lands in the catch ->
            // failedCheck grace path. Tradeoff (architect ruling):
            // while fenced, a later explicit revoke of this grant is
            // indistinguishable from the fence-caused REVOKED and does
            // not interrupt in-flight streams.
            const fence = await (
              group as unknown as { deletionFenceStatus(m: string): Promise<{ fenced: boolean }> }
            ).deletionFenceStatus(grant.mediaFileId);
            if (!fence.fenced) { successfulCheck(); return "GRANT_REVOKED"; }
            successfulCheck();
          } else if (status === "SUSPENDED") {
            successfulCheck(); return "GRANT_SUSPENDED";
          } else if (status !== "ACTIVE" && status !== "EXPIRED") {
            return failedCheck();
          }
          const kidRevoked = await (
            env.REVOCATION_STORE.getByName("global") as unknown as { isKeyRevoked(keyId: number): Promise<boolean> }
          ).isKeyRevoked(signingKeyId);
          if (kidRevoked) { successfulCheck(); return "KID_REVOKED"; }
          successfulCheck();
          return null;
        } catch {
          return failedCheck();
        }
      };
      // B27/B29: Cloudflare ignores a manual Content-Length on a Response
      // backed by a generic ReadableStream (falls back to chunked). A
      // FixedLengthStream body preserves Content-Length. Only 200/206
      // with a parseable non-negative safe-integer length take this path;
      // wrapStream zero-copies via C++
      // `upstream.pipeTo(fixed.writable, { signal })`, so
      // wrapped.stream IS fixed.readable with full-size accounting.
      let fixedLen: number | null = null;
      if ((readerResponse.status === 200 || readerResponse.status === 206) && typeof FixedLengthStream === "function") {
        const clRaw = readerResponse.headers.get("Content-Length")?.trim() ?? null;
        if (clRaw !== null && /^\d+$/.test(clRaw)) {
          const parsed = Number(clRaw);
          if (Number.isSafeInteger(parsed) && parsed >= 0) fixedLen = parsed;
        }
      }
      const wrapped = wrapStream(
        rawBody,
        (result) => {
          const p = finalizeOnce(result).catch(() => undefined);
          ctx?.waitUntil(p);
          return p;
        },
        undefined,
        {
          reservationId, byteCap: expectedBytesRef ?? grant.fileSizeBytes, streamSpan,
          shouldInterrupt,
          pollBytes: revocationPollBytes(env),
          pollMs: revocationPollMs(env),
          accessMode: grant.accessMode,
          tenantRef: grant.tenantId || undefined,
          providerId: providerIdFor(grant),
          fixedLength: fixedLen ?? undefined,
          waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
        },
      );
      cancelUpstream = wrapped.cancelUpstream;
      return new Response(wrapped.stream, { status: readerResponse.status, headers });
    } catch {
      void finalizeOnce({ reservationId: reservationMade ? reservationId : "unreserved", bytesForwarded: "0", completion: "UNCERTAIN" }).catch(() => undefined);
      return new Response(rawBody, { status: readerResponse.status, headers });
    }
  }
  // (closing: outside GRANT_AUTHENTICATE span close is handled by the outer callback return)
  // F-02: no-body path (HEAD — never admitted, no-op; GET with a missing
  // Reader body — admitted, settle zero bytes here since finalizeOnce
  // never runs without a wrapped stream).
  await settleOwnerOnce(0);
  logEvent("info", {
    event: "media.delivery.completed",
    requestId,
    deliveryId: requestId,
    status: readerResponse.status,
    outcome: "DELIVERY_COMPLETED",
    accessMode: grant.accessMode,
    deliveryVersion,
    tenantRef: grant.tenantId || undefined,
    reservationId,
    bytesReserved: expectedBytesRef ?? undefined,
    durationMs: Date.now() - startedAt,
  });
  return new Response(rawBody, {
    status: readerResponse.status,
    headers,
  });
  });
}

/**
 * Worker-side settlement dispatcher (P0 cross-DO recovery): GrantGroupDO
 * has `env: never` — it CANNOT call TenantQuotaDO from `alarm()`. The
 * durable `settlement_intents` queue in GrantGroupDO is delivered here,
 * where the TENANT_QUOTA binding exists. At-least-once + idempotent
 * Tenant settlement makes duplicate delivery safe. Called from
 * `scheduled()` on a cron, and from a DO-alarm-driven `waitUntil`
 * fallback. Returns per-intent outcome; intents that fail stay pending
 * with a 60s backoff alarm re-arm in GrantGroupDO.
 */
async function drainPendingIntents(env: GatewayEnv, groupsCache?: Map<string, number[]>): Promise<{ delivered: number; failed: number }> {
  return drainFromService(env, groupsCache);
}

async function authenticate(
  request: Request,
  env: GatewayEnv,
  requestId: string,
  routeScopedGet = false,
): Promise<
  | { ok: true; idempotencyKey: string; rawBody: string }
  | { ok: false; response: Response }
> {
  // U-03 T9: GET authentication is admitted ONLY for the exact
  // drain-status route (routeScopedGet, set by its dispatcher branch);
  // every other route keeps the POST/PUT-only gate and the
  // application/json Content-Type requirement. The GET omits
  // Content-Type and signs sha256("") over the empty body.
  const isRouteScopedGet = routeScopedGet && request.method === "GET";
  if (!isRouteScopedGet && !["POST", "PUT"].includes(request.method)) return { ok: false, response: internalMethodNotAllowed(["POST", "PUT"], requestId) };
  if (!isRouteScopedGet) {
    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return { ok: false, response: jsonInternalError(415, "UNSUPPORTED_CONTENT_TYPE", requestId) };
  }
  // Consume the ORIGINAL bytes: the signature hashes exactly these bytes.
  // Decoding to text happens only after authentication (below), never via a
  // text roundtrip before verification.
  const rawBodyBytes = new Uint8Array(await request.arrayBuffer());
  if (rawBodyBytes.byteLength > MAX_BODY_BYTES) return { ok: false, response: jsonInternalError(413, "REQUEST_BODY_TOO_LARGE", requestId) };

  const keyId = request.headers.get("X-Viapost-Key-Id");
  const timestamp = request.headers.get("X-Viapost-Timestamp");
  const signature = request.headers.get("X-Viapost-Signature");
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!keyId || !timestamp || !signature || !idempotencyKey) return { ok: false, response: jsonInternalError(401, "MISSING_AUTHENTICATION_HEADERS", requestId) };

  const secret = backendKeyring(env).get(keyId);
  if (!secret) {
    // Slice 43 (P0-19-R01 GAP from Slice 35): a revoked backend key id is
    // excluded by backendKeyring(), so here it is indistinguishable from a
    // merely-unknown id — and the RESPONSE stays byte-identical
    // (401 INVALID_KEY_ID either way; no revocation oracle for callers).
    // The distinction is operator-only: iff the presented id is on the
    // emergency-revocation list, emit one allowlisted warn event. No keyId
    // value, signature, or secret is logged (keyId is not in the logger
    // allowlist). Unknown-but-not-revoked ids emit nothing new; valid keys
    // never reach this branch. Backend direction only — see
    // isBackendKeyRevoked in crypto/keyring.ts for scope rationale.
    if (isBackendKeyRevoked(env, keyId)) {
      logEvent("warn", {
        event: "media.security.revoked_key_attempted",
        outcome: "REVOKED_KEY_ATTEMPTED",
        errorCode: "REVOKED_KEY_ID",
        status: 401,
      });
    }
    return { ok: false, response: jsonInternalError(401, "INVALID_KEY_ID", requestId) };
  }
  if (!/^\d+$/.test(timestamp)) return { ok: false, response: jsonInternalError(401, "INVALID_TIMESTAMP", requestId) };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > authClockSkewSeconds(env)) {
    return { ok: false, response: jsonInternalError(401, "REQUEST_TIMESTAMP_EXPIRED", requestId) };
  }
  // Audience derived locally from the deployment environment (never a
  // header); missing/unknown environment fails closed as INVALID_SIGNATURE.
  let audience: string;
  try {
    audience = deriveAudience(env.VIAPOST_MEDIA_ENVIRONMENT, "be-to-gw");
  } catch {
    return { ok: false, response: jsonInternalError(401, "INVALID_SIGNATURE", requestId) };
  }
  const ok = await verifyBackendSignature({
    secret,
    audience,
    keyId,
    timestamp,
    method: request.method,
    normalizedPath: new URL(request.url).pathname,
    idempotencyKey,
    rawBodyBytes,
    signature,
  });
  if (!ok) return { ok: false, response: jsonInternalError(401, "INVALID_SIGNATURE", requestId) };
  // Decode for JSON only after authentication succeeds.
  const rawBody = new TextDecoder("utf-8").decode(rawBodyBytes);
  return { ok: true, idempotencyKey, rawBody };
}

async function readJson(request: Request, rawBody: string, requestId: string): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: JSON.parse(rawBody) };
  } catch {
    return { ok: false, response: jsonInternalError(400, "INVALID_JSON", requestId) };
  }
}
