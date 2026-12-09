// Slice 167 — providerId empty-string residual sweep (audit-first).
//
// RE-GREP RESULT (this slice): every providerId emit/field site in src/
// (line numbers re-grepped; task brief numbers matched except drift):
//
// REACHABLE with providerId === "" (converted to `|| undefined` here;
// one discriminator pin each below, RED pre-fix):
//   - src/services/byte-quota-service.ts:224 (settle intent write).
//     settleBoth's providerId parameter comes from index.ts:782
//     `grant.providerId ?? null` — the RAW stored grant field, NOT the
//     truthy-derived local at index.ts:686. A stored record with
//     providerId:"" (GrantGroupDO.createGrant persists verbatim —
//     Slice 84 [STORED-ACCEPT] providerId='' pin) therefore reaches
//     settleBoth as "", and `?? undefined` passed "" into the intent,
//     persisted as settlement_intents.provider_id:"". Pinned end-to-end
//     below: stored-"" PROVIDER_FETCH grant served 200, Tenant leg
//     throws so the intent stays pending, and the REAL GrantGroupDO
//     pendingSettlementIntents() must report providerId:null post-fix
//     (undefined ?? null at the DO insert), not "".
//   - src/services/byte-quota-service.ts:428 (media.settlement.uncertain
//     emit) and :444 (media.settlement.dispatcher_failed emit).
//     intent.providerId is read back from stored
//     settlement_intents.provider_id (grant-group.ts pendingSettlement-
//     Intents); a "" intent written by the pre-fix settle path (or any
//     direct DO intent write) drained here with `?? undefined` keeping
//     "". Pinned via the Slice 74/116 drain stub-env idiom with a
//     pending intent carrying providerId:"".
//
// UNREACHABLE with providerId === "" (left unchanged; characterization
// pins below — green before and after this slice, by design):
//   - src/services/grant-service.ts:70 (issue path, GrantRecord build)
//     and src/validate.ts:65 (validate output). handleGrantPost is the
//     only issueGrant caller (index.ts:261), and it passes only the
//     validateGrantBody output; validate.ts:43 rejects providerId:""
//     (`typeof providerId !== "string" || !providerId`) with
//     INVALID_GRANT before construction, and :65's `?? undefined` runs
//     only on the surviving non-empty string / null / undefined. A ""
//     cannot exist in this `body` value over HTTP. (A stored "" can
//     exist only via the DO-layer manufacture above, which bypasses
//     grant-service entirely.) Pinned: signed POST providerId:"" ->
//     400 INVALID_GRANT + zero issued events (C1).
//   - src/index.ts:720 (media.quota.denied emit). The local `providerId`
//     (index.ts:686-687) is truthy-derived: grant.providerId is taken
//     only when a non-empty string, else policySnap.providerId only
//     when a non-empty string, else null. Stored "" in either source
//     (snapshot copy included) yields null -> `?? undefined` already
//     drops it. Pinned: stored-"" grant (grant + snapshot) quota-
//     denied -> 429 + providerId ABSENT (C2).
//   - providerIdFor() call sites (index.ts:379 revoked_attempted, :547
//     admission.rejected, :578 reader.unavailable, :654
//     contract_violation, :797 byte_settlement_failed, :846
//     heartbeat_failed). The helper (index.ts:65-73) returns
//     grant.providerId only if a truthy string, else the snapshot copy
//     only if a truthy string, else undefined — "" can never be
//     returned. Pinned representatively: stored-"" REVOKED grant ->
//     403 + revoked_attempted providerId ABSENT (C3); the :797 site is
//     additionally asserted absent inside the :224 pin below.
//
// NOT EMIT SITES (inventory, unchanged — "" has distinct semantics or
// is not serialized):
//   - grant-service.ts:28 + crypto/fingerprint.ts:66 (`?? null`
//     fingerprint inputs): canonical-JSON fingerprint material, never
//     emitted; "" is validate-unreachable on this path.
//   - byte-quota-service.ts:139 (reserveBoth -> TenantQuotaDO
//     `providerId ?? null`): ctx.providerId is the truthy-derived local
//     (index.ts:686, null when ""), and TenantQuotaDO treats "" as its
//     overall-counter sentinel (tenant-quota.ts:193/203) — converting
//     here would be a billing-semantics change, not a normalization.
//   - index.ts:782 (`grant.providerId ?? null` into settleBoth): the
//     upstream source of the :224 conversion point; :224's
//     `|| undefined` neutralizes "" for the intent regardless.
//   - durable-objects/grant-group.ts:370/:445 (intent INSERT
//     `?? null`): persistence layer, not an emit. Post-fix the
//     production settle path writes null; any legacy "" intent is
//     normalized at the drain emits (:428/:444) instead.
//   - durable-objects/tenant-quota.ts providerId rows (`?? ""`
//     sentinel, `?? null` idempotency compare): billing counters,
//     never emitted as event fields.
//
// Logger (src/observability/logger.ts) untouched; HTTP bodies asserted
// unchanged in every pin. New file (Slice 116 precedent) — no existing
// pin is weakened or edited.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { calculateShard, grantLookupFingerprint } from "../src/crypto/fingerprint";
import { signToken } from "../src/crypto/grant-token";
import { signingKeyring } from "../src/crypto/keyring";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-slice167";
const SECRET_MARKER = "s167-secret-marker-value";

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
  for (const marker of [BACKEND_SECRET, SECRET_MARKER, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
  expect(serialized).not.toContain('"providerId":""');
}

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/**
 * Manufacture a stored grant record carrying providerId: "" at the DO
 * layer (Slice 74/116 manufacture pattern: createGrant persists
 * verbatim, bypassing validateGrantBody) and return its signed URL
 * plus coordinates for direct DO reads.
 */
async function manufactureEmptyProviderUrl(
  uuid: string,
  groupId: number,
  overrides: Partial<GrantRecord>,
): Promise<{ url: string; shardId: number }> {
  const shardId = await calculateShard(uuid, 32);
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const record: GrantRecord = {
    requestFingerprint: fp,
    grantFingerprint: fp,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: TENANT,
    providerId: "",
    mediaFileId: "media-slice167",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice167",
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
  return { url: `https://media.viapost.net/${token}/video.mp4`, shardId };
}

/** Namespace wrap harness (Slice 70/116 idiom): delegate to real DO, inject failure. */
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

describe("Slice 167 providerId residual — reachable settle/drain sites", () => {
  it("byte-quota:224 settle intent: stored providerId='' served 200 -> pending intent on real GrantGroupDO reports providerId null (not \"\"), HTTP/body unchanged", async () => {
    await putOriginal();
    const { url, shardId } = await manufactureEmptyProviderUrl("e1678400-e29b-41d4-a716-446655440001", 881671, { status: "ACTIVE" });
    // Slice 70 wrap: real reserve/mark/release legs, throwing Tenant
    // settle — settleBoth's Grant leg + intent commit for real via the
    // production finalize path (index.ts:782 passes the raw stored
    // grant.providerId ?? null = "" into settleBoth), intent stays
    // pending because the Tenant leg throws before markTenantSettled.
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
    // providerIdFor characterization (index.ts:797 site): helper
    // truthy-guard already drops the stored "" there, pre/post fix.
    const failed = byEvent(cap.payloads, "media.settlement.byte_settlement_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).not.toHaveProperty("providerId");
    expect(failed[0].errorMessage).toBe("[redacted]");
    expectClean(failed[0], [url]);
    const group = env.GRANT_GROUP.getByName(`v2:s${shardId}:g881671`) as unknown as {
      pendingSettlementIntents(): Promise<{ reservationId: string; providerId: string | null }[]>;
    };
    const pending = await group.pendingSettlementIntents();
    expect(pending).toHaveLength(1);
    // RED discriminator: pre-fix the intent persisted provider_id:""
    // ("" ?? undefined at :224, "" ?? null at the DO insert); post-fix
    // `|| undefined` at :224 stores null.
    expect(pending[0].providerId).toBeNull();
  });

  it("byte-quota:428 media.settlement.uncertain intent providerId='' -> delivered + exactly one event with providerId ABSENT", async () => {
    const stubEnv = drainStubEnv("UNCERTAIN", "res-slice167-unc", "700", false);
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
    expect(events[0].reservationId).toBe("res-slice167-unc");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].bytesForwarded).toBe("700");
    // RED discriminator: "" must normalize away, not serialize as "".
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expectClean(events[0]);
  });

  it("byte-quota:444 media.settlement.dispatcher_failed intent providerId='' -> failed + exactly one event with providerId ABSENT", async () => {
    const stubEnv = drainStubEnv("COMPLETED", "res-slice167-df", "900", true);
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
    expect(events[0].reservationId).toBe("res-slice167-df");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].bytesForwarded).toBe("900");
    expect(events[0].completion).toBe("COMPLETED");
    // RED discriminator: "" must normalize away, not serialize as "".
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expectClean(events[0]);
  });
});

describe("Slice 167 providerId residual — unreachable sites (characterization)", () => {
  it("C1 validate gate (grant-service:70 / validate:65): signed POST providerId='' -> 400 INVALID_GRANT + zero issued/config.error events", async () => {
    const uuid = crypto.randomUUID();
    const rawBody = JSON.stringify({
      idempotencyKey: uuid,
      uuid,
      mediaFileId: "media-slice167",
      r2ObjectKey: "user/t/slice167.mp4",
      deliveryFileName: "video.mp4",
      fileSizeBytes: "104857600",
      contentType: "video/mp4",
      etag: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      accessMode: "PROVIDER_FETCH",
      methods: ["GET", "HEAD"],
      deliveryId: "delivery-slice167",
      generation: 1,
      tenantId: TENANT,
      providerId: "",
      providerByteBudget: "104857600",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
    const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
    const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Viapost-Key-Id": KEY_ID,
          "X-Viapost-Timestamp": ts,
          "X-Viapost-Signature": sigHex,
          "Idempotency-Key": uuid,
        },
        body: rawBody,
      }));
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(400);
    // Slice 308 (Slice 292 T2): internal grant errors are enveloped §2.2/§2.3.
    const parsed = JSON.parse(text) as {
      error: { code: string; message: string; requestId: string; retryable: boolean };
    };
    expect(Object.keys(parsed)).toEqual(["error"]);
    expect(Object.keys(parsed.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
    expect(parsed.error.code).toBe("INVALID_GRANT");
    expect(parsed.error.message).toBe("The grant request is invalid.");
    expect(parsed.error.retryable).toBe(false);
    expect(parsed.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(byEvent(cap.payloads, "media.grant.issued")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.config.error")).toHaveLength(0);
    for (const p of cap.payloads) expect(JSON.stringify(p)).not.toContain('"providerId":""');
  });

  it("C2 index:720 derived local: stored providerId='' quota denial -> HTTP 429 unchanged + exactly one media.quota.denied with providerId ABSENT", async () => {
    await putOriginal();
    const { url } = await manufactureEmptyProviderUrl("e1678400-e29b-41d4-a716-446655440002", 881674, {
      status: "ACTIVE",
      // Daily limit in the snapshot copy also carries no providerId:
      // both derivation sources are ""/absent, so the truthy-derived
      // local at index.ts:686-687 is null regardless of stored "".
      policySnapshotCanonical: JSON.stringify({ providerGrantTtlSeconds: 7200, providerId: "", dailyTransferLimitBytes: "10" }),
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
    expect(res!.status).toBe(429);
    // quota.denied HTTP surface is `{error}` only (index.ts:731).
    expect(JSON.parse(text) as { error: string }).toEqual({ error: "TENANT_QUOTA_EXCEEDED" });
    const events = byEvent(cap.payloads, "media.quota.denied");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("QUOTA_DENIED");
    expect(events[0].errorCode).toBe("TENANT_QUOTA_EXCEEDED");
    expect(events[0].status).toBe(429);
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expectClean(events[0], [url]);
  });

  it("C3 providerIdFor helper: stored providerId='' REVOKED grant -> HTTP 403 GRANT_REVOKED unchanged + revoked_attempted with providerId ABSENT", async () => {
    const { url } = await manufactureEmptyProviderUrl("e1678400-e29b-41d4-a716-446655440003", 881675, { status: "REVOKED" });
    const cap = captureAll();
    let res: Response;
    let text = "";
    try {
      res = await SELF.fetch(url);
      text = await res.text().catch(() => "");
    } finally {
      cap.stop();
    }
    expect(res!.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_REVOKED" });
    const events = byEvent(cap.payloads, "media.grant.revoked_attempted");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_REVOKED");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0].providerId).toBeUndefined();
    expectClean(events[0], [url]);
  });
});

/**
 * Stub-env harness for drainPendingIntents (Slice 74/116 idiom): only
 * allocator shard v2:s0 lists the test group; the single pending intent
 * carries providerId:"" (as a pre-fix settleBoth-written intent from a
 * stored "" grant would persist). failSettle makes the Tenant leg
 * throw -> dispatcher_failed.
 */
function drainStubEnv(completion: string, reservationId: string, bytesForwarded: string, failSettle: boolean): GatewayEnv {
  return {
    ACTIVE_DELIVERY_VERSION: "2",
    SHARD_ALLOCATOR: {
      getByName: (name: string) => ({
        listGroups: async () => (name === "v2:s0" ? [881672] : []),
      }),
    },
    GRANT_GROUP: {
      getByName: (name: string) => ({
        pendingSettlementIntents: async () =>
          name === "v2:s0:g881672"
            ? [{ reservationId, tenantId: TENANT, utcDay: "2026-12-08", bytesForwarded, completion, providerId: "" }]
            : [],
        markTenantSettled: async () => ({ decision: "MARKED" }),
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({
        settleTenantBytes: async () => {
          if (failSettle) throw new Error(`drain settle failed token=${SECRET_MARKER}`);
          return { decision: "SETTLED" };
        },
      }),
    },
  } as unknown as GatewayEnv;
}
