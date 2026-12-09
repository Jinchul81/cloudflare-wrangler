// Slice 165 — tenantRef empty-string residual sweep (audit-first).
//
// RE-GREP RESULT (this slice): every tenantRef emit site in src/ already
// uses `|| undefined` — zero `?? undefined` and zero raw/pass-through
// tenantRef sites remain. Slice 116 landed the last conversions (its
// report greps `tenantId ?? undefined` = 0 hits over the 18 emit sites:
// 16 in src/index.ts + 2 intent sites in src/services/byte-quota-service.ts),
// and no site landed since (Slice 159's scheduled() region included)
// reintroduced a `??`/raw form. There is therefore NO convertible site
// and NO new RED discriminator to construct: a discriminator pin needs a
// reachable stored-"" emit, and every reachable site is already pinned
// discriminatively by test/tenantref-sweep.spec.ts (Slice 116) and
// test/event-field-consistency.spec.ts (Slice 74/107).
//
// What Slice 116 deliberately left UNPINNED (normalized-for-consistency
// sites where "" is provably unreachable, so no RED pin is
// constructible) is characterized here instead — green before and after
// this slice, by design:
//
//   1. Issue-path sites (index.ts media.config.error :252,
//      media.grant.issued :273, media.grant.debug_renewal :284):
//      `grant` is the validateGrantBody output; validate.ts:41 rejects
//      "" tenantId with INVALID_GRANT before any of these emits.
//      A signed POST carrying tenantId:"" is pinned below to 400
//      INVALID_GRANT with zero issue-path events.
//   2. Policy-param site (index.ts media.policy.synced :323,
//      `tenantRef: tenantId || undefined` on the handler parameter):
//      the route regex /^\/_internal\/v1\/tenants\/([^/]+)\/media-policy$/
//      requires a non-empty capture, so "" cannot arrive as the param
//      over HTTP. An empty-segment PUT is pinned below to 404 with zero
//      policy.synced events (the handler is never entered).
//   3. Slice 159 scheduled() sites (index.ts :137/:152
//      media.dispatcher.phase_failed, :158 media.dispatcher.completed):
//      the cron sweep is cross-tenant by construction (it enumerates
//      every version/shard/group); these events carry NO tenantRef
//      field at all, for any tenant, so a stored "" cannot serialize
//      there. Pinned below: exactly-one completed (+ one phase_failed
//      on the failure arm), and no payload carries a tenantRef
//      property.
//
// Sites already pinned discriminatively (unchanged, not duplicated
// here): revoked_attempted, quota.denied (Slice 74,
// event-field-consistency.spec.ts); admission.rejected (Slice 107,
// ibid.); config.error(delivery), reader.unavailable,
// reader.contract_violation, byte_settlement_failed,
// delivery.completed, settlement.uncertain + dispatcher_failed
// (Slice 116, tenantref-sweep.spec.ts); dashboard-gate sites
// (session_rate_limited / not_modified / stream_capacity_exceeded /
// heartbeat_failed) unreachable with "" behind the fail-closed
// DASHBOARD_USER_UNRESOLVED gate (Slice 116 characterization).
//
// Events that carry no tenantRef field by design (absence for every
// tenant, hence no "" leak): media.gateway.unhandled_error,
// media.grant.auth_failed, media.grant.conflict,
// media.security.revoked_key_attempted, media.reader.proxy_5xx,
// media.reader.cache_result, media.delivery.byte_limit_exceeded
// (wrapStream opts carry no tenantId), media.dispatcher.* (above).
// Adding tenantRef to any of those is an event-payload design
// decision, not an empty-string normalization — out of scope here.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";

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

/** No captured payload may serialize an empty tenantRef (the pinned contract). */
function expectNoEmptyTenantRef(payloads: Payload[]): void {
  for (const p of payloads) {
    if ("tenantRef" in p) expect(p.tenantRef).not.toBe("");
  }
}

// --- Signed grant POST harness (Slice 34 debug-grant-log idiom) ----------

async function signGrantPost(uuid: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": uuid,
    },
    body: rawBody,
  });
}

function grantBodyWithTenant(uuid: string, tenantId: string): string {
  return JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: "media-slice165",
    r2ObjectKey: "user/t/slice165.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice165",
    generation: 1,
    tenantId,
  });
}

// Slice 308 (Slice 292 T2): internal-plane errors are enveloped per
// plan §2.2/§2.3. Mirrors the auth-freshness reference idiom, for
// already-parsed internal bodies.
function expectInternalEnvelope(body: Record<string, unknown>, code: string, message: string, retryable: boolean): void {
  expect(Object.keys(body)).toEqual(["error"]);
  const error = body.error as { code: string; message: string; requestId: string; retryable: boolean };
  expect(Object.keys(error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(error.code).toBe(code);
  expect(error.message).toBe(message);
  expect(error.retryable).toBe(retryable);
  expect(error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

describe("Slice 165 residual — issue-path sites unreachable with tenantId=''", () => {
  it("signed POST tenantId='' -> 400 INVALID_GRANT + zero config.error/issued/debug_renewal events (:252/:273/:284 gate)", async () => {
    const uuid = crypto.randomUUID();
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(await signGrantPost(uuid, grantBodyWithTenant(uuid, "")));
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(400);
    expectInternalEnvelope(JSON.parse(text) as Record<string, unknown>, "INVALID_GRANT", "The grant request is invalid.", false);
    expect(byEvent(cap.payloads, "media.config.error")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.grant.issued")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.grant.debug_renewal")).toHaveLength(0);
    expectNoEmptyTenantRef(cap.payloads);
  });
});

describe("Slice 165 residual — policy param unreachable with tenantId=''", () => {
  it("PUT empty tenant segment -> 404 NOT_FOUND + zero policy.synced events (:323 regex gate)", async () => {
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(
        new Request("https://media.viapost.net/_internal/v1/tenants//media-policy", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(404);
    expectInternalEnvelope(JSON.parse(text) as Record<string, unknown>, "NOT_FOUND", "The requested resource was not found.", false);
    expect(byEvent(cap.payloads, "media.policy.synced")).toHaveLength(0);
    expectNoEmptyTenantRef(cap.payloads);
  });
});

// --- scheduled() stub-env harness (Slice 159 idiom) ----------------------

type ScheduledFn = (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void>;

async function runScheduled(env: GatewayEnv): Promise<{ payloads: Payload[]; error: unknown }> {
  const cap = captureAll();
  let error: unknown = null;
  try {
    await (worker as unknown as { scheduled: ScheduledFn }).scheduled({}, env, {});
  } catch (e) {
    error = e;
  } finally {
    cap.stop();
  }
  return { payloads: cap.payloads, error };
}

function stubEnv(): GatewayEnv {
  return {
    SHARD_ALLOCATOR: { getByName: () => ({ listGroups: async () => [] }) },
    GRANT_GROUP: { getByName: () => ({}) },
    TENANT_QUOTA: { getByName: () => ({}) },
  } as unknown as GatewayEnv;
}

describe("Slice 165 residual — Slice 159 scheduled() sites carry no tenantRef field", () => {
  it("(happy) exactly one dispatcher.completed, zero phase_failed, no payload has a tenantRef property", async () => {
    const { payloads, error } = await runScheduled(stubEnv());
    expect(error).toBeNull();
    expect(byEvent(payloads, "media.dispatcher.completed")).toHaveLength(1);
    expect(byEvent(payloads, "media.dispatcher.phase_failed")).toHaveLength(0);
    for (const p of payloads) expect(p).not.toHaveProperty("tenantRef");
  });

  it("(phase-failed) drain throw contained: exactly one phase_failed + one completed, no payload has a tenantRef property", async () => {
    let reads = 0;
    const env: Record<string, unknown> = {
      SHARD_ALLOCATOR: { getByName: () => ({ listGroups: async () => [] }) },
      GRANT_GROUP: { getByName: () => ({}) },
      TENANT_QUOTA: { getByName: () => ({}) },
    };
    Object.defineProperty(env, "ACTIVE_DELIVERY_VERSION", {
      enumerable: true,
      get() {
        reads++;
        if (reads === 1) throw new Error("drain-phase version stub boom");
        return undefined;
      },
    });
    const { payloads, error } = await runScheduled(env as unknown as GatewayEnv);
    expect(error).toBeNull();
    const phaseErrors = byEvent(payloads, "media.dispatcher.phase_failed");
    expect(phaseErrors).toHaveLength(1);
    expect(phaseErrors[0].outcome).toBe("DRAIN_PHASE_FAILED");
    expect(byEvent(payloads, "media.dispatcher.completed")).toHaveLength(1);
    for (const p of payloads) expect(p).not.toHaveProperty("tenantRef");
  });
});
