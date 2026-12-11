// Slice 34 — P0-19-R05/T05: DEBUG_GRANT_RENEWAL_LOG consumer.
//
// Harness note (stated per brief): vitest.config.mts pins
// DEBUG_GRANT_RENEWAL_LOG="false" in bindings for the whole pool, and
// the SELF worker's env cannot be overridden per-file here. So:
//   - ON / OFF emission and invalid-value fail-closed are tested at
//     the helper layer with stub env records (Slice 23 precedent:
//     reader-service env tests call the service layer directly), and
//   - the OFF arm is additionally tested end-to-end via SELF grant
//     issuance (pinned false binding): normal flow succeeds and no
//     debug event is emitted.
// The handler composes the helpers exactly as the invalid-composition
// test below does (derive BEFORE side effects; ConfigError -> 503
// CONFIG_ERROR, mirroring the admission block in src/index.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import {
  ConfigError,
  debugGrantRenewalLogFromEnv,
} from "../src/config/settings-catalog";
import { emitGrantRenewalDebugLog } from "../src/observability/grant-debug-log";

// Fully-valid synthetic catalog env (all 21 settings; same fixture
// values as settings-wiring.spec.ts — test-only, not production quotas).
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

const DEBUG_EVENT_FIELDS = {
  status: 200,
  outcome: "GRANT_DEBUG_RENEWAL",
  deliveryVersion: 2,
  accessMode: "PROVIDER_FETCH",
  tenantRef: "tenant-slice34",
  durationMs: 7,
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slice 34 debugGrantRenewalLogFromEnv (canonical full-catalog derivation)", () => {
  it("true -> true, false -> false (no default substituted)", () => {
    expect(debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "true" }))).toBe(true);
    expect(debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "1" }))).toBe(true);
    expect(debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "false" }))).toBe(false);
    expect(debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "0" }))).toBe(false);
  });

  it.each(["yes", "2"])("invalid toggle %j -> ConfigError naming DEBUG_GRANT_RENEWAL_LOG (fail loud, never silently enable/disable)", (bad) => {
    let caught: unknown;
    try {
      debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: bad }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const err = caught as ConfigError;
    expect(err.setting).toBe("DEBUG_GRANT_RENEWAL_LOG");
    expect(err.code).toBe("malformed");
    expect(err.message).not.toContain(bad);
  });

  it("missing toggle -> ConfigError (missing), never a default", () => {
    const env = validEnv();
    delete env.DEBUG_GRANT_RENEWAL_LOG;
    let caught: unknown;
    try {
      debugGrantRenewalLogFromEnv(env);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).setting).toBe("DEBUG_GRANT_RENEWAL_LOG");
    expect((caught as ConfigError).code).toBe("missing");
  });

  it("full-catalog coupling (documented): missing unrelated required var also fails derivation loudly", () => {
    const env = validEnv({ DEBUG_GRANT_RENEWAL_LOG: "true" });
    delete env.OPS_LOG_RETENTION_DAYS;
    expect(() => debugGrantRenewalLogFromEnv(env)).toThrowError(
      expect.objectContaining({ setting: "OPS_LOG_RETENTION_DAYS", code: "missing" }),
    );
  });
});

describe("Slice 34 emitGrantRenewalDebugLog (allowlist-only debug event)", () => {
  it("ON: exactly one sanitized media.grant.debug_renewal event; marker secrets never serialized", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const enabled = debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "true" }));
    const emitted = emitGrantRenewalDebugLog(enabled, {
      ...DEBUG_EVENT_FIELDS,
      // Runtime-smuggled forbidden extras (JS/any-cast callers): the
      // slice-31 sanitizer must drop every one; markers must not appear.
      grantToken: "MARKER-GRANT-TOKEN",
      signedUrl: "https://media.example.test/MARKER-SIGNED-URL?sig=MARKER-SIG",
      clientIp: "203.0.113.7",
      r2ObjectKey: "MARKER-R2-KEY",
      grantFingerprintFull: "MARKER-FULL-FINGERPRINT",
      hmacSecret: "MARKER-HMAC",
    } as any);
    expect(emitted).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0] as Record<string, unknown>;
    // Allowlisted fields survive the sanitizer verbatim.
    expect(payload).toEqual({
      event: "media.grant.debug_renewal",
      status: 200,
      outcome: "GRANT_DEBUG_RENEWAL",
      deliveryVersion: 2,
      accessMode: "PROVIDER_FETCH",
      tenantRef: "tenant-slice34",
      durationMs: 7,
    });
    const serialized = JSON.stringify(payload);
    for (const marker of ["MARKER-GRANT-TOKEN", "MARKER-SIGNED-URL", "MARKER-SIG", "203.0.113.7", "MARKER-R2-KEY", "MARKER-FULL-FINGERPRINT", "MARKER-HMAC"]) {
      expect(serialized).not.toContain(marker);
    }
    for (const key of ["grantToken", "signedUrl", "clientIp", "r2ObjectKey", "grantFingerprintFull", "hmacSecret"]) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it("OFF: zero debug events, returns false (no console output at all from the helper)", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const enabled = debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "false" }));
    expect(emitGrantRenewalDebugLog(enabled, { ...DEBUG_EVENT_FIELDS })).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("invalid toggle in handler composition: derivation throws BEFORE any emission (zero debug events)", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(() => {
      // Exact handler sequence: derive first (ConfigError -> 503 in
      // src/index.ts), emit only after successful derivation+issuance.
      const enabled = debugGrantRenewalLogFromEnv(validEnv({ DEBUG_GRANT_RENEWAL_LOG: "yes" }));
      emitGrantRenewalDebugLog(enabled, { ...DEBUG_EVENT_FIELDS });
    }).toThrowError(ConfigError);
    expect(spy).not.toHaveBeenCalled();
  });
});

// --- SELF integration: OFF arm with the pinned "false" binding ------------

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";

async function signGrantPost(uuid: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": uuid,
    },
    body: rawBody,
  });
}

function grantBody(uuid: string): string {
  return JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: "media-slice34",
    r2ObjectKey: "user/t/slice34.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice34",
    generation: 1,
    ownerUserId: "00000000-0000-4000-8000-000000000001",
    tenantId: "tenant-slice34",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
}

describe("Slice 34 SELF integration (binding DEBUG_GRANT_RENEWAL_LOG=false)", () => {
  it("grant issuance succeeds with toggle OFF and emits zero media.grant.debug_renewal events", async () => {
    const captured: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { captured.push(args[0]); });
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { captured.push(args[0]); });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { captured.push(args[0]); });

    const uuid = crypto.randomUUID();
    const res = await SELF.fetch(await signGrantPost(uuid, grantBody(uuid)));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success?: boolean; url?: string };
    expect(body.success).toBe(true);
    expect(body.url).toContain("media.viapost.net");

    const debugEvents = captured.filter(
      (p) => p !== null && typeof p === "object" && (p as Record<string, unknown>).event === "media.grant.debug_renewal",
    );
    expect(debugEvents).toEqual([]);
  });
});
