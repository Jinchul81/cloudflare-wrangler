// Slice 58 (Slice 50 gap G5): media.reader.contract_violation pin +
// provider-parity. Audit baseline (Slice 50 §1.2 #11 / G5): the emit site
// (src/index.ts, preheader validation failure -> HTTP 502
// READER_CONTRACT_VIOLATION) existed but had NO positive exactly-one pin —
// the only pre-existing test/ mention of the event name was the absence
// list in provider-error-event.spec.ts's REVOKED-grant case (asserting
// zero on that unrelated path). The sibling reader event
// media.reader.unavailable (Slice 35/44 pins) carries providerId via
// providerIdFor(grant); contract_violation did not — the same parity
// defect Slice 44 fixed for media.quota.denied.
//
// Triggers reach the emit site via SELF with a stubbed MEDIA_READER.fetch
// returning deterministic contract-violating 200/206 shapes (Slice 5b/10
// trigger shapes, made HTTP-reachable by the Slice 10 admitted-range
// derivation in src/index.ts):
//   - 206 answering the WRONG interval for a ranged admission
//     (range-classes gate passes: bytes=0-9 vs grant total), and
//   - 200 partial-as-full: a 200 carrying a Content-Range header.
// Validator-level shapes (length mismatch on 206, total mismatch) are
// pinned at unit level in admitted-contract.spec.ts; here only shapes
// that survive the Gateway's provisional-contract derivation are used.
// Clean-path selectivity: compliant stubbed 200/206 emit ZERO
// contract_violation events (anti-vacuity: media.reader.cache_result
// proves the stubbed Reader was actually reached).
//
// errorCode taxonomy (deliberate, see Slice 58 report): NO errorCode is
// asserted — and its absence is pinned — because the closest sibling
// media.reader.unavailable is outcome-only (Slice 35 pin; no errorCode),
// and every errorCode-bearing site in src/index.ts carries granularity
// BEYOND outcome (quota.denied: GRANT_BYTE_LIMIT/TENANT_QUOTA_EXCEEDED;
// admission.rejected: closed 5-code map; config.error: typed catalog
// code; revoked_key_attempted: REVOKED_KEY_ID). CONTRACT_VIOLATION as an
// errorCode would merely duplicate outcome (the HTTP code is
// READER_CONTRACT_VIOLATION). providerId is the parity fix.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-contract-violation";
const PROVIDER_ID = "provider-slice58";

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
    mediaFileId: "media-contract-violation", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-contract-violation",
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

/** Swap MEDIA_READER.fetch for a deterministic stub for the duration of run(). */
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

describe("Slice 58 media.reader.contract_violation pins", () => {
  it("dashboard-mode 206 wrong interval -> exactly one media.reader.contract_violation (502, CONTRACT_VIOLATION, DASHBOARD_PREVIEW), HTTP 502 READER_CONTRACT_VIOLATION unchanged", async () => {
    await putOriginal();
    const url = await issueUrl("d58a8400-e29b-41d4-a716-446655440001", {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-contract-violation-dash",
    });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await withReaderStub(
        async () => new Response(ORIGINAL_BODY.subarray(10, 20), {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 10-19/32", "Content-Length": "10" },
        }),
        async () => {
          const r = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(502);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_CONTRACT_VIOLATION" });
    const events = byEvent(cap.payloads, "media.reader.contract_violation");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("CONTRACT_VIOLATION");
    expect(events[0].status).toBe(502);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(events[0].providerId).toBeUndefined();
    expect(events[0].errorCode).toBeUndefined();
    // Anti-vacuity + selectivity vs the sibling reader event.
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 206)).toBe(true);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    expectClean(events[0], [url]);
  });

  it("provider-mode 200 partial-as-full -> exactly one media.reader.contract_violation (502, CONTRACT_VIOLATION, PROVIDER_FETCH) carrying providerId, HTTP 502 unchanged", async () => {
    await putOriginal();
    const url = await issueUrl("d58a8400-e29b-41d4-a716-446655440002", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
    });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await withReaderStub(
        async () => new Response(ORIGINAL_BODY.subarray(0, 10), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-9/32", "Content-Length": "10" },
        }),
        async () => {
          const r = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(502);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_CONTRACT_VIOLATION" });
    const events = byEvent(cap.payloads, "media.reader.contract_violation");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("CONTRACT_VIOLATION");
    expect(events[0].status).toBe(502);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    // Slice 58 parity fix (Slice 44 pattern): provider-mode reader events
    // must carry providerId. RED pre-fix: providerId was absent here while
    // media.reader.unavailable (Slice 44(c)) carried it.
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    // Outcome-only parity with media.reader.unavailable — see header note.
    expect(events[0].errorCode).toBeUndefined();
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 200)).toBe(true);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    expectClean(events[0], [url]);
  });

  it("clean-path selectivity: compliant full 200 -> HTTP 200, ZERO media.reader.contract_violation", async () => {
    await putOriginal();
    const url = await issueUrl("d58a8400-e29b-41d4-a716-446655440003", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
    });
    const cap = captureAll();
    let res: Response;
    let body: Uint8Array;
    try {
      res = await withReaderStub(
        async () => new Response(ORIGINAL_BODY, {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": "32" },
        }),
        async () => {
          const r = await SELF.fetch(url);
          body = new Uint8Array(await r.arrayBuffer());
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    expect(body!).toEqual(ORIGINAL_BODY);
    expect(byEvent(cap.payloads, "media.reader.contract_violation")).toHaveLength(0);
    // Anti-vacuity: the stubbed Reader really served this response.
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 200)).toBe(true);
  });

  it("clean-path selectivity: compliant 206 exact interval -> HTTP 206, ZERO media.reader.contract_violation", async () => {
    await putOriginal();
    // Slice 254 test-data adaptation (ruling 4; Interfaces #6: ranged
    // GETs reserve the full grant.fileSizeBytes pre-Reader): with the
    // template default fileSizeBytes 104857600 the reservation exactly
    // fills providerByteBudget 104857600 and the siblings' settled 32
    // tips it over (32 + 104857600 > 104857600) -> 429 before Reader.
    // fileSizeBytes "32" is the actual object size, so the reservation
    // fits the untouched budget. 206/body/ZERO-violation and
    // anti-vacuity assertions below are byte-identical.
    const url = await issueUrl("d58a8400-e29b-41d4-a716-446655440004", {
      accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600", fileSizeBytes: "32",
    });
    const cap = captureAll();
    let res: Response;
    let body: Uint8Array;
    try {
      res = await withReaderStub(
        async () => new Response(ORIGINAL_BODY.subarray(0, 10), {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-9/32", "Content-Length": "10" },
        }),
        async () => {
          const r = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
          body = new Uint8Array(await r.arrayBuffer());
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-9/32");
    expect(body!).toEqual(ORIGINAL_BODY.subarray(0, 10));
    expect(byEvent(cap.payloads, "media.reader.contract_violation")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 206)).toBe(true);
  });
});
