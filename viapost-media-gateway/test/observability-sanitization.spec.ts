// P0-19-T02 (R02): runtime log redaction at the serialization layer.
// Redaction is compile-time-only today (MediaLogEvent types): a runtime
// caller passing extra keys (grantToken, cookie, clientIp, nested objects,
// an Error embedding a signed URL) would leak verbatim into Workers Logs
// because logEvent spreads {...event} and logError echoes error.message.
// These tests capture the SERIALIZED console payload and assert none of
// the poisoned marker values or forbidden keys appear.
//
// errorMessage scrub contract (pinned here, implemented in logger.ts):
// the whole message is replaced with "[redacted]" when it matches ANY of:
//   - a URL:              https?:// or any scheme://
//   - a secret assignment: word (token|secret|password|passwd|cookie|
//     authorization|hmac|signingSecret|lookupSecret|sessionToken|
//     grantToken|signature) followed by ':' or '=', or "Bearer <value>"
//   - an IPv4 address
//   - a JWT-shaped value (eyJ... . ...)
// Clean messages are preserved verbatim. errorCode is always preserved
// (it is an allowlisted field), so a scrubbed error stays identifiable.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FORBIDDEN_LOG_FIELDS,
  logError,
  logEvent,
} from "../src/observability/logger";

afterEach(() => {
  vi.restoreAllMocks();
});

// Capture helpers (one per console method used by the logger).
function captureLog(fn: () => void): Record<string, unknown> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  fn();
  expect(spy).toHaveBeenCalledTimes(1);
  return spy.mock.calls[0][0] as Record<string, unknown>;
}

function captureWarn(fn: () => void): Record<string, unknown> {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fn();
  expect(spy).toHaveBeenCalledTimes(1);
  return spy.mock.calls[0][0] as Record<string, unknown>;
}

function captureError(fn: () => void): Record<string, unknown> {
  const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  fn();
  expect(spy).toHaveBeenCalledTimes(1);
  return spy.mock.calls[0][0] as Record<string, unknown>;
}

const serialize = (payload: Record<string, unknown>) => JSON.stringify(payload);

const FORBIDDEN_KEYS = [
  "grantToken",
  "hmacSecret",
  "cookie",
  "clientIp",
  "r2ObjectKey",
  "grantFingerprintFull",
  "sessionToken",
  "signingSecret",
  "lookupSecret",
];

describe("P0-19-T02: allowed fields pass through unchanged", () => {
  it("logEvent forwards every allowlisted field verbatim", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.delivery.completed",
        requestId: "req-1",
        deliveryId: "req-1",
        reservationId: "res-1",
        tenantRef: "tenant-ref-1",
        deliveryVersion: 3,
        accessMode: "DASHBOARD",
        status: 200,
        outcome: "DELIVERY_COMPLETED",
        errorCode: "NONE",
        bytesForwarded: "1024",
        bytesReserved: "2048",
        completion: "COMPLETED",
        durationMs: 42,
      }),
    );
    expect(payload).toEqual({
      event: "media.delivery.completed",
      requestId: "req-1",
      deliveryId: "req-1",
      reservationId: "res-1",
      tenantRef: "tenant-ref-1",
      deliveryVersion: 3,
      accessMode: "DASHBOARD",
      status: 200,
      outcome: "DELIVERY_COMPLETED",
      errorCode: "NONE",
      bytesForwarded: "1024",
      bytesReserved: "2048",
      completion: "COMPLETED",
      durationMs: 42,
    });
  });

  it("FORBIDDEN_LOG_FIELDS export is unchanged", () => {
    expect([...FORBIDDEN_LOG_FIELDS]).toEqual(
      expect.arrayContaining(FORBIDDEN_KEYS),
    );
    expect(FORBIDDEN_LOG_FIELDS.length).toBeGreaterThanOrEqual(FORBIDDEN_KEYS.length);
  });
});

describe("P0-19-T02: poisoned extra fields are dropped at runtime", () => {
  it("flat forbidden extras never reach the serialized payload", () => {
    const markers = [
      "MARKER-TOKEN-xyz",
      "MARKER-HMAC",
      "MARKER-COOKIE",
      "203.0.113.7",
      "MARKER-R2KEY",
      "MARKER-FINGERPRINT",
      "MARKER-SESSION",
      "MARKER-SIGNING",
      "MARKER-LOOKUP",
      "MARKER-SIGNEDURL",
    ];
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.delivery.completed",
        requestId: "req-clean",
        status: 200,
        outcome: "DELIVERY_COMPLETED",
        // Runtime extras a TS caller cannot normally pass, but JS/any-cast
        // callers (or a future field added to the type) could:
        grantToken: markers[0],
        hmacSecret: markers[1],
        cookie: markers[2],
        clientIp: markers[3],
        r2ObjectKey: markers[4],
        grantFingerprintFull: markers[5],
        sessionToken: markers[6],
        signingSecret: markers[7],
        lookupSecret: markers[8],
        signedUrl: `https://example.test/media?token=${markers[9]}`,
        authorization: "MARKER-AUTH",
        token: "MARKER-GENERIC-TOKEN",
        password: "MARKER-PASSWORD",
        // spoofed internal field: not on the allowlist, tracing is absent
        // in tests, so it must not survive either
        traceId: "MARKER-TRACE",
      } as any),
    );
    const serialized = serialize(payload);
    for (const marker of [...markers, "MARKER-AUTH", "MARKER-GENERIC-TOKEN", "MARKER-PASSWORD", "MARKER-TRACE"]) {
      expect(serialized).not.toContain(marker);
    }
    for (const key of [...FORBIDDEN_KEYS, "signedUrl", "authorization", "token", "password"]) {
      expect(payload).not.toHaveProperty(key);
      expect(serialized).not.toContain(`"${key}"`);
    }
    expect(payload.event).toBe("media.delivery.completed");
    expect(payload.requestId).toBe("req-clean");
    expect(payload.status).toBe(200);
    expect(payload.outcome).toBe("DELIVERY_COMPLETED");
  });

  it("nested objects and array extras carrying markers are dropped", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.delivery.completed",
        requestId: "req-clean",
        nested: { grantToken: "MARKER-NESTED", deep: ["MARKER-DEEP"] },
        items: ["MARKER-ARRAY", { inner: "MARKER-INNER" }],
        headers: { cookie: "MARKER-HEADER-COOKIE" },
      } as any),
    );
    const serialized = serialize(payload);
    for (const marker of ["MARKER-NESTED", "MARKER-DEEP", "MARKER-ARRAY", "MARKER-INNER", "MARKER-HEADER-COOKIE"]) {
      expect(serialized).not.toContain(marker);
    }
    expect(payload).not.toHaveProperty("nested");
    expect(payload).not.toHaveProperty("items");
    expect(payload).not.toHaveProperty("headers");
    expect(payload.requestId).toBe("req-clean");
  });

  it("object/array values smuggled under ALLOWED key names are dropped", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.delivery.completed",
        tenantRef: { ref: "MARKER-TENANT-OBJ" },
        status: ["MARKER-STATUS-ARR"],
        bytesForwarded: { forwarded: "MARKER-BYTES-OBJ" },
      } as any),
    );
    const serialized = serialize(payload);
    for (const marker of ["MARKER-TENANT-OBJ", "MARKER-STATUS-ARR", "MARKER-BYTES-OBJ"]) {
      expect(serialized).not.toContain(marker);
    }
    expect(payload).not.toHaveProperty("tenantRef");
    expect(payload).not.toHaveProperty("bytesForwarded");
  });

  it("warn and error levels are sanitized the same way", () => {
    const warned = captureWarn(() =>
      logEvent("warn", {
        event: "media.grant.auth_failed",
        status: 401,
        outcome: "GRANT_AUTH_FAILED",
        grantToken: "MARKER-WARN-TOKEN",
      } as any),
    );
    expect(serialize(warned)).not.toContain("MARKER-WARN-TOKEN");
    expect(warned.outcome).toBe("GRANT_AUTH_FAILED");

    const errored = captureError(() =>
      logEvent("error", {
        event: "media.reader.unavailable",
        status: 502,
        clientIp: "203.0.113.7",
      } as any),
    );
    expect(serialize(errored)).not.toContain("203.0.113.7");
    expect(errored.status).toBe(502);
  });
});

describe("P0-19-T02: logError message scrubbing", () => {
  it("clean error message is preserved verbatim with errorCode", () => {
    const payload = captureError(() =>
      logError({
        event: "media.gateway.unhandled_error",
        requestId: "req-err-1",
        errorCode: "INTERNAL_ERROR",
        error: new Error("R2 object not found for media"),
      }),
    );
    expect(payload.errorMessage).toBe("R2 object not found for media");
    expect(payload.errorCode).toBe("INTERNAL_ERROR");
    expect(payload.requestId).toBe("req-err-1");
    expect(payload.event).toBe("media.gateway.unhandled_error");
  });

  it("error embedding a signed URL + token is scrubbed whole-message", () => {
    const payload = captureError(() =>
      logError({
        event: "media.gateway.unhandled_error",
        requestId: "req-err-2",
        errorCode: "INTERNAL_ERROR",
        error: new Error("failed url=https://x.test/media?token=MARKER-ERR&sig=abc"),
      }),
    );
    const serialized = serialize(payload);
    expect(serialized).not.toContain("MARKER-ERR");
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("x.test");
    expect(payload.errorMessage).toBe("[redacted]");
    expect(payload.errorCode).toBe("INTERNAL_ERROR");
    expect(payload.requestId).toBe("req-err-2");
  });

  it.each([
    ["bearer", "upstream replied Bearer MARKER-BEARER to replay"],
    ["token assignment", "grant token=MARKER-ASSIGN rejected"],
    ["cookie assignment", "bad cookie: MARKER-COOKIEVAL returned"],
    ["authorization assignment", "authorization=MARKER-AUTHVAL missing"],
    ["raw client ip", "connection from 203.0.113.7 refused"],
    ["signed url only", "fetch failed for https://cdn.test/x?sig=MARKER-SIG"],
    ["jwt", "auth failed eyJhbGciOiJIUzI1NiJ9.MARKER-JWT"],
  ])("poisoned error (%s) is scrubbed, errorCode kept", (_label, message) => {
    const payload = captureError(() =>
      logError({
        event: "media.gateway.unhandled_error",
        errorCode: "INTERNAL_ERROR",
        error: new Error(message),
      }),
    );
    const serialized = serialize(payload);
    expect(serialized).not.toContain("MARKER-");
    expect(serialized).not.toContain("203.0.113.7");
    expect(payload.errorMessage).toBe("[redacted]");
    expect(payload.errorCode).toBe("INTERNAL_ERROR");
  });

  it("non-Error string thrown value is scrubbed the same way", () => {
    const payload = captureError(() =>
      logError({
        event: "media.gateway.unhandled_error",
        errorCode: "INTERNAL_ERROR",
        error: "boom token=MARKER-STR",
      } as any),
    );
    expect(serialize(payload)).not.toContain("MARKER-STR");
    expect(payload.errorMessage).toBe("[redacted]");
  });

  it("logError drops poisoned extras while keeping clean message", () => {
    const payload = captureError(() =>
      logError({
        event: "media.config.error",
        requestId: "req-err-3",
        errorCode: "malformed",
        error: new Error("MEDIA_DELIVERY_MODE: invalid enum value"),
        grantToken: "MARKER-LOGERROR-TOKEN",
        clientIp: "203.0.113.7",
        nested: { secret: "MARKER-LOGERROR-NESTED" },
        // runtime errorMessage smuggle: sanitizer output must win
        errorMessage: "MARKER-SMUGGLED-MESSAGE",
      } as any),
    );
    const serialized = serialize(payload);
    for (const marker of ["MARKER-LOGERROR-TOKEN", "203.0.113.7", "MARKER-LOGERROR-NESTED", "MARKER-SMUGGLED-MESSAGE"]) {
      expect(serialized).not.toContain(marker);
    }
    expect(payload.errorMessage).toBe("MEDIA_DELIVERY_MODE: invalid enum value");
    expect(payload.errorCode).toBe("malformed");
    for (const key of FORBIDDEN_KEYS) {
      expect(payload).not.toHaveProperty(key);
    }
  });
});

describe("Slice 87: cache_result allowlist fields (readMode/readerStatus/cacheStatus)", () => {
  it("logEvent(info) forwards readMode/readerStatus/cacheStatus with declared types", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.reader.cache_result",
        requestId: "req-s87",
        readMode: "CACHE_FIRST",
        readerStatus: 200,
        cacheStatus: "HIT",
      }),
    );
    expect(payload).toEqual({
      event: "media.reader.cache_result",
      requestId: "req-s87",
      readMode: "CACHE_FIRST",
      readerStatus: 200,
      cacheStatus: "HIT",
    });
    expect(typeof payload.readerStatus).toBe("number");
  });

  it("wrong-typed cache_result fields are dropped (readerStatus must be number, readMode/cacheStatus strings)", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.reader.cache_result",
        requestId: "req-s87-badtypes",
        readMode: 42,
        readerStatus: "200",
        cacheStatus: { hit: true },
      } as any),
    );
    expect(payload).toEqual({
      event: "media.reader.cache_result",
      requestId: "req-s87-badtypes",
    });
    for (const key of ["readMode", "readerStatus", "cacheStatus"]) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it("undefined requestId is omitted (no key) on the cache_result shape", () => {
    const payload = captureLog(() =>
      logEvent("info", {
        event: "media.reader.cache_result",
        requestId: undefined,
        readMode: "R2_ONLY",
        readerStatus: 206,
        cacheStatus: "MISSING",
      }),
    );
    expect(payload).not.toHaveProperty("requestId");
    expect(Object.keys(payload).sort()).toEqual([
      "cacheStatus",
      "event",
      "readMode",
      "readerStatus",
    ]);
    expect(payload.readMode).toBe("R2_ONLY");
    expect(payload.readerStatus).toBe(206);
    expect(payload.cacheStatus).toBe("MISSING");
  });
});

describe("P0-19-T02: traceId behavior unchanged without tracing", () => {
  it("traceId absent (no crash) when tracing unavailable", () => {
    const payload = captureLog(() =>
      logEvent("info", { event: "media.delivery.completed", requestId: "req-trace" }),
    );
    expect(payload.requestId).toBe("req-trace");
    expect(payload).not.toHaveProperty("traceId");
  });
});
