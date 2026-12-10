// Runtime configuration (validated). Secrets (keyrings) live in crypto/keyring.ts.
// Contract §4 hostname/audience + infrastructure prompt §17 shard/group config.

export const SHARD_COUNT_BY_VERSION: Record<number, number> = {
  1: 1,
  2: 32,
  3: 64,
  4: 256,
  5: 1024,
};

export const DEFAULT_ACTIVE_DELIVERY_VERSION = 2;
// Retained versions are the EXPLICIT list of delivery versions whose
// Grants / settlement intents may still be live. The dispatcher sweeps
// Active + every Retained version, never a numeric lookback window.
// A version may be removed from this list ONLY after an operator has
// verified (a) all its Grants have expired AND (b) its pending
// settlement intents are empty — see versionsForDispatcher().
export const RETAINED_DELIVERY_VERSIONS = [1, 2, 3] as const;
export const DEFAULT_MAX_GRANTS_PER_GROUP = 64;
export const IDEMPOTENCY_INDEX_SHARDS = 32;

export interface GatewayEnv extends Record<string, unknown> {
  // Locally derived signing audience environment (local|staging|production); missing/unknown fails closed in authenticate().
  VIAPOST_MEDIA_ENVIRONMENT?: string;
  // Backend auth (keyring in keyring.ts)
  BACKEND_HMAC_KEYRING?: string;
  BACKEND_KEY_ID?: string;
  BACKEND_HMAC_SECRET?: string;
  BACKEND_HMAC_REVOKED_KEY_IDS?: string;

  // B10: OwnerMediaDO.alarm() usage-batch sync (read inside the DO; absent
  // = alarm sync is a safe no-op). Keyring accepts JSON-map or single secret.
  BACKEND_USAGE_BATCH_URL?: string;
  MEDIA_USAGE_BATCH_HMAC_KEYRING?: string;
  MEDIA_USAGE_BATCH_KEY_ID?: string;
  USAGE_SYNC_BATCH_DELAY_SECONDS?: string;

  // Grant signing (keyring in keyring.ts)
  GRANT_URL_SIGNING_KEYRING?: string;
  GRANT_SIGNING_KEY_ID?: string;
  GRANT_SIGNING_SECRET?: string;
  GRANT_URL_SIGNING_REVOKED_KEY_IDS?: string;
  GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS?: string;
  // B8: opt-in V2 binary grant-token issuance. Unset/"v1" = existing V1
  // issuance untouched; "v2" signs 68-byte binary U-02 tokens instead.
  GRANT_TOKEN_FORMAT?: "v1" | "v2";

  // Grant lookup (keyring, same rotation model as the other two)
  GRANT_LOOKUP_KEYRING?: string;
  GRANT_LOOKUP_KEY_ID?: string;
  GRANT_LOOKUP_KEY?: string;
  GRANT_LOOKUP_REVOKED_KEY_IDS?: string;

  // Public media hostname / audience (contract §4). Legacy PUBLIC_MEDIA_BASE_URL kept for migration.
  MEDIA_PUBLIC_HOSTNAME?: string;
  PUBLIC_MEDIA_BASE_URL?: string;
  MEDIA_ALLOWED_HOSTNAMES?: string;
  // Dev-smoke only (Slice 293): exact "1" admits strict loopback hosts at
  // the public gate. Never set in wrangler.jsonc; boot-only (--var) if at all.
  MEDIA_ALLOW_LOOPBACK_DEV?: string;

  MEDIA_READ_MODE?: string;
  // P0-12-R07 reader cache schema version (cache-key namespace segment).
  // Catalog-required opaque token (settings-catalog.ts); the segment-safe
  // charset + fail-closed validation lives in reader-service.ts
  // (buildReaderObjectPath). Production provisioning is an ops
  // prerequisite (wrangler untouched by Slice 23).
  READER_CACHE_SCHEMA_VERSION?: string;
  ACTIVE_DELIVERY_VERSION?: string;
  MAX_GRANT_TTL_SECONDS?: string;
  // B23/B25/B27 (V2 §6.9 Browser Cache Policy): outward `public, max-age=<this>, immutable`.
  BROWSER_CACHE_TTL_SECONDS?: string;
  AUTH_CLOCK_SKEW_SECONDS?: string;
  MAX_GRANTS_PER_GROUP?: string;
  CORS_ALLOWED_ORIGINS?: string;

  // D-REVOKE mid-stream poll (Slice 239 / Slice 227 T3; values owned
  // by T5 — wired through these env helpers so retuning never rewires
  // the predicate/pump seam).
  REVOCATION_POLL_BYTES?: string;
  REVOCATION_POLL_MS?: string;
  REVOCATION_GRACE_MS?: string;

  // DO namespaces (typed via wrangler types)
  IDEMPOTENCY_INDEX: DurableObjectNamespace;
  SHARD_ALLOCATOR: DurableObjectNamespace;
  GRANT_GROUP: DurableObjectNamespace;
  TENANT_QUOTA: DurableObjectNamespace;
  USER_ACCESS: DurableObjectNamespace;
  OWNER_MEDIA: DurableObjectNamespace;
  REVOCATION_STORE: DurableObjectNamespace;
  MEDIA_DELETION: DurableObjectNamespace;

  MEDIA_READER: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export function publicHostname(env: GatewayEnv): string {
  if (env.MEDIA_PUBLIC_HOSTNAME) return env.MEDIA_PUBLIC_HOSTNAME;
  if (env.PUBLIC_MEDIA_BASE_URL) {
    try {
      return new URL(env.PUBLIC_MEDIA_BASE_URL).hostname;
    } catch {
      // fall through
    }
  }
  return "media.viapost.net";
}

export function allowedHostnames(env: GatewayEnv): Set<string> {
  const raw = env.MEDIA_ALLOWED_HOSTNAMES;
  if (raw) return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return new Set([publicHostname(env).toLowerCase()]);
}

/** Local-dev loopback allowance (Slice 293): exact "1" only — no trim, no
 *  truthy coercion. Absent in production (never set in wrangler.jsonc). */
export function allowLoopbackDev(env: GatewayEnv): boolean {
  return env.MEDIA_ALLOW_LOOPBACK_DEV === "1";
}

const LOOPBACK_DEV_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Strict loopback-host predicate (Slice 293): exact set membership only —
 * NOT 127/8, no suffix matching. Bracket normalization is load-bearing:
 * `url.hostname` for IPv6 loopback is `"[::1]"` (brackets included, proven
 * in the Slice 294 spike), while the set holds `"::1"`; strip surrounding
 * `[]` if present, then exact-match. Kept separate from
 * `allowedHostnames()` above, which stays pure (pin 13b).
 */
export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const bare = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return LOOPBACK_DEV_HOSTNAMES.has(bare);
}

export function activeDeliveryVersion(env: GatewayEnv): number {
  const v = Number(env.ACTIVE_DELIVERY_VERSION ?? DEFAULT_ACTIVE_DELIVERY_VERSION);
  return SHARD_COUNT_BY_VERSION[v] ? v : DEFAULT_ACTIVE_DELIVERY_VERSION;
}

/**
 * Dispatcher version sweep (P0-B, retained versions): version rotation is
 * not atomic cleanup — a v2 Grant that was issued and renewed by a
 * client can still stream after v3 becomes active. A settlement intent
 * written by v2 (or a Tenant reservation in progress) must be settled
 * even after the active version changes. The dispatcher therefore walks:
 * Active version + every version in RETAINED_DELIVERY_VERSIONS (an
 * explicit list, NOT a numeric lookback window). A version may be
 * removed from RETAINED_DELIVERY_VERSIONS only after an operator has
 * verified (a) all its Grants have expired AND (b) its pending
 * settlement intents are empty. The sweep never deletes a Grant or a
 * Tenant reservation.
 *
 * Safety note on lookback windows: with versions up to v5 (shards
 * 1/32/64/256/1024), a lookback of N only guarantees versions in
 * [active-N, active]. If the active version advances beyond the
 * lookback (e.g. v5 active with lookback 3 → v2..v5, dropping v1), a
 * v1 Grant/intent would be silently missed. The explicit
 * RETAINED_DELIVERY_VERSIONS list avoids this: retention is a declared
 * operational decision, not an arithmetic accident of the active
 * version number.
 */
export function versionsForDispatcher(env: GatewayEnv): number[] {
  const active = activeDeliveryVersion(env);
  const set = new Set<number>([active, ...RETAINED_DELIVERY_VERSIONS]);
  // Only versions with a known shard count are sweepable.
  for (const v of [...set]) {
    if (!SHARD_COUNT_BY_VERSION[v]) set.delete(v);
  }
  return [...set].sort((a, b) => b - a);
}

export function readPositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Invalid positive integer config: ${value}`);
  return parsed;
}

export function maxGrantTtlSeconds(env: GatewayEnv): number {
  return readPositiveInt(env.MAX_GRANT_TTL_SECONDS, 7200);
}

/** B23 (V2 §6.9): Browser Cache TTL for outward public media responses.
 *  Production & staging = 14400 (4 hours) via wrangler vars. */
export function browserCacheTtlSeconds(env: GatewayEnv): number {
  return readPositiveInt(env.BROWSER_CACHE_TTL_SECONDS, 14400);
}

export function authClockSkewSeconds(env: GatewayEnv): number {
  return readPositiveInt(env.AUTH_CLOCK_SKEW_SECONDS, 300);
}

export function maxGrantsPerGroup(env: GatewayEnv): number {
  return readPositiveInt(env.MAX_GRANTS_PER_GROUP, DEFAULT_MAX_GRANTS_PER_GROUP);
}

/** D-REVOKE poll byte threshold (Slice 239): predicate is due once
 *  bytes-since-last-check reaches this. Default 1 MiB (1048576). */
export function revocationPollBytes(env: GatewayEnv): number {
  return readPositiveInt(env.REVOCATION_POLL_BYTES, 1024 * 1024);
}

/** D-REVOKE poll time threshold (Slice 239): predicate is due once
 *  elapsed-since-last-check reaches this. Default 1000 ms. */
export function revocationPollMs(env: GatewayEnv): number {
  return readPositiveInt(env.REVOCATION_POLL_MS, 1000);
}

/** D-REVOKE revalidation grace (Slice 239 wiring; the bounded-grace
 *  state machine that consumes it is Slice 227 T4). Default 5000 ms. */
export function revocationGraceMs(env: GatewayEnv): number {
  return readPositiveInt(env.REVOCATION_GRACE_MS, 5000);
}
