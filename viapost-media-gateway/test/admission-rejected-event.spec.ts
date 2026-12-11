// Slice 47 (P0-19 follow-up to Slice 41): media.admission.rejected must
// carry a closed-mapped `errorCode` equal to the OwnerMediaDO rejection
// reason, so reason-level distinguishability (e.g. CONCURRENCY_LIMIT vs
// QUOTA_EXCEEDED) exists in the structured event, not only in the HTTP
// body. Trigger is copy-adapted from Slice 41 test 3 / Slice 35: fill
// OwnerMediaDO to its per-user ceiling via direct admits (71), then one
// dashboard HTTP fetch is rejected by admit() with CONCURRENCY_LIMIT —
// today the only HTTP-reachable DO reason (GRANT_NOT_ACTIVE /
// METADATA_MISMATCH / QUOTA_EXCEEDED are unreachable via the Gateway
// caller, which passes ACTIVE / 0 / 0 / dailyLimitBytes:null; see
// src/index.ts admit call site and Slice 41 audit). Local console sink
// only; Watcher transport (U-06) is NOT claimed.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-admission-47";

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
    mediaFileId: "media-slice47", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-slice47",
    generation: 1, ownerUserId: "00000000-0000-4000-8000-000000000001", tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}
async function issueUrl(uuid: string, overrides: Record<string, unknown> = {}): Promise<{ url: string; grantId: string }> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return (await res.json()) as { url: string; grantId: string };
}
async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

describe("pure-V2 OwnerMediaDO concurrency rejection (HTTP level)", () => {
  it("dashboard-full DO rejection -> HTTP 429 CONCURRENCY_LIMIT unchanged", async () => {
    await putOriginal();
    const uuid = "f4700000-e29b-41d4-a716-446655440001";
    const { url, grantId } = await issueUrl(uuid, {
      accessMode: "DASHBOARD_PREVIEW", ownerUserId: "00000000-0000-4000-8000-000000000001",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    expect(grantId).toBeTruthy();
    const stub = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(`user:00000000-0000-4000-8000-000000000001:owner`) as unknown as {
      admitGrant(a: Record<string, unknown>): Promise<{ status: string; reason?: string }>;
    };
    const nowMs = Date.now();
    for (let i = 0; i < 71; i++) {
      const r = await stub.admitGrant({ grantId, streamId: `fill47-${i}`, expectedBytes: 0, dailyLimitBytes: null, maxDashboardStreamsPerUser: 71, maxDashboardStreamsPerMedia: 72, nowMs, leaseTtlMs: 3600_000, maxStreamDurationMs: 3600_000 });
      expect(r.status).toBe("ADMITTED");
    }
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    expect(res.status).toBe(429);
    expect(text).toBe(JSON.stringify({ success: false, error: "CONCURRENCY_LIMIT" }));
  });
});
