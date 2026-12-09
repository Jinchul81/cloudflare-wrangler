// Slice 19 — settings wiring: env -> stream timing derivation (lease/max
// only). Slice 22 adds admissionInputsFromEnv (timing + dashboard
// ceilings). Pure helper tests: no HTTP, no env mutation, no bindings.
// Fixture values are synthetic test values, NOT defaults and NOT
// production quotas.
import { describe, it, expect } from "vitest";
import {
  ConfigError,
  admissionInputsFromEnv,
  streamTimingMsFromEnv,
} from "../src/config/settings-catalog";

// Fully-valid synthetic catalog env (all 21 settings). Lease/max are
// parameterised per case; every other value is a sane positive fixture.
function validEnv(overrides: Record<string, string> = {}): Record<string, string> {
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
    MAX_STREAM_DURATION_SECONDS: "600",
    STREAM_LEASE_TTL_SECONDS: "900",
    SETTLED_STREAM_ID_RETENTION_SECONDS: "620",
    USAGE_SYNC_BATCH_DELAY_SECONDS: "630",
    DAILY_USAGE_RETENTION_DAYS: "640",
    MEDIA_DELIVERY_MODE: "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "test-v1",
    USAGE_SYNC_AUTO_RETRY: "false",
    OPS_LOG_RETENTION_DAYS: "650",
    SECURITY_LOG_RETENTION_DAYS: "660",
    DEBUG_GRANT_RENEWAL_LOG: "false",
    ...overrides,
  };
}

function expectConfigError(
  env: Record<string, string | undefined>,
): ConfigError {
  let caught: unknown;
  try {
    streamTimingMsFromEnv(env);
  } catch (e) {
    caught = e;
  }
  expect(caught, "expected ConfigError").toBeInstanceOf(ConfigError);
  return caught as ConfigError;
}

function expectAdmissionConfigError(
  env: Record<string, string | undefined>,
): ConfigError {
  let caught: unknown;
  try {
    admissionInputsFromEnv(env);
  } catch (e) {
    caught = e;
  }
  expect(caught, "expected ConfigError").toBeInstanceOf(ConfigError);
  return caught as ConfigError;
}

describe("Slice 19 streamTimingMsFromEnv (full-catalog parse, lease/max only)", () => {
  it("valid env: lease=900/max=600 -> { leaseTtlMs: 900000, maxStreamDurationMs: 600000 }", () => {
    expect(streamTimingMsFromEnv(validEnv())).toEqual({
      leaseTtlMs: 900_000,
      maxStreamDurationMs: 600_000,
    });
  });

  it("distinct env values 1200/800 -> 1200000/800000 (no provisional-constant reuse)", () => {
    expect(
      streamTimingMsFromEnv(
        validEnv({
          STREAM_LEASE_TTL_SECONDS: "1200",
          MAX_STREAM_DURATION_SECONDS: "800",
        }),
      ),
    ).toEqual({ leaseTtlMs: 1_200_000, maxStreamDurationMs: 800_000 });
  });

  it("missing required timing var -> ConfigError naming it (no fallback)", () => {
    const env = validEnv();
    delete env.STREAM_LEASE_TTL_SECONDS;
    const err = expectConfigError(env);
    expect(err.setting).toBe("STREAM_LEASE_TTL_SECONDS");
    expect(err.code).toBe("missing");
    expect(err.message).toContain("STREAM_LEASE_TTL_SECONDS");
  });

  it("missing non-timing required var -> ConfigError naming it (full catalog is parsed)", () => {
    const env = validEnv();
    delete env.DASHBOARD_GRANT_TTL_SECONDS;
    const err = expectConfigError(env);
    expect(err.setting).toBe("DASHBOARD_GRANT_TTL_SECONDS");
    expect(err.code).toBe("missing");
    expect(err.message).toContain("DASHBOARD_GRANT_TTL_SECONDS");
  });

  it("pair violation lease < max+300 -> ConfigError naming the pair", () => {
    const err = expectConfigError(
      validEnv({
        STREAM_LEASE_TTL_SECONDS: "899",
        MAX_STREAM_DURATION_SECONDS: "600",
      }),
    );
    expect(err.setting).toBe("STREAM_LEASE_TTL_SECONDS");
    expect(err.code).toBe("cross_setting_violation");
    expect(err.relatedSetting).toBe("MAX_STREAM_DURATION_SECONDS");
    expect(err.message).toContain("STREAM_LEASE_TTL_SECONDS");
    expect(err.message).toContain("MAX_STREAM_DURATION_SECONDS");
  });
});

// Slice 22 — catalog dashboard ceilings wiring (P0-03 follow-on to slice 19).
describe("Slice 22 admissionInputsFromEnv (full-catalog parse, timing + ceilings)", () => {
  it("valid env: ceilings pass through exactly (1234/56, not fixture 71/72) with timing unchanged", () => {
    expect(
      admissionInputsFromEnv(
        validEnv({
          MAX_DASHBOARD_STREAMS_PER_USER: "1234",
          MAX_DASHBOARD_STREAMS_PER_MEDIA: "56",
        }),
      ),
    ).toEqual({
      leaseTtlMs: 900_000,
      maxStreamDurationMs: 600_000,
      maxDashboardStreamsPerUser: 1234,
      maxDashboardStreamsPerMedia: 56,
    });
  });

  it("missing MAX_DASHBOARD_STREAMS_PER_USER -> ConfigError naming it (no fallback)", () => {
    const env = validEnv();
    delete env.MAX_DASHBOARD_STREAMS_PER_USER;
    const err = expectAdmissionConfigError(env);
    expect(err.setting).toBe("MAX_DASHBOARD_STREAMS_PER_USER");
    expect(err.code).toBe("missing");
    expect(err.message).toContain("MAX_DASHBOARD_STREAMS_PER_USER");
  });

  it("zero MAX_DASHBOARD_STREAMS_PER_USER -> out_of_range ConfigError naming it", () => {
    const err = expectAdmissionConfigError(
      validEnv({ MAX_DASHBOARD_STREAMS_PER_USER: "0" }),
    );
    expect(err.setting).toBe("MAX_DASHBOARD_STREAMS_PER_USER");
    expect(err.code).toBe("out_of_range");
    expect(err.message).toContain("MAX_DASHBOARD_STREAMS_PER_USER");
  });
});
