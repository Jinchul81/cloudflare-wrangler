// Slice 44 (P0-19-R01 PARTIAL row from Slice 35): provider-error emission
// audit pins. Every provider-attributable failure cause reachable at the
// Gateway layer is pinned here with exactly-one assertions on the
// structured event emitted by handlePublic (src/index.ts):
//   (a) tenant/provider byte budget exceeded -> media.quota.denied
//       (TENANT_QUOTA_EXCEEDED; trigger shape = Slice 35 pin, extended
//       with the provider-correlating field asserted below)
//   (b) REVOKED provider grant -> HTTP 403 GRANT_REVOKED + exactly one
//       media.grant.revoked_attempted (Slice 55 closed the Slice 44
//       proven-absence GAP; see revoked-grant-event.spec.ts)
//   (c) provider-mode Reader failure -> media.reader.unavailable on 5xx;
//       fetch-throw -> media.gateway.unhandled_error, no unavailable
//   (e) provider-mode admission rejection -> media.admission.rejected
//       (Gateway translation site; the real OwnerMediaDO provider branch
//       is unreachable over HTTP today — see the mock note below)
// Platform pull/init failures (TikTok init, YouTube upload) happen in the
// Backend and never reach the Gateway; they are GAP-backend-scope and are
// documented with file evidence in the Slice 44 report, not pinned here.
//
// Provider context: accessMode=PROVIDER_FETCH + tenantRef are emitted by
// every site below. Slice 44 additionally pins the pseudonymous
// providerId (internal account UUID issued by the Backend) on the three
// provider-error sites; it must pass the logger allowlist (Slice 31
// sanitizer contract) and never leak the signed URL / R2 key / secrets.
//
// Admission mock note: handlePublic hardcodes admit() args
// (grantStatus ACTIVE, expectedBytes 0, dailyLimitBytes null —
// src/index.ts) and OwnerMediaDO exempts PROVIDER_FETCH from its
// concurrency ceilings (src/durable-objects/owner-media.ts), so no real
// DO rejection is reachable for a provider grant over HTTP today. The
// DO return is therefore stubbed (same technique Slice 35 used for the
// Reader 5xx) to pin the Gateway translation/emission site only; this
// does NOT claim a reachable DO rejection reason.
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
const TENANT = "tenant-provider-error";
const PROVIDER_ID = "provider-slice44";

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
    mediaFileId: "media-provider-error", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-provider-error",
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

describe("Slice 44 provider-error event pins", () => {
  it("(c) provider-mode Reader 5xx -> exactly one media.reader.unavailable (502, PROVIDER_FETCH) carrying providerId, HTTP 503", async () => {
    await putOriginal();
    const url = await issueUrl("d4418400-e29b-41d4-a716-446655440001", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
    });
    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    (reader as Record<string, unknown>).fetch = async () => new Response("reader down", { status: 502 });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      (reader as Record<string, unknown>).fetch = originalFetch;
    }
    expect(res.status).toBe(503);
    const events = byEvent(cap.payloads, "media.reader.unavailable");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_UNAVAILABLE");
    expect(events[0].status).toBe(502);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("(c) provider-mode Reader fetch throws -> no media.reader.unavailable; exactly one media.gateway.unhandled_error (INTERNAL_ERROR), HTTP 500", async () => {
    await putOriginal();
    const url = await issueUrl("d4418400-e29b-41d4-a716-446655440002", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID,
    });
    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    (reader as Record<string, unknown>).fetch = async () => { throw new Error("provider reader boom"); };
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      (reader as Record<string, unknown>).fetch = originalFetch;
    }
    expect(res.status).toBe(500);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    const events = byEvent(cap.payloads, "media.gateway.unhandled_error");
    expect(events).toHaveLength(1);
    expect(events[0].errorCode).toBe("INTERNAL_ERROR");
    expectClean(events[0], [url]);
  });

  it("(e) provider-mode admission rejection (stubbed DO return) -> exactly one media.admission.rejected (429, PROVIDER_FETCH) carrying providerId", async () => {
    await putOriginal();
    const url = await issueUrl("d4418400-e29b-41d4-a716-446655440003", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
    });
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
    expect(events[0].outcome).toBe("ADMISSION_REJECTED");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(byEvent(cap.payloads, "media.delivery.stream_capacity_exceeded")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    expectClean(events[0], [url]);
  });

  it("(a) provider byte budget exceeded -> exactly one media.quota.denied (429, TENANT_QUOTA_EXCEEDED, PROVIDER_FETCH) carrying providerId", async () => {
    await putOriginal();
    const url = await issueUrl("d4418400-e29b-41d4-a716-446655440004", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "10",
    });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    await res.arrayBuffer().catch(() => undefined);
    cap.stop();
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("QUOTA_DENIED");
    expect(events[0].errorCode).toBe("TENANT_QUOTA_EXCEEDED");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(typeof events[0].reservationId).toBe("string");
    expectClean(events[0], [url]);
  });

  it("(b) REVOKED provider grant -> HTTP 403 GRANT_REVOKED + exactly one media.grant.revoked_attempted (Slice 55 GAP (b) closure)", async () => {
    await putOriginal();
    const uuid = "d4418400-e29b-41d4-a716-446655440005";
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
    // Slice 55: the revoked branch now emits exactly one
    // media.grant.revoked_attempted (403, GRANT_REVOKED) carrying
    // providerId; HTTP status/body unchanged. Every OTHER error-catalog
    // event this slice audits must still be absent. (This pin replaced
    // Slice 44's proven-absence assertion deliberately.)
    const revokedEvents = byEvent(cap.payloads, "media.grant.revoked_attempted");
    expect(revokedEvents).toHaveLength(1);
    expect(revokedEvents[0].outcome).toBe("GRANT_REVOKED");
    expect(revokedEvents[0].errorCode).toBe("GRANT_REVOKED");
    expect(revokedEvents[0].status).toBe(403);
    expect(revokedEvents[0].accessMode).toBe("PROVIDER_FETCH");
    expect(revokedEvents[0].tenantRef).toBe(TENANT);
    expect(revokedEvents[0].providerId).toBe(PROVIDER_ID);
    expect(revokedEvents[0].requestId).toBe(revokedEvents[0].deliveryId);
    expectClean(revokedEvents[0], [url]);
    for (const event of [
      "media.reader.unavailable",
      "media.admission.rejected",
      "media.quota.denied",
      "media.delivery.stream_capacity_exceeded",
      "media.gateway.unhandled_error",
      "media.reader.contract_violation",
    ]) {
      expect(byEvent(cap.payloads, event), event).toHaveLength(0);
    }
  });
});
