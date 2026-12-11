// Runtime configuration (validated). Secrets (keyrings) live in crypto/keyring.ts.
// Contract §4 hostname/audience + infrastructure prompt §17 shard/group config.

export const DEFAULT_ACTIVE_DELIVERY_VERSION = 2;
export const DEFAULT_MAX_GRANTS_PER_GROUP = 64;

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
  OWNER_MEDIA: DurableObjectNamespace;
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
