// Input validation for grant issuance (400 on any violation).

export function isCanonicalUuidV4(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(value);
}
import type { DeletionBody, DeletionOp, GrantBody, GrantRoutingRef } from "./types";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_OBJECT_KEY_BYTES = 1024;

export function isValidObjectKey(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (new TextEncoder().encode(value).byteLength > MAX_OBJECT_KEY_BYTES) return false;
  const segments = value.split("/");
  if (segments.some((s) => s === "." || s === "..")) return false;
  return true;
}

export function validateGrantBody(body: unknown, idempotencyKey: string): { ok: true; grant: GrantBody } | { ok: false; code: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, code: "INVALID_GRANT" };
  const b = body as Record<string, unknown>;

  const uuid = (typeof b.uuid === "string" ? b.uuid : b.idempotencyKey) as string;
  if (typeof uuid !== "string" || !isCanonicalUuidV4(uuid)) return { ok: false, code: "INVALID_IDEMPOTENCY_KEY" };
  if (idempotencyKey !== uuid && b.idempotencyKey !== idempotencyKey) {
    // Header must agree with body idempotencyKey when both are present.
    if (typeof b.idempotencyKey === "string" && b.idempotencyKey !== idempotencyKey) return { ok: false, code: "IDEMPOTENCY_KEY_MISMATCH" };
  }
  if (typeof b.idempotencyKey === "string" && !isCanonicalUuidV4(b.idempotencyKey)) return { ok: false, code: "INVALID_IDEMPOTENCY_KEY" };

  if (typeof b.mediaFileId !== "string" || !b.mediaFileId) return { ok: false, code: "INVALID_GRANT" };
  if (typeof b.r2ObjectKey !== "string" || !isValidObjectKey(b.r2ObjectKey)) return { ok: false, code: "INVALID_OBJECT_REFERENCE" };
  if (typeof b.deliveryFileName !== "string" || !isValidFileName(b.deliveryFileName)) return { ok: false, code: "INVALID_FILE_NAME" };
  if (typeof b.fileSizeBytes !== "string" || !/^(0|[1-9]\d*)$/.test(b.fileSizeBytes)) return { ok: false, code: "INVALID_FILE_SIZE" };
  if (typeof b.contentType !== "string" || !b.contentType.includes("/")) return { ok: false, code: "INVALID_GRANT" };
  if (b.etag !== null && b.etag !== undefined && typeof b.etag !== "string") return { ok: false, code: "INVALID_GRANT" };
  if (typeof b.expiresAt !== "string" || !Number.isFinite(Date.parse(b.expiresAt))) return { ok: false, code: "INVALID_EXPIRATION" };
  if (!["PROVIDER_FETCH", "DASHBOARD_PREVIEW", "BEARER_DIRECT"].includes(b.accessMode as string)) return { ok: false, code: "INVALID_ACCESS_MODE" };
  if (!Array.isArray(b.methods) || b.methods.length === 0 || !b.methods.includes("GET")) return { ok: false, code: "GET_METHOD_REQUIRED" };
  if (!b.methods.every((m) => m === "GET" || m === "HEAD")) return { ok: false, code: "UNSUPPORTED_METHOD" };
  if (typeof b.deliveryId !== "string" || !b.deliveryId) return { ok: false, code: "INVALID_GRANT" };
  if (!Number.isSafeInteger(b.generation) || (b.generation as number) < 1) return { ok: false, code: "INVALID_GRANT" };
  if (typeof b.tenantId !== "string" || !b.tenantId) return { ok: false, code: "INVALID_GRANT" };
  // V2: owner identity (canonical UUID) — ownerUserId preferred, legacy
  // authenticatedUserId fallback. Missing/invalid fails 400 (pure V2 has
  // no tenant-wide bucket fallback).
  const rawOwner = b.ownerUserId ?? b.authenticatedUserId;
  if (typeof rawOwner !== "string" || !isCanonicalUuidV4(rawOwner)) return { ok: false, code: "INVALID_OWNER_USER_ID" };
  const ownerUserId = rawOwner.toLowerCase();
  const providerId = b.providerId;
  if (providerId !== undefined && providerId !== null && (typeof providerId !== "string" || !providerId)) return { ok: false, code: "INVALID_GRANT" };
  const providerByteBudget = b.providerByteBudget;
  if (providerByteBudget !== undefined && providerByteBudget !== null && (typeof providerByteBudget !== "string" || !/^(0|[1-9]\d*)$/.test(providerByteBudget))) return { ok: false, code: "INVALID_GRANT" };
  if (b.accessMode === "PROVIDER_FETCH" && providerByteBudget !== undefined && providerByteBudget !== null && !providerId) return { ok: false, code: "INVALID_GRANT" };

  return {
    ok: true,
    grant: {
      idempotencyKey: (b.idempotencyKey as string) ?? uuid,
      uuid,
      mediaFileId: b.mediaFileId,
      r2ObjectKey: b.r2ObjectKey,
      deliveryFileName: b.deliveryFileName,
      fileSizeBytes: b.fileSizeBytes,
      contentType: b.contentType,
      etag: (b.etag as string | null) ?? null,
      expiresAt: b.expiresAt,
      accessMode: b.accessMode as GrantBody["accessMode"],
      methods: b.methods as string[],
      deliveryId: b.deliveryId,
      generation: b.generation as number,
      tenantId: b.tenantId,
      providerId: (providerId as string | null | undefined) ?? undefined,
      providerByteBudget: (providerByteBudget as string | null | undefined) ?? undefined,
      authenticatedUserId: typeof b.authenticatedUserId === "string" && b.authenticatedUserId ? (b.authenticatedUserId as string) : undefined,
      ownerUserId,
      policyVersion: typeof b.policyVersion === "number" ? b.policyVersion : undefined,
      platformPolicyRevision: typeof b.platformPolicyRevision === "number" ? b.platformPolicyRevision : undefined,
      effectivePolicyHash: typeof b.effectivePolicyHash === "string" ? b.effectivePolicyHash : undefined,
      effectivePolicy: (b.effectivePolicy as Record<string, unknown> | undefined) ?? undefined,
      policySnapshot: (b.policySnapshot as Record<string, unknown> | undefined) ?? undefined,
    },
  };
}

/**
 * W1/W2/W2b deletion body validation (Slice 234 Task 4): mediaId non-empty
 * string ≤128 with no control chars/slash; deletionId canonical UUIDv4;
 * begin grantRoutings optional array ≤64 of safe-int triples (+optional
 * fingerprint string); finalize deleteAttestation.deletedAt string with
 * finite Date.parse. Unknown fields are ignored (validateGrantBody
 * precedent). Attestation failures carry INVALID_DELETE_ATTESTATION;
 * every other body violation carries INVALID_DELETION.
 */
export function validateDeletionBody(
  body: unknown,
  op: DeletionOp,
): { ok: true; deletion: DeletionBody } | { ok: false; code: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, code: "INVALID_DELETION" };
  const b = body as Record<string, unknown>;

  if (typeof b.mediaId !== "string" || !b.mediaId || b.mediaId.length > 128 || /[\u0000-\u001f\u007f/]/.test(b.mediaId)) {
    return { ok: false, code: "INVALID_DELETION" };
  }
  if (typeof b.deletionId !== "string" || !isCanonicalUuidV4(b.deletionId)) {
    return { ok: false, code: "INVALID_DELETION" };
  }

  const deletion: DeletionBody = { mediaId: b.mediaId, deletionId: b.deletionId };

  if (op === "begin" && b.grantRoutings !== undefined) {
    if (!Array.isArray(b.grantRoutings) || b.grantRoutings.length > 64) return { ok: false, code: "INVALID_DELETION" };
    const routings: GrantRoutingRef[] = [];
    for (const entry of b.grantRoutings) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, code: "INVALID_DELETION" };
      const r = entry as Record<string, unknown>;
      if (
        !Number.isSafeInteger(r.deliveryVersion) ||
        !Number.isSafeInteger(r.shardId) ||
        !Number.isSafeInteger(r.groupId) ||
        (r.deliveryVersion as number) < 0 ||
        (r.shardId as number) < 0 ||
        (r.groupId as number) < 0
      ) {
        return { ok: false, code: "INVALID_DELETION" };
      }
      if (r.grantFingerprint !== undefined && (typeof r.grantFingerprint !== "string" || !r.grantFingerprint)) {
        return { ok: false, code: "INVALID_DELETION" };
      }
      routings.push({
        deliveryVersion: r.deliveryVersion as number,
        shardId: r.shardId as number,
        groupId: r.groupId as number,
        ...(typeof r.grantFingerprint === "string" ? { grantFingerprint: r.grantFingerprint } : {}),
      });
    }
    deletion.grantRoutings = routings;
  }

  if (op === "finalize") {
    const attestation = b.deleteAttestation;
    if (!attestation || typeof attestation !== "object" || Array.isArray(attestation)) {
      return { ok: false, code: "INVALID_DELETE_ATTESTATION" };
    }
    const deletedAt = (attestation as Record<string, unknown>).deletedAt;
    if (typeof deletedAt !== "string" || !Number.isFinite(Date.parse(deletedAt))) {
      return { ok: false, code: "INVALID_DELETE_ATTESTATION" };
    }
    deletion.deleteAttestation = { deletedAt };
  }

  return { ok: true, deletion };
}

/**
 * T8 finalize: identity rides signed URL segments. The raw captured
 * segments are decoded HERE (callers authenticate first, so malformed
 * percent-encoding never reaches decode pre-auth); a decode failure or a
 * decoded id failing the existing deletion validators is
 * INVALID_DELETION. Body ids, when present, must not contradict the path
 * (matching duplicates are simply ignored — path identity wins); the
 * attestation check and its INVALID_DELETE_ATTESTATION code are unchanged
 * from validateDeletionBody("finalize") by delegating to it with the
 * decoded ids substituted.
 */
export function validateFinalizeDeletionBody(
  body: unknown,
  mediaSegment: string,
  deletionSegment: string,
): { ok: true; deletion: DeletionBody } | { ok: false; code: string } {
  let mediaId: string;
  let deletionId: string;
  try {
    mediaId = decodeURIComponent(mediaSegment);
    deletionId = decodeURIComponent(deletionSegment);
  } catch {
    return { ok: false, code: "INVALID_DELETION" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, code: "INVALID_DELETION" };
  const b = body as Record<string, unknown>;
  if ("mediaId" in b && b.mediaId !== mediaId) return { ok: false, code: "INVALID_DELETION" };
  if ("deletionId" in b && b.deletionId !== deletionId) return { ok: false, code: "INVALID_DELETION" };
  return validateDeletionBody({ ...b, mediaId, deletionId }, "finalize");
}

/**
 * U-03 T9 drain-status: identity rides the signed URL segments (same
 * decode-after-auth posture as T8 finalize). The GET carries no body, so
 * there is no body identity to contradict the path; decoded ids are
 * checked by the existing drain validators. A decode failure or an
 * invalid decoded id is INVALID_DELETION.
 */
export function validateDrainStatusPath(
  mediaSegment: string,
  deletionSegment: string,
): { ok: true; deletion: DeletionBody } | { ok: false; code: string } {
  let mediaId: string;
  let deletionId: string;
  try {
    mediaId = decodeURIComponent(mediaSegment);
    deletionId = decodeURIComponent(deletionSegment);
  } catch {
    return { ok: false, code: "INVALID_DELETION" };
  }
  return validateDeletionBody({ mediaId, deletionId }, "drain");
}

export function isValidFileName(value: string): boolean {
  if (!value || value.length > 255 || value.includes("/") || value.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}
