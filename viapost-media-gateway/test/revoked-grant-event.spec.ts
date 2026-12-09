// Slice 55 (Slice 44 GAP (b) closure): a REVOKED/SUSPENDED grant
// presentation now emits exactly one structured operator event at the
// grant-status rejection site in handlePublic (src/index.ts, the single
// `REVOKED || SUSPENDED -> 403 GRANT_<status>` branch, which sits BEFORE
// any accessMode-specific logic, so provider, dashboard, and bearer
// presentations all reach it), while the HTTP status/body stay
// byte-identical to the Slice 1 mapping. Event taxonomy follows the
// existing precedents: `media.grant.*` (media.grant.auth_failed) for the
// grant domain and the `_attempted` suffix of Slice 43's
// media.security.revoked_key_attempted for a revoked-credential
// presentation. Fields are logger-allowlisted only (logger.ts):
// requestId/deliveryId, status, outcome, errorCode, accessMode,
// tenantRef, providerId (providerIdFor — undefined, hence absent, for
// non-provider grants). No token, signed URL, R2 key, or secret is
// logged. outcome/errorCode mirror the HTTP error string
// (`GRANT_<status>`), so SUSPENDED is distinguishable from REVOKED.
// Trigger pattern copy-adapted from test/provider-error-event.spec.ts
// test (b) (Slice 44) and test/error-mapping.spec.ts (Slice 1 mapping).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-revoked-grant-event";
const PROVIDER_ID = "provider-slice55";
const EVENT = "media.grant.revoked_attempted";

type Payload = Record<string, unknown>;
function captureAll(): { payloads: Payload[]; stop: () => void } {
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

/** Serialized payload must carry no marker secret / signed URL / R2 key. */
function expectClean(payload: Payload, extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, WRONG_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

async function sign(path: string, method: string, idem: string, rawBody: string, secret = BACKEND_SECRET): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
    body: rawBody,
  });
}
function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-revoked-grant-event", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-revoked-grant-event",
    generation: 1, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}
async function issueUrl(uuid: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}
async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/** Out-of-band grant status flip (test-only DO setter; pattern from test/error-mapping.spec.ts). */
async function setGrantStatus(url: string, uuid: string, status: string): Promise<void> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    setGrantStatus(f: string, status: string): Promise<boolean>;
  };
  expect(typeof stub.setGrantStatus).toBe("function");
  expect(await stub.setGrantStatus(fp, status)).toBe(true);
}

describe("Slice 55 revoked/suspended grant event", () => {
  it("REVOKED provider grant -> HTTP 403 GRANT_REVOKED unchanged + exactly one media.grant.revoked_attempted (GRANT_REVOKED, 403, PROVIDER_FETCH) carrying providerId, no token/secret", async () => {
    await putOriginal();
    const uuid = "e5518400-e29b-41d4-a716-446655440001";
    const url = await issueUrl(uuid, {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID,
    });
    await setGrantStatus(url, uuid, "REVOKED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_REVOKED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].errorCode).toBe("GRANT_REVOKED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(typeof events[0].requestId).toBe("string");
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("SUSPENDED provider grant (same rejection branch) -> HTTP 403 GRANT_SUSPENDED unchanged + exactly one media.grant.revoked_attempted distinguished by outcome/errorCode GRANT_SUSPENDED", async () => {
    await putOriginal();
    const uuid = "e5518400-e29b-41d4-a716-446655440002";
    const url = await issueUrl(uuid, {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID,
    });
    await setGrantStatus(url, uuid, "SUSPENDED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_SUSPENDED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_SUSPENDED");
    expect(events[0].errorCode).toBe("GRANT_SUSPENDED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("REVOKED dashboard grant (same rejection site, before dashboard logic) -> HTTP 403 GRANT_REVOKED + exactly one media.grant.revoked_attempted (DASHBOARD_PREVIEW, no providerId)", async () => {
    await putOriginal();
    const uuid = "e5518400-e29b-41d4-a716-446655440003";
    const url = await issueUrl(uuid, {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-slice55",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    await setGrantStatus(url, uuid, "REVOKED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_REVOKED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].errorCode).toBe("GRANT_REVOKED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBeUndefined();
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("REVOKED bearer grant (same rejection site) -> HTTP 403 GRANT_REVOKED + exactly one media.grant.revoked_attempted (BEARER_DIRECT, no providerId)", async () => {
    await putOriginal();
    const uuid = "e5518400-e29b-41d4-a716-446655440004";
    const url = await issueUrl(uuid, {
      accessMode: "BEARER_DIRECT",
    });
    await setGrantStatus(url, uuid, "REVOKED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_REVOKED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].errorCode).toBe("GRANT_REVOKED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("BEARER_DIRECT");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBeUndefined();
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("ACTIVE provider grant control -> HTTP 200 delivery unchanged + ZERO media.grant.revoked_attempted (selectivity)", async () => {
    await putOriginal();
    const uuid = "e5518400-e29b-41d4-a716-446655440005";
    const url = await issueUrl(uuid, {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID,
    });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const body = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    cap.stop();
    expect(res.status).toBe(200);
    expect(new Uint8Array(body)).toEqual(ORIGINAL_BODY);
    expect(byEvent(cap.payloads, EVENT)).toHaveLength(0);
  });
});
