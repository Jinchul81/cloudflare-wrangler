// HTTP-level pin for backend-signature timestamp freshness (Slice 27,
// P0-06-R02 follow-up from Slice 18 decision 2).
//
// Ordering pinned here comes from `authenticate()` in src/index.ts:
//   1. missing headers        -> 401 MISSING_AUTHENTICATION_HEADERS (line 831)
//   2. unknown key id         -> 401 INVALID_KEY_ID                  (lines 833-834)
//   3. non-numeric timestamp  -> 401 INVALID_TIMESTAMP               (line 835)
//   4. freshness window       -> 401 REQUEST_TIMESTAMP_EXPIRED       (lines 837-838)
//      condition: Math.abs(nowSeconds - Number(timestamp)) > authClockSkewSeconds(env)
//   5. signature verification -> 401 INVALID_SIGNATURE               (lines 840-850)
// Freshness (4) therefore fires BEFORE signature verification (5): a stale
// timestamp whose signature was computed for a different timestamp is
// rejected as REQUEST_TIMESTAMP_EXPIRED, not INVALID_SIGNATURE.
//
// Skew value: derived at runtime from `env.AUTH_CLOCK_SKEW_SECONDS` as
// exposed to the test pool (loaded from wrangler.jsonc vars via
// cloudflareTest, unless overridden by vitest bindings). If the test env
// does not expose it, the fallback is the wrangler var / config default of
// 300 in src/config.ts `authClockSkewSeconds`. This file does NOT
// canonicalize the tolerance value itself — 300 remains wrangler/default
// config and P0-03 owns any future canonicalization.
//
// Endpoint: POST /_internal/v1/settle-drain is the least invasive signed
// internal route (same route exercised signed in public-dashboard.spec.ts):
// it runs `authenticate()` and then drains pending intents, returning
// 200 { success: true, ... } with an empty body. No grant/DO state is
// created by these calls.
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const PATH = "/_internal/v1/settle-drain";
const RAW_BODY = "";

// Derive the skew actually in force for the Worker under test. Prefer the
// value exposed on the test env; fall back to the wrangler var / config
// default (300) only when the env does not expose one.
const envSkewRaw = (env as unknown as { AUTH_CLOCK_SKEW_SECONDS?: string }).AUTH_CLOCK_SKEW_SECONDS;
const SKEW: number = envSkewRaw !== undefined && envSkewRaw !== "" ? Number(envSkewRaw) : 300;
const SKEW_SOURCE =
  envSkewRaw !== undefined && envSkewRaw !== ""
    ? `env.AUTH_CLOCK_SKEW_SECONDS=${envSkewRaw}`
    : "wrangler var / config default fallback (300; env did not expose AUTH_CLOCK_SKEW_SECONDS)";

if (!Number.isSafeInteger(SKEW) || SKEW <= 0) {
  throw new Error(`Invalid skew derived from ${SKEW_SOURCE}: ${String(envSkewRaw)}`);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Wait until just after a wall-clock second boundary so the boundary cases
// (|now - ts| == skew and == skew + 1) are deterministic: the Worker is
// invoked within the same second the timestamp was computed from, instead
// of racing a second tick between building the request and SELF.fetch.
async function nowAtSecondStart(): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const ms = Date.now() % 1000;
    if (ms < 50) return Math.floor(Date.now() / 1000);
    if (Date.now() > deadline) throw new Error("timed out waiting for a fresh wall-clock second");
    await sleep(Math.min(1000 - ms + 5, 50));
  }
}

// Build a signed settle-drain request. By default BOTH the sent timestamp
// header and the timestamp inside the canonical signed string are
// `sentTimestamp` (signature valid for exactly what is sent); the tamper
// cases override `signingTimestamp` to sign for a different timestamp.
async function signedRequest(opts: {
  sentTimestamp: string;
  signingTimestamp?: string;
  keyId?: string;
  secret?: string;
  idempotencyKey: string;
}): Promise<Request> {
  const keyId = opts.keyId ?? KEY_ID;
  const secret = opts.secret ?? BACKEND_SECRET;
  const signingTimestamp = opts.signingTimestamp ?? opts.sentTimestamp;
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RAW_BODY));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", keyId, signingTimestamp, "POST", PATH, opts.idempotencyKey, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": keyId,
      "X-Viapost-Timestamp": opts.sentTimestamp,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": opts.idempotencyKey,
    },
    body: RAW_BODY,
  });
}

async function expectFreshnessPass(res: Response): Promise<void> {
  const body = (await res.json()) as { success?: boolean; error?: string };
  expect(res.status).toBe(200);
  expect(body.success).toBe(true);
  expect(body.error).not.toBe("REQUEST_TIMESTAMP_EXPIRED");
  expect(body.error).toBeUndefined();
}

// Slice 307 (Slice 292 T2 finishing pass): internal-plane errors are
// enveloped per plan §2.2/§2.3 — `{error:{code,message,requestId,
// retryable}}` with the fixed per-code catalogue message and
// retryable=false for 401. This shared helper serves every 401 cell in
// this file (REQUEST_TIMESTAMP_EXPIRED / INVALID_SIGNATURE migrated by
// Slice 307; INVALID_KEY_ID / MISSING_AUTHENTICATION_HEADERS already
// enveloped by Slice 306), so all of those cells assert the envelope.
const AUTH_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  MISSING_AUTHENTICATION_HEADERS: "Authentication headers are missing.",
  INVALID_KEY_ID: "The signing key is not recognized.",
  REQUEST_TIMESTAMP_EXPIRED: "The request timestamp has expired.",
  INVALID_SIGNATURE: "The request signature is invalid.",
};

async function expectAuthError(res: Response, code: string): Promise<void> {
  expect(res.status).toBe(401);
  const body = (await res.json()) as {
    error: { code: string; message: string; requestId: string; retryable: boolean };
  };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBe(AUTH_ERROR_MESSAGES[code]);
  expect(body.error.retryable).toBe(false);
  expect(body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

describe("backend timestamp freshness (HTTP level, settle-drain)", () => {
  it(`skew is derived from the test env (${SKEW_SOURCE})`, () => {
    expect(Number.isSafeInteger(SKEW)).toBe(true);
    expect(SKEW).toBeGreaterThan(0);
  });

  it("fresh timestamp (now) + valid signature passes freshness -> 200 success", async () => {
    const ts = String(nowSeconds());
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-fresh-now" }),
    );
    await expectFreshnessPass(res);
  });

  it("stale past timestamp beyond skew (skew + 120s) + signature valid for that ts -> 401 REQUEST_TIMESTAMP_EXPIRED", async () => {
    const ts = String(nowSeconds() - SKEW - 120);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-stale-past" }),
    );
    await expectAuthError(res, "REQUEST_TIMESTAMP_EXPIRED");
  });

  it("future timestamp beyond skew (skew + 120s) + signature valid for that ts -> 401 REQUEST_TIMESTAMP_EXPIRED", async () => {
    const ts = String(nowSeconds() + SKEW + 120);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-stale-future" }),
    );
    await expectAuthError(res, "REQUEST_TIMESTAMP_EXPIRED");
  });

  it("boundary past: |now - ts| == skew exactly passes (code uses `>`) -> 200", async () => {
    const now = await nowAtSecondStart();
    const ts = String(now - SKEW);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-boundary-past-eq" }),
    );
    await expectFreshnessPass(res);
  });

  it("boundary future: |now - ts| == skew exactly passes (code uses `>`) -> 200", async () => {
    const now = await nowAtSecondStart();
    const ts = String(now + SKEW);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-boundary-future-eq" }),
    );
    await expectFreshnessPass(res);
  });

  it("boundary past: skew + 1s is expired -> 401 REQUEST_TIMESTAMP_EXPIRED", async () => {
    const now = await nowAtSecondStart();
    const ts = String(now - SKEW - 1);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-boundary-past-plus1" }),
    );
    await expectAuthError(res, "REQUEST_TIMESTAMP_EXPIRED");
  });

  it("boundary future: skew + 1s is expired -> 401 REQUEST_TIMESTAMP_EXPIRED", async () => {
    const now = await nowAtSecondStart();
    const ts = String(now + SKEW + 1);
    const res = await SELF.fetch(
      await signedRequest({ sentTimestamp: ts, idempotencyKey: "freshness-boundary-future-plus1" }),
    );
    await expectAuthError(res, "REQUEST_TIMESTAMP_EXPIRED");
  });

  it("tamper control: stale sent ts signed for a DIFFERENT (fresh) ts -> 401 REQUEST_TIMESTAMP_EXPIRED (freshness fires before signature verify, index.ts:837-850)", async () => {
    const now = nowSeconds();
    const sentTs = String(now - SKEW - 120);
    const res = await SELF.fetch(
      await signedRequest({
        sentTimestamp: sentTs,
        signingTimestamp: String(now),
        idempotencyKey: "freshness-tamper-stale",
      }),
    );
    await expectAuthError(res, "REQUEST_TIMESTAMP_EXPIRED");
  });

  it("tamper control (ordering complement): fresh sent ts signed for a DIFFERENT ts -> 401 INVALID_SIGNATURE (signature check reached only after freshness passes)", async () => {
    const now = nowSeconds();
    const res = await SELF.fetch(
      await signedRequest({
        sentTimestamp: String(now),
        signingTimestamp: String(now - 120),
        idempotencyKey: "freshness-tamper-fresh",
      }),
    );
    await expectAuthError(res, "INVALID_SIGNATURE");
  });

  it("unknown key id -> 401 INVALID_KEY_ID (key selection precedes freshness, index.ts:833-834)", async () => {
    const ts = String(nowSeconds());
    const res = await SELF.fetch(
      await signedRequest({
        sentTimestamp: ts,
        keyId: "viapost-unknown-key-0000",
        idempotencyKey: "freshness-unknown-key",
      }),
    );
    await expectAuthError(res, "INVALID_KEY_ID");
  });

  it("unsigned control: no auth headers -> 401 MISSING_AUTHENTICATION_HEADERS (index.ts:831)", async () => {
    const req = new Request(`https://media.viapost.net${PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: RAW_BODY,
    });
    const res = await SELF.fetch(req);
    await expectAuthError(res, "MISSING_AUTHENTICATION_HEADERS");
  });
});
