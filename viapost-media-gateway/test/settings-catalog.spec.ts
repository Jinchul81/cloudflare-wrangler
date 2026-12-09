// P0-03 settings catalog (Gateway slice) — T01/T02/T03 + lease margin pair.
// Pure parser tests: no network, no DB, no env bindings. Synthetic fixture
// values only — these are NOT defaults and NOT production quotas (R04/T04).
import { describe, it, expect } from "vitest";
import {
  SETTINGS_CATALOG,
  ConfigError,
  parseSettingsCatalog,
  type ConfigErrorCode,
} from "../src/config/settings-catalog";

// Independent oracle: the 21 canonical names/units/kinds from the spec
// Settings table. Duplicated here on purpose so a catalog typo fails.
const EXPECTED_CATALOG: ReadonlyArray<{
  name: string;
  unit: string;
  kind: string;
  required: boolean;
}> = [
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

const POSITIVE_INTEGER_NAMES = EXPECTED_CATALOG.filter(
  (e) => e.kind === "positive_integer",
).map((e) => e.name);

// Fully-valid synthetic environment. Integer values are deliberately
// distinct per setting so any swapped mapping fails the T01 assertions.
// Lease is exactly max+300 (boundary pass for the cross-setting pair).
function validEnv(): Record<string, string> {
  return {
    DASHBOARD_GRANT_TTL_SECONDS: "1100",
    DASHBOARD_GRANT_RENEW_BEFORE_SECONDS: "100",
    PROVIDER_GRANT_TTL_SECONDS: "1200",
    PROVIDER_GRANT_RENEW_BEFORE_SECONDS: "200",
    BROWSER_CACHE_TTL_SECONDS: "300",
    READER_CACHE_TTL_SECONDS: "400",
    WORKERS_CACHE_MAX_OBJECT_SIZE_MB: "5.5",
    USER_DAILY_TRANSFER_LIMIT_MB: "6.25",
    MAX_DASHBOARD_STREAMS_PER_USER: "71",
    MAX_DASHBOARD_STREAMS_PER_MEDIA: "72",
    MAX_STREAM_DURATION_SECONDS: "610",
    STREAM_LEASE_TTL_SECONDS: "910",
    SETTLED_STREAM_ID_RETENTION_SECONDS: "620",
    USAGE_SYNC_BATCH_DELAY_SECONDS: "630",
    DAILY_USAGE_RETENTION_DAYS: "640",
    MEDIA_DELIVERY_MODE: "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "v-test-1",
    USAGE_SYNC_AUTO_RETRY: "false",
    OPS_LOG_RETENTION_DAYS: "650",
    SECURITY_LOG_RETENTION_DAYS: "660",
    DEBUG_GRANT_RENEWAL_LOG: "true",
  };
}

function expectConfigError(
  env: Record<string, string | undefined>,
  setting: string,
  code: ConfigErrorCode,
): ConfigError {
  let caught: unknown;
  try {
    parseSettingsCatalog(env);
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected ConfigError for ${setting}`).toBeInstanceOf(ConfigError);
  const err = caught as ConfigError;
  expect(err.setting).toBe(setting);
  expect(err.code).toBe(code);
  expect(err.message).toContain(setting);
  return err;
}

describe("P0-03-T01 catalog metadata (R01)", () => {
  it("T01: catalog lists exactly the 21 canonical names with unique names", () => {
    expect(SETTINGS_CATALOG).toHaveLength(21);
    const names = SETTINGS_CATALOG.map((e) => e.name);
    expect(new Set(names).size).toBe(21);
    expect(names).toEqual(EXPECTED_CATALOG.map((e) => e.name));
  });

  it("T01: every entry carries unit, kind and required flag matching the spec table", () => {
    expect(
      SETTINGS_CATALOG.map((e) => ({
        name: e.name,
        unit: e.unit,
        kind: e.kind,
        required: e.required,
      })),
    ).toEqual(EXPECTED_CATALOG);
  });

  it("T01: every setting parses from exactly its canonical name (distinct values)", () => {
    const parsed = parseSettingsCatalog(validEnv());
    expect(parsed.dashboardGrantTtlSeconds).toBe(1100);
    expect(parsed.dashboardGrantRenewBeforeSeconds).toBe(100);
    expect(parsed.providerGrantTtlSeconds).toBe(1200);
    expect(parsed.providerGrantRenewBeforeSeconds).toBe(200);
    expect(parsed.browserCacheTtlSeconds).toBe(300);
    expect(parsed.readerCacheTtlSeconds).toBe(400);
    expect(parsed.workersCacheMaxObjectSizeBytes).toBe(5_500_000);
    expect(parsed.userDailyTransferLimitBytes).toBe(6_250_000);
    expect(parsed.maxDashboardStreamsPerUser).toBe(71);
    expect(parsed.maxDashboardStreamsPerMedia).toBe(72);
    expect(parsed.maxStreamDurationSeconds).toBe(610);
    expect(parsed.streamLeaseTtlSeconds).toBe(910);
    expect(parsed.settledStreamIdRetentionSeconds).toBe(620);
    expect(parsed.usageSyncBatchDelaySeconds).toBe(630);
    expect(parsed.dailyUsageRetentionDays).toBe(640);
    expect(parsed.mediaDeliveryMode).toBe("CACHE_FIRST");
    expect(parsed.readerCacheSchemaVersion).toBe("v-test-1");
    expect(parsed.usageSyncAutoRetry).toBe(false);
    expect(parsed.opsLogRetentionDays).toBe(650);
    expect(parsed.securityLogRetentionDays).toBe(660);
    expect(parsed.debugGrantRenewalLog).toBe(true);
  });

  it("T01/R05: unrelated env keys are ignored (env-like record)", () => {
    const env = { ...validEnv(), UNRELATED_BINDING_LIKE_KEY: "whatever" };
    expect(parseSettingsCatalog(env).dashboardGrantTtlSeconds).toBe(1100);
  });

  it("T01/R05: parsing does not mutate the input record", () => {
    const env = validEnv();
    const before = { ...env };
    parseSettingsCatalog(env);
    expect(env).toEqual(before);
  });
});

describe("P0-03-T02 positive-integer validation (R02)", () => {
  for (const name of POSITIVE_INTEGER_NAMES) {
    it(`T02: ${name} missing -> missing`, () => {
      const env = validEnv();
      delete env[name];
      expectConfigError(env, name, "missing");
    });

    it(`T02: ${name} zero -> out_of_range (never unlimited/fallback)`, () => {
      expectConfigError({ ...validEnv(), [name]: "0" }, name, "out_of_range");
    });

    it(`T02: ${name} negative -> out_of_range`, () => {
      expectConfigError({ ...validEnv(), [name]: "-1" }, name, "out_of_range");
    });

    it(`T02: ${name} decimal/exponent/non-numeric/empty/padded -> malformed`, () => {
      for (const bad of ["1.5", "10.0", "1e3", "abc", "", " 10", "10 ", "+10", "0x10"]) {
        expectConfigError({ ...validEnv(), [name]: bad }, name, "malformed");
      }
    });

    it(`T02: ${name} above MAX_SAFE_INTEGER -> overflow`, () => {
      expectConfigError(
        { ...validEnv(), [name]: String(Number.MAX_SAFE_INTEGER + 1) },
        name,
        "overflow",
      );
      expectConfigError(
        { ...validEnv(), [name]: "99999999999999999999999" },
        name,
        "overflow",
      );
    });

    it(`T02: ${name} at MAX_SAFE_INTEGER parses exactly`, () => {
      const maxSafe = String(Number.MAX_SAFE_INTEGER);
      if (name === "MAX_STREAM_DURATION_SECONDS") {
        // Individually valid (== MAX_SAFE) but no lease can satisfy
        // lease >= max+300 within MAX_SAFE, so the pair fails instead.
        expectConfigError(
          {
            ...validEnv(),
            MAX_STREAM_DURATION_SECONDS: maxSafe,
            STREAM_LEASE_TTL_SECONDS: maxSafe,
          },
          "STREAM_LEASE_TTL_SECONDS",
          "cross_setting_violation",
        );
        return;
      }
      const env = { ...validEnv(), [name]: maxSafe };
      if (name !== "STREAM_LEASE_TTL_SECONDS") env.STREAM_LEASE_TTL_SECONDS = "910";
      const parsed = parseSettingsCatalog(env);
      expect(Object.values(parsed)).toContain(Number.MAX_SAFE_INTEGER);
    });
  }
});

describe("P0-03-T03 decimal-MB conversion (R02/R03)", () => {
  it("T03: exact conversions use integer arithmetic (x1,000,000)", () => {
    const cases: Array<[string, number]> = [
      ["0", 0],
      ["1", 1_000_000],
      ["1.5", 1_500_000],
      ["0.000001", 1],
      ["0.250000", 250_000],
      ["6.25", 6_250_000],
      // trailing zeros beyond 6dp that stay exact are accepted
      ["1.5000000", 1_500_000],
      ["2.0000000000", 2_000_000],
      // boundary: largest MB value whose byte conversion fits MAX_SAFE_INTEGER
      ["9007199254.740991", Number.MAX_SAFE_INTEGER],
    ];
    for (const [raw, bytes] of cases) {
      const parsed = parseSettingsCatalog({
        ...validEnv(),
        USER_DAILY_TRANSFER_LIMIT_MB: raw,
      });
      expect(parsed.userDailyTransferLimitBytes, raw).toBe(bytes);
    }
  });

  it("T03: zero MB is finite 0 bytes, never unlimited (null) and never a fallback", () => {
    const parsed = parseSettingsCatalog({
      ...validEnv(),
      USER_DAILY_TRANSFER_LIMIT_MB: "0.0",
      WORKERS_CACHE_MAX_OBJECT_SIZE_MB: "0",
    });
    expect(parsed.userDailyTransferLimitBytes).toBe(0);
    expect(typeof parsed.userDailyTransferLimitBytes).toBe("number");
    expect(parsed.workersCacheMaxObjectSizeBytes).toBe(0);
    expect(parsed.workersCacheMaxObjectSizeBytes).not.toBeNull();
  });

  it("T03: fraction finer than 6dp that is not exact in bytes -> malformed", () => {
    for (const bad of ["0.0000001", "1.0000001", "0.1234567"]) {
      expectConfigError(
        { ...validEnv(), USER_DAILY_TRANSFER_LIMIT_MB: bad },
        "USER_DAILY_TRANSFER_LIMIT_MB",
        "malformed",
      );
    }
  });

  it("T03: malformed decimal forms -> malformed (no float/exponent leniency)", () => {
    for (const bad of ["abc", "", "1e2", "1.2.3", ".5", "5.", " 1.5", "1.5 ", "+1.5", "0x10"]) {
      expectConfigError(
        { ...validEnv(), USER_DAILY_TRANSFER_LIMIT_MB: bad },
        "USER_DAILY_TRANSFER_LIMIT_MB",
        "malformed",
      );
    }
  });

  it("T03: negative decimal MB -> out_of_range", () => {
    for (const bad of ["-1", "-0.5"]) {
      expectConfigError(
        { ...validEnv(), USER_DAILY_TRANSFER_LIMIT_MB: bad },
        "USER_DAILY_TRANSFER_LIMIT_MB",
        "out_of_range",
      );
    }
  });

  it("T03: byte conversion one past MAX_SAFE_INTEGER -> overflow (never wraps)", () => {
    expectConfigError(
      { ...validEnv(), USER_DAILY_TRANSFER_LIMIT_MB: "9007199254.740992" },
      "USER_DAILY_TRANSFER_LIMIT_MB",
      "overflow",
    );
    expectConfigError(
      { ...validEnv(), USER_DAILY_TRANSFER_LIMIT_MB: "9999999999999" },
      "USER_DAILY_TRANSFER_LIMIT_MB",
      "overflow",
    );
  });

  it("T03: required decimal MB missing -> missing", () => {
    const env = validEnv();
    delete env.USER_DAILY_TRANSFER_LIMIT_MB;
    expectConfigError(env, "USER_DAILY_TRANSFER_LIMIT_MB", "missing");
  });
});

describe("P0-03 workers-cache ceiling: the one unset-allowed setting", () => {
  it("unset WORKERS_CACHE_MAX_OBJECT_SIZE_MB -> null (absence explicit, no gate)", () => {
    const env = validEnv();
    delete env.WORKERS_CACHE_MAX_OBJECT_SIZE_MB;
    const parsed = parseSettingsCatalog(env);
    expect(parsed.workersCacheMaxObjectSizeBytes).toBeNull();
  });

  it("present-but-invalid WORKERS_CACHE_MAX_OBJECT_SIZE_MB still fails loud", () => {
    for (const bad of ["abc", "", "-1", "0.0000001"]) {
      const code = bad === "-1" ? "out_of_range" : "malformed";
      expectConfigError(
        { ...validEnv(), WORKERS_CACHE_MAX_OBJECT_SIZE_MB: bad },
        "WORKERS_CACHE_MAX_OBJECT_SIZE_MB",
        code as ConfigErrorCode,
      );
    }
    expectConfigError(
      { ...validEnv(), WORKERS_CACHE_MAX_OBJECT_SIZE_MB: "9007199254.740992" },
      "WORKERS_CACHE_MAX_OBJECT_SIZE_MB",
      "overflow",
    );
  });
});

describe("P0-03-T02 enum / boolean / token validation (R02)", () => {
  it("MEDIA_DELIVERY_MODE accepts only CACHE_FIRST | R2_ONLY", () => {
    expect(
      parseSettingsCatalog({ ...validEnv(), MEDIA_DELIVERY_MODE: "R2_ONLY" })
        .mediaDeliveryMode,
    ).toBe("R2_ONLY");
    for (const bad of ["cache_first", "CACHE_ONLY", "", " CACHE_FIRST"]) {
      expectConfigError(
        { ...validEnv(), MEDIA_DELIVERY_MODE: bad },
        "MEDIA_DELIVERY_MODE",
        "malformed",
      );
    }
    const env = validEnv();
    delete env.MEDIA_DELIVERY_MODE;
    expectConfigError(env, "MEDIA_DELIVERY_MODE", "missing");
  });

  it("DEBUG_GRANT_RENEWAL_LOG strict boolean parse", () => {
    for (const raw of ["true", "TRUE", "True", "1"]) {
      expect(
        parseSettingsCatalog({ ...validEnv(), DEBUG_GRANT_RENEWAL_LOG: raw })
          .debugGrantRenewalLog,
        raw,
      ).toBe(true);
    }
    for (const raw of ["false", "FALSE", "0"]) {
      expect(
        parseSettingsCatalog({ ...validEnv(), DEBUG_GRANT_RENEWAL_LOG: raw })
          .debugGrantRenewalLog,
        raw,
      ).toBe(false);
    }
    for (const bad of ["yes", "", "2", " true"]) {
      expectConfigError(
        { ...validEnv(), DEBUG_GRANT_RENEWAL_LOG: bad },
        "DEBUG_GRANT_RENEWAL_LOG",
        "malformed",
      );
    }
    const env = validEnv();
    delete env.DEBUG_GRANT_RENEWAL_LOG;
    expectConfigError(env, "DEBUG_GRANT_RENEWAL_LOG", "missing");
  });

  it("USAGE_SYNC_AUTO_RETRY: enabling value -> policy rejection; malformed -> malformed", () => {
    for (const raw of ["true", "TRUE", "1"]) {
      expectConfigError(
        { ...validEnv(), USAGE_SYNC_AUTO_RETRY: raw },
        "USAGE_SYNC_AUTO_RETRY",
        "policy_rejected",
      );
    }
    for (const raw of ["false", "FALSE", "0"]) {
      expect(
        parseSettingsCatalog({ ...validEnv(), USAGE_SYNC_AUTO_RETRY: raw })
          .usageSyncAutoRetry,
        raw,
      ).toBe(false);
    }
    for (const bad of ["yes", "", "2"]) {
      expectConfigError(
        { ...validEnv(), USAGE_SYNC_AUTO_RETRY: bad },
        "USAGE_SYNC_AUTO_RETRY",
        "malformed",
      );
    }
    const env = validEnv();
    delete env.USAGE_SYNC_AUTO_RETRY;
    expectConfigError(env, "USAGE_SYNC_AUTO_RETRY", "missing");
  });

  it("READER_CACHE_SCHEMA_VERSION opaque non-empty token (format U-09 open)", () => {
    for (const ok of ["v1", "2026-01-cache", "x"]) {
      expect(
        parseSettingsCatalog({ ...validEnv(), READER_CACHE_SCHEMA_VERSION: ok })
          .readerCacheSchemaVersion,
        ok,
      ).toBe(ok);
    }
    for (const bad of ["", "   ", "has space", " padded "]) {
      expectConfigError(
        { ...validEnv(), READER_CACHE_SCHEMA_VERSION: bad },
        "READER_CACHE_SCHEMA_VERSION",
        "malformed",
      );
    }
    const env = validEnv();
    delete env.READER_CACHE_SCHEMA_VERSION;
    expectConfigError(env, "READER_CACHE_SCHEMA_VERSION", "missing");
  });
});

describe("P0-03-T02/T05 cross-setting pair (lease >= max + 300)", () => {
  it("lease exactly max+300 passes; lease above passes", () => {
    // validEnv fixture is already the exact boundary: 610 -> 910.
    expect(parseSettingsCatalog(validEnv()).streamLeaseTtlSeconds).toBe(910);
    expect(
      parseSettingsCatalog({
        ...validEnv(),
        MAX_STREAM_DURATION_SECONDS: "100",
        STREAM_LEASE_TTL_SECONDS: "401",
      }).streamLeaseTtlSeconds,
    ).toBe(401);
  });

  it("lease at max+299 -> typed cross-setting error naming the pair", () => {
    const err = expectConfigError(
      {
        ...validEnv(),
        MAX_STREAM_DURATION_SECONDS: "100",
        STREAM_LEASE_TTL_SECONDS: "399",
      },
      "STREAM_LEASE_TTL_SECONDS",
      "cross_setting_violation",
    );
    expect(err.message).toContain("MAX_STREAM_DURATION_SECONDS");
    expect(err.relatedSetting).toBe("MAX_STREAM_DURATION_SECONDS");
  });

  it("lease below max -> typed cross-setting error naming the pair", () => {
    const err = expectConfigError(
      {
        ...validEnv(),
        MAX_STREAM_DURATION_SECONDS: "500",
        STREAM_LEASE_TTL_SECONDS: "400",
      },
      "STREAM_LEASE_TTL_SECONDS",
      "cross_setting_violation",
    );
    expect(err.message).toContain("MAX_STREAM_DURATION_SECONDS");
  });
});
