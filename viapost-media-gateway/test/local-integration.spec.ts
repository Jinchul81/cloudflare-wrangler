// Slice 40 — P0-23 local cross-repo integration (Gateway-local harness).
//
// Scope honesty (P0-23-R05/R06): LOCAL miniflare only. SELF fetches the
// Gateway; the Gateway calls the real Reader Worker through the
// MEDIA_READER service binding registered in vitest.config.mts (same
// harness as integration.spec.ts / public-dashboard.spec.ts). There is NO
// real Backend process and NO network: the Backend's signed issuance is
// reproduced in-process with the documented test keyring from
// vitest.config.mts, and the request body mirrors the exact shape the
// Backend actually sends (apps/backend media-delivery.service.ts
// gatewayBody + media-delivery-policy.ts platform defaults):
//   - NO `uuid` field (uuid falls back to idempotencyKey, validate.ts:21)
//   - `policyVersion` (NOT tenantPolicyVersion) + explicit
//     `effectivePolicyHash` ("sha256:<hex>" over the canonical policy)
//   - `providerId: null`; `providerByteBudget` omitted (undefined is
//     dropped by JSON.stringify — the Backend tri-state "omitted" form)
//   - dashboard: `authenticatedUserId` present; provider: omitted
//   - full 13-field effectivePolicy platform-defaults object,
//     platformPolicyRevision 2, policyVersion 0 (no tenant policy row)
// Deployed-cache claims are STAGING-ONLY (P0-24): Workers Cache slicing a
// cached Full 200 into a 206 Range response happens only in deployed
// environments; local workerd returns the Full 200 (see Range test below).
// Real Alarm timing and real Service Binding cache behavior are likewise
// staging-only and are NOT claimed here. Snapshot wire transport
// (U-03/U-04/U-05) and tombstone finalize (D-R2) are gated and are not
// exercised or invented in this file.
import { describe, it, expect, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { DEFAULT_USER_ACCESS } from "../src/durable-objects/user-access";
import { grantLookupFingerprint, hashEffectivePolicy } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-local-int";

// Platform defaults verbatim (apps/backend media-delivery-policy.ts:69-83);
// PLATFORM_POLICY_REVISION = 2 (line 67). No tenant policy row →
// tenantPolicyVersion 0 (resolveStoredPolicy, line 194).
const EFFECTIVE_POLICY = {
  providerTransferMode: "PULL_FROM_URL",
  providerGrantTtlSeconds: 7200,
  dailyTransferLimitBytes: null,
  maxConcurrentStreamsPerUser: 1000,
  sessionRefillPerSecond: 10,
  sessionBurstCapacity: 120,
  bearerMaxUniqueIps: 5,
  ipv6PrefixLength: "64",
  bearerByteMultiplier: 10,
  providerByteBudget: null,
  providerGenerationLimit: 3,
  quotaTimezone: "UTC",
  quotaAllocationMode: "DIRECT",
};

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

/**
 * Backend-shaped grant body: a field-for-field mirror of the `gatewayBody`
 * built in apps/backend media-delivery.service.ts (issueGrantUrl), with
 * `undefined` fields dropped by JSON.stringify exactly as the Backend's
 * JSON.stringify(req.body) drop behaves (delivery-gateway.client.ts:80).
 * Dashboard Ensure passes ttlSeconds 1800 and authenticatedUserId;
 * Provider Ensure passes no authenticatedUserId and the policy
 * providerGrantTtlSeconds (7200).
 */
async function backendGrantBody(args: {
  uuid: string;
  accessMode: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH";
  authenticatedUserId?: string;
  overrides?: Record<string, unknown>;
}): Promise<string> {
  const ttlSeconds = args.accessMode === "DASHBOARD_PREVIEW" ? 1800 : EFFECTIVE_POLICY.providerGrantTtlSeconds;
  return JSON.stringify({
    idempotencyKey: args.uuid,
    mediaFileId: "media-local-int",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: String(ORIGINAL_BODY.byteLength),
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    accessMode: args.accessMode,
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-local-int",
    generation: 1,
    tenantId: TENANT,
    providerId: null,
    providerByteBudget: undefined,
    authenticatedUserId: args.authenticatedUserId ?? undefined,
    policyVersion: 0,
    platformPolicyRevision: 2,
    effectivePolicyHash: await hashEffectivePolicy(EFFECTIVE_POLICY),
    effectivePolicy: EFFECTIVE_POLICY,
    ...args.overrides,
  });
}

// Slice 308 (Slice 292 T2): internal grant errors are enveloped
// §2.2/§2.3, so `error` is the envelope object, not a bare code string.
type IssueResult = {
  status: number;
  url?: string;
  grantId?: string;
  error?: { code: string; message: string; requestId: string; retryable: boolean };
};

async function issue(rawBody: string, idem: string): Promise<IssueResult> {
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", idem, rawBody));
  const body = (await res.json().catch(() => ({}))) as IssueResult;
  return { status: res.status, url: body.url, grantId: body.grantId, error: body.error };
}

async function userState(userId: string): Promise<{ tokens: number; activeStreams: number }> {
  const stub = env.USER_ACCESS.getByName(`user:${userId}:access`) as unknown as {
    getState(now: number, c: typeof DEFAULT_USER_ACCESS): Promise<{ tokens: number; activeStreams: number }>;
  };
  return stub.getState(Date.now(), DEFAULT_USER_ACCESS);
}

/** Grant byte totals via the GrantGroupDO (same introspection as error-mapping.spec.ts). */
async function grantByteTotals(url: string, uuid: string) {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
  };
  return stub.grantByteTotals(fp);
}

describe("P0-23 local cross-repo integration (Gateway-local, Backend-shaped)", () => {
  beforeEach(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("R01/E2E-01: Backend-shaped Dashboard issue -> full GET -> Range GET on one URL, bytes settle exactly once per GET", async () => {
    const uuid = "f4018400-e29b-41d4-a716-446655440001";
    const raw = await backendGrantBody({ uuid, accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-local-a" });
    const issued = await issue(raw, uuid);
    expect(issued.status).toBe(200);
    // Backend identity check (media-delivery.service.ts): success without
    // grantId is an upstream error — the Gateway must return it verbatim.
    expect(issued.grantId).toBe(uuid);
    const url = issued.url!;

    const full = await SELF.fetch(url);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(ORIGINAL_BODY);
    expect(await grantByteTotals(url, uuid)).toEqual(expect.objectContaining({ usedBytes: "32", reservedBytes: "0" }));

    // STAGING-ONLY (P0-24): in deployed environments Workers Cache slices
    // the cached Full 200 into this 206; local miniflare has no platform
    // cache slicing, so the local-observable result is the Full 200. Only
    // the local branch is proven here — no deployed-cache claim is made.
    const range = await SELF.fetch(url, { headers: { Range: "bytes=0-9" } });
    expect([200, 206]).toContain(range.status);
    const rangeBody = new Uint8Array(await range.arrayBuffer());
    if (range.status === 206) {
      expect(range.headers.get("content-range")).toBe(`bytes 0-9/${ORIGINAL_BODY.byteLength}`);
      expect(rangeBody).toEqual(ORIGINAL_BODY.subarray(0, 10));
    } else {
      expect(rangeBody).toEqual(ORIGINAL_BODY);
    }
    const settled = range.status === 206 ? 10 : ORIGINAL_BODY.byteLength;
    expect(await grantByteTotals(url, uuid)).toEqual(expect.objectContaining({
      usedBytes: String(ORIGINAL_BODY.byteLength + settled),
      reservedBytes: "0",
    }));
  });

  it("R02/E2E-02: Backend-shaped Provider issue -> GET; identical re-issue (same idempotencyKey) returns the identical URL", async () => {
    const uuid = "f4028400-e29b-41d4-a716-446655440002";
    const raw = await backendGrantBody({ uuid, accessMode: "PROVIDER_FETCH" });
    const first = await issue(raw, uuid);
    expect(first.status).toBe(200);
    expect(first.grantId).toBe(uuid);
    const url = first.url!;

    const got = await SELF.fetch(url);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(ORIGINAL_BODY);

    // Gateway-level shared-URL behavior reachable here: a lost-response
    // retry with the SAME idempotencyKey + body returns the identical URL
    // (idempotency claim completedResult, grant-service.ts:50-51). The
    // slice-6 cross-account sharing itself is Backend-side get-or-create
    // (shared fingerprint, one Gateway hit — pinned in the Backend suite);
    // a different-uuid second mint is a NEW grant by design and is NOT
    // asserted equal here.
    const second = await issue(raw, uuid);
    expect(second.status).toBe(200);
    expect(second.grantId).toBe(uuid);
    expect(second.url).toBe(url);

    const gotAgain = await SELF.fetch(second.url!);
    expect(gotAgain.status).toBe(200);
    expect(new Uint8Array(await gotAgain.arrayBuffer())).toEqual(ORIGINAL_BODY);
    expect(await grantByteTotals(url, uuid)).toEqual(expect.objectContaining({ usedBytes: "64", reservedBytes: "0" }));
  });

  it("R01 cross-user isolation at HTTP level: a dashboard GET charges only the grant-bound user (other user untouched)", async () => {
    const dashUuid = "f4038400-e29b-41d4-a716-446655440003";
    const otherUuid = "f4048400-e29b-41d4-a716-446655440004";
    const urlA = (await issue(await backendGrantBody({ uuid: dashUuid, accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-local-a" }), dashUuid)).url!;
    const urlB = (await issue(await backendGrantBody({ uuid: otherUuid, accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-local-b" }), otherUuid)).url!;
    expect(urlA).toBeTruthy();
    expect(urlB).toBeTruthy();
    expect(urlB).not.toBe(urlA);

    const bBefore = await userState(`${TENANT}:user-local-b`);
    expect(bBefore.activeStreams).toBe(0);

    // Fetch A's grant URL and hold the body unconsumed: the lease must be
    // visible on A's UserAccessDO only — the public GET carries no caller
    // identity, so grant binding (authenticatedUserId -> DO id,
    // index.ts:357-363) is what isolates users at HTTP level.
    const resA = await SELF.fetch(urlA);
    expect(resA.status).toBe(200);
    expect((await userState(`${TENANT}:user-local-a`)).activeStreams).toBe(1);
    const bDuring = await userState(`${TENANT}:user-local-b`);
    expect(bDuring.activeStreams).toBe(0);
    expect(bDuring.tokens).toBe(bBefore.tokens);

    expect(new Uint8Array(await resA.arrayBuffer())).toEqual(ORIGINAL_BODY);
    expect((await userState(`${TENANT}:user-local-a`)).activeStreams).toBe(0);
    const bAfter = await userState(`${TENANT}:user-local-b`);
    expect(bAfter.activeStreams).toBe(0);
    expect(bAfter.tokens).toBe(bBefore.tokens);
  });

  it("R01 grant binding: same-UUID dashboard re-issue under a different authenticatedUserId -> 409, original URL intact", async () => {
    const uuid = "f4058400-e29b-41d4-a716-446655440005";
    const rawA = await backendGrantBody({ uuid, accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-local-a" });
    const first = await issue(rawA, uuid);
    expect(first.status).toBe(200);
    const url = first.url!;

    // authenticatedUserId is part of the request fingerprint
    // (fingerprint.ts:37-38: "same UUID with a different owner is a 409"),
    // so user B cannot rebind user A's grant identity to themselves.
    const rawB = await backendGrantBody({ uuid, accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-local-b" });
    const rebound = await issue(rawB, uuid);
    expect(rebound.status).toBe(409);
    expect(rebound.error).toBeDefined();
    expect(Object.keys(rebound.error!).sort()).toEqual(["code", "message", "requestId", "retryable"]);
    expect(rebound.error!.code).toBe("IDEMPOTENCY_KEY_MISMATCH");
    expect(rebound.error!.message).toBe("The idempotency key does not match the request.");
    expect(rebound.error!.retryable).toBe(false);
    expect(rebound.error!.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const got = await SELF.fetch(url);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(ORIGINAL_BODY);
  });
});
