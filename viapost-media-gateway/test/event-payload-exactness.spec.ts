// Slice 117 — Gateway event payload exact-field sweep (round 2).
//
// Slice 82 pinned catalog MEMBERSHIP; Slices 35/41/43/44/47/55/58/59/62/
// 67/70/74 pinned field VALUES presence-by-presence for most events, but
// (audit this slice) only two events carried a strict exact-field-set
// assertion at the emit site:
//   - media.grant.debug_renewal (Slice 34: full-object toEqual at the
//     helper layer, test/debug-grant-log.spec.ts) — NOT re-pinned here.
//   - media.reader.cache_result (Slice 62/87: Object.keys equality,
//     test/cache-result-event.spec.ts + sanitization logger pin) —
//     NOT re-pinned here.
// Every other cataloged Gateway event was presence-only: individual
// fields asserted, extra/missing keys uncatchable. This file upgrades
// each reachable presence-only event to an exact sanitized field-set
// pin (Object.keys sorted equality) at its existing harness layer
// (Slice 35/82 captureAll + SELF triggers; Slice 59 service-layer
// stubs; Slice 70 namespace-wrap triggers), plus:
//   - no FORBIDDEN_LOG_FIELDS key present, and
//   - no identity/key/env-value-shaped content: marker secrets, the
//     R2 object key and signed URL are absent, and the Slice 31
//     detector classes (URL, secret assignment, Bearer, IPv4, JWT)
//     do not match the serialized payload.
//
// Conditional keys (sanitizer drops undefined values) are pinned per
// variant chosen below and documented in the Slice 117 report:
// providerId absent for non-provider grants, bytesReserved absent on
// the HEAD delivery.completed path (expectedBytesRef null), requestId
// absent on no-context proxy paths. media.config.error has TWO emit
// sites with different field sets; both are pinned (grant-path and
// delivery/admission path).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import { wrapStream } from "../src/services/stream-wrap";
import { proxyToReader } from "../src/services/reader-service";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";
import { FORBIDDEN_LOG_FIELDS } from "../src/observability/logger";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-s117";
const PROVIDER_ID = "provider-s117";

function uuid(n: number): string {
  return `11700000-e29b-41d4-a716-44665544${String(n).padStart(4, "0")}`;
}

type Payload = Record<string, unknown>;
type Call = { method: "log" | "warn" | "error"; args: unknown[] };

function captureAll(): { calls: Call[]; payloads: Payload[]; stop: () => void } {
  const calls: Call[] = [];
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { calls, payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

/** Slice 31 detector classes (logger.ts UNSAFE_ERROR_MESSAGE_RE shape). */
const IDENTITY_SHAPED_RE = new RegExp(
  [
    "https?://",
    "[a-z][a-z0-9+.-]*://",
    "\\b(?:token|secret|password|passwd|cookie|authorization|hmac|signingsecret|lookupsecret|sessiontoken|granttoken|signature)\\b\\s*[:=]",
    "\\bbearer\\s+\\S+",
    "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+",
  ].join("|"),
  "i",
);

/** Exact sanitized field set + no forbidden key + no identity-shaped value. */
function expectExact(payload: Payload, expectedKeys: string[], extraMarkers: string[] = []): void {
  expect(Object.keys(payload).sort()).toEqual([...expectedKeys].sort());
  for (const key of FORBIDDEN_LOG_FIELDS) expect(payload).not.toHaveProperty(key);
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, WRONG_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
  expect(serialized).not.toMatch(IDENTITY_SHAPED_RE);
}

const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_OPS: unknown = envRecord.OPS_LOG_RETENTION_DAYS;
const ORIGINAL_REVOKED: unknown = envRecord.BACKEND_HMAC_REVOKED_KEY_IDS;
function restoreMutatedEnv(): void {
  if (ORIGINAL_OPS === undefined) delete envRecord.OPS_LOG_RETENTION_DAYS;
  else envRecord.OPS_LOG_RETENTION_DAYS = ORIGINAL_OPS;
  if (ORIGINAL_REVOKED === undefined) delete envRecord.BACKEND_HMAC_REVOKED_KEY_IDS;
  else envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = ORIGINAL_REVOKED;
}
afterEach(() => {
  restoreMutatedEnv();
  vi.restoreAllMocks();
});

async function sign(path: string, method: string, idem: string, rawBody: string, secret = BACKEND_SECRET, keyId = KEY_ID): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", keyId, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": keyId, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
    body: rawBody,
  });
}

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-s117", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s117",
    generation: 1, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}

async function issueUrl(id: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", id, grantBody({ uuid: id, idempotencyKey: id, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/** Swap MEDIA_READER.fetch (Slice 58 idiom). */
async function withReaderStub<T>(stub: () => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const originalFetch = reader.fetch;
  (reader as Record<string, unknown>).fetch = stub;
  try {
    return await run();
  } finally {
    (reader as Record<string, unknown>).fetch = originalFetch;
  }
}

/** Out-of-band grant status flip (Slice 55 idiom). */
async function setGrantStatus(url: string, grantUuid: string, status: string): Promise<void> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, grantUuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    setGrantStatus(f: string, status: string): Promise<boolean>;
  };
  expect(await stub.setGrantStatus(fp, status)).toBe(true);
}

async function waitForCondition(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type RealStub = Record<string, (...args: unknown[]) => Promise<unknown>>;
/** Namespace wrap delegating to real DO stubs except injected failures (Slice 70 idiom). */
function patchNamespace(namespace: unknown, wrap: (real: RealStub) => Record<string, unknown>): () => void {
  const ns = namespace as { getByName(name: string): unknown };
  const original = ns.getByName;
  const bound = original.bind(ns);
  ns.getByName = (name: string) => wrap(bound(name) as RealStub);
  return () => {
    ns.getByName = original;
  };
}

// ---------------------------------------------------------------------
// Internal issuance events (Slice 82 signed-issue harness)
// ---------------------------------------------------------------------

describe("Slice 117 exact payloads — grant.issued / grant.conflict / grant.auth_failed", () => {
  it("media.grant.issued: exact 7-field set", async () => {
    const id = uuid(1);
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", id, grantBody({ uuid: id, idempotencyKey: id })));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.grant.issued");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "status", "outcome", "deliveryVersion", "accessMode", "tenantRef", "durationMs"]);
    expect(events[0].outcome).toBe("GRANT_ISSUED");
    expect(events[0].status).toBe(200);
    expect(events[0].deliveryVersion).toBe(2);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(typeof events[0].durationMs).toBe("number");
  });

  it("media.grant.conflict: exact 4-field set", async () => {
    const id = uuid(2);
    await issueUrl(id);
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", id, grantBody({ uuid: id, idempotencyKey: id, r2ObjectKey: "user/t/other-s117.mp4" })));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(409);
    const events = byEvent(cap.payloads, "media.grant.conflict");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "status", "outcome", "durationMs"]);
    expect(events[0].outcome).toBe("IDEMPOTENCY_KEY_MISMATCH");
    expect(events[0].status).toBe(409);
  });

  it("media.grant.auth_failed: exact 4-field set", async () => {
    const id = uuid(3);
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", id, grantBody({ uuid: id, idempotencyKey: id }), WRONG_SECRET));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(401);
    const events = byEvent(cap.payloads, "media.grant.auth_failed");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "status", "outcome", "durationMs"]);
    expect(events[0].outcome).toBe("GRANT_AUTH_FAILED");
    expect(events[0].status).toBe(401);
  });
});

describe("Slice 117 exact payloads — policy.synced / security.revoked_key_attempted", () => {
  it("media.policy.synced: exact 4-field set", async () => {
    const tenant = "tenant-s117-policy";
    const path = `/_internal/v1/tenants/${tenant}/media-policy`;
    const body = JSON.stringify({ platformPolicyRevision: 1, tenantPolicyVersion: 1, effectivePolicy: { providerGrantTtlSeconds: 7200 } });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(await sign(path, "PUT", uuid(4), body));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.policy.synced");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "status", "outcome", "tenantRef"]);
    expect(events[0].outcome).toBe("APPLY");
    expect(events[0].status).toBe(200);
    expect(events[0].tenantRef).toBe(tenant);
  });

  it("media.security.revoked_key_attempted: exact 4-field set (no keyId/signature/secret)", async () => {
    const REVOKED_KEY_ID = "viapost-revoked-s117";
    envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = REVOKED_KEY_ID;
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(await sign("/_internal/v1/settle-drain", "POST", "s117-revoked-key", "", BACKEND_SECRET, REVOKED_KEY_ID));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      restoreMutatedEnv();
    }
    expect(res.status).toBe(401);
    const events = byEvent(cap.payloads, "media.security.revoked_key_attempted");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "errorCode", "status"], [REVOKED_KEY_ID]);
    expect(events[0].outcome).toBe("REVOKED_KEY_ATTEMPTED");
    expect(events[0].errorCode).toBe("REVOKED_KEY_ID");
    expect(events[0].status).toBe(401);
  });
});

describe("Slice 117 exact payloads — config.error (both emit sites)", () => {
  it("grant-path media.config.error: exact 7-field set (no requestId/deliveryId at this site)", async () => {
    const id = uuid(5);
    const cap = captureAll();
    let res: Response;
    try {
      delete envRecord.OPS_LOG_RETENTION_DAYS;
      res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", id, grantBody({ uuid: id, idempotencyKey: id })));
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      restoreMutatedEnv();
    }
    expect(res.status).toBe(503);
    const events = byEvent(cap.payloads, "media.config.error");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "status", "outcome", "errorCode", "accessMode", "tenantRef", "errorMessage"]);
    expect(events[0].outcome).toBe("CONFIG_ERROR");
    expect(events[0].status).toBe(503);
    expect(events[0].errorCode).toBe("missing");
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(String(events[0].errorMessage)).toContain("OPS_LOG_RETENTION_DAYS");
  });

  it("delivery-path media.config.error: exact 9-field set (requestId/deliveryId added at this site)", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(6));
    const cap = captureAll();
    let res: Response;
    try {
      delete envRecord.OPS_LOG_RETENTION_DAYS;
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      restoreMutatedEnv();
    }
    expect(res.status).toBe(503);
    const events = byEvent(cap.payloads, "media.config.error");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "errorCode", "accessMode", "tenantRef", "errorMessage"], [url]);
    expect(events[0].outcome).toBe("CONFIG_ERROR");
    expect(events[0].errorCode).toBe("missing");
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(String(events[0].errorMessage)).toContain("OPS_LOG_RETENTION_DAYS");
  });
});

// ---------------------------------------------------------------------
// Public delivery events (Slice 35/82 SELF triggers)
// ---------------------------------------------------------------------

describe("Slice 117 exact payloads — delivery/session events", () => {
  it("media.delivery.session_rate_limited: exact 8-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(10), {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s117-limited",
      effectivePolicy: { providerGrantTtlSeconds: 7200, sessionBurstCapacity: 0, sessionRefillPerSecond: 0 },
    });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.delivery.session_rate_limited");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "deliveryVersion", "tenantRef"], [url]);
    expect(events[0].outcome).toBe("SESSION_RATE_LIMITED");
    expect(events[0].deliveryVersion).toBe(2);
    expect(events[0].requestId).toBe(events[0].deliveryId);
  });

  it("media.delivery.not_modified: exact 8-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(11), {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s117-nm",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    const first = await SELF.fetch(url);
    await first.arrayBuffer().catch(() => undefined);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url, { headers: { "If-None-Match": etag! } });
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(304);
    const events = byEvent(cap.payloads, "media.delivery.not_modified");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "deliveryVersion", "tenantRef"], [url]);
    expect(events[0].outcome).toBe("NOT_MODIFIED");
    expect(events[0].status).toBe(304);
    expect(events[0].deliveryVersion).toBe(2);
  });

  it("media.delivery.stream_capacity_exceeded: exact 7-field set (no deliveryVersion at this site)", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(12), {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s117-cap",
      effectivePolicy: { providerGrantTtlSeconds: 7200, maxConcurrentStreamsPerUser: 0 },
    });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.delivery.stream_capacity_exceeded");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "tenantRef"], [url]);
    expect(events[0].outcome).toBe("STREAM_CAPACITY_EXCEEDED");
    expect(events[0].requestId).toBe(events[0].deliveryId);
  });

  it("media.delivery.completed (HEAD path): exact 10-field set (bytesReserved absent — expectedBytesRef null on HEAD)", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(13), { accessMode: "PROVIDER_FETCH" });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url, { method: "HEAD" });
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.delivery.completed");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "deliveryVersion", "tenantRef", "reservationId", "durationMs"], [url]);
    expect(events[0].outcome).toBe("DELIVERY_COMPLETED");
    expect(events[0].deliveryVersion).toBe(2);
    expect(typeof events[0].reservationId).toBe("string");
    expect(typeof events[0].durationMs).toBe("number");
    expect(events[0]).not.toHaveProperty("bytesReserved");
  });
});

describe("Slice 117 exact payloads — grant status / admission / reader / quota", () => {
  it("media.grant.revoked_attempted (REVOKED provider): exact 9-field set incl providerId", async () => {
    await putOriginal();
    const id = uuid(20);
    const url = await issueUrl(id, { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID });
    await setGrantStatus(url, id, "REVOKED");
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(403);
    const events = byEvent(cap.payloads, "media.grant.revoked_attempted");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "errorCode", "accessMode", "tenantRef", "providerId"], [url]);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].errorCode).toBe("GRANT_REVOKED");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
  });

  it("media.admission.rejected (provider, stubbed DO return — Slice 44 technique): exact 9-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(21), { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600" });
    const namespace = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA;
    const originalGetByName = namespace.getByName;
    (namespace as Record<string, unknown>).getByName = () => ({
      admit: async () => ({ status: "REJECTED", reason: "QUOTA_EXCEEDED" }),
    });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      (namespace as Record<string, unknown>).getByName = originalGetByName;
    }
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.admission.rejected");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "errorCode", "accessMode", "tenantRef", "providerId"], [url]);
    expect(events[0].outcome).toBe("ADMISSION_REJECTED");
    expect(events[0].errorCode).toBe("QUOTA_EXCEEDED");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(events[0]).not.toHaveProperty("reservationId");
  });

  it("media.reader.unavailable (provider, Reader 502): exact 8-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(22), { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600" });
    const cap = captureAll();
    let res: Response;
    try {
      res = await withReaderStub(async () => new Response("reader down", { status: 502 }), async () => {
        const r = await SELF.fetch(url);
        await r.arrayBuffer().catch(() => undefined);
        return r;
      });
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(503);
    const events = byEvent(cap.payloads, "media.reader.unavailable");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "tenantRef", "providerId"], [url]);
    expect(events[0].outcome).toBe("READER_UNAVAILABLE");
    expect(events[0].status).toBe(502);
    expect(events[0].providerId).toBe(PROVIDER_ID);
  });

  it("media.reader.contract_violation (provider, 200 partial-as-full): exact 8-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(23), { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600" });
    const cap = captureAll();
    let res: Response;
    try {
      res = await withReaderStub(
        async () => new Response(ORIGINAL_BODY.subarray(0, 10), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-9/32", "Content-Length": "10" },
        }),
        async () => {
          const r = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
          await r.arrayBuffer().catch(() => undefined);
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(502);
    const events = byEvent(cap.payloads, "media.reader.contract_violation");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "accessMode", "tenantRef", "providerId"], [url]);
    expect(events[0].outcome).toBe("CONTRACT_VIOLATION");
    expect(events[0].status).toBe(502);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0]).not.toHaveProperty("errorCode");
  });

  it("media.quota.denied (provider budget): exact 11-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(24), { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "10" });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "deliveryId", "status", "outcome", "errorCode", "accessMode", "reservationId", "bytesReserved", "tenantRef", "providerId"], [url]);
    expect(events[0].outcome).toBe("QUOTA_DENIED");
    expect(events[0].errorCode).toBe("TENANT_QUOTA_EXCEEDED");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    // Slice 254 flip (value): quota.denied bytesReserved is the reservation
    // amount; pre-Reader reservation sizes against grant.fileSizeBytes
    // ("104857600" here), not post-headers Reader CL ("32"). All other
    // exact-field assertions unchanged.
    expect(events[0].bytesReserved).toBe("104857600");
    expect(typeof events[0].reservationId).toBe("string");
  });

  it("media.gateway.unhandled_error (Reader fetch throws): exact 4-field set", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(25), { accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID });
    const cap = captureAll();
    let res: Response;
    try {
      res = await withReaderStub(async () => { throw new Error("s117 reader boom"); }, async () => {
        const r = await SELF.fetch(url);
        await r.arrayBuffer().catch(() => undefined);
        return r;
      });
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(500);
    const events = byEvent(cap.payloads, "media.gateway.unhandled_error");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "requestId", "errorCode", "errorMessage"], [url]);
    expect(events[0].errorCode).toBe("INTERNAL_ERROR");
    expect(events[0].errorMessage).toBe("s117 reader boom");
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// Settlement / stream service-layer events (Slice 59/70 harnesses)
// ---------------------------------------------------------------------

function drainStubEnv117(opts: {
  completion: string;
  reservationId: string;
  bytesForwarded: string;
  providerId: string | null;
  settleTenantBytes: () => Promise<unknown>;
}): GatewayEnv {
  return {
    ACTIVE_DELIVERY_VERSION: "2",
    SHARD_ALLOCATOR: {
      getByName: (name: string) => ({
        listGroups: async () => (name === "v2:s0" ? [880035] : []),
      }),
    },
    GRANT_GROUP: {
      getByName: (name: string) => ({
        pendingSettlementIntents: async () =>
          name === "v2:s0:g880035"
            ? [{ reservationId: opts.reservationId, tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded: opts.bytesForwarded, completion: opts.completion, providerId: opts.providerId }]
            : [],
        markTenantSettled: async () => ({ decision: "MARKED" }),
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({ settleTenantBytes: opts.settleTenantBytes }),
    },
  } as unknown as GatewayEnv;
}

describe("Slice 117 exact payloads — settlement dispatcher events", () => {
  it("media.settlement.uncertain (provider intent): exact 7-field set", async () => {
    const envStub = drainStubEnv117({
      completion: "UNCERTAIN", reservationId: "res-s117-unc", bytesForwarded: "700",
      providerId: PROVIDER_ID, settleTenantBytes: async () => ({ decision: "SETTLED" }),
    });
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(envStub);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    const events = byEvent(cap.payloads, "media.settlement.uncertain");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "completion", "reservationId", "tenantRef", "bytesForwarded", "providerId"]);
    expect(events[0].outcome).toBe("UNCERTAIN_SETTLEMENT");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].bytesForwarded).toBe("700");
  });

  it("media.settlement.dispatcher_failed (provider intent, settle throws w/ secret marker): exact 8-field set, errorMessage redacted", async () => {
    const envStub = drainStubEnv117({
      completion: "UNCERTAIN", reservationId: "res-s117-dispatch-fail", bytesForwarded: "700",
      providerId: PROVIDER_ID,
      settleTenantBytes: async () => { throw new Error("tenant settle failed token=s117-secret-marker"); },
    });
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(envStub);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 0, failed: 1 });
    const events = byEvent(cap.payloads, "media.settlement.dispatcher_failed");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "reservationId", "tenantRef", "bytesForwarded", "completion", "providerId", "errorMessage"], ["s117-secret-marker"]);
    expect(events[0].outcome).toBe("SETTLEMENT_DISPATCHER_FAILED");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].errorMessage).toBe("[redacted]");
  });

  it("media.dispatcher.completed (scheduled drain): exact 3-field set", async () => {
    const stubEnv = {
      ACTIVE_DELIVERY_VERSION: "2",
      SHARD_ALLOCATOR: { getByName: (name: string) => ({ listGroups: async () => (name === "v2:s0" ? [880035] : []) }) },
      GRANT_GROUP: {
        getByName: () => ({
          pendingSettlementIntents: async () => [],
          markTenantSettled: async () => ({ decision: "MARKED" }),
        }),
      },
      TENANT_QUOTA: { getByName: () => ({ settleTenantBytes: async () => ({ decision: "SETTLED" }) }) },
    } as unknown as GatewayEnv;
    const cap = captureAll();
    try {
      await (worker as unknown as { scheduled: (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void> }).scheduled({}, stubEnv, {});
    } finally {
      cap.stop();
    }
    const events = byEvent(cap.payloads, "media.dispatcher.completed");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "durationMs"]);
    expect(events[0].outcome).toBe("DISPATCHER_COMPLETED");
    expect(typeof events[0].durationMs).toBe("number");
  });
});

function delayedSource(chunks: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { ctrl!.close(); } catch { /* already closed/cancelled */ }
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
      const step = () => {
        if (i >= chunks.length) {
          close();
          return;
        }
        try {
          ctrl!.enqueue(new TextEncoder().encode(chunks[i++]));
        } catch {
          closed = true;
          return;
        }
        setTimeout(step, 0);
      };
      step();
    },
    cancel() {
      closed = true;
    },
  });
}

describe("Slice 117 exact payloads — stream / proxy service events", () => {
  it("media.delivery.byte_limit_exceeded (wrapStream cap 100): exact 6-field set", async () => {
    let result: { reservationId: string; bytesForwarded: string; completion: string } | null = null;
    const src = delayedSource(["a".repeat(60), "b".repeat(60)]);
    const { stream } = wrapStream(src, (r) => { result = r; }, undefined, { reservationId: "res-s117-byte-limit", byteCap: "100" });
    const cap = captureAll();
    try {
      const reader = stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.read().catch(() => null);
      await reader.read().catch(() => null);
    } finally {
      cap.stop();
    }
    expect(result!.completion).toBe("BYTE_LIMIT_EXCEEDED");
    const events = byEvent(cap.payloads, "media.delivery.byte_limit_exceeded");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "completion", "reservationId", "bytesForwarded", "bytesReserved"]);
    expect(events[0].outcome).toBe("BYTE_LIMIT_EXCEEDED");
    expect(events[0].bytesForwarded).toBe("100");
    expect(events[0].bytesReserved).toBe("100");
  });

  it("media.reader.proxy_5xx (direct proxyToReader 502): exact 4-field set", async () => {
    const fetch = vi.fn(async () => new Response("reader status", { status: 502 }));
    const stubEnv = {
      MEDIA_READ_MODE: "CACHE_FIRST",
      READER_CACHE_SCHEMA_VERSION: "test-v1",
      MEDIA_READER: { fetch },
    } as unknown as GatewayEnv;
    const cap = captureAll();
    let res: Response;
    try {
      res = await proxyToReader(
        stubEnv,
        new Request("https://media.viapost.net/token/file.mp4", { method: "GET" }),
        "user/t/m1.mp4",
        { grantFingerprint: "fp-s117reader", uuid: uuid(30), requestId: "req-s117-reader" },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(502);
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "status", "requestId"], ["fp-s117reader", uuid(30)]);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(502);
    expect(events[0].requestId).toBe("req-s117-reader");
  });
});

describe("Slice 117 exact payloads — index.ts failure events (Slice 70 triggers)", () => {
  it("media.settlement.byte_settlement_failed: exact 14-field set (providerId absent — grant carries none), errorMessage redacted", async () => {
    await putOriginal();
    const url = await issueUrl(uuid(40), { accessMode: "PROVIDER_FETCH" });
    const restoreTenant = patchNamespace(
      (env as unknown as { TENANT_QUOTA: unknown }).TENANT_QUOTA,
      (real) => ({
        reserveTenantBytes: (...a: unknown[]) => real.reserveTenantBytes(...a),
        releaseTenantReservation: (...a: unknown[]) => real.releaseTenantReservation(...a),
        markTenantStreamStarted: (...a: unknown[]) => real.markTenantStreamStarted(...a),
        reclaimOrphanedTenantReservations: (...a: unknown[]) => real.reclaimOrphanedTenantReservations(...a),
        settleTenantBytes: async () => { throw new Error("tenant settle failed token=s117-settle-secret"); },
      }),
    );
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
      await waitForCondition(() => byEvent(cap.payloads, "media.settlement.byte_settlement_failed").length > 0, 5_000);
    } finally {
      cap.stop();
      restoreTenant();
    }
    expect(res!.status).toBe(200);
    const events = byEvent(cap.payloads, "media.settlement.byte_settlement_failed");
    expect(events).toHaveLength(1);
    expectExact(events[0], ["event", "outcome", "errorCode", "requestId", "deliveryId", "reservationId", "tenantRef", "accessMode", "deliveryVersion", "status", "bytesForwarded", "bytesReserved", "completion", "errorMessage"], [url, "s117-settle-secret"]);
    expect(events[0].outcome).toBe("BYTE_SETTLEMENT_FAILED");
    expect(events[0].errorMessage).toBe("[redacted]");
    expect(events[0].bytesForwarded).toBe("32");
    expect(events[0].bytesReserved).toBe("32");
    expect(events[0]).not.toHaveProperty("providerId");
  });

  it(
    "media.stream.heartbeat_failed: exact 11-field set (providerId absent — dashboard grant), errorMessage redacted",
    async () => {
      await putOriginal();
      const url = await issueUrl(uuid(41), {
        accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s117-hb", fileSizeBytes: "16",
      });
      let phase = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((r) => { openGate = r; });
      const source = new ReadableStream<Uint8Array>({
        pull(c) {
          if (phase === 0) {
            phase = 1;
            c.enqueue(new TextEncoder().encode("chunk-70"));
            return;
          }
          if (phase === 1) {
            phase = 2;
            return gate.then(() => {
              try {
                c.enqueue(new TextEncoder().encode("chunk-99"));
                c.close();
              } catch { /* cancelled */ }
            });
          }
        },
        cancel() { phase = 99; },
      });
      const restoreUserAccess = patchNamespace(
        (env as unknown as { USER_ACCESS: unknown }).USER_ACCESS,
        (real) => ({
          consumeDashboardSessionToken: (...a: unknown[]) => real.consumeDashboardSessionToken(...a),
          acquireDashboardStreamLease: (...a: unknown[]) => real.acquireDashboardStreamLease(...a),
          releaseLease: (...a: unknown[]) => real.releaseLease(...a),
          authorizeDashboardAccess: (...a: unknown[]) => real.authorizeDashboardAccess(...a),
          getState: (...a: unknown[]) => real.getState(...a),
          heartbeat: async () => { throw new Error("heartbeat rpc failed token=s117-hb-secret"); },
        }),
      );
      const cap = captureAll();
      try {
        const res = await withReaderStub(
          async () => new Response(source, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "16" } }),
          async () => {
            const r = await SELF.fetch(url);
            expect(r.status).toBe(200);
            const streamReader = r.body!.getReader();
            const first = await streamReader.read();
            expect(first.done).toBe(false);
            expect(new TextDecoder().decode(first.value)).toBe("chunk-70");
            const secondPromise = streamReader.read().then(
              (v) => ({ kind: v.done ? "done" : "value" }),
              () => ({ kind: "error" }),
            );
            const seen = await waitForCondition(
              () => byEvent(cap.payloads, "media.stream.heartbeat_failed").length > 0,
              30_000,
            );
            expect(seen).toBe(true);
            openGate();
            const second = await Promise.race([secondPromise, delay(5_000).then(() => ({ kind: "timeout" }))]);
            expect(second.kind).not.toBe("timeout");
            await delay(500);
            await streamReader.cancel().catch(() => undefined);
            return r;
          },
        );
        expect(res.status).toBe(200);
      } finally {
        cap.stop();
        restoreUserAccess();
        openGate();
      }
      const events = byEvent(cap.payloads, "media.stream.heartbeat_failed");
      expect(events).toHaveLength(1);
      expectExact(events[0], ["event", "outcome", "errorCode", "requestId", "deliveryId", "reservationId", "tenantRef", "accessMode", "deliveryVersion", "status", "errorMessage"], [url, "s117-hb-secret"]);
      expect(events[0].outcome).toBe("HEARTBEAT_FAILED");
      expect(events[0].errorMessage).toBe("[redacted]");
      expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
      expect(events[0]).not.toHaveProperty("providerId");
      expect(byEvent(cap.payloads, "media.settlement.byte_settlement_failed")).toHaveLength(0);
    },
    45_000,
  );
});
