// Slice 74 (code-review NIT-1): structured-event field consistency.
//
// (a) tenantRef normalization — `providerIdFor` (src/index.ts) truthy-
//     checks its value, so an empty-string providerId becomes undefined
//     and the logger sanitizer drops it; but the tenantRef emit sites
//     used `grant.tenantId ?? undefined`, which passes "" straight
//     through (?? only coalesces null/undefined), and the sanitizer
//     (src/observability/logger.ts, `typeof value === "string"` check)
//     keeps "". Reachability verdict for tenantId === "": NOT reachable
//     through validated SELF issuance — validateGrantBody
//     (src/validate.ts) rejects a non-string or empty tenantId with
//     INVALID_GRANT, and handleGrantPost is the only issuance entry.
//     It IS reachable at the stored-record layer: GrantGroupDO.
//     createGrant persists a GrantRecord verbatim with no tenantId
//     check (grants live in a JSON snapshot/journal map — no SQL
//     non-empty constraint), so a legacy/corrupt/out-of-band record
//     carrying "" would flow into the emit sites. The pins below
//     therefore manufacture the ""-tenant record at that DO layer
//     (direct createGrant + a token signed with the test keyring —
//     same test-only-DO-RPC precedent as setGrantStatus in
//     test/revoked-grant-event.spec.ts) and pin the emit-site fix
//     `grant.tenantId || undefined` at the two Slice 74 sites
//     (media.grant.revoked_attempted, media.quota.denied). The logger
//     sanitizer is intentionally NOT changed (Slice 31 contract);
//     RED payloads showing tenantRef:"" prove the passthrough.
//     Slice 107 appends the residual admission.rejected pin (Slice 74
//     NIT-1 follow-up): same manufacture + the Slice 72 stubbed-DO
//     REJECTED technique — a real-DO admission rejection carrying
//     tenantId:"" is HTTP-unreachable today (PROVIDER_FETCH is never
//     concurrency/quota-rejected by the real DO caller; a
//     DASHBOARD_PREVIEW ""-tenant grant fails DASHBOARD_USER_UNRESOLVED
//     before admission), so this pins the Gateway emit site only.
// (b) media.settlement.uncertain providerId — the pending intent
//     already carries providerId (settlement_intents.provider_id,
//     threaded through settleBoth/drainPendingIntents), and every
//     sibling provider site emits it (providerIdFor sites, quota
//     local, and the dispatcher_failed sibling in the same drain
//     loop), but the Slice 35 uncertain emit omitted it. Pins:
//     provider intent -> providerId present; dashboard intent
//     (providerId null) -> absent (selectivity; the event-catalog
//     Slice 35 pin uses the null/providerId-absent shape and must
//     stay green).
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
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-field-consistency";
const PROVIDER_ID = "provider-slice74";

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

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/**
 * Manufacture a stored grant record carrying tenantId: "" at the DO
 * layer (bypasses validateGrantBody by construction — see header) and
 * return a presentation URL signed with the test signing keyring.
 * Mirrors the issued-record shape from test/event-catalog.spec.ts.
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
    mediaFileId: "media-field-consistency",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-field-consistency",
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

describe("Slice 74 event field consistency", () => {
  it("REVOKED grant with tenantId='' -> HTTP 403 GRANT_REVOKED unchanged + exactly one media.grant.revoked_attempted with tenantRef ABSENT (normalized) and providerId present", async () => {
    const url = await manufactureEmptyTenantUrl("e7418400-e29b-41d4-a716-446655440001", 880074, { status: "REVOKED" });
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_REVOKED" });
    const events = byEvent(cap.payloads, "media.grant.revoked_attempted");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].errorCode).toBe("GRANT_REVOKED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    // NIT-1: "" must normalize away like providerIdFor's truthy check,
    // not survive the sanitizer as an empty tenantRef.
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("provider-budget quota denial with tenantId='' -> HTTP 429 unchanged + exactly one media.quota.denied with tenantRef ABSENT (normalized) and providerId present", async () => {
    await putOriginal();
    const url = await manufactureEmptyTenantUrl("e7418400-e29b-41d4-a716-446655440002", 880075, {
      status: "ACTIVE", providerByteBudget: "10",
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
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(typeof events[0].reservationId).toBe("string");
    // Slice 254 flip (value): quota.denied bytesReserved is the reservation
    // amount; pre-Reader reservation sizes against grant.fileSizeBytes
    // ("104857600" here), not post-headers Reader CL ("32").
    expect(events[0].bytesReserved).toBe("104857600");
    expectClean(events[0], [url]);
  });

  it("admission rejection with tenantId='' (Slice 107 residual) -> HTTP 429 + raw reason byte-identical + exactly one media.admission.rejected with tenantRef ABSENT (normalized) and providerId present", async () => {
    // Reachability (see header): manufacture the stored "" tenant via
    // the Slice 74 DO-layer createGrant, and stub OWNER_MEDIA.admit to
    // REJECTED via the Slice 72 technique. A real-DO rejection with a
    // "" tenant is HTTP-unreachable today (PROVIDER_FETCH always
    // admits against the real DO; DASHBOARD_PREVIEW "" is gated by
    // DASHBOARD_USER_UNRESOLVED before admission) — this pins the
    // Gateway emit-site normalization only, exactly as Slice 72 pins
    // the admission mapping at this same site.
    const url = await manufactureEmptyTenantUrl("e7418400-e29b-41d4-a716-446655440003", 880076, { status: "ACTIVE" });
    const namespace = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA;
    const originalGetByName = namespace.getByName;
    (namespace as Record<string, unknown>).getByName = () => ({
      admit: async () => ({ status: "REJECTED", reason: "CONCURRENCY_LIMIT" }),
    });
    const cap = captureAll();
    let res: Response;
    let text: string;
    try {
      res = await SELF.fetch(url);
      text = await res.text();
    } finally {
      cap.stop();
      (namespace as Record<string, unknown>).getByName = originalGetByName;
    }
    // HTTP surface unchanged by the emit-site normalization.
    expect(res.status).toBe(429);
    expect(text).toBe(JSON.stringify({ success: false, error: "CONCURRENCY_LIMIT" }));
    const events = byEvent(cap.payloads, "media.admission.rejected");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("ADMISSION_REJECTED");
    expect(events[0].errorCode).toBe("CONCURRENCY_LIMIT");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    // RED discriminator: "" tenant must normalize away (|| undefined),
    // not survive the sanitizer as tenantRef: "".
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0].tenantRef).toBeUndefined();
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(events[0].reservationId).toBeUndefined();
    expectClean(events[0], [url]);
  });

  it("UNCERTAIN intent carrying providerId (provider settlement) -> exactly one media.settlement.uncertain carrying providerId", async () => {
    const stubEnv = drainStubEnv("UNCERTAIN", "res-slice74-unc-provider", "700", PROVIDER_ID);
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
    expect(events[0].reservationId).toBe("res-slice74-unc-provider");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].bytesForwarded).toBe("700");
    expect(events[0].providerId).toBe(PROVIDER_ID);
    expectClean(events[0]);
  });

  it("UNCERTAIN intent without providerId (dashboard settlement, providerId null) -> exactly one media.settlement.uncertain with providerId ABSENT (selectivity)", async () => {
    const stubEnv = drainStubEnv("UNCERTAIN", "res-slice74-unc-dashboard", "800", null);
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
    expect(events[0].reservationId).toBe("res-slice74-unc-dashboard");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expectClean(events[0]);
  });
});

/**
 * Stub-env harness for drainPendingIntents (pattern copied from
 * test/event-catalog.spec.ts): only allocator shard v2:s0 lists the
 * test group; every other version/shard reports no groups/intents.
 */
function drainStubEnv(completion: string, reservationId: string, bytesForwarded: string, providerId: string | null): GatewayEnv {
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
            ? [{ reservationId, tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded, completion, providerId }]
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
