// Slice 259 (Slice 234 Task 6 / W3) — tombstone checks: facade reads in
// handlePublic (GET/HEAD/preflight/pre-admit/pre-proxy), Ensure top fence
// check + registerGrant/FENCED wiring in grant-service, OwnerMedia
// deletionFenced admit arg, and same-execution recovery order pins.
//
// Harness shapes copy-adapted from test/media-deletion-admission.spec.ts
// (Slice 254: sign/issue/groupFor/Reader stub/namespace wraps) and
// test/media-deletion-grantgroup.spec.ts (direct-DO grant shape).
// Unique mediaFileId/tenant/uuid per cell: the facade fence is per-media
// and terminal (retained indefinitely), so cells must never share a media.
import { describe, it, expect, afterEach } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { grantLookupFingerprint, calculateShard } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";
import { signToken } from "../src/crypto/grant-token";
import { SHARD_COUNT_BY_VERSION } from "../src/config";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const DEL_ID = "25925925-9259-4259-8259-259259259259";
const FULL_BODY = "s259-part1s259-part2"; // 20 bytes

afterEach(() => {
  // Namespace monkey-patches are restored by each cell's finally; nothing
  // global to reset here (console spies are not used in this suite).
});

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem,
  };
  // U-03 T9: the route-scoped drain GET omits Content-Type and body.
  if (method !== "GET") headers["Content-Type"] = "application/json";
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : rawBody,
  });
}

interface Issued { url: string; deliveryVersion: number; shardId: number; groupId: number }

function grantRawBody(uuid: string, mediaFileId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    uuid,
    idempotencyKey: uuid,
    mediaFileId,
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "20",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    providerId: "provider-s259",
    methods: ["GET", "HEAD"],
    deliveryId: `delivery-${mediaFileId}`,
    generation: 1,
    tenantId: `tenant-s259-${mediaFileId}`,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  });
}

async function postGrant(uuid: string, mediaFileId: string, overrides: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = grantRawBody(uuid, mediaFileId, overrides);
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, rawBody));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

// Slice 308 (Slice 292 T2): internal-plane errors are enveloped per
// plan §2.2/§2.3. Mirrors the auth-freshness reference idiom, for
// already-parsed internal bodies. Public-plane GET errors keep the
// legacy `{success:false,error:"<CODE>"}` shape and are NOT asserted
// through this helper.
function expectInternalEnvelope(body: Record<string, unknown>, code: string, message: string, retryable: boolean): void {
  expect(Object.keys(body)).toEqual(["error"]);
  const error = body.error as { code: string; message: string; requestId: string; retryable: boolean };
  expect(Object.keys(error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(error.code).toBe(code);
  expect(error.message).toBe(message);
  expect(error.retryable).toBe(retryable);
  expect(error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

async function issueOk(uuid: string, mediaFileId: string, overrides: Record<string, unknown> = {}): Promise<Issued> {
  const { status, body } = await postGrant(uuid, mediaFileId, overrides);
  expect(status).toBe(200);
  return body as unknown as Issued;
}

interface GroupApi {
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
  claimFetch(i: { reservationId: string }): Promise<{ decision: string }>;
  installDeletionFence(i: { mediaId: string; deletionId: string; fenceGeneration: number }): Promise<{ status: string; revokedCount: number }>;
  deletionFenceStatus(mediaId: string): Promise<{ fenced: boolean; state: string | null }>;
}

interface FacadeApi {
  registerGrant(i: { grantFingerprint: string; grantUuid: string; deliveryVersion: number; shardId: number; groupId: number }): Promise<{ status: string }>;
  beginDeletion(i: { deletionId: string }): Promise<{ status: string; fenceGeneration?: number }>;
  fenceStatus(): Promise<{ fenced: boolean; state: string | null; fanoutComplete: boolean }>;
}

function facadeStub(mediaId: string): FacadeApi {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeApi;
}

async function groupFor(url: string, uuid: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi; fingerprint: string; name: string }> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [version, shardId, groupId] = text.split("/");
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const name = `v${version}:s${shardId}:g${groupId}`;
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  return { raw, stub: raw as unknown as GroupApi, fingerprint, name };
}

async function registerFacade(mediaFileId: string, uuid: string, issued: Issued, fingerprint: string): Promise<void> {
  const res = await facadeStub(mediaFileId).registerGrant({
    grantFingerprint: fingerprint,
    grantUuid: uuid,
    deliveryVersion: issued.deliveryVersion,
    shardId: issued.shardId,
    groupId: issued.groupId,
  });
  expect(["REGISTERED", "EXISTS"]).toContain(res.status);
}

interface ReservationSqlRow { reservation_id: string; released: number; settled_bytes: string | null }

async function reservationRows(raw: DurableObjectStub<GrantGroupDO>, fingerprint: string): Promise<ReservationSqlRow[]> {
  return runInDurableObject(raw, (_instance, state) =>
    state.storage.sql
      .exec("SELECT reservation_id, released, settled_bytes FROM grant_byte_reservations WHERE grant_fingerprint = ? ORDER BY reservation_id", fingerprint)
      .toArray() as unknown as ReservationSqlRow[],
  );
}

function installReaderSpy(): { calls: () => number; restore: () => void } {
  let calls = 0;
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const original = reader.fetch;
  (reader as Record<string, unknown>).fetch = async () => {
    calls += 1;
    return new Response(FULL_BODY, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20", ETag: '"s259-etag"' } });
  };
  return { calls: () => calls, restore: () => { (reader as Record<string, unknown>).fetch = original; } };
}

/** Facade namespace wrap: override fenceStatus for one media's facade DO. */
function wrapFacadeFenceStatus(
  mediaId: string,
  impl: (real: FacadeApi, call: number) => Promise<{ fenced: boolean; state: string | null; fanoutComplete: boolean }>,
): () => void {
  const ns = env.MEDIA_DELETION as unknown as { getByName(name: string): unknown };
  const original = ns.getByName;
  const bound = original.bind(ns);
  const targetName = `media:${mediaId}:deletion`;
  let calls = 0;
  ns.getByName = (name: string) => {
    const real = bound(name) as object;
    if (name !== targetName) return real;
    return new Proxy(real, {
      get(target, prop) {
        if (prop === "fenceStatus") {
          return async () => {
            calls += 1;
            return impl(target as unknown as FacadeApi, calls);
          };
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop as string](...args);
      },
    });
  };
  return () => { ns.getByName = original; };
}

async function callDeletion(op: "begin" | "drain" | "finalize", mediaId: string, extra: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  // T8: finalize ids ride signed URL segments; body carries only `extra`.
  const path =
    op === "begin"
      ? "/_internal/v1/deletions/begin"
      : op === "drain"
        ? `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(DEL_ID)}/drain-status`
        : `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(DEL_ID)}/finalize`;
  // U-03 T9: drain is an empty-body GET; other ops keep their POST body.
  const rawBody = op === "drain" ? "" : JSON.stringify(op === "finalize" ? { ...extra } : { mediaId, deletionId: DEL_ID, ...extra });
  const res = await SELF.fetch(await sign(path, op === "drain" ? "GET" : "POST", `${mediaId}:${DEL_ID}:${op}`, rawBody));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function pollTotals(stub: GroupApi, fingerprint: string, pred: (t: { usedBytes: string; reservedBytes: string }) => boolean, timeoutMs = 5_000): Promise<{ usedBytes: string; reservedBytes: string }> {
  let totals = await stub.grantByteTotals(fingerprint);
  const deadline = Date.now() + timeoutMs;
  while (!pred(totals) && Date.now() < deadline) {
    await delay(25);
    totals = await stub.grantByteTotals(fingerprint);
  }
  return totals;
}

describe("Slice 259 W3 tombstone checks (Task 6)", () => {
  it("cell 1: post-Begin GET and HEAD -> 410 MEDIA_DELETION_FENCED, Reader never called, zero reservations; unfenced control still admits", async () => {
    const uuid = "25925925-9259-4259-8259-259259259250";
    const media = "media-s259-c1";
    const issued = await issueOk(uuid, media);
    const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    const begun = await callDeletion("begin", media);
    expect(begun.status).toBe(200);

    const spy = installReaderSpy();
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      const head = await SELF.fetch(issued.url, { method: "HEAD" });
      expect(head.status).toBe(410);
      expect(spy.calls()).toBe(0);
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);
      expect(await stub.grantByteTotals(fingerprint)).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));

      // Control: a different, unfenced media still admits+serves (the fence
      // checks are per-media, not a global kill switch).
      const uuid2 = "25925925-9259-4259-8259-259259259251";
      const control = await issueOk(uuid2, "media-s259-c1-control");
      const ok = await SELF.fetch(control.url);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe(FULL_BODY);
      expect(spy.calls()).toBe(1);
    } finally {
      spy.restore();
    }
  }, 30_000);

  it("cell 2: legacy group (direct createGrant, no registration) + facade-only Begin -> GET 410 (facade check), Ensure 409; Reader never called", async () => {
    const uuid = "25925925-9259-4259-8259-259259259252";
    const media = "media-s259-c2";
    const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
    const shardId = 3;
    const groupId = 259202;
    const name = `v2:s${shardId}:g${groupId}`;
    const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
    const stub = raw as unknown as GroupApi;
    await stub.initGroup(groupId, 2, shardId, 64);
    const created = await stub.createGrant({
      requestFingerprint: "req-s259-c2",
      grantFingerprint: fingerprint,
      uuid,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenantId: "tenant-s259-c2",
      mediaFileId: media,
      r2ObjectKey: ORIGINAL_KEY,
      deliveryFileName: "video.mp4",
      fileSizeBytes: "20",
      contentType: "video/mp4",
      etag: null,
      accessMode: "PROVIDER_FETCH",
      methods: ["GET", "HEAD"],
      deliveryId: "d259-c2",
      generation: 1,
      policySnapshotCanonical: null,
      status: "ACTIVE",
      blockReason: null,
      updatedAt: 1700000000000,
    });
    expect(created.status).toBe("CREATED");
    const token = await signToken(SIGNING_SECRET, 7, { deliveryVersion: 2, shardId, groupId, uuid }, "media.viapost.net", "video.mp4");
    const url = `https://media.viapost.net/${token}/video.mp4`;

    // Facade-only Begin (no registration, no routings supplied): the group
    // fan-out misses this group entirely; only the facade check can fence.
    const begun = await callDeletion("begin", media);
    expect(begun.status).toBe(200);
    expect((await stub.deletionFenceStatus(media)).fenced).toBe(false);

    const spy = installReaderSpy();
    try {
      const res = await SELF.fetch(url);
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);
    } finally {
      spy.restore();
    }

    const ensured = await postGrant("25925925-9259-4259-8259-259259259253", media);
    expect(ensured.status).toBe(409);
    expectInternalEnvelope(ensured.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);
  }, 30_000);

  it("cell 3: stale-hint Ensure (new uuid, fenced media) -> 409 before claim/allocate/create: no idempotency row, allocator unchanged, no resolvable grant", async () => {
    const media = "media-s259-c3";
    const firstUuid = "25925925-9259-4259-8259-259259259254";
    const issued = await issueOk(firstUuid, media);
    const { stub: firstGroupStub, fingerprint: firstFp } = await groupFor(issued.url, firstUuid);
    await registerFacade(media, firstUuid, issued, firstFp);
    // Second pre-Begin grant (dashboard mode) for the same media: the stale
    // Ensure below must leave NO grant resolvable in EITHER group (plan
    // cell 2 wording).
    const secondUuid = "25925925-9259-4259-8259-259259259261";
    const second = await issueOk(secondUuid, media, {
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-s259-c3",
      providerId: undefined,
    });
    const secondGroup = await groupFor(second.url, secondUuid);
    await registerFacade(media, secondUuid, second, secondGroup.fingerprint);
    expect((await callDeletion("begin", media)).status).toBe(200);

    const staleUuid = "25925925-9259-4259-8259-259259259255";
    const staleFp = await grantLookupFingerprint(LOOKUP_SECRET, staleUuid);
    const shardId = await calculateShard(staleUuid, SHARD_COUNT_BY_VERSION[2]);
    const allocator = env.SHARD_ALLOCATOR.getByName(`v2:s${shardId}`) as unknown as {
      getDebugState(): Promise<{ nextGroupId: number; highWatermark: number; groups: number }>;
    };
    const before = await allocator.getDebugState();

    const ensured = await postGrant(staleUuid, media);
    expect(ensured.status).toBe(409);
    expectInternalEnvelope(ensured.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);
    expect(ensured.body.url).toBeUndefined();

    const after = await allocator.getDebugState();
    expect(after.highWatermark).toBe(before.highWatermark);
    expect(after.groups).toBe(before.groups);

    // No grant resolvable for the stale uuid in either pre-Begin group.
    expect(await firstGroupStub.resolveGrant(staleFp)).toBeNull();
    expect(await secondGroup.stub.resolveGrant(staleFp)).toBeNull();

    // The idempotency claim was provably never taken for the stale uuid.
    const bucket = parseInt(staleFp.slice(0, 8), 16) % 32;
    const indexRaw = env.IDEMPOTENCY_INDEX.getByName(`idem:${bucket}`);
    const rows = await runInDurableObject(indexRaw as never, (_i, state) =>
      state.storage.sql.exec("SELECT grant_fingerprint FROM idempotency_index WHERE grant_fingerprint = ?", staleFp).toArray(),
    );
    expect(rows).toHaveLength(0);

    // Same uuid again: still 409 fenced, never a COMPLETED replay.
    const again = await postGrant(staleUuid, media);
    expect(again.status).toBe(409);
    expectInternalEnvelope(again.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);
  }, 30_000);

  it("cell 4: completed-replay Ensure re-validated post-Begin -> 409 MEDIA_DELETION_FENCED instead of the URL", async () => {
    const uuid = "25925925-9259-4259-8259-259259259256";
    const media = "media-s259-c4";
    const issued = await issueOk(uuid, media);
    const { fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    // Pre-Begin control: replay returns the identical URL.
    const control = await postGrant(uuid, media);
    expect(control.status).toBe(200);
    expect(control.body.url).toBe(issued.url);

    expect((await callDeletion("begin", media)).status).toBe(200);

    const replay = await postGrant(uuid, media);
    expect(replay.status).toBe(409);
    expectInternalEnvelope(replay.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);
    expect(replay.body.url).toBeUndefined();
  }, 30_000);

  it("cell 5: post-Finalize stale Ensure -> 409 and GET -> 410 (terminal retention)", async () => {
    const uuid = "25925925-9259-4259-8259-259259259257";
    const media = "media-s259-c5";
    const issued = await issueOk(uuid, media);
    const { fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    expect((await callDeletion("begin", media)).status).toBe(200);
    const drained = await callDeletion("drain", media);
    expect(drained.status).toBe(200);
    expect(drained.body.state).toBe("COMPLETED");
    const finalized = await callDeletion("finalize", media, { deleteAttestation: { deletedAt: new Date(Date.now()).toISOString() } });
    expect(finalized.status).toBe(200);

    const stale = await postGrant("25925925-9259-4259-8259-259259259258", media);
    expect(stale.status).toBe(409);
    expectInternalEnvelope(stale.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);

    const spy = installReaderSpy();
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
    } finally {
      spy.restore();
    }
  }, 30_000);

  it("cell 6: dashboard conditional preflight re-check — fence landing after the entry read -> 410 before the preflight Reader call", async () => {
    const uuid = "25925925-9259-4259-8259-259259259259";
    const media = "media-s259-c6";
    const issued = await issueOk(uuid, media, {
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-s259-c6",
      providerId: undefined,
      tenantId: "tenant-s259-c6",
    });

    const spy = installReaderSpy();
    const restoreFacade = wrapFacadeFenceStatus(media, async (real, call) => {
      if (call >= 2) await real.beginDeletion({ deletionId: DEL_ID });
      return real.fenceStatus();
    });
    try {
      const res = await SELF.fetch(issued.url, { headers: { "If-None-Match": '"s259-etag"' } });
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
    } finally {
      restoreFacade();
      spy.restore();
    }
  }, 30_000);

  it("cell 7: pre-admit re-read — fence landing after the entry read -> 410, zero reservations, Reader never called", async () => {
    const uuid = "25925925-9259-4259-8259-25925925925a";
    const media = "media-s259-c7";
    const issued = await issueOk(uuid, media);
    const { raw, fingerprint } = await groupFor(issued.url, uuid);

    const spy = installReaderSpy();
    const restoreFacade = wrapFacadeFenceStatus(media, async (real, call) => {
      if (call >= 2) await real.beginDeletion({ deletionId: DEL_ID });
      return real.fenceStatus();
    });
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);
    } finally {
      restoreFacade();
      spy.restore();
    }
  }, 30_000);

  it("cell 8: facade-down fail-closed — GET -> 503 MEDIA_DELETION_CHECK_FAILED, Reader never called, no reservation; Ensure never succeeds (5xx, no claim)", async () => {
    const uuid = "25925925-9259-4259-8259-25925925925b";
    const media = "media-s259-c8";
    const issued = await issueOk(uuid, media);
    const { raw, fingerprint } = await groupFor(issued.url, uuid);

    const spy = installReaderSpy();
    const restoreFacade = wrapFacadeFenceStatus(media, async () => {
      throw new Error("facade down (injected)");
    });
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(503);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_CHECK_FAILED");
      expect(spy.calls()).toBe(0);
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);

      // Ensure path: the fence read throws before any claim; issuance must
      // fail closed (5xx via the outer catch — AllocationResult has no 503
      // channel; recorded concern vs the GET 503 pin above).
      const ensured = await postGrant("25925925-9259-4259-8259-25925925925c", media);
      expect(ensured.status).toBe(500);
      expect(ensured.body.url).toBeUndefined();
      const fp = await grantLookupFingerprint(LOOKUP_SECRET, "25925925-9259-4259-8259-25925925925c");
      const bucket = parseInt(fp.slice(0, 8), 16) % 32;
      const indexRaw = env.IDEMPOTENCY_INDEX.getByName(`idem:${bucket}`);
      const rows = await runInDurableObject(indexRaw as never, (_i, state) =>
        state.storage.sql.exec("SELECT grant_fingerprint FROM idempotency_index WHERE grant_fingerprint = ?", fp).toArray(),
      );
      expect(rows).toHaveLength(0);
    } finally {
      restoreFacade();
      spy.restore();
    }
  }, 30_000);

  it("cell 9: OwnerMedia recovery order — already-active admit ADMITTED before fence check; fence precedes grantStatus", async () => {
    const ownerName = `slice259-w3-owner-${crypto.randomUUID()}`;
    const stub = env.OWNER_MEDIA.getByName(ownerName) as unknown as {
      admit(args: Record<string, unknown>): Promise<{ status: string; reason?: string }>;
    };
    const base = {
      grantId: "grant-s259-c9",
      expectedBytes: 0,
      fileSizeBytes: 0,
      grantStatus: "ACTIVE",
      includeQuotaInTx: true,
      utcDate: "2026-12-09",
      forceRollback: false,
      dailyLimitBytes: null,
      accessType: "PROVIDER_FETCH",
      mediaId: "media-s259-c9",
      maxDashboardStreamsPerUser: 71,
      maxDashboardStreamsPerMedia: 72,
      leaseTtlMs: 900_000,
      maxStreamDurationMs: 600_000,
    };
    const first = await stub.admit({ ...base, streamId: "s259-c9-s1" });
    expect(first.status).toBe("ADMITTED");
    // Same-execution recovery: re-admit of the already-active stream wins
    // over the fence check (W3 recovery survival).
    const recovered = await stub.admit({ ...base, streamId: "s259-c9-s1", deletionFenced: true });
    expect(recovered.status).toBe("ADMITTED");
    // New stream on a fenced media: rejected with the fence reason.
    const fenced = await stub.admit({ ...base, streamId: "s259-c9-s2", deletionFenced: true });
    expect(fenced.status).toBe("REJECTED");
    expect(fenced.reason).toBe("MEDIA_DELETION_FENCED");
    // Fence check precedes the grantStatus check for new streams.
    const fencedRevoked = await stub.admit({ ...base, streamId: "s259-c9-s3", deletionFenced: true, grantStatus: "REVOKED" });
    expect(fencedRevoked.status).toBe("REJECTED");
    expect(fencedRevoked.reason).toBe("MEDIA_DELETION_FENCED");
  }, 30_000);

  it("cell 10: GrantGroup recovery order (Slice 244 semantics re-pinned) — reserve replay EXISTS and already-claimed CLAIMED survive fencing; new reserve DENY_FENCED", async () => {
    const name = `slice259-w3-group-${crypto.randomUUID()}`;
    const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
    const stub = raw as unknown as GroupApi;
    await stub.initGroup(259210, 2, 0, 64);
    const fp = "fp-s259-c10";
    const media = "media-s259-c10";
    const created = await stub.createGrant({
      requestFingerprint: "req-s259-c10",
      grantFingerprint: fp,
      uuid: "550e8400-e29b-41d4-a716-446655440259",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tenantId: "tenant-s259-c10",
      mediaFileId: media,
      r2ObjectKey: ORIGINAL_KEY,
      deliveryFileName: "video.mp4",
      fileSizeBytes: "1000",
      contentType: "video/mp4",
      etag: null,
      accessMode: "BEARER_DIRECT",
      methods: ["GET"],
      deliveryId: "d259-c10",
      generation: 1,
      policySnapshotCanonical: null,
      status: "ACTIVE",
      blockReason: null,
      updatedAt: 1700000000000,
    });
    expect(created.status).toBe("CREATED");

    const reserveInput = { reservationId: "s259-c10-r1", grantFingerprint: fp, expectedBytes: "100", byteLimit: null, accessMode: "PROVIDER_FETCH" };
    expect((await stub.reserveGrantBytes(reserveInput)).decision).toBe("ALLOW");
    expect((await stub.claimFetch({ reservationId: "s259-c10-r1" })).decision).toBe("CLAIMED");

    const installed = await stub.installDeletionFence({ mediaId: media, deletionId: DEL_ID, fenceGeneration: 1 });
    expect(installed.status).toBe("INSTALLED");

    // Already-claimed (stream-started, unsettled): CLAIMED idempotently,
    // never FENCED_ABORT — Begin does not interrupt a claimed fetch.
    expect((await stub.claimFetch({ reservationId: "s259-c10-r1" })).decision).toBe("CLAIMED");
    // Same-reservation replay precedes DENY_FENCED.
    expect((await stub.reserveGrantBytes(reserveInput)).decision).toBe("EXISTS");
    // A genuinely new reservation for the fenced media is denied.
    expect((await stub.reserveGrantBytes({ ...reserveInput, reservationId: "s259-c10-r2" })).decision).toBe("DENY_FENCED");
  }, 30_000);

  it("cell 11: fenceStatus read on the unfenced happy path is invisible — control GET settles exactly once", async () => {
    const uuid = "25925925-9259-4259-8259-25925925925d";
    const media = "media-s259-c11";
    const issued = await issueOk(uuid, media);
    const { stub, fingerprint } = await groupFor(issued.url, uuid);
    const spy = installReaderSpy();
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);
      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));
      expect(spy.calls()).toBe(1);
    } finally {
      spy.restore();
    }
  }, 30_000);

  it("cell 12: both modes post-Begin -> 410 (tombstone precedence over fan-out revocation); pre-admit facade-throw on a cap-1 dashboard GET -> 503 with lease released (control then admits)", async () => {
    const media = "media-s259-c12";
    const providerUuid = "25925925-9259-4259-8259-259259259262";
    const dashUuid = "25925925-9259-4259-8259-259259259263";
    const user = "user-s259-c12";
    const tenant = "tenant-s259-c12";
    const capPolicy = { providerGrantTtlSeconds: 7200, maxConcurrentStreamsPerUser: 1 };
    const provider = await issueOk(providerUuid, media, { tenantId: tenant });
    const dash = await issueOk(dashUuid, media, {
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: user,
      providerId: undefined,
      tenantId: tenant,
      effectivePolicy: capPolicy,
    });
    const pGroup = await groupFor(provider.url, providerUuid);
    const dGroup = await groupFor(dash.url, dashUuid);
    await registerFacade(media, providerUuid, provider, pGroup.fingerprint);
    await registerFacade(media, dashUuid, dash, dGroup.fingerprint);
    expect((await callDeletion("begin", media)).status).toBe(200);

    const spy = installReaderSpy();
    try {
      // Plan cell 1 both-modes pin: Provider and Dashboard URLs on the same
      // fenced media both surface 410 MEDIA_DELETION_FENCED (fan-out revoked
      // both grants group-side; the tombstone code must win over 403).
      const pRes = await SELF.fetch(provider.url);
      expect(pRes.status).toBe(410);
      expect(((await pRes.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      const dRes = await SELF.fetch(dash.url);
      expect(dRes.status).toBe(410);
      expect(((await dRes.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
      expect(await pGroup.stub.grantByteTotals(pGroup.fingerprint)).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));
      expect(await dGroup.stub.grantByteTotals(dGroup.fingerprint)).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));

      // Lease-release pin (same user, cap 1): an unfenced-media dashboard
      // GET whose facade read succeeds at entry but throws at the
      // pre-admit re-read (lease already held) -> 503, Reader uncalled, no
      // reservation; the lease must be released or the cap-1 control GET
      // immediately after would 429 STREAM_CAPACITY_EXCEEDED.
      const mediaB = "media-s259-c12b";
      const dashUuidB = "25925925-9259-4259-8259-259259259264";
      const dashB = await issueOk(dashUuidB, mediaB, {
        accessMode: "DASHBOARD_PREVIEW",
        authenticatedUserId: user,
        providerId: undefined,
        tenantId: tenant,
        effectivePolicy: capPolicy,
      });
      const bGroup = await groupFor(dashB.url, dashUuidB);
      const restoreFacade = wrapFacadeFenceStatus(mediaB, async (real, call) => {
        if (call >= 2) throw new Error("facade down at pre-admit re-read (injected)");
        return real.fenceStatus();
      });
      try {
        const down = await SELF.fetch(dashB.url);
        expect(down.status).toBe(503);
        expect(((await down.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_CHECK_FAILED");
      } finally {
        restoreFacade();
      }
      expect(spy.calls()).toBe(0);
      expect(await reservationRows(bGroup.raw, bGroup.fingerprint)).toHaveLength(0);

      const ok = await SELF.fetch(dashB.url);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe(FULL_BODY);
      const totals = await pollTotals(bGroup.stub, bGroup.fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));
      expect(spy.calls()).toBe(1);
    } finally {
      spy.restore();
    }
  }, 30_000);
});
