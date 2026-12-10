// Grant issuance orchestration (Phase 1+2): version-independent idempotency.
// Order: claim → reserve → group-create → commit → complete. Every step is
// durable before the next, so a crash/lost response reconciles on retry
// (criteria 1–5). No filename→key reconstruction; r2ObjectKey is opaque.
import { activeDeliveryVersion, maxGrantsPerGroup, SHARD_COUNT_BY_VERSION, publicHostname, type GatewayEnv } from "../config";
import { grantLookupFingerprint, calculateShard, requestFingerprint, canonicalJson, hashEffectivePolicy } from "../crypto/fingerprint";
import { signToken } from "../crypto/grant-token";
import {
  signTokenV2,
  encodeCanonicalFilenameSegment,
  V2_ACCESS_DASHBOARD_PREVIEW,
  V2_ACCESS_PROVIDER_FETCH,
  type V2AccessType,
} from "../crypto/grant-token-v2";
import { signingKeyring, pickFreshSigningKey, lookupActive } from "../crypto/keyring";
import { idempotencyStub } from "../durable-objects/idempotency-index";
import type { ShardAllocatorDO, ReserveResult } from "../durable-objects/shard-allocator";
import type { GrantGroupDO } from "../durable-objects/grant-group";
import type { GrantBody, GrantRecord, AllocationResult } from "../types";

/**
 * Slice 259 (Slice 234 Task 6 / W3): facade tombstone read for a media.
 * A read throw propagates (fail-closed: issuance aborts before any claim;
 * the outer handler maps it to 500 — AllocationResult has no 503 channel,
 * and the claim-PENDING reconciliation below makes the retry safe).
 */
async function mediaDeletionFenced(env: GatewayEnv, mediaId: string): Promise<boolean> {
  const stub = env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as {
    fenceStatus(): Promise<{ fenced: boolean }>;
  };
  return (await stub.fenceStatus()).fenced;
}

export async function issueGrant(env: GatewayEnv, body: GrantBody): Promise<AllocationResult> {
  // Slice 259 (Task 6 / W3): the facade fence check runs FIRST — before
  // the idempotency claim — so a stale-hint Ensure (brand-new uuid) never
  // claims, allocates, or creates, and a completed-replay Ensure on a
  // fenced media is re-validated here (409 instead of the URL replay).
  if (await mediaDeletionFenced(env, body.mediaFileId)) {
    return { status: "CONFLICT", deliveryVersion: 0, shardId: 0, groupId: 0, error: "MEDIA_DELETION_FENCED" };
  }
  const uuid = body.uuid ?? body.idempotencyKey;
  // WRITE: exactly one active key for new fingerprints (rotation read/write contract).
  const fingerprint = await grantLookupFingerprint(lookupActive(env).secret, uuid);
  const policyCanonical = body.effectivePolicy ? canonicalJson(body.effectivePolicy) : null;
  const fp = await requestFingerprint({
    r2ObjectKey: body.r2ObjectKey,
    deliveryFileName: body.deliveryFileName,
    fileSizeBytes: body.fileSizeBytes,
    contentType: body.contentType,
    etag: body.etag,
    accessMode: body.accessMode,
    methods: body.methods,
    tenantId: body.tenantId,
    providerId: body.providerId ?? null,
    providerByteBudget: body.providerByteBudget ?? null,
    authenticatedUserId: body.authenticatedUserId ?? null,
    mediaFileId: body.mediaFileId,
    deliveryId: body.deliveryId,
    generation: body.generation,
    policySnapshotCanonical: body.policySnapshot ? canonicalJson(body.policySnapshot) : policyCanonical,
    platformPolicyRevision: body.platformPolicyRevision ?? null,
    tenantPolicyVersion: body.tenantPolicyVersion ?? body.policyVersion ?? null,
    effectivePolicyHash: body.effectivePolicyHash ?? (body.effectivePolicy ? await hashEffectivePolicy(body.effectivePolicy) : null),
  });

  const expiresAtMs = Date.parse(body.expiresAt);
  const index = idempotencyStub(env.IDEMPOTENCY_INDEX, fingerprint, 32);
  const claim = await index.claim(fingerprint, fp, uuid, expiresAtMs);

  if (claim.status === "CONFLICT") {
    return { status: "CONFLICT", deliveryVersion: 0, shardId: 0, groupId: 0, error: "IDEMPOTENCY_KEY_MISMATCH" };
  }
  if (claim.status === "FAILED") {
    return { status: "CONFLICT", deliveryVersion: 0, shardId: 0, groupId: 0, error: "GRANT_PREVIOUSLY_FAILED" };
  }
  if (claim.status === "COMPLETED" && claim.row) {
    return await renewCompleted(env, index, fingerprint, claim.row, body.expiresAt);
  }
  if (claim.status === "PENDING" && claim.row) {
    // A previous attempt crashed mid-flight (or is still running). Reconcile below
    // using the stored routing if present; otherwise fall through to allocate.
    if (claim.row.deliveryVersion !== null && claim.row.url) {
      return await renewCompleted(env, index, fingerprint, claim.row, body.expiresAt);
    }
  }

  const version = activeDeliveryVersion(env);
  const shardCount = SHARD_COUNT_BY_VERSION[version];
  const shardId = await calculateShard(uuid, shardCount);
  const now = Date.now();

  const grant: GrantRecord = {
    requestFingerprint: fp,
    grantFingerprint: fingerprint,
    uuid,
    expiresAt: body.expiresAt,
    tenantId: body.tenantId,
    providerId: body.providerId ?? undefined,
    providerByteBudget: body.providerByteBudget ?? undefined,
    // Persisted on the record so the public handler resolves the per-user
    // UserAccessDO ID from a grant-bound authenticated user (see types.ts).
    authenticatedUserId: body.authenticatedUserId ?? undefined,
    mediaFileId: body.mediaFileId,
    r2ObjectKey: body.r2ObjectKey,
    deliveryFileName: body.deliveryFileName,
    fileSizeBytes: body.fileSizeBytes,
    contentType: body.contentType,
    etag: body.etag,
    accessMode: body.accessMode,
    methods: body.methods,
    deliveryId: body.deliveryId,
    generation: body.generation,
    policySnapshotCanonical: body.policySnapshot ? canonicalJson(body.policySnapshot) : policyCanonical,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: now,
  };

  const allocator = env.SHARD_ALLOCATOR.getByName(`v${version}:s${shardId}`) as unknown as DurableObjectStub<ShardAllocatorDO>;
  const reserve = await (allocator as unknown as {
    reserveGrant(f: string, r: string, g: GrantRecord, m: number): Promise<ReserveResult>;
  }).reserveGrant(fingerprint, fp, grant, maxGrantsPerGroup(env));

  if (reserve.status === "CONFLICT") {
    return { status: "CONFLICT", deliveryVersion: version, shardId, groupId: 0, error: "IDEMPOTENCY_KEY_MISMATCH" };
  }
  const groupId = reserve.groupId!;
  const group = env.GRANT_GROUP.getByName(`v${version}:s${shardId}:g${groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
  await (group as unknown as { initGroup(g: number, v: number, s: number, m: number): Promise<void> }).initGroup(
    groupId,
    version,
    shardId,
    maxGrantsPerGroup(env),
  );
  // Slice 259 (Task 6 / W3): registration-before-creation — the allocator
  // has assigned the group (:119) and createGrant has not run yet, so a
  // grant can neither slip in unregistered-and-unfenced nor register after
  // fencing (registerGrant's tx rejects FENCED when the fence row exists).
  // A registerGrant throw propagates (issuance 500 via the outer catch;
  // the claim-PENDING reconciliation above makes the retry safe).
  const registered = await (env.MEDIA_DELETION.getByName(`media:${body.mediaFileId}:deletion`) as unknown as {
    registerGrant(i: { grantFingerprint: string; grantUuid: string; deliveryVersion: number; shardId: number; groupId: number }): Promise<{ status: string }>;
  }).registerGrant({ grantFingerprint: fingerprint, grantUuid: uuid, deliveryVersion: version, shardId, groupId });
  if (registered.status === "FENCED") {
    return { status: "CONFLICT", deliveryVersion: version, shardId, groupId, error: "MEDIA_DELETION_FENCED" };
  }
  // N2-A: sign BEFORE createGrant so issuanceKid + exact issued URL bytes
  // persist atomically with the grant record (renewal later reuses them
  // verbatim, incl. a VERIFY_ONLY-retained KID). Fresh signing picks the
  // first non-VERIFY_ONLY key; VERIFY_ONLY keys are never selected here.
  const audience = publicHostname(env);
  const activeKey = pickFreshSigningKey(env);
  if (!activeKey) throw new Error("GRANT_URL_SIGNING_KEYRING has no non-VERIFY_ONLY signing key");
  // B8: opt-in V2 binary issuance. Unset/"v1" keeps the exact V1 path below.
  // The grant uuid is both the V2 grantId (GrantGroupDO lookup key) and the
  // OwnerMediaDO name (userUuid) — the only identity available for every
  // access mode (PROVIDER_FETCH carries no authenticatedUserId).
  let url: string;
  let v2AccessType: V2AccessType | undefined;
  if (env.GRANT_TOKEN_FORMAT === "v2") {
    const v2Audience = new URL(`https://${audience}`).hostname.toLowerCase();
    v2AccessType = body.accessMode === "PROVIDER_FETCH" ? V2_ACCESS_PROVIDER_FETCH : V2_ACCESS_DASHBOARD_PREVIEW;
    const v2Token = await signTokenV2(
      activeKey.secret,
      activeKey.id,
      { userUuid: uuid, grantId: uuid, filename: body.deliveryFileName, keyId: activeKey.id, accessType: v2AccessType },
      v2Audience,
    );
    url = `https://${audience}/${v2Token}/${encodeCanonicalFilenameSegment(body.deliveryFileName)}`;
  } else {
    url = `https://${audience}/${await signToken(activeKey.secret, activeKey.id, { deliveryVersion: version, shardId, groupId, uuid }, audience, body.deliveryFileName)}/${encodeURIComponent(body.deliveryFileName)}`;
  }
  grant.issuanceKid = activeKey.id;
  grant.issuedUrl = url;
  const created = await (group as unknown as { createGrant(g: GrantRecord): Promise<{ status: string }> }).createGrant(grant);
  if (created.status === "FENCED") {
    return { status: "CONFLICT", deliveryVersion: version, shardId, groupId, error: "MEDIA_DELETION_FENCED" };
  }
  if (created.status === "CONFLICT") {
    return { status: "CONFLICT", deliveryVersion: version, shardId, groupId, error: "IDEMPOTENCY_KEY_MISMATCH" };
  }
  if (v2AccessType !== undefined) {
    // B7 route table: public V2 resolution authenticates the token first,
    // then OwnerMediaDO(userUuid).lookupGrantRoute(grantId). Registered
    // before the issued URL can be returned/completed.
    await (env.OWNER_MEDIA.getByName(uuid) as unknown as {
      registerGrantRoute(route: { grantId: string; deliveryVersion: number; shardId: number; groupId: number; issuanceKid: number; accessType: number }): Promise<void>;
    }).registerGrantRoute({ grantId: uuid, deliveryVersion: version, shardId, groupId, issuanceKid: activeKey.id, accessType: v2AccessType });
  }

  const committed = await (allocator as unknown as {
    commitGrant(f: string, r: string): Promise<{ status: string; groupId: number | null }>;
  }).commitGrant(fingerprint, fp);
  if (committed.status === "CONFLICT") {
    return { status: "CONFLICT", deliveryVersion: version, shardId, groupId, error: "IDEMPOTENCY_KEY_MISMATCH" };
  }

  await index.complete(fingerprint, { deliveryVersion: version, shardId, groupId, url });
  return { status: "COMPLETED", deliveryVersion: version, shardId, groupId, url };
}

type CompletedRow = { deliveryVersion: number | null; shardId: number | null; groupId: number | null; url: string | null };

/**
 * N2-A (D4): Ensure replay on a completed grant. When the request carries a
 * later expiry (renewal threshold reached or naturally expired), extend the
 * stored GrantGroup expiry in place — same grantId, same URL bytes, same
 * issuanceKid, no fresh signing — then keep the idempotency row's expiry
 * clock aligned. B3: on an actual renewal attempt (later expiry), refusals
 * (fence, revoked-family, unusable/removed issuance KID) fail closed with a
 * 409 RENEWAL_REFUSED conflict; a non-later expiry is an idempotent replay
 * and leaves the stored result untouched (existing V1 behavior). A
 * VERIFY_ONLY-retained issuance
 * KID is eligible precisely because renewal never signs.
 */
async function renewCompleted(
  env: GatewayEnv,
  index: ReturnType<typeof idempotencyStub>,
  fingerprint: string,
  row: CompletedRow,
  newExpiresAt: string,
): Promise<AllocationResult> {
  const completed = completedResult(row);
  if (row.deliveryVersion === null || row.shardId === null || row.groupId === null || !row.url) return completed;
  const group = env.GRANT_GROUP.getByName(`v${row.deliveryVersion}:s${row.shardId}:g${row.groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = group as unknown as {
    resolveGrant(f: string): Promise<GrantRecord | null>;
    renewGrant(f: string, e: string): Promise<{ status: string }>;
  };
  const stored = await stub.resolveGrant(fingerprint);
  if (!stored) return completed;
  // B3: only a later expiry is a renewal attempt. Same/earlier expiry is a
  // normal idempotent replay and keeps the legacy V1 behavior (stored URL,
  // 200) even when the grant would be ineligible for renewal.
  const isRenewalAttempt =
    Number.isFinite(Date.parse(newExpiresAt)) && (!stored.expiresAt || Date.parse(newExpiresAt) > Date.parse(stored.expiresAt));
  const refused = (reason: "FENCED" | "NOT_ELIGIBLE" | "UNRETAINED_KID"): AllocationResult => ({
    status: "CONFLICT",
    deliveryVersion: row.deliveryVersion ?? 0,
    shardId: row.shardId ?? 0,
    groupId: row.groupId ?? 0,
    error: "RENEWAL_REFUSED",
    errorReason: reason,
  });
  if (stored.issuanceKid !== undefined && !signingKeyring(env).some((k) => k.id === stored.issuanceKid)) {
    // issuance KID unusable/removed: refuse renewal without replacement
    return isRenewalAttempt ? refused("UNRETAINED_KID") : completed;
  }
  const renewed = await stub.renewGrant(fingerprint, newExpiresAt);
  if (renewed.status === "RENEWED") {
    // renewExpiry is sync in the DO; tolerate stub shapes without it.
    await (index as unknown as { renewExpiry(f: string, ms: number): Promise<void> | void }).renewExpiry(fingerprint, Date.parse(newExpiresAt));
    return completed;
  }
  if (isRenewalAttempt && (renewed.status === "FENCED" || renewed.status === "NOT_ELIGIBLE")) {
    return refused(renewed.status);
  }
  return completed;
}

function completedResult(row: CompletedRow): AllocationResult {
  return {
    status: "COMPLETED",
    deliveryVersion: row.deliveryVersion ?? 0,
    shardId: row.shardId ?? 0,
    groupId: row.groupId ?? 0,
    url: row.url ?? undefined,
  };
}
