// Shared types for the Gateway grant pipeline.

export type GrantStatus = "ACTIVE" | "EXPIRED" | "EXHAUSTED" | "BLOCKED" | "REVOKED" | "SUSPENDED" | "COMPLETED" | "SUPERSEDED";
export type BlockReason = "IP_LIMIT" | "BYTE_LIMIT" | "SUSPICIOUS_ACTIVITY" | "MANUAL_REVIEW";
export type GrantStateCode = "PENDING" | "COMPLETED";

export interface GrantBody {
  idempotencyKey: string;
  /** Canonical UUIDv4. Backends always send this; it is the only idempotency identity. */
  uuid?: string;
  mediaFileId: string;
  r2ObjectKey: string;
  deliveryFileName: string;
  fileSizeBytes: string;
  contentType: string;
  etag: string | null;
  expiresAt: string;
  accessMode: "PROVIDER_FETCH" | "DASHBOARD_PREVIEW" | "BEARER_DIRECT";
  methods: string[];
  deliveryId: string;
  generation: number;
  tenantId: string;
  providerId?: string | null;
  providerByteBudget?: string | null;
  /**
   * Dashboard owner (see GrantRecord). Optional today; Dashboard previews
   * fail closed without it. Add to Backend IssueGrantInput + Gateway
   * validateGrantBody/grant-service/fingerprint alongside this field.
   */
  authenticatedUserId?: string;
  /** V2: canonical owner UUID; falls back to authenticatedUserId. Required. */
  ownerUserId?: string;
  tenantPolicyVersion?: number;
  policyVersion?: number;
  platformPolicyRevision?: number;
  effectivePolicyHash?: string;
  effectivePolicy?: Record<string, unknown>;
  policySnapshot?: Record<string, unknown>;
}

export interface GrantRecord {
  requestFingerprint: string;
  grantFingerprint: string;
  uuid: string;
  expiresAt: string;
  tenantId: string;
  providerId?: string | null;
  providerByteBudget?: string | null;
  /**
   * Dashboard owner identity: UserAccessDO ID is per-user
   * (`user:{tenantId}:{authenticatedUserId}:access`). Absent today (Backend
   * `IssueGrantInput` has no such field) → dashboard previews FAIL CLOSED
   * (`DASHBOARD_USER_UNRESOLVED`) until the Backend ships it. NEVER derive
   * a "userId" from tenantId/mediaFileId/uuid (tenant-wide bucket sharing).
   */
  authenticatedUserId?: string;
  mediaFileId: string;
  r2ObjectKey: string;
  deliveryFileName: string;
  fileSizeBytes: string;
  contentType: string;
  etag: string | null;
  accessMode: string;
  methods: string[];
  deliveryId: string;
  generation: number;
  policySnapshotCanonical: string | null;
  status: GrantStatus;
  blockReason: BlockReason | null;
  updatedAt: number;
  /** N2-A (D4 renewal): signing KID that issued this grant. Immutable after
   *  creation; renewal reuses it (incl. VERIFY_ONLY-retained keys) without
   *  fresh signing. Absent on pre-N2-A records (legacy V1 replay). */
  issuanceKid?: number;
  /** N2-A: exact issued URL bytes, persisted atomically with the grant so
   *  renewal/Ensure replay returns them verbatim. Absent on legacy records. */
  issuedUrl?: string;
}

export interface AllocationResult {
  status: "COMPLETED" | "PENDING" | "CONFLICT";
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  url?: string;
  error?: string;
  /** B3: machine reason carried inside a RENEWAL_REFUSED conflict envelope. */
  errorReason?: string;
}

// --- P0-20 D-R2 deletion drain (Slice 234) ---
// Facade (MediaDeletionDO) RPC shapes use epoch-ms numbers; the HTTP/service
// layer ISO-formats tombstoneInstalledAt/drainedAt for the W1/W2 wire contract.
export type DeletionFenceState = "FENCED" | "DRAINING" | "DRAINED" | "FINALIZED";

export interface GrantRoutingRef {
  grantFingerprint?: string;
  grantUuid?: string;
  deliveryVersion: number;
  shardId: number;
  groupId: number;
}

export interface BeginDeletionAck {
  status: "FENCED";
  fenceGeneration: number;
  /** Epoch ms (facade clock); W1 HTTP ack carries the ISO-8601 rendering. */
  tombstoneInstalledAt: number;
  alreadyFenced: boolean;
}

export type BeginDeletionResult = BeginDeletionAck | { status: "MISMATCH" };

export type RegisterGrantResult = { status: "REGISTERED" | "EXISTS" | "FENCED" };

export type MarkFanoutCompleteResult = { status: "MARKED" | "MISMATCH" | "NOT_FOUND" };

export interface MediaDeletionFenceStatus {
  fenced: boolean;
  deletionId: string | null;
  fenceGeneration: number | null;
  state: DeletionFenceState | null;
  fanoutComplete: boolean;
}

/** Drain evidence kinds. "quiescence" is defined here but never emitted or
 *  accepted by this slice (pending a sibling Reader attestation slice). */
export type DrainEvidenceKind = "independence" | "quiescence";

export interface DrainEvidence {
  generation: number;
  seq: number;
  kind: DrainEvidenceKind;
  /** ISO-8601 at the service/wire level (Slice 229 W2); facade stores epoch ms. */
  drainedAt: string;
}

export type DrainStatusResult =
  | { kind: "COMPLETED"; fenceGeneration: number; evidence: DrainEvidence }
  | { kind: "PENDING"; fenceGeneration: number }
  | { kind: "NOT_FOUND" }
  | { kind: "MISMATCH" };

export interface LatchDrainedResult {
  status: "LATCHED" | "ALREADY_LATCHED" | "MISMATCH" | "NOT_FOUND";
  fenceGeneration: number | null;
  evidenceSeq: number | null;
  drainedAt: number | null;
}

export type FinalizeDeletionResult = {
  status: "FINALIZED" | "ALREADY_FINALIZED" | "MISMATCH" | "NOT_DRAINED" | "NOT_FOUND" | "INVALID_ATTESTATION";
};

export interface FinalizeDeletionAck {
  state: "FINALIZED";
  deletionId: string;
}

/** HTTP op suffixes for the three deletion routes (Slice 251, Task 4). */
export type DeletionOp = "begin" | "drain" | "finalize";

/** Backwards-compatible EnsureGrant response (Backend contract). */
export interface EnsureGrantResponse {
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

/** Validated W1/W2/W2b request body (wire DTO, Slice 229 §Worker Signal Contract). */
export interface DeletionBody {
  mediaId: string;
  deletionId: string;
  grantRoutings?: GrantRoutingRef[];
  deleteAttestation?: { deletedAt: string };
}
