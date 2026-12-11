// P0-03 settings catalog — Gateway slice (standalone module, not wired).
//
// Canonical names, units and kinds come from the P0-03 spec Settings
// table. This module declares NO defaults and NO per-setting ranges
// beyond the positivity rule below and the one evidenced cross-setting
// constraint (lease safety margin): exact ranges remain unset until
// their owning decisions land (U-07/U-08/U-13). It contains no secret
// material and no production quota value (R04).
//
// Parse-failure rule (R02): fail loud with a typed ConfigError naming
// the setting. Nothing falls back to a default or substitutes a value.
// Codes distinguish missing / malformed / out_of_range / overflow, plus
// policy_rejected (USAGE_SYNC_AUTO_RETRY enabling value) and
// cross_setting_violation (lease vs max-duration pair).
//
// Format rules (strict, canonical only — no trimming, no leniency):
// - positive integers: /^-?\d+$/ parsed via BigInt; decimals, exponents,
//   signs other than '-', whitespace, hex and empty are malformed;
//   value < 1 (zero or negative) is out_of_range; > MAX_SAFE_INTEGER
//   is overflow. Leading zeros are accepted (unambiguous value).
// - decimal MB: /^-?\d+(\.\d+)?$/ converted to bytes by exact integer
//   (BigInt) arithmetic x1,000,000 — never float multiplication. A
//   fraction finer than 6dp is malformed unless every extra digit is
//   '0' (still exact). Negative is out_of_range; byte conversion past
//   MAX_SAFE_INTEGER is overflow. Zero MB is the finite value 0 bytes,
//   never unlimited (U-07 representation is not invented here).
// - booleans: true/false/1/0 case-insensitive only.
// - enum: MEDIA_DELIVERY_MODE is exactly CACHE_FIRST | R2_ONLY.
// - schema version: opaque single non-empty token, no whitespace
//   (version format itself is U-09-open; none is invented here).
//
// The one unset-allowed setting is WORKERS_CACHE_MAX_OBJECT_SIZE_MB
// (slice-11 semantics: unset = no gate). Absence is explicit `null`;
// a present-but-invalid value (including empty string) still fails.
// Every other setting is required; absence is a missing error.
//
// Note: this strict empty-is-malformed rule intentionally differs from
// the Reader slice's resolveCacheThreshold, which treats "" as unset
// and non-positive as invalid. Unifying the two is follow-up scope.

export type SettingName =
  | "DASHBOARD_GRANT_TTL_SECONDS"
  | "DASHBOARD_GRANT_RENEW_BEFORE_SECONDS"
  | "PROVIDER_GRANT_TTL_SECONDS"
  | "PROVIDER_GRANT_RENEW_BEFORE_SECONDS"
  | "BROWSER_CACHE_TTL_SECONDS"
  | "READER_CACHE_TTL_SECONDS"
  | "WORKERS_CACHE_MAX_OBJECT_SIZE_MB"
  | "USER_DAILY_TRANSFER_LIMIT_MB"
  | "MAX_DASHBOARD_STREAMS_PER_USER"
  | "MAX_DASHBOARD_STREAMS_PER_MEDIA"
  | "MAX_STREAM_DURATION_SECONDS"
  | "STREAM_LEASE_TTL_SECONDS"
  | "SETTLED_STREAM_ID_RETENTION_SECONDS"
  | "USAGE_SYNC_BATCH_DELAY_SECONDS"
  | "DAILY_USAGE_RETENTION_DAYS"
  | "MEDIA_DELIVERY_MODE"
  | "READER_CACHE_SCHEMA_VERSION"
  | "USAGE_SYNC_AUTO_RETRY"
  | "OPS_LOG_RETENTION_DAYS"
  | "SECURITY_LOG_RETENTION_DAYS"
  | "DEBUG_GRANT_RENEWAL_LOG";

export type SettingKind =
  | "positive_integer"
  | "decimal_mb"
  | "enum"
  | "boolean"
  | "opaque_token";

export type SettingUnit =
  | "seconds"
  | "streams"
  | "days"
  | "decimal_mb"
  | "enum"
  | "boolean"
  | "version";

export interface SettingsCatalogEntry {
  name: SettingName;
  unit: SettingUnit;
  kind: SettingKind;
  required: boolean;
}

export const SETTINGS_CATALOG: readonly SettingsCatalogEntry[] = [
  { name: "DASHBOARD_GRANT_TTL_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "DASHBOARD_GRANT_RENEW_BEFORE_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "PROVIDER_GRANT_TTL_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "PROVIDER_GRANT_RENEW_BEFORE_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "BROWSER_CACHE_TTL_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "READER_CACHE_TTL_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "WORKERS_CACHE_MAX_OBJECT_SIZE_MB", unit: "decimal_mb", kind: "decimal_mb", required: false },
  { name: "USER_DAILY_TRANSFER_LIMIT_MB", unit: "decimal_mb", kind: "decimal_mb", required: true },
  { name: "MAX_DASHBOARD_STREAMS_PER_USER", unit: "streams", kind: "positive_integer", required: true },
  { name: "MAX_DASHBOARD_STREAMS_PER_MEDIA", unit: "streams", kind: "positive_integer", required: true },
  { name: "MAX_STREAM_DURATION_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "STREAM_LEASE_TTL_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "SETTLED_STREAM_ID_RETENTION_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "USAGE_SYNC_BATCH_DELAY_SECONDS", unit: "seconds", kind: "positive_integer", required: true },
  { name: "DAILY_USAGE_RETENTION_DAYS", unit: "days", kind: "positive_integer", required: true },
  { name: "MEDIA_DELIVERY_MODE", unit: "enum", kind: "enum", required: true },
  { name: "READER_CACHE_SCHEMA_VERSION", unit: "version", kind: "opaque_token", required: true },
  { name: "USAGE_SYNC_AUTO_RETRY", unit: "boolean", kind: "boolean", required: true },
  { name: "OPS_LOG_RETENTION_DAYS", unit: "days", kind: "positive_integer", required: true },
  { name: "SECURITY_LOG_RETENTION_DAYS", unit: "days", kind: "positive_integer", required: true },
  { name: "DEBUG_GRANT_RENEWAL_LOG", unit: "boolean", kind: "boolean", required: true },
];

export type MediaDeliveryMode = "CACHE_FIRST" | "R2_ONLY";

// §7.11 relation evidenced in the P0-10 timeline slice:
// STREAM_LEASE_TTL_SECONDS >= MAX_STREAM_DURATION_SECONDS + 300.
// A relational margin, not a default value or a quota.
export const LEASE_SAFETY_MARGIN_SECONDS = 300;

export type ConfigErrorCode =
  | "missing"
  | "malformed"
  | "out_of_range"
  | "overflow"
  | "policy_rejected"
  | "cross_setting_violation";

export class ConfigError extends Error {
  readonly setting: SettingName;
  readonly code: ConfigErrorCode;
  readonly relatedSetting?: SettingName;

  constructor(
    setting: SettingName,
    code: ConfigErrorCode,
    message: string,
    relatedSetting?: SettingName,
  ) {
    super(message);
    this.name = "ConfigError";
    this.setting = setting;
    this.code = code;
    this.relatedSetting = relatedSetting;
  }
}

export interface ParsedSettingsCatalog {
  dashboardGrantTtlSeconds: number;
  dashboardGrantRenewBeforeSeconds: number;
  providerGrantTtlSeconds: number;
  providerGrantRenewBeforeSeconds: number;
  browserCacheTtlSeconds: number;
  readerCacheTtlSeconds: number;
  /** Bytes after exact decimal conversion; null only when unset. */
  workersCacheMaxObjectSizeBytes: number | null;
  /** Bytes after exact decimal conversion; 0 is finite, never unlimited. */
  userDailyTransferLimitBytes: number;
  maxDashboardStreamsPerUser: number;
  maxDashboardStreamsPerMedia: number;
  maxStreamDurationSeconds: number;
  streamLeaseTtlSeconds: number;
  settledStreamIdRetentionSeconds: number;
  usageSyncBatchDelaySeconds: number;
  dailyUsageRetentionDays: number;
  mediaDeliveryMode: MediaDeliveryMode;
  readerCacheSchemaVersion: string;
  /** Only false is admissible; an enabling value is policy_rejected. */
  usageSyncAutoRetry: false;
  opsLogRetentionDays: number;
  securityLogRetentionDays: number;
  debugGrantRenewalLog: boolean;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const INTEGER_RE = /^-?\d+$/;
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const TOKEN_RE = /^\S+$/;

function missing(name: SettingName): ConfigError {
  return new ConfigError(name, "missing", `${name}: missing required setting`);
}

function malformed(name: SettingName, detail: string): ConfigError {
  return new ConfigError(name, "malformed", `${name}: malformed value (${detail})`);
}

function requiredRaw(
  env: Readonly<Record<string, string | undefined>>,
  name: SettingName,
): string {
  const raw = env[name];
  if (raw === undefined) throw missing(name);
  return raw;
}

function parsePositiveInteger(name: SettingName, raw: string): number {
  if (!INTEGER_RE.test(raw)) {
    throw malformed(name, "expected a canonical integer");
  }
  const value = BigInt(raw);
  if (value > MAX_SAFE) {
    throw new ConfigError(
      name,
      "overflow",
      `${name}: integer exceeds Number.MAX_SAFE_INTEGER`,
    );
  }
  if (value < 1n) {
    throw new ConfigError(
      name,
      "out_of_range",
      `${name}: must be >= 1 (zero is never unlimited)`,
    );
  }
  return Number(value);
}

function parseDecimalMbToBytes(name: SettingName, raw: string): number {
  if (!DECIMAL_RE.test(raw)) {
    throw malformed(name, "expected a canonical decimal MB value");
  }
  if (raw.startsWith("-")) {
    throw new ConfigError(
      name,
      "out_of_range",
      `${name}: decimal MB value must not be negative`,
    );
  }
  const dot = raw.indexOf(".");
  const intPart = dot === -1 ? raw : raw.slice(0, dot);
  let fracPart = dot === -1 ? "" : raw.slice(dot + 1);
  if (fracPart.length > 6) {
    // Exact only when every digit beyond the 6th place is '0'.
    if (!/^0+$/.test(fracPart.slice(6))) {
      throw malformed(name, "fraction finer than 6 decimal places is not exact in bytes");
    }
    fracPart = fracPart.slice(0, 6);
  }
  const bytes =
    BigInt(intPart) * 1_000_000n + BigInt(fracPart.padEnd(6, "0"));
  if (bytes > MAX_SAFE) {
    throw new ConfigError(
      name,
      "overflow",
      `${name}: decimal MB byte conversion exceeds Number.MAX_SAFE_INTEGER`,
    );
  }
  return Number(bytes);
}

function parseBoolean(name: SettingName, raw: string): boolean {
  const lowered = raw.toLowerCase();
  if (lowered === "true" || lowered === "1") return true;
  if (lowered === "false" || lowered === "0") return false;
  throw malformed(name, "expected true/false/1/0");
}

function parseMediaDeliveryMode(name: SettingName, raw: string): MediaDeliveryMode {
  if (raw === "CACHE_FIRST" || raw === "R2_ONLY") return raw;
  throw malformed(name, "expected CACHE_FIRST or R2_ONLY");
}

function parseOpaqueToken(name: SettingName, raw: string): string {
  if (!TOKEN_RE.test(raw)) {
    throw malformed(name, "expected a non-empty token without whitespace");
  }
  return raw;
}

/**
 * Validate an env-like string record against the P0-03 catalog.
 * Pure: no I/O, no mutation of the input, no defaults substituted.
 * Throws ConfigError on the first invalid setting (catalog order);
 * the lease/max cross-setting pair is checked after all individual
 * settings parse. Unrelated keys in the record are ignored.
 */
const catalogCache = new WeakMap<object, { fingerprint: string; parsed: ParsedSettingsCatalog }>();

function catalogFingerprint(env: Readonly<Record<string, string | undefined>>): string {
  return SETTINGS_CATALOG.map((e) => {
    const v = env[e.name];
    return v === undefined ? "\u0000<unset>" : `\u0000${v.length}:${v}`;
  }).join("");
}

export function parseSettingsCatalog(
  env: Readonly<Record<string, string | undefined>>,
): ParsedSettingsCatalog {
  const cacheable = (typeof env === "object" && env !== null) || typeof env === "function";
  if (!cacheable) return parseSettingsCatalogUncached(env);
  const fingerprint = catalogFingerprint(env);
  const hit = catalogCache.get(env as object);
  if (hit && hit.fingerprint === fingerprint) return { ...hit.parsed };
  const parsed = parseSettingsCatalogUncached(env);
  catalogCache.set(env as object, { fingerprint, parsed });
  return { ...parsed };
}

function parseSettingsCatalogUncached(
  env: Readonly<Record<string, string | undefined>>,
): ParsedSettingsCatalog {
  const positiveInt = (name: SettingName): number =>
    parsePositiveInteger(name, requiredRaw(env, name));

  // Parsed strictly in catalog order so the first error is deterministic.
  const dashboardGrantTtlSeconds = positiveInt("DASHBOARD_GRANT_TTL_SECONDS");
  const dashboardGrantRenewBeforeSeconds = positiveInt(
    "DASHBOARD_GRANT_RENEW_BEFORE_SECONDS",
  );
  const providerGrantTtlSeconds = positiveInt("PROVIDER_GRANT_TTL_SECONDS");
  const providerGrantRenewBeforeSeconds = positiveInt(
    "PROVIDER_GRANT_RENEW_BEFORE_SECONDS",
  );
  const browserCacheTtlSeconds = positiveInt("BROWSER_CACHE_TTL_SECONDS");
  const readerCacheTtlSeconds = positiveInt("READER_CACHE_TTL_SECONDS");

  const workersRaw = env.WORKERS_CACHE_MAX_OBJECT_SIZE_MB;
  const workersCacheMaxObjectSizeBytes =
    workersRaw === undefined
      ? null
      : parseDecimalMbToBytes("WORKERS_CACHE_MAX_OBJECT_SIZE_MB", workersRaw);

  const userDailyTransferLimitBytes = parseDecimalMbToBytes(
    "USER_DAILY_TRANSFER_LIMIT_MB",
    requiredRaw(env, "USER_DAILY_TRANSFER_LIMIT_MB"),
  );

  const maxDashboardStreamsPerUser = positiveInt("MAX_DASHBOARD_STREAMS_PER_USER");
  const maxDashboardStreamsPerMedia = positiveInt("MAX_DASHBOARD_STREAMS_PER_MEDIA");
  const maxStreamDurationSeconds = positiveInt("MAX_STREAM_DURATION_SECONDS");
  const streamLeaseTtlSeconds = positiveInt("STREAM_LEASE_TTL_SECONDS");
  const settledStreamIdRetentionSeconds = positiveInt(
    "SETTLED_STREAM_ID_RETENTION_SECONDS",
  );
  const usageSyncBatchDelaySeconds = positiveInt("USAGE_SYNC_BATCH_DELAY_SECONDS");
  const dailyUsageRetentionDays = positiveInt("DAILY_USAGE_RETENTION_DAYS");

  const mediaDeliveryMode = parseMediaDeliveryMode(
    "MEDIA_DELIVERY_MODE",
    requiredRaw(env, "MEDIA_DELIVERY_MODE"),
  );

  const readerCacheSchemaVersion = parseOpaqueToken(
    "READER_CACHE_SCHEMA_VERSION",
    requiredRaw(env, "READER_CACHE_SCHEMA_VERSION"),
  );

  if (
    parseBoolean(
      "USAGE_SYNC_AUTO_RETRY",
      requiredRaw(env, "USAGE_SYNC_AUTO_RETRY"),
    )
  ) {
    throw new ConfigError(
      "USAGE_SYNC_AUTO_RETRY",
      "policy_rejected",
      "USAGE_SYNC_AUTO_RETRY: automatic retry must be disabled (policy invariant)",
    );
  }

  const opsLogRetentionDays = positiveInt("OPS_LOG_RETENTION_DAYS");
  const securityLogRetentionDays = positiveInt("SECURITY_LOG_RETENTION_DAYS");
  const debugGrantRenewalLog = parseBoolean(
    "DEBUG_GRANT_RENEWAL_LOG",
    requiredRaw(env, "DEBUG_GRANT_RENEWAL_LOG"),
  );

  const parsed: ParsedSettingsCatalog = {
    dashboardGrantTtlSeconds,
    dashboardGrantRenewBeforeSeconds,
    providerGrantTtlSeconds,
    providerGrantRenewBeforeSeconds,
    browserCacheTtlSeconds,
    readerCacheTtlSeconds,
    workersCacheMaxObjectSizeBytes,
    userDailyTransferLimitBytes,
    maxDashboardStreamsPerUser,
    maxDashboardStreamsPerMedia,
    maxStreamDurationSeconds,
    streamLeaseTtlSeconds,
    settledStreamIdRetentionSeconds,
    usageSyncBatchDelaySeconds,
    dailyUsageRetentionDays,
    mediaDeliveryMode,
    readerCacheSchemaVersion,
    usageSyncAutoRetry: false,
    opsLogRetentionDays,
    securityLogRetentionDays,
    debugGrantRenewalLog,
  };

  if (
    BigInt(parsed.streamLeaseTtlSeconds) <
    BigInt(parsed.maxStreamDurationSeconds) + BigInt(LEASE_SAFETY_MARGIN_SECONDS)
  ) {
    throw new ConfigError(
      "STREAM_LEASE_TTL_SECONDS",
      "cross_setting_violation",
      `STREAM_LEASE_TTL_SECONDS must be >= MAX_STREAM_DURATION_SECONDS + ${LEASE_SAFETY_MARGIN_SECONDS} (lease safety margin)`,
      "MAX_STREAM_DURATION_SECONDS",
    );
  }

  return parsed;
}

export interface StreamTimingMs {
  leaseTtlMs: number;
  maxStreamDurationMs: number;
}

export interface AdmissionInputs {
  leaseTtlMs: number;
  maxStreamDurationMs: number;
  maxDashboardStreamsPerUser: number;
  maxDashboardStreamsPerMedia: number;
}

/**
 * Admission wiring derivation (Slice 19 timing + Slice 22 ceilings):
 * parse the FULL catalog ONCE (fail-loud — ConfigError propagates
 * unchanged, never a default substituted) and narrow it to the four
 * values the Gateway admission path consumes: lease/max timing
 * (seconds -> milliseconds) plus the two dashboard stream ceilings
 * (pass-through counts). Pure: no I/O, no mutation of the input. All
 * other parsed settings are intentionally not consumed here (their
 * wiring slices own them; the daily transfer limit stays unwired
 * until U-07).
 */
export function admissionInputsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): AdmissionInputs {
  const parsed = parseSettingsCatalog(env);
  return {
    leaseTtlMs: parsed.streamLeaseTtlSeconds * 1000,
    maxStreamDurationMs: parsed.maxStreamDurationSeconds * 1000,
    maxDashboardStreamsPerUser: parsed.maxDashboardStreamsPerUser,
    maxDashboardStreamsPerMedia: parsed.maxDashboardStreamsPerMedia,
  };
}

/**
 * Slice 34 helper (P0-19-R05/T05): derive DEBUG_GRANT_RENEWAL_LOG from
 * the canonical FULL-catalog parse — the same derivation contract as
 * admissionInputsFromEnv. ConfigError (missing/malformed) propagates
 * unchanged: an invalid/missing toggle FAILS LOUD and is never
 * silently defaulted to on or off. Coupling consequence (accepted,
 * documented): because the full catalog is parsed, a missing/invalid
 * UNRELATED required setting also fails this derivation — the same
 * fail-loud posture the admission path already applies (it 503s on
 * any catalog error, Slice 19/22). A deployment missing any required
 * catalog var is already non-functional for delivery, so gating
 * grant issuance on the same parse adds no new failure class, only
 * the same loud failure on the issuance path. Production default
 * stays OFF only via explicit provisioning (catalog-required forces
 * an explicit value pre-deploy; wrangler.jsonc is untouched here).
 */
export function debugGrantRenewalLogFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return parseSettingsCatalog(env).debugGrantRenewalLog;
}

/**
 * Slice 19 helper, identical contract: the timing subset of
 * admissionInputsFromEnv. Implemented as a wrapper over the shared
 * core so admission pays exactly one full-catalog parse while the
 * slice-19 return shape (only the two timing fields) is unchanged.
 */
export function streamTimingMsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): StreamTimingMs {
  const { leaseTtlMs, maxStreamDurationMs } = admissionInputsFromEnv(env);
  return { leaseTtlMs, maxStreamDurationMs };
}
