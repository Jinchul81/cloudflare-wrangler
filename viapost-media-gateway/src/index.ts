// Viapost Media Gateway — Pure V2 (Stage 2 Task 3).
// Hot path: V2 binary token verify ONLY (in-memory keyring revocation,
// ZERO REVOCATION_STORE / MEDIA_DELETION calls), then OwnerMediaDO
// (user:<userUuid>:owner): HEAD = getGrant (1 RPC), GET = admitGrant +
// settle (2 RPCs, zero mid-stream DO RPCs via stream-wrap deadline).
import {
  allowedHostnames,
  allowLoopbackDev,
  authClockSkewSeconds,
  browserCacheTtlSeconds,
  isLoopbackHost,
  maxGrantTtlSeconds,
  type GatewayEnv,
} from "./config";
import { ConfigError, parseSettingsCatalog } from "./config/settings-catalog";
import { deriveAudience, verifyBackendSignature } from "./crypto/backend-hmac";
import { decodeGrantTokenV2, verifyTokenV2, V2_TOKEN_FORMAT_VERSION, V2_TOKEN_TEXT_LENGTH, V2_ACCESS_DASHBOARD_PREVIEW } from "./crypto/grant-token-v2";
import { backendKeyring, signingKeyring } from "./crypto/keyring";
import { ensureGrant } from "./services/grant-service";
import { beginDeletion, drainStatus, finalizeDeletionFlow } from "./services/deletion-service";
import { proxyToReader, readMode, browserCacheHeaders, FORWARDED_HEADERS } from "./services/reader-service";
import { applyCors, internalMethodNotAllowed, json, jsonError, jsonInternalError, methodNotAllowed, noStoreHeaders, preflight } from "./http";
import { MAX_BODY_BYTES, validateDeletionBody, validateDrainStatusPath, validateFinalizeDeletionBody, validateGrantBody } from "./validate";
import { wrapStream } from "./services/stream-wrap";
import type { OwnerMediaDO } from "./durable-objects/owner-media";

const PUBLIC_ROUTE = /^\/([A-Za-z0-9_-]+)\/(.+)$/;
const FINALIZE_ROUTE = /^\/_internal\/v1\/deletions\/([^/]+)\/([^/]+)\/finalize$/;
const DRAIN_ROUTE = /^\/_internal\/v1\/deletions\/([^/]+)\/([^/]+)\/drain-status$/;
const POLICY_ROUTE = /^\/_internal\/v1\/tenants\/([^/]+)\/media-policy$/;

type OwnerStub = DurableObjectStub<OwnerMediaDO>;

function ownerStub(env: GatewayEnv, userUuid: string): OwnerStub {
  return env.OWNER_MEDIA.getByName(`user:${userUuid}:owner`) as unknown as OwnerStub;
}

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: ExecutionContext): Promise<Response> {
    return handleFetch(request, env, ctx);
  },
};

async function handleFetch(request: Request, env: GatewayEnv, ctx: ExecutionContext): Promise<Response> {
  const requestId = crypto.randomUUID();
  try {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
      return new Response(request.method === "HEAD" ? null : "OK", {
        status: 200,
        headers: noStoreHeaders({ "Content-Type": "text/plain" }),
      });
    }
    if (url.pathname === "/_internal/v1/grants/ensure") {
      if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
      return await handleGrantPost(request, env, requestId);
    }
    if (url.pathname === "/_internal/v1/deletions/begin") {
      if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
      return await handleDeletion(request, env, "begin", requestId);
    }
    const drainMatch = url.pathname.match(DRAIN_ROUTE);
    if (drainMatch) {
      if (request.method !== "GET") return internalMethodNotAllowed(["GET"], requestId);
      return await handleDeletion(request, env, "drain", requestId, { mediaSegment: drainMatch[1]!, deletionSegment: drainMatch[2]! });
    }
    const finalizeMatch = url.pathname.match(FINALIZE_ROUTE);
    if (finalizeMatch) {
      if (request.method !== "POST") return internalMethodNotAllowed(["POST"], requestId);
      return await handleDeletion(request, env, "finalize", requestId, { mediaSegment: finalizeMatch[1]!, deletionSegment: finalizeMatch[2]! });
    }
    const policyMatch = url.pathname.match(POLICY_ROUTE);
    if (policyMatch) {
      if (request.method !== "PUT") return internalMethodNotAllowed(["PUT"], requestId);
      const auth = await authenticate(request, env, requestId);
      if (!auth.ok) return auth.response;
      return json(200, { ok: true, tenantId: decodeURIComponent(policyMatch[1]!), deprecated: true });
    }
    if (!url.pathname.startsWith("/_internal")) {
      if (request.method === "OPTIONS") return preflight(request, env);
      if (request.method === "GET" || request.method === "HEAD") return await handlePublic(request, env, ctx, requestId);
      return methodNotAllowed(["GET", "HEAD"]);
    }
    return jsonInternalError(404, "NOT_FOUND", requestId);
  } catch {
    return jsonInternalError(500, "INTERNAL_ERROR", requestId);
  }
}

async function handleGrantPost(request: Request, env: GatewayEnv, requestId: string): Promise<Response> {
  const auth = await authenticate(request, env, requestId);
  if (!auth.ok) return auth.response;
  const body = parseJson(auth.rawBody, requestId);
  if (!body.ok) return body.response;
  const validated = validateGrantBody(body.value, auth.idempotencyKey);
  if (!validated.ok) return jsonInternalError(validated.code === "IDEMPOTENCY_KEY_MISMATCH" ? 409 : 400, validated.code, requestId);
  const grant = validated.grant;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expSeconds = Math.floor(Date.parse(grant.expiresAt) / 1000);
  if (expSeconds <= nowSeconds) return jsonInternalError(400, "GRANT_ALREADY_EXPIRED", requestId);
  if (expSeconds > nowSeconds + maxGrantTtlSeconds(env)) return jsonInternalError(400, "GRANT_TTL_TOO_LONG", requestId);
  const result = await ensureGrant(env, grant);
  if (result.status === "CONFLICT") {
    return jsonInternalError(409, result.error ?? "IDEMPOTENCY_CONFLICT", requestId, undefined, result.errorReason);
  }
  let mode: string | undefined;
  try { mode = readMode(env); } catch { mode = undefined; }
  return json(200, {
    success: true,
    grantId: result.grantId,
    generation: grant.generation,
    deliveryVersion: 2,
    shardId: null,
    groupId: null,
    url: result.url,
    expiresAt: result.expiresAt,
    accessType: result.accessType,
    reused: result.reused,
    renewed: result.renewed,
    ...(mode ? { readMode: mode } : {}),
  });
}

async function handleDeletion(
  request: Request,
  env: GatewayEnv,
  op: "begin" | "drain" | "finalize",
  requestId: string,
  segments?: { mediaSegment: string; deletionSegment: string },
): Promise<Response> {
  const isDrainGet = op === "drain";
  const auth = await authenticate(request, env, requestId, isDrainGet);
  if (!auth.ok) return auth.response;
  if (isDrainGet && auth.rawBody !== "") return jsonInternalError(400, "INVALID_DELETION", requestId);
  let validated;
  if (isDrainGet) {
    validated = validateDrainStatusPath(segments!.mediaSegment, segments!.deletionSegment);
  } else {
    const body = parseJson(auth.rawBody, requestId);
    if (!body.ok) return body.response;
    validated = op === "finalize" && segments
      ? validateFinalizeDeletionBody(body.value, segments.mediaSegment, segments.deletionSegment)
      : validateDeletionBody(body.value, op);
  }
  if (!validated.ok) return jsonInternalError(400, validated.code, requestId);
  const { mediaId, deletionId } = validated.deletion;
  if (auth.idempotencyKey !== `${mediaId}:${deletionId}:${op}`) {
    return jsonInternalError(409, "IDEMPOTENCY_KEY_MISMATCH", requestId);
  }
  try {
    if (op === "begin") {
      const result = await beginDeletion(env, { mediaId, deletionId });
      if (result.kind === "ACK") return json(200, { success: true, fenceGeneration: result.fenceGeneration, tombstoneInstalledAt: result.tombstoneInstalledAt });
      if (result.kind === "MISMATCH") return jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId);
      return jsonInternalError(503, "DELETION_FANOUT_FAILED", requestId);
    }
    if (op === "drain") {
      const result = await drainStatus(env, { mediaId, deletionId });
      if (result.kind === "COMPLETED") {
        return json(200, {
          success: true, state: "COMPLETED", deletionId,
          fenceGeneration: result.fenceGeneration, fenced: true, activeStreams: result.activeStreams,
          drainComplete: true, drainedAt: result.drainedAt,
          evidence: { generation: result.fenceGeneration, seq: result.evidenceSeq, kind: "independence", drainedAt: result.drainedAt },
        });
      }
      if (result.kind === "PENDING") {
        return json(200, { success: true, state: "PENDING", fenceGeneration: result.fenceGeneration, fenced: result.fenced, activeStreams: result.activeStreams, drainComplete: false });
      }
      if (result.kind === "NOT_FOUND") return jsonInternalError(404, "NOT_FOUND", requestId);
      return jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId);
    }
    const deletedAt = validated.deletion.deleteAttestation?.deletedAt as string;
    const result = await finalizeDeletionFlow(env, { mediaId, deletionId, deletedAt });
    if (result.status === "FINALIZED" || result.status === "ALREADY_FINALIZED") return json(200, { success: true, state: "FINALIZED", deletionId });
    if (result.status === "MISMATCH") return jsonInternalError(409, "DELETION_FENCE_MISMATCH", requestId);
    if (result.status === "NOT_DRAINED") return jsonInternalError(409, "DELETION_NOT_DRAINED", requestId);
    if (result.status === "NOT_FOUND") return jsonInternalError(404, "NOT_FOUND", requestId);
    return jsonInternalError(400, "INVALID_DELETE_ATTESTATION", requestId);
  } catch {
    return jsonInternalError(503, "DELETION_FANOUT_FAILED", requestId);
  }
}

/** Real expected bytes from a closed single Range; otherwise undefined
 *  (admitGrant then defaults to the grant's sizeBytes, bounded there). */
function expectedBytesFromRange(rangeHeader: string | null): number | undefined {
  if (!rangeHeader) return undefined;
  const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader.trim());
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined;
  return end - start + 1;
}

function rejectGrantStatus(status: string, expiresAtMs: number, nowMs: number): Response | null {
  if (status === "REVOKED" || status === "SUSPENDED") return jsonError(403, `GRANT_${status}`);
  if (status === "EXPIRED" || expiresAtMs <= nowMs) return jsonError(410, "GRANT_EXPIRED");
  if (status !== "ACTIVE") return jsonError(410, `GRANT_${status}`);
  return null;
}

function admitRejection(reason: string): Response {
  switch (reason) {
    case "MEDIA_DELETED":
    case "MEDIA_DELETION_FENCED":
      return jsonError(410, "MEDIA_DELETED");
    case "GRANT_NOT_FOUND":
      return jsonError(404, "GRANT_NOT_FOUND");
    case "GRANT_NOT_ACTIVE":
      return jsonError(410, "GRANT_EXPIRED");
    case "ALREADY_SETTLED":
      return jsonError(409, "ALREADY_SETTLED");
    case "METADATA_MISMATCH":
      return jsonError(416, "RANGE_NOT_SATISFIABLE");
    case "CONCURRENCY_LIMIT":
      return jsonError(429, "CONCURRENCY_LIMIT");
    case "QUOTA_EXCEEDED":
      return jsonError(429, "QUOTA_EXCEEDED");
    default:
      return jsonError(429, "ADMISSION_REJECTED");
  }
}

function buildPublicHeaders(request: Request, env: GatewayEnv, readerRes: Response): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const v = readerRes.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  for (const [name, value] of new Headers(browserCacheHeaders(headers.get("etag"), browserCacheTtlSeconds(env))).entries()) {
    headers.set(name, value);
  }
  headers.set("X-Content-Type-Options", "nosniff");
  applyCors(request, headers, env);
  return headers;
}

async function handlePublic(request: Request, env: GatewayEnv, ctx: ExecutionContext, requestId: string): Promise<Response> {
  const nowMs = Date.now();
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const loopbackAdmitted = allowLoopbackDev(env) && isLoopbackHost(host);
  if (!allowedHostnames(env).has(host) && !loopbackAdmitted) return jsonError(404, "NOT_FOUND");
  if (url.protocol !== "https:" && !(loopbackAdmitted && url.protocol === "http:")) return jsonError(400, "INVALID_PROTOCOL");
  if (url.searchParams.has("exp") && url.searchParams.has("sig")) return jsonError(410, "LEGACY_URL_RETIRED");
  const match = url.pathname.match(PUBLIC_ROUTE);
  if (!match) return jsonError(404, "INVALID_MEDIA_URL");
  const [, token, rawFile] = match;

  // V2 ONLY: exact-length parse, then verify. signingKeyring() excludes
  // GRANT_URL_SIGNING_REVOKED_KEY_IDS, so a revoked KID fails as
  // UNKNOWN_SIGNING_KEY -> 401 (in-memory; zero DO calls). No V1 fallback.
  const decoded = token!.length === V2_TOKEN_TEXT_LENGTH ? decodeGrantTokenV2(token!) : null;
  if (!decoded || decoded.formatVersion !== V2_TOKEN_FORMAT_VERSION) return jsonError(401, "INVALID_GRANT");
  const verified = await verifyTokenV2(token!, signingKeyring(env), host, rawFile!);
  if (!verified.ok) {
    return jsonError(401, verified.reason === "UNKNOWN_SIGNING_KEY" ? "GRANT_SIGNING_KEY_REVOKED" : "INVALID_GRANT");
  }
  const payload = verified.payload;
  const stub = ownerStub(env, payload.userUuid);
  const streamId = requestId;

  if (request.method === "HEAD") {
    const { grant, fenced } = await stub.getGrant(payload.grantId, nowMs);
    if (!grant) return jsonError(404, "INVALID_GRANT");
    if (fenced) return jsonError(410, "MEDIA_DELETED");
    const rejected = rejectGrantStatus(grant.status, grant.expiresAtMs, nowMs);
    if (rejected) return rejected;
    let readerRes: Response;
    try {
      readerRes = await proxyToReader(env, request, grant.objectKey, { grantFingerprint: payload.grantId, uuid: payload.grantId, requestId, tenantRef: grant.tenantId || undefined });
    } catch {
      return jsonError(503, "READER_UNAVAILABLE");
    }
    if (readerRes.status >= 500) return jsonError(503, "READER_UNAVAILABLE");
    return new Response(null, { status: readerRes.status, headers: buildPublicHeaders(request, env, readerRes) });
  }

  // GET: range pre-checks that need no grant state (multipart / inverted).
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    if (rangeHeader.includes(",")) return jsonError(416, "MULTIPART_RANGE_UNSUPPORTED");
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (m && m[2] !== "" && Number(m[2]) < Number(m[1])) return jsonError(416, "RANGE_NOT_SATISFIABLE");
  }

  // Admission inputs: full catalog parse (fail-loud 503 on ConfigError),
  // daily limit now wired (real expectedBytes enforcement in the DO).
  let catalog;
  try {
    catalog = parseSettingsCatalog(env as unknown as Readonly<Record<string, string | undefined>>);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return jsonError(503, "CONFIG_ERROR");
  }
  const expectedBytes = expectedBytesFromRange(rangeHeader);
  const admitted = await stub.admitGrant({
    grantId: payload.grantId,
    streamId,
    ...(expectedBytes !== undefined ? { expectedBytes } : {}),
    dailyLimitBytes: catalog.userDailyTransferLimitBytes,
    maxDashboardStreamsPerUser: catalog.maxDashboardStreamsPerUser,
    maxDashboardStreamsPerMedia: catalog.maxDashboardStreamsPerMedia,
    leaseTtlMs: catalog.streamLeaseTtlSeconds * 1000,
    maxStreamDurationMs: catalog.maxStreamDurationSeconds * 1000,
    nowMs,
  });
  if (admitted.status !== "ADMITTED") return admitRejection(admitted.reason);

  const settle0 = async (): Promise<void> => {
    try { await stub.settle(streamId, 0); } catch { /* refund best-effort; lease expiry is backstop */ }
  };

  // Opaque R2 key rides the admitGrant result (no extra DO RPC on GET).
  const objectKey = admitted.objectKey;
  if (!objectKey) {
    await settle0();
    return jsonError(503, "READER_UNAVAILABLE");
  }

  let readerRes: Response;
  try {
    readerRes = await proxyToReader(env, request, objectKey, { grantFingerprint: payload.grantId, uuid: payload.grantId, requestId });
  } catch {
    await settle0();
    return jsonError(503, "READER_UNAVAILABLE");
  }
  if (readerRes.status >= 500) {
    await settle0();
    return jsonError(503, "READER_UNAVAILABLE");
  }
  const headers = buildPublicHeaders(request, env, readerRes);
  if (readerRes.status !== 200 && readerRes.status !== 206) {
    // Metadata (304/204/412) or other: no bytes settle, refund lease now.
    await settle0();
    return new Response(readerRes.status === 304 ? null : readerRes.body, { status: readerRes.status, headers });
  }
  if (!readerRes.body) {
    await settle0();
    return new Response(null, { status: readerRes.status, headers });
  }

  const clRaw = readerRes.headers.get("Content-Length")?.trim() ?? null;
  let fixedLen: number | undefined;
  if (clRaw !== null && /^\d+$/.test(clRaw)) {
    const parsed = Number(clRaw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) fixedLen = parsed;
  }
  const wrapped = wrapStream(
    readerRes.body,
    (result) => {
      const enqueued = Number(BigInt(result.bytesForwarded));
      const safe = Number.isFinite(enqueued) && enqueued > 0 ? enqueued : 0;
      const p = stub.settle(streamId, safe).catch(() => undefined);
      ctx.waitUntil(p);
      return p;
    },
    undefined,
    {
      reservationId: streamId,
      byteCap: clRaw !== null && /^\d+$/.test(clRaw) ? clRaw : undefined,
      fixedLength: fixedLen,
      maxStreamDurationMs: catalog.maxStreamDurationSeconds * 1000,
      waitUntil: (p) => ctx.waitUntil(p),
      accessMode: payload.accessType === V2_ACCESS_DASHBOARD_PREVIEW ? "DASHBOARD_PREVIEW" : "PROVIDER_FETCH",
    },
  );
  return new Response(wrapped.stream, { status: readerRes.status, headers });
}

async function authenticate(
  request: Request,
  env: GatewayEnv,
  requestId: string,
  routeScopedGet = false,
): Promise<{ ok: true; idempotencyKey: string; rawBody: string } | { ok: false; response: Response }> {
  const isRouteScopedGet = routeScopedGet && request.method === "GET";
  if (!isRouteScopedGet && !["POST", "PUT"].includes(request.method)) return { ok: false, response: internalMethodNotAllowed(["POST", "PUT"], requestId) };
  if (!isRouteScopedGet) {
    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return { ok: false, response: jsonInternalError(415, "UNSUPPORTED_CONTENT_TYPE", requestId) };
  }
  const rawBodyBytes = new Uint8Array(await request.arrayBuffer());
  if (rawBodyBytes.byteLength > MAX_BODY_BYTES) return { ok: false, response: jsonInternalError(413, "REQUEST_BODY_TOO_LARGE", requestId) };
  const keyId = request.headers.get("X-Viapost-Key-Id");
  const timestamp = request.headers.get("X-Viapost-Timestamp");
  const signature = request.headers.get("X-Viapost-Signature");
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!keyId || !timestamp || !signature || !idempotencyKey) return { ok: false, response: jsonInternalError(401, "MISSING_AUTHENTICATION_HEADERS", requestId) };
  const secret = backendKeyring(env).get(keyId);
  if (!secret) return { ok: false, response: jsonInternalError(401, "INVALID_KEY_ID", requestId) };
  if (!/^\d+$/.test(timestamp)) return { ok: false, response: jsonInternalError(401, "INVALID_TIMESTAMP", requestId) };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > authClockSkewSeconds(env)) {
    return { ok: false, response: jsonInternalError(401, "REQUEST_TIMESTAMP_EXPIRED", requestId) };
  }
  let audience: string;
  try {
    audience = deriveAudience(env.VIAPOST_MEDIA_ENVIRONMENT, "be-to-gw");
  } catch {
    return { ok: false, response: jsonInternalError(401, "INVALID_SIGNATURE", requestId) };
  }
  const ok = await verifyBackendSignature({
    secret, audience, keyId, timestamp,
    method: request.method,
    normalizedPath: new URL(request.url).pathname,
    idempotencyKey, rawBodyBytes, signature,
  });
  if (!ok) return { ok: false, response: jsonInternalError(401, "INVALID_SIGNATURE", requestId) };
  return { ok: true, idempotencyKey, rawBody: new TextDecoder("utf-8").decode(rawBodyBytes) };
}

function parseJson(rawBody: string, requestId: string): { ok: true; value: unknown } | { ok: false; response: Response } {
  try {
    return { ok: true, value: JSON.parse(rawBody) };
  } catch {
    return { ok: false, response: jsonInternalError(400, "INVALID_JSON", requestId) };
  }
}

export { IdempotencyIndexDO } from "./durable-objects/idempotency-index";
export { ShardAllocatorDO } from "./durable-objects/shard-allocator";
export { GrantGroupDO } from "./durable-objects/grant-group";
export { TenantQuotaDO } from "./durable-objects/tenant-quota";
export { UserAccessDO } from "./durable-objects/user-access";
export { OwnerMediaDO } from "./durable-objects/owner-media";
export { RevocationStoreDO } from "./durable-objects/revocation-store";
export { MediaDeletionDO } from "./durable-objects/media-deletion";
