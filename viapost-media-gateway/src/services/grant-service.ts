// Pure V2 grant issuance (Stage 2 Task 3): fence check + owner
// registration on MediaDeletionDO, V2 binary token signing, then
// OwnerMediaDO.ensureGrant. Zero calls to the legacy V1 DOs
// (idempotency index / shard allocator / grant group / tenant quota /
// user access). Reused/renewed ensures return the persisted V2 grant.
import { publicHostname, type GatewayEnv } from "../config";
import { parseSettingsCatalog } from "../config/settings-catalog";
import { canonicalJson, hashEffectivePolicy, requestFingerprint } from "../crypto/fingerprint";
import {
  signTokenV2,
  encodeCanonicalFilenameSegment,
  V2_ACCESS_DASHBOARD_PREVIEW,
  V2_ACCESS_PROVIDER_FETCH,
  type V2AccessType,
} from "../crypto/grant-token-v2";
import { pickFreshSigningKey } from "../crypto/keyring";
import type { OwnerMediaDO, EnsureGrantInput, EnsureGrantResult, OwnerGrantRecord } from "../durable-objects/owner-media";
import type { GrantBody } from "../types";

export type EnsureGrantServiceResult =
  | {
      status: "COMPLETED";
      grantId: string;
      url: string;
      expiresAt: string;
      accessType: string;
      reused: boolean;
      renewed: boolean;
      deliveryVersion: 2;
      shardId: null;
      groupId: null;
    }
  | { status: "CONFLICT"; deliveryVersion: 2; shardId: null; groupId: null; error: string; errorReason?: string };

type OwnerRpc = {
  ensureGrant(input: EnsureGrantInput): Promise<EnsureGrantResult>;
};
type DeletionRpc = {
  fenceStatus(): Promise<{ fenced: boolean }>;
  registerOwner(ownerUserId: string, nowMs?: number): Promise<void>;
};

function ownerStub(env: GatewayEnv, ownerUserId: string): OwnerRpc {
  return env.OWNER_MEDIA.getByName(`user:${ownerUserId}:owner`) as unknown as DurableObjectStub<OwnerMediaDO> as unknown as OwnerRpc;
}
function deletionStub(env: GatewayEnv, mediaId: string): DeletionRpc {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as DeletionRpc;
}

function conflict(error: string): EnsureGrantServiceResult {
  return { status: "CONFLICT", deliveryVersion: 2, shardId: null, groupId: null, error };
}

function completedFromGrant(saved: OwnerGrantRecord, status: string): EnsureGrantServiceResult {
  return {
    status: "COMPLETED",
    grantId: saved.grantId,
    url: saved.signedUrl,
    expiresAt: new Date(saved.expiresAtMs).toISOString(),
    accessType: saved.accessType,
    reused: status === "EXISTS",
    renewed: status === "RENEWED",
    deliveryVersion: 2,
    shardId: null,
    groupId: null,
  };
}

export async function ensureGrant(env: GatewayEnv, body: GrantBody, nowMs: number = Date.now()): Promise<EnsureGrantServiceResult> {
  const ownerUserId = body.ownerUserId ?? body.authenticatedUserId;
  if (!ownerUserId) return conflict("INVALID_OWNER_USER_ID");
  const deletion = deletionStub(env, body.mediaFileId);
  if ((await deletion.fenceStatus()).fenced) return conflict("MEDIA_DELETED");
  await deletion.registerOwner(ownerUserId, nowMs);

  const ttlMs = Date.parse(body.expiresAt) - nowMs;
  let renewBeforeMs = 0;
  try {
    const catalog = parseSettingsCatalog(env as unknown as Readonly<Record<string, string | undefined>>);
    renewBeforeMs =
      (body.accessMode === "PROVIDER_FETCH" ? catalog.providerGrantRenewBeforeSeconds : catalog.dashboardGrantRenewBeforeSeconds) * 1000;
  } catch {
    renewBeforeMs = 0;
  }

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
    authenticatedUserId: ownerUserId,
    mediaFileId: body.mediaFileId,
    deliveryId: body.deliveryId,
    generation: body.generation,
    policySnapshotCanonical: body.policySnapshot ? canonicalJson(body.policySnapshot) : body.effectivePolicy ? canonicalJson(body.effectivePolicy) : null,
    platformPolicyRevision: body.platformPolicyRevision ?? null,
    tenantPolicyVersion: body.tenantPolicyVersion ?? body.policyVersion ?? null,
    effectivePolicyHash: body.effectivePolicyHash ?? (body.effectivePolicy ? await hashEffectivePolicy(body.effectivePolicy) : null),
  });

  const audience = publicHostname(env);
  const activeKey = pickFreshSigningKey(env);
  if (!activeKey) throw new Error("GRANT_URL_SIGNING_KEYRING has no non-VERIFY_ONLY signing key");
  const v2AccessType: V2AccessType = body.accessMode === "PROVIDER_FETCH" ? V2_ACCESS_PROVIDER_FETCH : V2_ACCESS_DASHBOARD_PREVIEW;
  const grantUuid = crypto.randomUUID();
  const v2Audience = new URL(`https://${audience}`).hostname.toLowerCase();
  const v2Token = await signTokenV2(
    activeKey.secret,
    activeKey.id,
    { userUuid: ownerUserId, grantId: grantUuid, filename: body.deliveryFileName, keyId: activeKey.id, accessType: v2AccessType },
    v2Audience,
  );
  const signedUrl = `https://${audience}/${v2Token}/${encodeCanonicalFilenameSegment(body.deliveryFileName)}`;

  const result = await ownerStub(env, ownerUserId).ensureGrant({
    grantId: grantUuid,
    idempotencyKey: body.idempotencyKey,
    requestFingerprint: fp,
    tenantId: body.tenantId,
    mediaId: body.mediaFileId,
    objectKey: body.r2ObjectKey,
    accessType: body.accessMode,
    contentType: body.contentType,
    sizeBytes: Number(body.fileSizeBytes),
    signedUrl,
    expiresAtMs: nowMs + ttlMs,
    ttlMs,
    renewBeforeMs,
    nowMs,
  });
  if (result.status === "REJECTED") {
    return conflict(result.reason === "MEDIA_DELETED" ? "MEDIA_DELETED" : "IDEMPOTENCY_CONFLICT");
  }
  return completedFromGrant(result.grant, result.status);
}

/** Compat alias for the legacy AllocationResult-shaped callers. */
export async function issueGrant(env: GatewayEnv, body: GrantBody): Promise<{
  status: "COMPLETED" | "CONFLICT";
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  url?: string;
  error?: string;
  errorReason?: string;
}> {
  const r = await ensureGrant(env, body);
  if (r.status === "CONFLICT") {
    return { status: "CONFLICT", deliveryVersion: 2, shardId: 0, groupId: 0, error: r.error, errorReason: r.errorReason };
  }
  return { status: "COMPLETED", deliveryVersion: 2, shardId: 0, groupId: 0, url: r.url };
}
