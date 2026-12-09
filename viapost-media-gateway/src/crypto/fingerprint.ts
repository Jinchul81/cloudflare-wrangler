// Grant lookup fingerprint + request fingerprint (contract §7).
import { hmacPrefixedHex, sha256Hex, bytesToHex } from "./hash";

/** HMAC-SHA256(GRANT_LOOKUP_KEY, "viapost-grant-index-v1" || UUID) — hex. Raw UUID is never a primary key. */
export function grantLookupFingerprint(lookupKey: string, uuid: string): Promise<string> {
  return hmacPrefixedHex(lookupKey, "viapost-grant-index-v1", uuid);
}

/** Deterministic shard bucket for the Idempotency Index DO (depends only on UUID → version-independent). */
export async function idempotencyShardIndex(uuid: string, shardCount: number): Promise<number> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`viapost-grant-index-shard-v1${uuid}`));
  const view = new DataView(digest);
  return view.getUint32(0, false) % shardCount;
}

/** Shard = SHA-256(uuid bytes)[0..8] BE % shardCount (infrastructure prompt §7). UUID is canonical v4 ASCII. */
export async function calculateShard(uuid: string, shardCount: number): Promise<number> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(uuid));
  const view = new DataView(digest);
  const hi = view.getUint32(0, false);
  const lo = view.getUint32(4, false);
  const value = BigInt(hi) * 0x100000000n + BigInt(lo);
  return Number(value % BigInt(shardCount));
}

export interface GrantRequestMaterial {
  r2ObjectKey: string;
  deliveryFileName: string;
  fileSizeBytes: string;
  contentType: string;
  etag: string | null;
  accessMode: string;
  methods: string[];
  tenantId: string;
  providerId?: string | null;
  providerByteBudget?: string | null;
  /** Dashboard owner bound into the fingerprint: same UUID with a different owner is a 409. */
  authenticatedUserId?: string | null;
  mediaFileId: string;
  deliveryId: string;
  generation: number;
  /** Canonical JSON of the effective policy snapshot (or null). */
  policySnapshotCanonical: string | null;
  platformPolicyRevision: number | null;
  tenantPolicyVersion: number | null;
  effectivePolicyHash: string | null;
}

/**
 * SHA-256 hex over the canonical request payload. expiresAt is deliberately
 * excluded: Backend recomputes it per attempt, so it must not fork identity.
 * Any other difference (object, filename, size, policy…) ⇒ 409 on retry.
 */
export async function requestFingerprint(m: GrantRequestMaterial): Promise<string> {
  const canonical = canonicalJson({
    accessMode: m.accessMode,
    authenticatedUserId: m.authenticatedUserId ?? null,
    contentType: m.contentType,
    deliveryFileName: m.deliveryFileName,
    deliveryId: m.deliveryId,
    effectivePolicyHash: m.effectivePolicyHash,
    etag: m.etag,
    fileSizeBytes: m.fileSizeBytes,
    generation: m.generation,
    mediaFileId: m.mediaFileId,
    providerId: m.providerId ?? null,
    providerByteBudget: m.providerByteBudget ?? null,
    methods: [...m.methods].sort(),
    platformPolicyRevision: m.platformPolicyRevision,
    policySnapshot: m.policySnapshotCanonical ? JSON.parse(m.policySnapshotCanonical) : null,
    r2ObjectKey: m.r2ObjectKey,
    tenantId: m.tenantId,
    tenantPolicyVersion: m.tenantPolicyVersion,
  });
  return sha256Hex(new TextEncoder().encode(canonical));
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/** Effective-policy hash (contract §6.2.1): canonical JSON, "sha256:" + lowercase hex. */
export async function hashEffectivePolicy(effective: unknown): Promise<string> {
  return `sha256:${bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(effective)))))}`;
}
