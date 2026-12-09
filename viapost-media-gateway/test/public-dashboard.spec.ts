// Public Handler dashboard lifecycle integration: Authorization -> Session Token
// -> (conditional HEAD preflight) -> Lease -> Byte (not yet) -> Reader -> settle.
// Asserts the rules from the P0 table (Session/Lease/Byte per status).
import { describe, it, expect, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { DEFAULT_USER_ACCESS } from "../src/durable-objects/user-access";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const UUID = "550e8400-e29b-41d4-a716-446655440000";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": idem,
    },
    body: rawBody,
  });
}

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    idempotencyKey: UUID,
    uuid: UUID,
    mediaFileId: "media-dash",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "DASHBOARD_PREVIEW",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-dash",
    generation: 1,
    tenantId: "tenant-dash",
    authenticatedUserId: "user-dash-1",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  });
}

async function issueUrl(overrides: Record<string, unknown> = {}): Promise<string> {
  const uuid = (overrides.uuid as string | undefined) ?? UUID;
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(overrides));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { url: string };
  return body.url;
}

async function userStateAt(userId: string, now: number): Promise<{ tokens: number; activeStreams: number }> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    getState(now: number, c: typeof DEFAULT_USER_ACCESS): Promise<{ tokens: number; activeStreams: number }>;
  };
  return stub.getState(now, DEFAULT_USER_ACCESS);
}

async function userState(userId: string): Promise<{ tokens: number; activeStreams: number }> {
  return userStateAt(userId, Date.now());
}

// Exact token-bucket expectation for a read pair bracketing exactly one
// consumption: tokens land in [before-1, before-1+allowance], where allowance
// = refillPerSecond * (tAfter-tBefore)/1000 is the most refill the measured
// span can add back (the burst cap only lowers the result). A fixed +/-0.5
// tolerance false-fails whenever the span exceeds ~100ms at 5 tokens/s under
// full-suite load; this interval cannot (see slice60 report for the proof).
function expectExactlyOneTokenConsumed(tokensBefore: number, tokensAfter: number, allowance: number): void {
  expect(tokensAfter).toBeGreaterThanOrEqual(tokensBefore - 1 - 1e-6);
  expect(tokensAfter).toBeLessThanOrEqual(tokensBefore - 1 + allowance + 1e-6);
}

function refillAllowance(tBefore: number, tAfter: number): number {
  return (DEFAULT_USER_ACCESS.sessionRefillPerSecond * (tAfter - tBefore)) / 1000;
}

describe("Public Handler Dashboard lifecycle", () => {
  beforeEach(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("settle-drain is HMAC-gated (P0-C): unauthenticated POST → 401/405, not 200", async () => {
    const unauth = await SELF.fetch("https://media.viapost.net/_internal/v1/settle-drain", { method: "POST" });
    // authenticate() rejects the unauthenticated call (415/401) — never 200.
    expect(unauth.status).not.toBe(200);
    expect([401, 415]).toContain(unauth.status);
    // Signed request reaches the dispatcher (may deliver 0 intents).
    const signed = await sign("/_internal/v1/settle-drain", "POST", "00000000-0000-0000-0000-000000000drain", "");
    const ok = await SELF.fetch(signed);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });

  it("GET 200 — Session 1, Lease 1 held until body streamed, then released", async () => {
    const url = await issueUrl();
    const tBefore = Date.now();
    const stateBefore = await userStateAt("tenant-dash:user-dash-1", tBefore);
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    // Lease must still be held while the body is unconsumed.
    expect((await userState("tenant-dash:user-dash-1")).activeStreams).toBe(1);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(ORIGINAL_BODY);
    const tAfter = Date.now();
    const stateAfter = await userStateAt("tenant-dash:user-dash-1", tAfter);
    // Exactly one session token consumed; refill over the measured span may
    // add back at most the allowance (exact interval, not a fixed tolerance).
    expectExactlyOneTokenConsumed(stateBefore.tokens, stateAfter.tokens, refillAllowance(tBefore, tAfter));
    expect(stateAfter.activeStreams).toBe(0); // lease released at EOF
  });

  it("GET Range: CACHE_FIRST Full 200 locally, 206 after Workers Cache (Session 1, Lease held until body streamed)", async () => {
    // Local workerd has no Workers Cache slicing: Reader returns Full 200.
    // In production/staging the cached Full 200 is sliced to 206.
    const url = await issueUrl();
    const res = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
    expect([200, 206]).toContain(res.status);
    expect((await userState("tenant-dash:user-dash-1")).activeStreams).toBe(1);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(res.status === 206 ? ORIGINAL_BODY.subarray(0, 10) : ORIGINAL_BODY);
    const state = await userState("tenant-dash:user-dash-1");
    expect(state.activeStreams).toBe(0);
  });

  it("Conditional GET matching ETag → 304: Session 1, Lease 0, Byte 0", async () => {
    const url = await issueUrl();
    const first = await SELF.fetch(url);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const tBefore = Date.now();
    const tokensBefore = (await userStateAt("tenant-dash:user-dash-1", tBefore)).tokens;
    const res = await SELF.fetch(url, { headers: { "If-None-Match": etag! } });
    expect(res.status).toBe(304);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    const tAfter = Date.now();
    const state = await userStateAt("tenant-dash:user-dash-1", tAfter);
    expectExactlyOneTokenConsumed(tokensBefore, state.tokens, refillAllowance(tBefore, tAfter)); // session consumed
    expect(state.activeStreams).toBe(0); // no lease taken
  });

  it("HEAD — Session 1, Lease 0, no body", async () => {
    const url = await issueUrl();
    const tBefore = Date.now();
    const tokensBefore = (await userStateAt("tenant-dash:user-dash-1", tBefore)).tokens;
    const res = await SELF.fetch(url, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    const tAfter = Date.now();
    const state = await userStateAt("tenant-dash:user-dash-1", tAfter);
    expectExactlyOneTokenConsumed(tokensBefore, state.tokens, refillAllowance(tBefore, tAfter));
    expect(state.activeStreams).toBe(0);
  });

  it("Dashboard without grant-bound user fails closed (DASHBOARD_USER_UNRESOLVED), never tenant-shared", async () => {
    // A grant issued with no authenticatedUserId must NOT fall back to
    // tenantId/mediaFileId/uuid as a "userId". A different user under the
    // same tenant must never share this bucket/cap. This is the Backend
    // TODO gate: until IssueGrantInput carries the field, dashboard
    // previews fail closed rather than sharing tenant-wide state.
    const uuid = "880e8400-e29b-41d4-a716-446655440000";
    const url = await issueUrl({ uuid, idempotencyKey: uuid, authenticatedUserId: undefined });
    const res = await SELF.fetch(url);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe("DASHBOARD_USER_UNRESOLVED");
    // No DO state was created for a tenant-only identity.
    const stub = env.USER_ACCESS.getByName(`user:tenant-dash:access`) as unknown as {
      getState(now: number, c: typeof DEFAULT_USER_ACCESS): Promise<unknown>;
    };
    const s = (await stub.getState(Date.now(), DEFAULT_USER_ACCESS)) as { tokens: number };
    expect(s.tokens).toBe(DEFAULT_USER_ACCESS.sessionTokenBurst);
  });

  // Note: SELF.fetch through the whole Gateway buffers/pre-consumes
  // response bodies, so holding N open streams via concurrent GETs is not
  // reliably observable in this harness. The exact cap boundary (N held
  // → N+1 = FULL, release → retry allowed) is verified directly against
  // the DO here; stream-lifetime hygiene is covered by stream-wrap tests
  // and the public-dashboard 200/206 held-until-consumed assertions.
  it("Stream Capacity — beyond cap returns 429 with exactly maxConcurrentStreams held, then recovers", async () => {
    const capUser = "tenant-cap:stream-cap";
    const stub = env.USER_ACCESS.getByName(`user:${capUser}:access`) as unknown as {
      acquireLease(id: string, now: number, c: typeof DEFAULT_USER_ACCESS): Promise<{ status: string }>;
      releaseLease(id: string, now: number): Promise<boolean>;
      getState(now: number, c: typeof DEFAULT_USER_ACCESS): Promise<{ tokens: number; activeStreams: number }>;
    };
    // Small explicit cap: the boundary logic (`active >= cfg.maxConcurrentStreams`)
    // is cap-value-independent, and the default value (1000) is pinned in
    // user-access.spec.ts. Filling the real default needs ~2000 sequential DO
    // RPCs (measured 1.7-4.1s isolated on this machine), which exceeds the 5s
    // test timeout under full-suite parallel load — see slice60 report.
    const CAP_CFG = { ...DEFAULT_USER_ACCESS, maxConcurrentStreams: 3 };
    const state = async () => (await stub.getState(Date.now(), CAP_CFG)).activeStreams;
    const leaseIds: string[] = [];
    for (let i = 0; i < CAP_CFG.maxConcurrentStreams; i++) {
      const id = `cap-lease-${i}`;
      const r = await stub.acquireLease(id, Date.now(), CAP_CFG);
      expect(r.status).toBe("ACQUIRED");
      leaseIds.push(id);
    }
    expect(await state()).toBe(CAP_CFG.maxConcurrentStreams);
    const overflow = await stub.acquireLease("cap-lease-overflow", Date.now(), CAP_CFG);
    expect(overflow.status).toBe("FULL");
    expect(await state()).toBe(CAP_CFG.maxConcurrentStreams);
    // End one stream → new acquire succeeds.
    expect(await stub.releaseLease(leaseIds.shift()!, Date.now())).toBe(true);
    expect(await state()).toBe(CAP_CFG.maxConcurrentStreams - 1);
    const retry = await stub.acquireLease("cap-lease-retry", Date.now(), CAP_CFG);
    expect(retry.status).toBe("ACQUIRED");
    expect(await state()).toBe(CAP_CFG.maxConcurrentStreams);
    for (const id of [...leaseIds, "cap-lease-retry"]) {
      await stub.releaseLease(id, Date.now());
    }
    expect(await state()).toBe(0);
  });
});
