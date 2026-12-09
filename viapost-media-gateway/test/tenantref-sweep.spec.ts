// Slice 116 — tenantRef normalization sweep completion (Slice 107 follow-up).
//
// Slice 74 normalized `grant.tenantId ?? undefined` -> `|| undefined` at
// media.grant.revoked_attempted + media.quota.denied; Slice 107 did the
// same at media.admission.rejected. Slice 107's inventory listed 7
// remaining `?? undefined` sites (index.ts :221/:242/:253/:398/:417/:428/
// :476) + raw :292 (policy.synced param) + byte-quota-service :402/:417
// (intent.tenantId). A re-grep for this slice found FIVE more `??`
// tenantRef sites the Slice 107 inventory missed (all listed in the
// Slice 74 residual note): :547 reader.unavailable, :623
// reader.contract_violation, :765 settlement.byte_settlement_failed,
// :814 stream.heartbeat_failed, :902 delivery.completed. This slice
// normalizes ALL of them to `|| undefined` (logger unchanged; HTTP
// bodies unchanged — each pin below asserts the HTTP surface).
//
// REACHABILITY of stored tenantId:"" per site class (source-traced;
// stored records are manufactured at the DO layer exactly as Slice 74/
// 84/107 — GrantGroupDO.createGrant persists verbatim, and Slice 84 C1
// proved a stored "" ACTIVE PROVIDER_FETCH grant is SERVED 200 and
// settles into `tenant::quota`):
//
// REACHABLE (pinned RED below, one discriminator per site):
//   - :476 media.config.error (delivery path) — PROVIDER_FETCH "" skips
//     the dashboard gate, GET admission catalog parse throws -> emit.
//   - :547 media.reader.unavailable — PROVIDER_FETCH "" + Reader 5xx.
//   - :623 media.reader.contract_violation — PROVIDER_FETCH "" +
//     partial-as-full Reader shape (Slice 58 harness idiom).
//   - :765 media.settlement.byte_settlement_failed — PROVIDER_FETCH ""
//     served; Tenant-leg settle throws in finalize (Slice 70 wrap idiom).
//   - :902 media.delivery.completed — HEAD PROVIDER_FETCH "" falls
//     through the streaming branch (rawBody null) to this tail emit.
//   - byte-quota :402 media.settlement.uncertain — intent tenantId comes
//     from settleBoth(env, groupRef, grant.tenantId, ...) at index.ts:747
//     with the stored "" grant; the intent INSERT (grant-group.ts:358,
//     tenant_id TEXT NOT NULL — "" satisfies it, no CHECK) then drains
//     here. (The stale-stream sweep at grant-group.ts:571 guards
//     `if (r.tenant_id)`, so THAT path cannot write a "" intent — the
//     settleBoth path can.) Pinned via the Slice 74 drain stub-env.
//   - byte-quota :417 media.settlement.dispatcher_failed — same intent
//     source; Tenant settle throws during drain.
//
// UNREACHABLE with tenantId:"" (normalized anyway for consistency —
// one-token change, zero behavior risk; no RED pin is constructible):
//   - :221 media.config.error (grant-issue), :242 media.grant.issued,
//     :253 media.grant.debug_renewal — `grant` here is the
//     validateGrantBody output; validate.ts:41 rejects "" (INVALID_GRANT)
//     before any of these emits, and handleGrantPost is the only
//     issuance entry. A "" tenant cannot exist in this `grant` value.
//   - :292 media.policy.synced (`tenantRef: tenantId` param) — the route
//     regex /^\/_internal\/v1\/tenants\/([^/]+)\/media-policy$/ requires
//     a non-empty capture, so "" cannot arrive as the param over HTTP.
//   - :398 session_rate_limited, :417 not_modified, :428
//     stream_capacity_exceeded, :814 heartbeat_failed — all sit behind
//     the dashboard gate: resolveDashboardDoId("", ...) returns null
//     (user-access-service.ts:31 `!tenantId`) and handlePublic fails
//     closed 400 DASHBOARD_USER_UNRESOLVED (index.ts:381) BEFORE the
//     session/lease/heartbeat code. Heartbeat additionally requires a
//     dashboard leaseId. Pinned as a characterization below (400 + zero
//     dashboard events) — green before and after the sweep.
//
// New file (not appended to event-field-consistency.spec.ts): the sweep
// spans five harness families (stored-grant delivery, Reader stubs,
// TENANT_QUOTA wrap, env mutation, drain stub-env); a separate file
// avoids churn in the Slice 74/107-owned suite. Helpers are copied, not
// shared — no existing test file is edited.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { calculateShard, grantLookupFingerprint } from "../src/crypto/fingerprint";
import { signToken } from "../src/crypto/grant-token";
import { signingKeyring } from "../src/crypto/keyring";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-11600";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const PROVIDER_ID = "provider-slice116";
const SECRET_MARKER = "s116-secret-marker-value";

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
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, WRONG_SECRET, SECRET_MARKER, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/**
 * Manufacture a stored grant record carrying tenantId: "" at the DO
 * layer (Slice 74 manufacture pattern) and return a signed URL.
 */
async function manufactureEmptyTenantUrl(
  uuid: string,
  groupId: number,
  overrides: Partial<GrantRecord>,
): Promise<string> {
  const shardId = await calculateShard(uuid, 32);
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const record: GrantRecord = {
    requestFingerprint: fp,
    grantFingerprint: fp,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "",
    providerId: PROVIDER_ID,
    mediaFileId: "media-slice116",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice116",
    generation: 1,
    policySnapshotCanonical: JSON.stringify({ providerGrantTtlSeconds: 7200 }),
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    ...overrides,
  };
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    initGroup(g: number, v: number, s: number, m: number): Promise<void>;
    createGrant(g: GrantRecord): Promise<{ status: string }>;
  };
  await stub.initGroup(groupId, 2, shardId, 64);
  expect((await stub.createGrant(record)).status).toBe("CREATED");
  const [activeKey] = signingKeyring(env as unknown as GatewayEnv);
  const token = await signToken(activeKey.secret, activeKey.id, { deliveryVersion: 2, shardId, groupId, uuid }, "media.viapost.net", "video.mp4");
  return `https://media.viapost.net/${token}/video.mp4`;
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

/** Namespace wrap harness (Slice 70 idiom): delegate to real DO, inject failure. */
type RealStub = Record<string, (...args: unknown[]) => Promise<unknown>>;
function patchNamespace(
  namespace: unknown,
  wrap: (real: RealStub) => Record<string, unknown>,
): () => void {
  const ns = namespace as { getByName(name: string): unknown };
  const original = ns.getByName;
  const bound = original.bind(ns);
  ns.getByName = (name: string) => wrap(bound(name) as RealStub);
  return () => {
    ns.getByName = original;
  };
}

async function waitForCondition(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

describe("Slice 116 tenantRef sweep — delivery-path stored-'' sites", () => {
  it(":476 media.config.error (delivery) tenantId='' -> HTTP 503 CONFIG_ERROR unchanged + exactly one event with tenantRef ABSENT", async () => {
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440001", 881161, { status: "ACTIVE" });
    // Runtime env mutation (Slice 67 idiom): delete one required catalog
    // var so admissionInputsFromEnv throws ConfigError on the GET path.
    const envRecord = env as unknown as Record<string, unknown>;
    const VAR = "MAX_DASHBOARD_STREAMS_PER_USER";
    const saved = envRecord[VAR];
    delete envRecord[VAR];
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(url);
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
      if (saved === undefined) delete envRecord[VAR];
      else envRecord[VAR] = saved;
    }
    expect(res!.status).toBe(503);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "CONFIG_ERROR" });
    const events = byEvent(cap.payloads, "media.config.error");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("CONFIG_ERROR");
    expect(events[0].status).toBe(503);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expectClean(events[0], [url]);
  });

  it(":547 media.reader.unavailable tenantId='' -> HTTP 503 READER_UNAVAILABLE unchanged + exactly one event with tenantRef ABSENT, providerId present", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440002", 881162, { status: "ACTIVE" });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await withReaderStub(
        async () => new Response("reader down", { status: 502 }),
        async () => {
          const r = await SELF.fetch(url);
          text = await r.text().catch(() => "");
          return r;
        },
      );
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(503);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_UNAVAILABLE" });
    const events = byEvent(cap.payloads, "media.reader.unavailable");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_UNAVAILABLE");
    expect(events[0].status).toBe(502);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it(":623 media.reader.contract_violation tenantId='' -> HTTP 502 READER_CONTRACT_VIOLATION unchanged + exactly one event with tenantRef ABSENT, providerId present", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440003", 881163, { status: "ACTIVE" });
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
    expect(res!.status).toBe(502);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "READER_CONTRACT_VIOLATION" });
    const events = byEvent(cap.payloads, "media.reader.contract_violation");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("CONTRACT_VIOLATION");
    expect(events[0].status).toBe(502);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    // Anti-vacuity: the stubbed Reader really served this response.
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 200)).toBe(true);
    expect(byEvent(cap.payloads, "media.reader.unavailable")).toHaveLength(0);
    expectClean(events[0], [url]);
  });

  it(":765 media.settlement.byte_settlement_failed tenantId='' -> HTTP 200 body unchanged + exactly one event with tenantRef ABSENT", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440004", 881164, { status: "ACTIVE" });
    // Slice 70 wrap: real reserve/mark/release legs, throwing Tenant settle.
    // settleBoth's Grant leg + intent commit for real (intent tenantId=""),
    // the Tenant leg throws, and the index.ts finalize catch emits.
    const restoreTenant = patchNamespace(
      (env as unknown as { TENANT_QUOTA: unknown }).TENANT_QUOTA,
      (real) => ({
        reserveTenantBytes: (...a: unknown[]) => real.reserveTenantBytes(...a),
        releaseTenantReservation: (...a: unknown[]) => real.releaseTenantReservation(...a),
        markTenantStreamStarted: (...a: unknown[]) => real.markTenantStreamStarted(...a),
        reclaimOrphanedTenantReservations: (...a: unknown[]) => real.reclaimOrphanedTenantReservations(...a),
        settleTenantBytes: async () => {
          throw new Error(`tenant settle failed token=${SECRET_MARKER}`);
        },
      }),
    );
    const cap = captureAll();
    let res: Response;
    let body: ArrayBuffer;
    try {
      res = await SELF.fetch(url);
      body = await res.arrayBuffer();
      await waitForCondition(() => byEvent(cap.payloads, "media.settlement.byte_settlement_failed").length > 0, 5_000);
    } finally {
      cap.stop();
      restoreTenant();
    }
    expect(res!.status).toBe(200);
    expect(new Uint8Array(body!)).toEqual(ORIGINAL_BODY);
    const events = byEvent(cap.payloads, "media.settlement.byte_settlement_failed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("BYTE_SETTLEMENT_FAILED");
    expect(events[0].errorCode).toBe("BYTE_SETTLEMENT_FAILED");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(events[0].errorMessage).toBe("[redacted]");
    expectClean(events[0], [url]);
  });

  it(":902 media.delivery.completed tenantId='' (HEAD) -> HTTP 200 unchanged + exactly one event with tenantRef ABSENT", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440005", 881165, { status: "ACTIVE" });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url, { method: "HEAD" });
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(200);
    const events = byEvent(cap.payloads, "media.delivery.completed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("DELIVERY_COMPLETED");
    expect(events[0].status).toBe(200);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("dashboard-gate characterization: stored '' DASHBOARD_PREVIEW grant -> 400 DASHBOARD_USER_UNRESOLVED + ZERO session_rate_limited/not_modified/stream_capacity/heartbeat events (proves :398/:417/:428/:814 unreachable with '')", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e1168400-e29b-41d4-a716-446655440006", 881166, {
      status: "ACTIVE",
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-slice116-dash",
    });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(url);
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(400);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "DASHBOARD_USER_UNRESOLVED" });
    expect(byEvent(cap.payloads, "media.delivery.session_rate_limited")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.delivery.not_modified")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.delivery.stream_capacity_exceeded")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.stream.heartbeat_failed")).toHaveLength(0);
  });
});

describe("Slice 116 tenantRef sweep — settlement intent sites (byte-quota-service)", () => {
  it(":402 media.settlement.uncertain intent tenantId='' -> delivered + exactly one event with tenantRef ABSENT, providerId present", async () => {
    const stubEnv = drainStubEnv({ completion: "UNCERTAIN", reservationId: "res-slice116-unc", bytesForwarded: "700", failSettle: false });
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
    expect(events[0].reservationId).toBe("res-slice116-unc");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].bytesForwarded).toBe("700");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expectClean(events[0]);
  });

  it(":417 media.settlement.dispatcher_failed intent tenantId='' -> failed + exactly one event with tenantRef ABSENT, providerId present", async () => {
    const stubEnv = drainStubEnv({ completion: "COMPLETED", reservationId: "res-slice116-df", bytesForwarded: "900", failSettle: true });
    const cap = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(stubEnv);
    } finally {
      cap.stop();
    }
    expect(drained).toEqual({ delivered: 0, failed: 1 });
    const events = byEvent(cap.payloads, "media.settlement.dispatcher_failed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("SETTLEMENT_DISPATCHER_FAILED");
    expect(events[0].reservationId).toBe("res-slice116-df");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].bytesForwarded).toBe("900");
    expect(events[0].completion).toBe("COMPLETED");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expectClean(events[0]);
  });
});

/**
 * Stub-env harness for drainPendingIntents (Slice 74/35 idiom): only
 * allocator shard v2:s0 lists the test group; the single pending intent
 * carries tenantId:"" (as a settleBoth-written intent from a stored ""
 * grant would). failSettle makes the Tenant leg throw -> dispatcher_failed.
 */
function drainStubEnv(opts: { completion: string; reservationId: string; bytesForwarded: string; failSettle: boolean }): GatewayEnv {
  return {
    ACTIVE_DELIVERY_VERSION: "2",
    SHARD_ALLOCATOR: {
      getByName: (name: string) => ({
        listGroups: async () => (name === "v2:s0" ? [881160] : []),
      }),
    },
    GRANT_GROUP: {
      getByName: (name: string) => ({
        pendingSettlementIntents: async () =>
          name === "v2:s0:g881160"
            ? [{ reservationId: opts.reservationId, tenantId: "", utcDay: "2026-12-08", bytesForwarded: opts.bytesForwarded, completion: opts.completion, providerId: PROVIDER_ID }]
            : [],
        markTenantSettled: async () => ({ decision: "MARKED" }),
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({
        settleTenantBytes: async () => {
          if (opts.failSettle) throw new Error(`drain settle failed token=${SECRET_MARKER}`);
          return { decision: "SETTLED" };
        },
      }),
    },
  } as unknown as GatewayEnv;
}
