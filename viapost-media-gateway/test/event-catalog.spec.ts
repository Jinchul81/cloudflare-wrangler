// P0-19-T01 (R01): event-catalog pins — every Gateway-layer structured
// event cause reachable from an HTTP trigger is pinned here with
// exactly-one assertions on event/outcome/status/errorCode plus the
// pseudonymous fields actually emitted (tenantRef/accessMode), and a
// serialized-payload check that no marker secret, signed URL, or R2 key
// leaks. Converted from the landed probe (P1-P7); noise events
// (media.reader.cache_result) are asserted by presence only, never
// counted. Layering: DO-internal calls (OwnerMediaDO.admit/recoverLease,
// GrantGroupDO sweep) emit nothing structured by design — the
// Gateway-layer observers are handlePublic's admission.rejected /
// quota.denied logs and byte-quota-service's drainPendingIntents
// (media.settlement.uncertain, Slice 35). See the Slice 35 report for
// the full R01 audit map and GAP dispositions.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-probe";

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
    mediaFileId: "media-probe", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-probe",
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

describe("P0-19-T01 event catalog", () => {
  it("bad backend signature -> exactly one media.grant.auth_failed (401, GRANT_AUTH_FAILED), no secrets in payload", async () => {
    const cap = captureAll();
    const req = await sign("/_internal/v1/grants/ensure", "POST", "d3518400-e29b-41d4-a716-446655440000", grantBody({ uuid: "d3518400-e29b-41d4-a716-446655440000", idempotencyKey: "d3518400-e29b-41d4-a716-446655440000" }), WRONG_SECRET);
    const res = await SELF.fetch(req);
    cap.stop();
    expect(res.status).toBe(401);
    const events = byEvent(cap.payloads, "media.grant.auth_failed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_AUTH_FAILED");
    expect(events[0].status).toBe(401);
    expectClean(events[0], [req.url]);
  });

  it("dashboard per-user stream cap 0 -> exactly one media.delivery.stream_capacity_exceeded (429)", async () => {
    await putOriginal();
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440001", {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-catalog-cap",
      effectivePolicy: { providerGrantTtlSeconds: 7200, maxConcurrentStreamsPerUser: 0 },
    });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    cap.stop();
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.delivery.stream_capacity_exceeded");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("STREAM_CAPACITY_EXCEEDED");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("bearer byte limit exceeded -> exactly one media.quota.denied (429, QUOTA_DENIED/GRANT_BYTE_LIMIT)", async () => {
    await putOriginal();
    // Slice 254 test-data adaptation: pre-Reader reservation sizes
    // against grant.fileSizeBytes. fileSizeBytes "32" (= actual object
    // size; bearer limit 32x10=320) reserves/settles 32 per GET, so the
    // limit is exceeded cumulatively on the 11th GET (used 320 +
    // reserve 32 > 320, grant-group reserveGrantBytes strict >).
    // Loop bound raised 6 -> 15 to reach it; every assertion below,
    // including bytesReserved=="32", is unchanged.
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440002", { accessMode: "BEARER_DIRECT", fileSizeBytes: "32" });
    const cap = captureAll();
    let status = 0;
    for (let i = 0; i < 15; i++) {
      const res = await SELF.fetch(url);
      status = res.status;
      await res.arrayBuffer().catch(() => undefined);
      if (status !== 200) break;
    }
    cap.stop();
    expect(status).toBe(429);
    // Noise (media.reader.cache_result per served request) is not counted.
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("QUOTA_DENIED");
    expect(events[0].errorCode).toBe("GRANT_BYTE_LIMIT");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("BEARER_DIRECT");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(typeof events[0].reservationId).toBe("string");
    expect(events[0].bytesReserved).toBe("32");
    expectClean(events[0], [url]);
  });

  it("provider byte budget exceeded -> exactly one media.quota.denied (429, QUOTA_DENIED/TENANT_QUOTA_EXCEEDED)", async () => {
    await putOriginal();
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440003", {
      accessMode: "PROVIDER_FETCH", providerId: "provider-catalog", providerByteBudget: "10",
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
    expectClean(events[0], [url]);
  });

  it("OwnerMedia admission full -> exactly one media.admission.rejected (429, ADMISSION_REJECTED), distinct from stream_capacity_exceeded", async () => {
    await putOriginal();
    const uuid = "d3518400-e29b-41d4-a716-446655440004";
    const url = await issueUrl(uuid, {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-catalog-adm",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    // Fill OwnerMediaDO for this grant to the vitest-env ceiling (71/user).
    const stub = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(`grant:${uuid}:owner`) as unknown as {
      admit(a: Record<string, unknown>): Promise<{ status: string; reason?: string }>;
    };
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 71; i++) {
      const r = await stub.admit({ grantId: uuid, streamId: `fill-${i}`, expectedBytes: 0, fileSizeBytes: 0, grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: today, forceRollback: false, dailyLimitBytes: null, accessType: "DASHBOARD_PREVIEW", mediaId: "media-probe", maxDashboardStreamsPerUser: 71, maxDashboardStreamsPerMedia: 72 });
      expect(r.status).toBe("ADMITTED");
    }
    const cap = captureAll();
    const res = await SELF.fetch(url);
    cap.stop();
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.admission.rejected");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("ADMISSION_REJECTED");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(byEvent(cap.payloads, "media.delivery.stream_capacity_exceeded")).toHaveLength(0);
    expectClean(events[0], [url]);
  });

  it("missing object 404 -> no media.reader.unavailable (404 is not an error event)", async () => {
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440005", { r2ObjectKey: "user/t/never-put-catalog.mp4" });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    await res.arrayBuffer().catch(() => undefined);
    cap.stop();
    expect(res.status).toBe(404);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    // Anti-vacuity: the Reader really was reached and reported its 404.
    const cacheResults = byEvent(cap.payloads, "media.reader.cache_result");
    expect(cacheResults.length).toBeGreaterThanOrEqual(1);
    expect(cacheResults.some((p) => p.readerStatus === 404)).toBe(true);
  });

  it("Reader 5xx response -> exactly one media.reader.unavailable (502, READER_UNAVAILABLE) and HTTP 503", async () => {
    await putOriginal();
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440006", { accessMode: "PROVIDER_FETCH" });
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
    expectClean(events[0], [url]);
  });

  it("Reader fetch throws -> no media.reader.unavailable; entry media.gateway.unhandled_error (INTERNAL_ERROR) and HTTP 500", async () => {
    await putOriginal();
    const url = await issueUrl("d3518400-e29b-41d4-a716-446655440007", { accessMode: "PROVIDER_FETCH" });
    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    (reader as Record<string, unknown>).fetch = async () => { throw new Error("catalog reader boom"); };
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

  it("uncertain settlement intent delivered by drain -> exactly one media.settlement.uncertain (UNCERTAIN_SETTLEMENT)", async () => {
    const stubEnv = drainStubEnv("UNCERTAIN", "res-catalog-unc", "700");
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(stubEnv);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    const events = byEvent(cap.payloads, "media.settlement.uncertain");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("UNCERTAIN_SETTLEMENT");
    expect(events[0].completion).toBe("UNCERTAIN");
    expect(events[0].reservationId).toBe("res-catalog-unc");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].bytesForwarded).toBe("700");
    expectClean(events[0]);
  });

  it("completed settlement intent delivered by drain -> no media.settlement.uncertain (selectivity)", async () => {
    const stubEnv = drainStubEnv("COMPLETED", "res-catalog-completed", "900");
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(stubEnv);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 1, failed: 0 });
    expect(byEvent(cap.payloads, "media.settlement.uncertain")).toHaveLength(0);
  });
});

/**
 * Stub-env harness for the exported Gateway-layer dispatcher
 * (byte-quota-service.drainPendingIntents — the same function the
 * scheduled() cron and POST /_internal/v1/settle-drain HTTP route call).
 * Only allocator shard v2:s0 lists the test group; every other
 * version/shard in the dispatcher sweep reports no groups/intents.
 */
function drainStubEnv(completion: string, reservationId: string, bytesForwarded: string): GatewayEnv {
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
            ? [{ reservationId, tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded, completion, providerId: null }]
            : [],
        markTenantSettled: async () => ({ decision: "MARKED" }),
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({
        settleTenantBytes: async () => ({ decision: "SETTLED" }),
      }),
    },
  } as unknown as GatewayEnv;
}
