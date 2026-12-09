// P0-19-T03 (R03): quota-event traceability pins — repeated quota-limiting
// occurrences for one tenant share the approved correlation field
// (`tenantRef`, the allowlisted pseudonymous tenant reference in
// src/observability/logger.ts) with distinct per-occurrence requestId /
// reservationId, and different tenants are distinguishable by tenantRef
// with no cross-attribution. Local console sink only: this pins the
// emitted event SHAPE/correlation; Watcher storage/retrievability is
// U-06-gated and NOT claimed here (docs/specs/P0-19... line ~77).
//
// Audit basis (verified in src, Slice 41):
// - reserveBoth (src/services/byte-quota-service.ts) returns reason codes
//   only (GRANT_BYTE_LIMIT / TENANT_QUOTA_EXCEEDED, 429) and never logs;
//   its sole HTTP caller (handlePublic, src/index.ts) emits exactly one
//   media.quota.denied per reserveBoth failure with
//   tenantRef = grant.tenantId, reservationId, requestId/deliveryId,
//   outcome QUOTA_DENIED, errorCode and bytesReserved.
// - OwnerMediaDO.admit returns reason codes only (incl. QUOTA_EXCEEDED,
//   src/durable-objects/owner-media.ts) and never logs; the Gateway
//   caller translates ANY DO rejection to HTTP 429 with exactly one
//   media.admission.rejected carrying tenantRef (src/index.ts). The
//   DO QUOTA_EXCEEDED branch itself is unreachable over HTTP today
//   (the caller passes dailyLimitBytes: null / expectedBytes: 0), so the
//   admission pin below triggers the same Gateway translation site via
//   a reachable DO rejection (concurrency full) and pins its correlation
//   identically; it does not claim a QUOTA_EXCEEDED-reason HTTP trigger.
// - grant.tenantId is required non-empty at issuance
//   (src/validate.ts), so tenantRef is present on every reachable grant.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT_A = "tenant-trace-a";
const TENANT_B = "tenant-trace-b";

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
function grantBody(tenantId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-trace", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-trace",
    generation: 1, tenantId, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}
async function issueUrl(uuid: string, tenantId: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(tenantId, { uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}
async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}
async function fetchText(url: string): Promise<{ status: number; text: string }> {
  const res = await SELF.fetch(url);
  const text = await res.text().catch(() => "");
  return { status: res.status, text };
}

describe("P0-19-T03 quota traceability (tenantRef correlation)", () => {
  it("same tenant exceeds bearer byte limit twice (two independent grants) -> exactly two media.quota.denied sharing tenantRef, distinct requestId/reservationId, no secrets", async () => {
    await putOriginal();
    // Slice 254 setup adaptation (ruling 3; assertions preserved):
    // pre-Reader reservation sizes against grant.fileSizeBytes, and
    // reserveGrantBytes denies when used+reserved+requested > limit
    // (strict >, cumulative). A first-GET deny via CL(32) > limit is
    // unreachable (limit is always fileSizeBytes x10 > one reservation),
    // so deny is driven cumulatively: fileSizeBytes "32" (= actual
    // object size; limit 320) reserves/settles 32 per GET and denies on
    // the 11th GET per grant (used 320 + reserve 32 > 320). Both grants
    // reach GRANT_BYTE_LIMIT 429; every assertion below — including
    // bytesReserved=="32" and distinct requestId/reservationId — holds.
    const url1 = await issueUrl("f4100000-e29b-41d4-a716-446655440001", TENANT_A, { accessMode: "BEARER_DIRECT", fileSizeBytes: "32" });
    const url2 = await issueUrl("f4100000-e29b-41d4-a716-446655440002", TENANT_A, { accessMode: "BEARER_DIRECT", fileSizeBytes: "32" });
    const cap = captureAll();
    async function fetchUntilDenied(url: string): Promise<{ status: number }> {
      let status = 0;
      for (let i = 0; i < 15; i++) {
        status = (await fetchText(url)).status;
        if (status !== 200) break;
      }
      return { status };
    }
    const first = await fetchUntilDenied(url1);
    const second = await fetchUntilDenied(url2);
    cap.stop();
    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.tenantRef).toBe(TENANT_A);
      expect(e.outcome).toBe("QUOTA_DENIED");
      expect(e.errorCode).toBe("GRANT_BYTE_LIMIT");
      expect(e.status).toBe(429);
      expect(e.accessMode).toBe("BEARER_DIRECT");
      expect(e.bytesReserved).toBe("32");
      expect(typeof e.requestId).toBe("string");
      expect((e.requestId as string).length).toBeGreaterThan(0);
      expect(e.deliveryId).toBe(e.requestId);
      expect(typeof e.reservationId).toBe("string");
      expect((e.reservationId as string).length).toBeGreaterThan(0);
      expectClean(e, [url1, url2]);
    }
    // Same correlation field value, distinct per-occurrence identities.
    expect(events[0].tenantRef).toBe(events[1].tenantRef);
    expect(events[0].requestId).not.toBe(events[1].requestId);
    expect(events[0].reservationId).not.toBe(events[1].reservationId);
  });

  it("different tenants exceed provider byte budget -> media.quota.denied events distinguishable by tenantRef, no cross-attribution", async () => {
    await putOriginal();
    const urlA = await issueUrl("f4100000-e29b-41d4-a716-446655440010", TENANT_A, {
      accessMode: "PROVIDER_FETCH", providerId: "provider-trace-a", providerByteBudget: "10",
    });
    const urlB = await issueUrl("f4100000-e29b-41d4-a716-446655440011", TENANT_B, {
      accessMode: "PROVIDER_FETCH", providerId: "provider-trace-b", providerByteBudget: "10",
    });
    const cap = captureAll();
    const resA = await fetchText(urlA);
    const resB = await fetchText(urlB);
    cap.stop();
    expect(resA.status).toBe(429);
    expect(resB.status).toBe(429);
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(2);
    expect(events[0].tenantRef).toBe(TENANT_A);
    expect(events[1].tenantRef).toBe(TENANT_B);
    expect(events[0].tenantRef).not.toBe(events[1].tenantRef);
    for (const e of events) {
      expect(e.outcome).toBe("QUOTA_DENIED");
      expect(e.errorCode).toBe("TENANT_QUOTA_EXCEEDED");
      expect(e.status).toBe(429);
      expect(e.accessMode).toBe("PROVIDER_FETCH");
      expect(typeof e.reservationId).toBe("string");
      expect(e.deliveryId).toBe(e.requestId);
      expectClean(e, [urlA, urlB]);
    }
    expect(events[0].requestId).not.toBe(events[1].requestId);
    expect(events[0].reservationId).not.toBe(events[1].reservationId);
    // No cross-attribution: each tenantRef maps to exactly its own event.
    expect(byEvent(cap.payloads, "media.quota.denied").filter((p) => p.tenantRef === TENANT_A)).toHaveLength(1);
    expect(byEvent(cap.payloads, "media.quota.denied").filter((p) => p.tenantRef === TENANT_B)).toHaveLength(1);
  });

  it("OwnerMediaDO rejection translated at Gateway twice (same tenant) -> exactly two media.admission.rejected sharing tenantRef, distinct requestId", async () => {
    await putOriginal();
    const uuid = "f4100000-e29b-41d4-a716-446655440020";
    const url = await issueUrl(uuid, TENANT_A, {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-trace-admission",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    // Fill OwnerMediaDO for this grant to the vitest-env ceiling (71/user),
    // the same deterministic trigger as test/event-catalog.spec.ts. The
    // HTTP caller passes dailyLimitBytes: null, so the reachable DO
    // rejection here is the concurrency ceiling; the Gateway translation
    // site (media.admission.rejected + tenantRef) is shared by every DO
    // reason code, incl. QUOTA_EXCEEDED if that branch becomes reachable.
    const stub = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(`grant:${uuid}:owner`) as unknown as {
      admit(a: Record<string, unknown>): Promise<{ status: string; reason?: string }>;
    };
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 71; i++) {
      const r = await stub.admit({ grantId: uuid, streamId: `fill-${i}`, expectedBytes: 0, fileSizeBytes: 0, grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: today, forceRollback: false, dailyLimitBytes: null, accessType: "DASHBOARD_PREVIEW", mediaId: "media-trace", maxDashboardStreamsPerUser: 71, maxDashboardStreamsPerMedia: 72 });
      expect(r.status).toBe("ADMITTED");
    }
    const cap = captureAll();
    const first = await fetchText(url);
    const second = await fetchText(url);
    cap.stop();
    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
    expect(first.text).toContain("CONCURRENCY_LIMIT");
    expect(second.text).toContain("CONCURRENCY_LIMIT");
    const events = byEvent(cap.payloads, "media.admission.rejected");
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.tenantRef).toBe(TENANT_A);
      expect(e.outcome).toBe("ADMISSION_REJECTED");
      expect(e.status).toBe(429);
      expect(e.accessMode).toBe("DASHBOARD_PREVIEW");
      expect(typeof e.requestId).toBe("string");
      expect((e.requestId as string).length).toBeGreaterThan(0);
      expect(e.deliveryId).toBe(e.requestId);
      expectClean(e, [url]);
    }
    expect(events[0].tenantRef).toBe(events[1].tenantRef);
    expect(events[0].requestId).not.toBe(events[1].requestId);
  });
});
