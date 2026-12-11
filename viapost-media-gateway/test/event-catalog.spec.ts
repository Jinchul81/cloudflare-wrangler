// V2 event-catalog pins: only events actually emitted by current src
// are pinned here — media.reader.cache_result (per Reader proxy) and
// media.reader.proxy_5xx. All dead V1-only names (media.grant.*,
// media.policy.synced, media.quota.denied, media.admission.rejected,
// media.delivery.stream_capacity_exceeded/session_rate_limited/
// not_modified/completed, media.reader.unavailable,
// media.gateway.unhandled_error, ...) were removed from the V2 catalog;
// selectivity assertions pin their absence. Quota/admission pins now
// assert V2 HTTP behaviour (OwnerMediaDO daily bytes + dashboard
// concurrency via settings catalog) instead of structured events.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-probe";
// Distinct owner per test so dashboard/daily DO state never leaks across pins.
const owner = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;
const DEAD_EVENTS = [
  "media.grant.auth_failed", "media.grant.issued", "media.grant.conflict",
  "media.policy.synced", "media.quota.denied", "media.admission.rejected",
  "media.delivery.stream_capacity_exceeded", "media.delivery.session_rate_limited",
  "media.delivery.not_modified", "media.delivery.completed",
  "media.reader.unavailable", "media.gateway.unhandled_error",
  "media.dispatcher.completed", "media.dispatcher.phase_failed",
  "media.settlement.byte_settlement_failed", "media.stream.heartbeat_failed",
  "media.security.revoked_key_attempted",
];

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
const savedEnv = new Map<string, unknown>();
function setEnv(name: string, value: string): void {
  const rec = env as unknown as Record<string, unknown>;
  if (!savedEnv.has(name)) savedEnv.set(name, rec[name]);
  rec[name] = value;
}
afterEach(() => {
  vi.restoreAllMocks();
  const rec = env as unknown as Record<string, unknown>;
  for (const [k, v] of savedEnv) { if (v === undefined) delete rec[k]; else rec[k] = v; }
  savedEnv.clear();
});

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}
function expectNoDeadEvents(payloads: Payload[]): void {
  for (const e of DEAD_EVENTS) expect(byEvent(payloads, e), e).toHaveLength(0);
}
function expectClean(payloads: Payload[], extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payloads);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, WRONG_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}
async function errorCode(res: Response): Promise<string | undefined> {
  const body = (await res.clone().json().catch(() => ({}))) as { error?: unknown };
  if (typeof body.error === "string") return body.error;
  return (body.error as { code?: string } | undefined)?.code;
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
function grantBody(uuid: string, ownerUserId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-probe", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "32", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-probe",
    generation: 1, ownerUserId, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, uuid, idempotencyKey: uuid, ...overrides,
  });
}
async function issue(uuid: string, ownerUserId: string, overrides: Record<string, unknown> = {}): Promise<{ url: string; grantId: string }> {
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, ownerUserId, overrides)));
  expect(res.status).toBe(200);
  return (await res.json()) as { url: string; grantId: string };
}
async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}
function ownerStub(ownerUserId: string) {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): never } }).OWNER_MEDIA.getByName(`user:${ownerUserId}:owner`) as unknown as {
    admitGrant(a: Record<string, unknown>): Promise<{ status: string }>;
    settle(streamId: string, bytes: number): Promise<unknown>;
  };
}

describe("V2 event catalog", () => {
  it("bad backend signature -> 401 INVALID_SIGNATURE, zero dead grant events, no secrets in payload", async () => {
    const uuid = "d3518400-e29b-41d4-a716-446655440000";
    const cap = captureAll();
    const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, owner(1)), WRONG_SECRET);
    const res = await SELF.fetch(req);
    const code = await errorCode(res);
    cap.stop();
    expect(res.status).toBe(401);
    expect(code).toBe("INVALID_SIGNATURE");
    expectNoDeadEvents(cap.payloads);
    expectClean(cap.payloads, [req.url]);
  });

  it("dashboard concurrency full (OwnerMediaDO, settings ceiling 1) -> 429 CONCURRENCY_LIMIT, zero dead admission events", async () => {
    await putOriginal();
    const o = owner(2);
    const { url, grantId } = await issue("d3518400-e29b-41d4-a716-446655440001", o, { accessMode: "DASHBOARD_PREVIEW" });
    setEnv("MAX_DASHBOARD_STREAMS_PER_USER", "1");
    setEnv("MAX_DASHBOARD_STREAMS_PER_MEDIA", "72");
    const occ = await ownerStub(o).admitGrant({ streamId: "occupant-ec1", grantId, expectedBytes: 32, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 72 });
    expect(occ.status).toBe("ADMITTED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const code = await errorCode(res);
    cap.stop();
    await ownerStub(o).settle("occupant-ec1", 0);
    expect(res.status).toBe(429);
    expect(code).toBe("CONCURRENCY_LIMIT");
    expectNoDeadEvents(cap.payloads);
    expectClean(cap.payloads, [url]);
  });

  it("daily byte quota exceeded (1-byte daily limit, 32-byte grant) -> 429 QUOTA_EXCEEDED, zero media.quota.denied", async () => {
    await putOriginal();
    const { url } = await issue("d3518400-e29b-41d4-a716-446655440002", owner(3));
    setEnv("USER_DAILY_TRANSFER_LIMIT_MB", "0.000001"); // 1 byte
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const code = await errorCode(res);
    cap.stop();
    expect(res.status).toBe(429);
    expect(code).toBe("QUOTA_EXCEEDED");
    expectNoDeadEvents(cap.payloads);
    expectClean(cap.payloads, [url]);
  });

  it("successful GET -> 200 body, cache_result(readerStatus 200) present, zero dead events", async () => {
    await putOriginal();
    const { url } = await issue("d3518400-e29b-41d4-a716-446655440003", owner(4));
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const body = new Uint8Array(await res.arrayBuffer());
    cap.stop();
    expect(res.status).toBe(200);
    expect(body).toEqual(ORIGINAL_BODY);
    const cache = byEvent(cap.payloads, "media.reader.cache_result");
    expect(cache.length).toBeGreaterThanOrEqual(1);
    expect(cache.some((p) => p.readerStatus === 200)).toBe(true);
    expect(cache[0].readMode).toBeTruthy();
    expectNoDeadEvents(cap.payloads);
  });

  it("missing object 404 -> cache_result(readerStatus 404), zero proxy_5xx/dead events", async () => {
    const { url } = await issue("d3518400-e29b-41d4-a716-446655440004", owner(5), { r2ObjectKey: "user/t/never-put-catalog.mp4" });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    await res.arrayBuffer().catch(() => undefined);
    cap.stop();
    expect(res.status).toBe(404);
    const cache = byEvent(cap.payloads, "media.reader.cache_result");
    expect(cache.some((p) => p.readerStatus === 404)).toBe(true);
    expect(byEvent(cap.payloads, "media.reader.proxy_5xx")).toHaveLength(0);
    expectNoDeadEvents(cap.payloads);
  });

  it("Reader 5xx -> HTTP 503 + exactly one media.reader.proxy_5xx (READER_PROXY_5XX, 502) + cache_result 502", async () => {
    await putOriginal();
    const { url } = await issue("d3518400-e29b-41d4-a716-446655440005", owner(6));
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
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(502);
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 502)).toBe(true);
    expectNoDeadEvents(cap.payloads);
    expectClean(cap.payloads, [url]);
  });

  it("Reader fetch throws -> HTTP 503 READER_UNAVAILABLE, zero proxy_5xx/unhandled_error", async () => {
    await putOriginal();
    const { url } = await issue("d3518400-e29b-41d4-a716-446655440006", owner(7));
    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    (reader as Record<string, unknown>).fetch = async () => { throw new Error("catalog reader boom"); };
    const cap = captureAll();
    let res: Response;
    let code: string | undefined;
    try {
      res = await SELF.fetch(url);
      code = await errorCode(res);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      (reader as Record<string, unknown>).fetch = originalFetch;
    }
    expect(res.status).toBe(503);
    expect(code).toBe("READER_UNAVAILABLE");
    expect(byEvent(cap.payloads, "media.reader.proxy_5xx")).toHaveLength(0);
    expectNoDeadEvents(cap.payloads);
    expectClean(cap.payloads, [url]);
  });
});
