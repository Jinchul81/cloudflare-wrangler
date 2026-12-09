// Slice 84: GrantGroupDO stored-record validation characterization.
//
// Layers under pin:
//  (a) HTTP edge — validateGrantBody (src/validate.ts) + handleGrantPost
//      expiry/TTL gates (src/index.ts). Rejected posts must leave ZERO
//      stored grants: a signed follow-up GET for the same uuid is 404.
//  (b) Stored layer — GrantGroupDO.createGrant (src/durable-objects/
//      grant-group.ts) persists a GrantRecord VERBATIM: grants live as
//      JSON in group_journal.payload / group_snapshot.content; there is
//      no per-grant-field SQL table and no CHECK on tenantId/accessMode/
//      expiresAt/provider fields (the only CHECKs in the schema guard
//      group_meta.id=1 and NOT NULL structural columns the journal
//      writer always supplies). The single DO-level check is
//      fingerprint consistency on DUPLICATE createGrant (same
//      grantFingerprint + different requestFingerprint -> CONFLICT).
//
// These pins are CHARACTERIZATION, not desired-state assertions: where
// the stored layer accepts a record the edge would reject, the pin
// asserts the actual acceptance and says so in its label. Whether such
// records should also be rejected at the DO layer is an architect
// decision (validation placement) — this slice deliberately adds NO
// DO validation and changes NO source (see the Slice 84 report). The
// one source-fix allowance (a proven validate.ts gap) did not trigger:
// every edge-invalid HTTP cell below is rejected 400 with its typed
// code, so the edge layer itself has no gap in the pinned rule set.
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";
import { calculateShard, grantLookupFingerprint } from "../src/crypto/fingerprint";
import { signToken } from "../src/crypto/grant-token";
import { lookupActive, signingKeyring } from "../src/crypto/keyring";
import type { GatewayEnv } from "../src/config";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-slice84";
const PROVIDER_ID = "provider-slice84";

// Deterministic canonical-v4 uuids / group ids unique to this file.
let uuidCounter = 0;
function nextUuid(): string {
  uuidCounter += 1;
  return `e8418400-e29b-41d4-a716-44665544${String(uuidCounter).padStart(4, "0")}`;
}
let groupCounter = 880840;
function nextGroupId(): number {
  groupCounter += 1;
  return groupCounter;
}

async function signBackend(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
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

function grantBodyObject(uuid: string, overrides: Record<string, unknown> = {}, omit: string[] = []): Record<string, unknown> {
  const body: Record<string, unknown> = {
    idempotencyKey: uuid,
    uuid,
    mediaFileId: "media-slice84",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice84",
    generation: 1,
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  };
  for (const k of omit) delete body[k];
  return body;
}

/** Token signed with the test signing keyring, routed at the given group. */
async function signedGetUrl(uuid: string, groupId: number): Promise<string> {
  const shardId = await calculateShard(uuid, 32);
  const [activeKey] = signingKeyring(env as unknown as GatewayEnv);
  const token = await signToken(activeKey.secret, activeKey.id, { deliveryVersion: 2, shardId, groupId, uuid }, "media.viapost.net", "video.mp4");
  return `https://media.viapost.net/${token}/video.mp4`;
}

/**
 * HTTP layer pin: POST is rejected with the typed enveloped code (400,
 * or 409 for IDEMPOTENCY_KEY_MISMATCH per the §2.3 unification — Slice
 * 308) AND a signed follow-up GET for the same uuid finds no stored
 * grant (404, public-plane legacy body), proving zero DO writes
 * reached the stored layer.
 */
// Slice 308 (Slice 292 T2): internal-plane error catalogue messages
// (src/http.ts INTERNAL_ERROR_MESSAGES, plan §2.2 rule 1).
const INTERNAL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_GRANT: "The grant request is invalid.",
  INVALID_ACCESS_MODE: "The access mode is invalid.",
  INVALID_EXPIRATION: "The expiration time is invalid.",
  GRANT_ALREADY_EXPIRED: "The grant is already expired.",
  INVALID_IDEMPOTENCY_KEY: "The idempotency key is invalid.",
  IDEMPOTENCY_KEY_MISMATCH: "The idempotency key does not match the request.",
  INVALID_OBJECT_REFERENCE: "The object reference is invalid.",
  INVALID_FILE_NAME: "The file name is invalid.",
  INVALID_FILE_SIZE: "The file size is invalid.",
  GET_METHOD_REQUIRED: "The grant must allow GET.",
  UNSUPPORTED_METHOD: "The grant includes an unsupported method.",
};

async function expectHttpRejected(uuid: string, rawBody: string, headerIdem: string, code: string): Promise<void> {
  const req = await signBackend("/_internal/v1/grants/ensure", "POST", headerIdem, rawBody);
  const res = await SELF.fetch(req);
  const text = await res.text().catch(() => "");
  expect(res.status).toBe(code === "IDEMPOTENCY_KEY_MISMATCH" ? 409 : 400);
  const body = JSON.parse(text) as {
    error: { code: string; message: string; requestId: string; retryable: boolean };
  };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBe(INTERNAL_ERROR_MESSAGES[code]);
  expect(body.error.retryable).toBe(false);
  expect(body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const followUp = await SELF.fetch(await signedGetUrl(uuid, nextGroupId()));
  const followText = await followUp.text().catch(() => "");
  expect(followUp.status).toBe(404);
  expect(JSON.parse(followText) as { error?: string }).toEqual(
    expect.objectContaining({ error: "INVALID_GRANT" }),
  );
}

// ---------------------------------------------------------------------------
// Direct-DO (stored layer) helpers — existing public DO methods only.
// ---------------------------------------------------------------------------

interface GroupStub {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  recover(): Promise<void>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
}

function groupStub(name: string): GroupStub {
  return env.GRANT_GROUP.getByName(name) as unknown as GroupStub;
}

/** Base valid stored record (slice74 manufacture shape) with overrides. */
async function makeRecord(uuid: string, overrides: Partial<GrantRecord> = {}): Promise<{ record: GrantRecord; fp: string }> {
  const fp = await grantLookupFingerprint(lookupActive(env as unknown as GatewayEnv).secret, uuid);
  const record: GrantRecord = {
    requestFingerprint: fp,
    grantFingerprint: fp,
    uuid,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: TENANT,
    providerId: PROVIDER_ID,
    mediaFileId: "media-slice84",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice84",
    generation: 1,
    policySnapshotCanonical: JSON.stringify({ providerGrantTtlSeconds: 7200 }),
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
    ...overrides,
  };
  return { record, fp };
}

/**
 * Stored-layer pin in a fresh group: createGrant result + the record
 * resolveGrant returns verbatim for the lookup key `resolveKey`.
 */
async function expectStoredVerbatim(
  cell: string,
  record: GrantRecord,
  resolveKey: string,
  check: (found: GrantRecord) => void,
): Promise<GroupStub> {
  const stub = groupStub(`slice84-${cell}`);
  await stub.initGroup(nextGroupId(), 2, 0, 64);
  expect((await stub.createGrant(record)).status).toBe("CREATED");
  const found = await stub.resolveGrant(resolveKey);
  expect(found).not.toBeNull();
  check(found as GrantRecord);
  return stub;
}

async function putOriginal(): Promise<void> {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

/** Manufacture + sign a delivery URL in the correctly-sharded group. */
async function manufactureUrl(uuid: string, groupId: number, overrides: Partial<GrantRecord>): Promise<{ url: string; fp: string; stub: GroupStub }> {
  const shardId = await calculateShard(uuid, 32);
  const { record, fp } = await makeRecord(uuid, overrides);
  const stub = groupStub(`v2:s${shardId}:g${groupId}`);
  await stub.initGroup(groupId, 2, shardId, 64);
  expect((await stub.createGrant(record)).status).toBe("CREATED");
  return { url: await signedGetUrl(uuid, groupId), fp, stub };
}

// ---------------------------------------------------------------------------
// (a) HTTP edge layer — named rule set from the brief
// ---------------------------------------------------------------------------

describe("Slice 84 HTTP edge rejects (validate.ts / handleGrantPost), zero stored writes", () => {
  it("[EDGE-REJECT] tenantId='' -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { tenantId: "" })), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] tenantId missing -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, {}, ["tenantId"])), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] accessMode invalid value -> 400 INVALID_ACCESS_MODE + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { accessMode: "INVALID_ACCESS_MODE_VALUE" })), uuid, "INVALID_ACCESS_MODE");
  });

  it("[EDGE-REJECT] accessMode lowercase 'provider_fetch' -> 400 INVALID_ACCESS_MODE + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { accessMode: "provider_fetch" })), uuid, "INVALID_ACCESS_MODE");
  });

  it("[EDGE-REJECT] expiresAt malformed -> 400 INVALID_EXPIRATION + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { expiresAt: "not-a-date" })), uuid, "INVALID_EXPIRATION");
  });

  it("[EDGE-REJECT] expiresAt in the past -> 400 GRANT_ALREADY_EXPIRED (handleGrantPost gate) + follow-up GET 404", async () => {
    const uuid = nextUuid();
    const past = new Date(Date.now() - 3600_000).toISOString();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { expiresAt: past })), uuid, "GRANT_ALREADY_EXPIRED");
  });

  it("[EDGE-REJECT] providerId='' -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { providerId: "" })), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] providerId numeric -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { providerId: 123 })), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] PROVIDER_FETCH + providerByteBudget present + providerId missing -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { providerByteBudget: "1000" })), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] providerByteBudget malformed 'abc' -> 400 INVALID_GRANT + follow-up GET 404", async () => {
    const uuid = nextUuid();
    await expectHttpRejected(uuid, JSON.stringify(grantBodyObject(uuid, { providerId: PROVIDER_ID, providerByteBudget: "abc" })), uuid, "INVALID_GRANT");
  });

  it("[EDGE-REJECT] non-canonical uuid in body -> 400 INVALID_IDEMPOTENCY_KEY + follow-up GET (header uuid) 404", async () => {
    const uuid = nextUuid();
    const raw = JSON.stringify(grantBodyObject(uuid, { uuid: "not-a-canonical-uuid" }));
    await expectHttpRejected(uuid, raw, uuid, "INVALID_IDEMPOTENCY_KEY");
  });

  it("[EDGE-REJECT] header/body idempotency-key mismatch -> 409 IDEMPOTENCY_KEY_MISMATCH + follow-up GET 404", async () => {
    const uuid = nextUuid();
    const other = nextUuid();
    const raw = JSON.stringify(grantBodyObject(uuid));
    await expectHttpRejected(uuid, raw, other, "IDEMPOTENCY_KEY_MISMATCH");
  });
});

// Remaining validate.ts rules (table-driven): same two-layer pin shape.
const EXTRA_EDGE_CELLS: { label: string; httpOverrides: Record<string, unknown>; code: string; storedOverrides: Partial<GrantRecord>; field: keyof GrantRecord; expected: unknown }[] = [
  { label: "mediaFileId ''", httpOverrides: { mediaFileId: "" }, code: "INVALID_GRANT", storedOverrides: { mediaFileId: "" }, field: "mediaFileId", expected: "" },
  { label: "r2ObjectKey '../escape.mp4'", httpOverrides: { r2ObjectKey: "../escape.mp4" }, code: "INVALID_OBJECT_REFERENCE", storedOverrides: { r2ObjectKey: "../escape.mp4" }, field: "r2ObjectKey", expected: "../escape.mp4" },
  { label: "deliveryFileName 'a/b.mp4'", httpOverrides: { deliveryFileName: "a/b.mp4" }, code: "INVALID_FILE_NAME", storedOverrides: { deliveryFileName: "a/b.mp4" }, field: "deliveryFileName", expected: "a/b.mp4" },
  { label: "fileSizeBytes 'abc'", httpOverrides: { fileSizeBytes: "abc" }, code: "INVALID_FILE_SIZE", storedOverrides: { fileSizeBytes: "abc" }, field: "fileSizeBytes", expected: "abc" },
  { label: "contentType without '/'", httpOverrides: { contentType: "video" }, code: "INVALID_GRANT", storedOverrides: { contentType: "video" }, field: "contentType", expected: "video" },
  { label: "etag numeric", httpOverrides: { etag: 123 }, code: "INVALID_GRANT", storedOverrides: { etag: 123 as unknown as string }, field: "etag", expected: 123 },
  { label: "methods []", httpOverrides: { methods: [] }, code: "GET_METHOD_REQUIRED", storedOverrides: { methods: [] }, field: "methods", expected: [] },
  { label: "methods ['GET','POST']", httpOverrides: { methods: ["GET", "POST"] }, code: "UNSUPPORTED_METHOD", storedOverrides: { methods: ["GET", "POST"] }, field: "methods", expected: ["GET", "POST"] },
  { label: "deliveryId ''", httpOverrides: { deliveryId: "" }, code: "INVALID_GRANT", storedOverrides: { deliveryId: "" }, field: "deliveryId", expected: "" },
  { label: "generation 0", httpOverrides: { generation: 0 }, code: "INVALID_GRANT", storedOverrides: { generation: 0 }, field: "generation", expected: 0 },
];

describe("Slice 84 remaining validate.ts rules — HTTP rejects, stored accepts verbatim", () => {
  for (const cell of EXTRA_EDGE_CELLS) {
    it(`[EDGE-REJECT/STORED-ACCEPT] ${cell.label} -> HTTP 400 ${cell.code}, direct DO createGrant persists verbatim`, async () => {
      const httpUuid = nextUuid();
      await expectHttpRejected(httpUuid, JSON.stringify(grantBodyObject(httpUuid, cell.httpOverrides)), httpUuid, cell.code);
      const uuid = nextUuid();
      const { record, fp } = await makeRecord(uuid, cell.storedOverrides);
      await expectStoredVerbatim(`extra-${cell.field}-${uuidCounter}`, record, fp, (found) => {
        expect(found[cell.field]).toEqual(cell.expected);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// (b) Stored layer — direct DO createGrant accepts edge-invalid records
// ---------------------------------------------------------------------------

describe("Slice 84 stored layer accepts verbatim (direct GrantGroupDO.createGrant)", () => {
  it("[STORED-ACCEPT] tenantId='' -> CREATED, resolveGrant returns '' verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { tenantId: "" });
    await expectStoredVerbatim("tenant-empty", record, fp, (found) => {
      expect(found.tenantId).toBe("");
      expect(found.status).toBe("ACTIVE");
    });
  });

  it("[STORED-ACCEPT] tenantId missing (property absent) -> CREATED, resolveGrant returns undefined with no tenantId property after journal recover", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid);
    const rec = { ...(record as unknown as Record<string, unknown>) };
    delete rec.tenantId;
    const stub = await expectStoredVerbatim("tenant-missing", rec as unknown as GrantRecord, fp, (found) => {
      expect(found.tenantId).toBeUndefined();
    });
    await stub.recover();
    const afterRecover = await stub.resolveGrant(fp);
    expect(afterRecover).not.toBeNull();
    expect(afterRecover).not.toHaveProperty("tenantId");
  });

  it("[STORED-ACCEPT] accessMode invalid -> CREATED, resolveGrant returns the invalid value verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { accessMode: "INVALID_ACCESS_MODE_VALUE" });
    await expectStoredVerbatim("accessmode-invalid", record, fp, (found) => {
      expect(found.accessMode).toBe("INVALID_ACCESS_MODE_VALUE");
    });
  });

  it("[STORED-ACCEPT] expiresAt malformed 'not-a-date' -> CREATED verbatim; resolveGrant keeps status ACTIVE (Date.parse NaN comparison is false)", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { expiresAt: "not-a-date" });
    await expectStoredVerbatim("expiry-malformed", record, fp, (found) => {
      expect(found.expiresAt).toBe("not-a-date");
      expect(found.status).toBe("ACTIVE");
    });
  });

  it("[STORED-ACCEPT] expiresAt in the past -> CREATED verbatim; resolveGrant lazily flips ACTIVE->EXPIRED in memory only (journal replay via recover() restores ACTIVE, resolve flips again)", async () => {
    const uuid = nextUuid();
    const past = new Date(Date.now() - 3600_000).toISOString();
    const { record, fp } = await makeRecord(uuid, { expiresAt: past });
    const stub = await expectStoredVerbatim("expiry-past", record, fp, (found) => {
      expect(found.expiresAt).toBe(past);
      // resolveGrant's lazy flip ran during the lookup above.
      expect(found.status).toBe("EXPIRED");
    });
    await stub.recover();
    const replayed = await stub.resolveGrant(fp);
    expect(replayed?.expiresAt).toBe(past);
    // The lazy flip is not journaled: replay restores ACTIVE, then the
    // resolve in this same call flips it back to EXPIRED.
    expect(replayed?.status).toBe("EXPIRED");
  });

  it("[STORED-ACCEPT] providerId='' -> CREATED verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { providerId: "" });
    await expectStoredVerbatim("provider-empty", record, fp, (found) => {
      expect(found.providerId).toBe("");
    });
  });

  it("[STORED-ACCEPT] providerId missing + providerByteBudget present (PROVIDER_FETCH) -> CREATED verbatim, budget retained", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { providerByteBudget: "1000" });
    const rec = { ...(record as unknown as Record<string, unknown>) };
    delete rec.providerId;
    await expectStoredVerbatim("provider-missing-budget", rec as unknown as GrantRecord, fp, (found) => {
      expect(found.providerId).toBeUndefined();
      expect(found.providerByteBudget).toBe("1000");
    });
  });

  it("[STORED-ACCEPT] providerId numeric 123 -> CREATED verbatim (JSON number preserved)", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { providerId: 123 as unknown as string });
    await expectStoredVerbatim("provider-numeric", record, fp, (found) => {
      expect(found.providerId).toBe(123);
    });
  });

  it("[STORED-ACCEPT] providerByteBudget malformed 'abc' -> CREATED verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { providerByteBudget: "abc" });
    await expectStoredVerbatim("budget-malformed", record, fp, (found) => {
      expect(found.providerByteBudget).toBe("abc");
    });
  });

  it("[STORED-ACCEPT/FINGERPRINT-ORPHAN] grantFingerprint != computed lookup fingerprint -> CREATED under the wrong key; computed-key lookup misses; wrong-key lookup returns the record verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { grantFingerprint: "wrong-fingerprint-not-derived-from-uuid" });
    const stub = groupStub("slice84-fp-wrong");
    await stub.initGroup(nextGroupId(), 2, 0, 64);
    expect((await stub.createGrant(record)).status).toBe("CREATED");
    expect(await stub.resolveGrant(fp)).toBeNull();
    const found = await stub.resolveGrant("wrong-fingerprint-not-derived-from-uuid");
    expect(found?.grantFingerprint).toBe("wrong-fingerprint-not-derived-from-uuid");
    expect(found?.uuid).toBe(uuid);
  });

  it("[STORED-ACCEPT] grantFingerprint correct + requestFingerprint garbage -> CREATED verbatim (DO never recomputes/validates requestFingerprint on first create)", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid, { requestFingerprint: "not-a-valid-request-fingerprint" });
    await expectStoredVerbatim("fp-request-garbage", record, fp, (found) => {
      expect(found.requestFingerprint).toBe("not-a-valid-request-fingerprint");
      expect(found.grantFingerprint).toBe(fp);
    });
  });

  it("[STORED-CHECK] the one DO-level fingerprint rule: duplicate grantFingerprint + same requestFingerprint -> EXISTS; + different requestFingerprint -> CONFLICT, original retained verbatim", async () => {
    const uuid = nextUuid();
    const { record, fp } = await makeRecord(uuid);
    const stub = groupStub("slice84-fp-duplicate");
    await stub.initGroup(nextGroupId(), 2, 0, 64);
    expect((await stub.createGrant(record)).status).toBe("CREATED");
    expect((await stub.createGrant({ ...record })).status).toBe("EXISTS");
    expect((await stub.createGrant({ ...record, requestFingerprint: "different", tenantId: "tenant-other" })).status).toBe("CONFLICT");
    const found = await stub.resolveGrant(fp);
    expect(found?.requestFingerprint).toBe(record.requestFingerprint);
    expect(found?.tenantId).toBe(TENANT);
  });
});

// ---------------------------------------------------------------------------
// Consequence pins — stored records presented over signed delivery GET
// ---------------------------------------------------------------------------

describe("Slice 84 delivery consequences of stored edge-invalid records", () => {
  it("[CONSEQUENCE] stored tenantId='' ACTIVE grant is SERVED (200 + body bytes) and settles into the empty-tenant quota bucket tenant::quota", async () => {
    await putOriginal();
    const uuid = nextUuid();
    const groupId = nextGroupId();
    const { url } = await manufactureUrl(uuid, groupId, { tenantId: "" });
    const day = new Date().toISOString().slice(0, 10);
    const res = await SELF.fetch(url);
    const body = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    expect(res.status).toBe(200);
    expect(new Uint8Array(body)).toEqual(ORIGINAL_BODY);
    // Quota resolution is by stored tenantId verbatim: the settlement
    // lands in TenantQuotaDO named "tenant::quota" (poll settle timing).
    const quota = (env as unknown as {
      TENANT_QUOTA: { getByName(n: string): { tenantByteTotals(d: string, p?: string | null): Promise<{ usedBytes: string; reservedBytes: string }> } };
    }).TENANT_QUOTA.getByName("tenant::quota");
    let totals = await quota.tenantByteTotals(day);
    for (let i = 0; i < 50 && totals.usedBytes !== "32"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      totals = await quota.tenantByteTotals(day);
    }
    expect(totals.usedBytes).toBe("32");
  });

  it("[CONSEQUENCE] stored garbage requestFingerprint (valid grantFingerprint/tenant) is SERVED (200) — read path never recomputes requestFingerprint", async () => {
    await putOriginal();
    const uuid = nextUuid();
    const { url } = await manufactureUrl(uuid, nextGroupId(), { requestFingerprint: "not-a-valid-request-fingerprint" });
    const res = await SELF.fetch(url);
    const body = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    expect(res.status).toBe(200);
    expect(new Uint8Array(body)).toEqual(ORIGINAL_BODY);
  });

  it("[CONSEQUENCE] stored malformed expiresAt 'not-a-date' ACTIVE grant is SERVED (200) — resolveGrant NaN comparison never expires it", async () => {
    await putOriginal();
    const uuid = nextUuid();
    const { url } = await manufactureUrl(uuid, nextGroupId(), { expiresAt: "not-a-date" });
    const res = await SELF.fetch(url);
    const body = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    expect(res.status).toBe(200);
    expect(new Uint8Array(body)).toEqual(ORIGINAL_BODY);
  });

  it("[CONSEQUENCE] stored past-expiry ACTIVE grant -> delivery 410 GRANT_EXPIRED (lazy resolveGrant flip gates serving, not createGrant)", async () => {
    await putOriginal();
    const uuid = nextUuid();
    const past = new Date(Date.now() - 3600_000).toISOString();
    const { url } = await manufactureUrl(uuid, nextGroupId(), { expiresAt: past });
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    expect(res.status).toBe(410);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_EXPIRED" });
  });

  it("[CONSEQUENCE] stored wrong-grantFingerprint record is UNREACHABLE by delivery -> signed GET 404 INVALID_GRANT (orphaned at the stored layer)", async () => {
    await putOriginal();
    const uuid = nextUuid();
    const groupId = nextGroupId();
    const shardId = await calculateShard(uuid, 32);
    const { record } = await makeRecord(uuid, { grantFingerprint: "wrong-fingerprint-not-derived-from-uuid" });
    const stub = groupStub(`v2:s${shardId}:g${groupId}`);
    await stub.initGroup(groupId, 2, shardId, 64);
    expect((await stub.createGrant(record)).status).toBe("CREATED");
    const res = await SELF.fetch(await signedGetUrl(uuid, groupId));
    await res.text().catch(() => "");
    expect(res.status).toBe(404);
  });
});
