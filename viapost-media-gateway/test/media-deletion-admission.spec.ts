// Slice 254 (Slice 234 Task 5) — reservation-at-admission + claimFetch gate
// (public-path reorder) integration pins, plan Step 1 cells 1-6 plus the
// DENY_FENCED reserve-mapping cell.
// Slice 262 (Slice 234 Task 7) — cross-group races, eviction mid-drain and
// the E2E-05 Worker-local mirror appended as the second describe below
// (t7-cells 1, 2, 4); no Slice 254 cell or assertion is altered.
//
// Harness shapes copy-adapted from the sanctioned transports:
//   - Slice 218 pull-gated Reader stub (test/drevoke-baseline.spec.ts):
//     chunk1 on first pull, chunk2 only after the test opens the gate.
//     Enqueue-from-mainline / timer-gate shapes are forbidden here.
//   - GRANT_GROUP namespace wrap (test/media-deletion-http.spec.ts cell 7
//     Proxy shape): delegate every real leg, override one method.
//   - Signed issuance / signed Begin+DrainStatus (Slice 218 sign()).
// Facade registrations are seeded directly (Task 6 registration wiring in
// grant-service is not landed yet — test/media-deletion-http.spec.ts
// seededGroup shape).
//
// Deviation note (cell 6 identity): the plan cited a media.delivery.completed
// log on the GET body path; live code emits that event only on the no-body
// path (HEAD) because the body path returns the wrapped response first.
// Identity is therefore pinned on the HEAD log fields AND, for the real
// reservation, via the Reader-stub-captured X-Request-Id == the durable
// grant_byte_reservations row id (SQL read) with expected == grant size.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const TENANT = "tenant-s254-admission";
const PROVIDER_ID = "provider-slice254";
const DEL_ID = "25425425-4254-4254-8254-254254254254";
const DEL_ID_B = "26226262-6262-4262-8262-262626262626";
const PART1 = "s254-part1"; // 10 bytes
const PART2 = "s254-part2"; // 10 bytes
const FULL_BODY = PART1 + PART2; // 20 bytes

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
afterEach(() => {
  vi.restoreAllMocks();
});
function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitForCondition(cond: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await delay(20);
  }
  return cond();
}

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

interface Issued {
  url: string;
  deliveryVersion: number;
  shardId: number;
  groupId: number;
}

function grantRequestBody(uuid: string, mediaFileId: string, fileSizeBytes: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    uuid,
    idempotencyKey: uuid,
    mediaFileId,
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes,
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    providerId: PROVIDER_ID,
    methods: ["GET", "HEAD"],
    deliveryId: `delivery-${mediaFileId}`,
    generation: 1,
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  });
}

async function issueGrant(uuid: string, mediaFileId: string, fileSizeBytes: string, overrides: Record<string, unknown> = {}): Promise<Issued> {
  const rawBody = grantRequestBody(uuid, mediaFileId, fileSizeBytes, overrides);
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, rawBody));
  expect(res.status).toBe(200);
  const body = (await res.json()) as Issued;
  return body;
}

/** Signed Ensure without the 200 expectation (post-Begin stale-hint pins). */
async function postGrantRaw(uuid: string, mediaFileId: string, fileSizeBytes: string, overrides: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = grantRequestBody(uuid, mediaFileId, fileSizeBytes, overrides);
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

interface GroupApi {
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
  claimFetch(i: { reservationId: string }): Promise<{ decision: string }>;
  installDeletionFence(i: { mediaId: string; deletionId: string; fenceGeneration: number }): Promise<{ status: string; revokedCount: number }>;
  resolveGrant(f: string): Promise<{ status: string } | null>;
  deletionFenceStatus(mediaId: string): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null }>;
  recover(): Promise<void>;
  reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
}

interface FacadeApi {
  registerGrant(i: { grantFingerprint: string; grantUuid: string; deliveryVersion: number; shardId: number; groupId: number }): Promise<{ status: string }>;
  beginDeletion(i: { deletionId: string }): Promise<{ status: string; fenceGeneration?: number }>;
  markFanoutComplete(i: { deletionId: string }): Promise<{ status: string }>;
  fenceStatus(): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null; fanoutComplete: boolean }>;
}

function facadeStub(mediaId: string): FacadeApi {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeApi;
}

async function groupFor(url: string, uuid: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi; fingerprint: string; name: string }> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const name = `v2:s${shardId}:g${groupId}`;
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

interface ReservationSqlRow {
  reservation_id: string;
  expected_bytes: string;
  settled_bytes: string | null;
  completion: string | null;
  released: number;
}

async function reservationRows(raw: DurableObjectStub<GrantGroupDO>, fingerprint: string): Promise<ReservationSqlRow[]> {
  return runInDurableObject(raw, (_instance, state) =>
    state.storage.sql
      .exec(
        "SELECT reservation_id, expected_bytes, settled_bytes, completion, released FROM grant_byte_reservations WHERE grant_fingerprint = ? ORDER BY reservation_id",
        fingerprint,
      )
      .toArray() as unknown as ReservationSqlRow[],
  );
}

async function pollTotals(stub: GroupApi, fingerprint: string, pred: (t: { usedBytes: string; reservedBytes: string }) => boolean, timeoutMs = 5_000): Promise<{ usedBytes: string; reservedBytes: string }> {
  let totals = await stub.grantByteTotals(fingerprint);
  const deadline = Date.now() + timeoutMs;
  while (!pred(totals) && Date.now() < deadline) {
    await delay(25);
    totals = await stub.grantByteTotals(fingerprint);
  }
  return totals;
}

function installReaderFetch(fn: (req: Request) => Promise<Response>): () => void {
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const original = reader.fetch;
  (reader as Record<string, unknown>).fetch = fn;
  return () => {
    (reader as Record<string, unknown>).fetch = original;
  };
}

/** Slice 218 pull-gated body: part1 on first pull, part2 after gate opens. */
function pullGatedBody(part1: string, part2: string): { stream: ReadableStream<Uint8Array>; openGate: () => void } {
  let phase = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) {
        phase = 1;
        c.enqueue(new TextEncoder().encode(part1));
        return;
      }
      if (phase === 1) {
        phase = 2;
        return gate.then(() => {
          try {
            c.enqueue(new TextEncoder().encode(part2));
            c.close();
          } catch { /* reader cancelled — stop */ }
        });
      }
    },
    cancel() {
      phase = 99;
    },
  });
  return { stream, openGate };
}

/** Namespace wrap (media-deletion-http cell 7 Proxy shape) overriding one method for one group. */
function wrapGrantGroup(groupName: string, method: string, impl: (real: Record<string, (...a: unknown[]) => unknown>, args: unknown[]) => Promise<unknown>): () => void {
  const ns = env.GRANT_GROUP as unknown as { getByName(name: string): unknown };
  const original = ns.getByName;
  const bound = original.bind(ns);
  ns.getByName = (name: string) => {
    const real = bound(name) as object;
    if (name !== groupName) return real;
    return new Proxy(real, {
      get(target, prop) {
        if (prop === method) {
          return (...args: unknown[]) => impl(target as Record<string, (...a: unknown[]) => unknown>, args);
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        // drevoke-243 trampoline shape: invoke as a target method call —
        // `.apply(target, args)` on the RPC receiver tries an RPC method
        // literally named "apply" and fails the whole request.
        return (...args: unknown[]) => (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop as string](...args);
      },
    });
  };
  return () => {
    ns.getByName = original;
  };
}

async function callDeletion(
  op: "begin" | "drain" | "finalize",
  mediaId: string,
  deletionId: string = DEL_ID,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  // T8: finalize ids ride signed URL segments; body carries only `extra`
  // (the deleteAttestation at the finalize call site).
  const path =
    op === "begin"
      ? "/_internal/v1/deletions/begin"
      : op === "drain"
        ? `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/drain-status`
        : `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/finalize`;
  // U-03 T9: drain is an empty-body GET; other ops keep their POST body.
  const rawBody = op === "drain" ? "" : JSON.stringify(op === "finalize" ? { ...extra } : { mediaId, deletionId, ...extra });
  const res = await SELF.fetch(await sign(path, op === "drain" ? "GET" : "POST", `${mediaId}:${deletionId}:${op}`, rawBody));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("Slice 254 reservation-at-admission + claimFetch gate (Task 5)", () => {
  it("cell 1: reservation exists BEFORE Reader headers with expectedBytes == grant.fileSizeBytes; settles to delivered bytes", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440254";
    const media = "media-s254-c1";
    const issued = await issueGrant(uuid, media, "100"); // grant size 100 != served 20
    const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    let openHeaders!: () => void;
    const headersGate = new Promise<void>((r) => {
      openHeaders = r;
    });
    const body = pullGatedBody(PART1, PART2);
    let readerCalls = 0;
    const restoreReader = installReaderFetch(async () => {
      readerCalls += 1;
      await headersGate;
      return new Response(body.stream, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
    });
    let fetchPromise: Promise<Response> | null = null;
    try {
      fetchPromise = SELF.fetch(issued.url);
      fetchPromise.catch(() => undefined);
      const seen = await waitForCondition(async () => (await stub.grantByteTotals(fingerprint)).reservedBytes === "100", 5_000);
      openHeaders();
      body.openGate();
      const res = await fetchPromise;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);
      // Discriminating assertion (today: reserved stays "0" during the hold).
      expect(seen).toBe(true);
      expect(readerCalls).toBe(1);
      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));
      expect(raw).toBeTruthy();
    } finally {
      openHeaders();
      body.openGate();
      restoreReader();
      if (fetchPromise) await fetchPromise.catch(() => undefined);
    }
  }, 30_000);

  it("cell 2: Begin during deferred headers does NOT interrupt a claimed stream; drain PENDING before settle, COMPLETED after", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440255";
    const media = "media-s254-c2";
    const issued = await issueGrant(uuid, media, "20");
    const { stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    let openHeaders!: () => void;
    const headersGate = new Promise<void>((r) => {
      openHeaders = r;
    });
    const body = pullGatedBody(PART1, PART2);
    const restoreReader = installReaderFetch(async () => {
      await headersGate;
      return new Response(body.stream, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
    });
    let fetchPromise: Promise<Response> | null = null;
    try {
      fetchPromise = SELF.fetch(issued.url);
      fetchPromise.catch(() => undefined);
      // Reservation+claim must exist before headers (new order); proceed to
      // Begin either way so RED today lands on the drain assertion below.
      await waitForCondition(async () => (await stub.grantByteTotals(fingerprint)).reservedBytes === "20", 5_000);

      const begun = await callDeletion("begin", media);
      expect(begun.status).toBe(200);
      expect(begun.body.fenceGeneration).toBe(1);

      const pending = await callDeletion("drain", media);
      expect(pending.status).toBe(200);
      expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });

      openHeaders();
      body.openGate();
      const res = await fetchPromise;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);

      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));

      const completed = await callDeletion("drain", media);
      expect(completed.status).toBe(200);
      expect(completed.body.state).toBe("COMPLETED");
      expect(completed.body.deletionId).toBe(DEL_ID);
      const evidence = completed.body.evidence as Record<string, unknown>;
      expect(evidence).toEqual(expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }));
    } finally {
      openHeaders();
      body.openGate();
      restoreReader();
      if (fetchPromise) await fetchPromise.catch(() => undefined);
    }
  }, 30_000);

  it("cell 3: claim-abort independence — fence lands between reserve and claim => 410, ZERO Reader calls, grant refunded in-tx (released=1), drain COMPLETED", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440256";
    const media = "media-s254-c3";
    const issued = await issueGrant(uuid, media, "20");
    const { raw, stub, fingerprint, name } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);
    // Slice 259 (Task 6 / W3) setup adaptation — assertions below are
    // byte-identical to the Slice 254 adjudicated cell. Pre-W3 the facade
    // fence was pre-seeded here and fan-out completed inside the claim
    // wrap; under W3 the entry facade read would (correctly, per Task 6
    // cell 1) 410 before any reservation exists, making this cell's
    // reserve→claim scenario unreachable. The fence therefore lands
    // inside the claim wrap instead (facade Begin -> group fence ->
    // fanout-complete), which is exactly the cell's stated scenario:
    // "fence lands between reserve and claim".

    let readerCalls = 0;
    const restoreReader = installReaderFetch(async () => {
      readerCalls += 1;
      return new Response("must-not-be-served--", { status: 200, headers: { "Content-Length": "20" } });
    });
    const restoreGroup = wrapGrantGroup(name, "claimFetch", async (real, args) => {
      const begun = await facadeStub(media).beginDeletion({ deletionId: DEL_ID });
      expect(begun.status).toBe("FENCED");
      await real.installDeletionFence({ mediaId: media, deletionId: DEL_ID, fenceGeneration: 1 });
      await facadeStub(media).markFanoutComplete({ deletionId: DEL_ID });
      return real.claimFetch(args[0]);
    });
    try {
      const res = await SELF.fetch(issued.url);
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(410);
      expect(body.error).toBe("MEDIA_DELETION_FENCED");
      expect(readerCalls).toBe(0);

      const totals = await stub.grantByteTotals(fingerprint);
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));
      const rows = await reservationRows(raw, fingerprint);
      expect(rows).toHaveLength(1);
      expect(rows[0].expected_bytes).toBe("20");
      expect(rows[0].released).toBe(1);
      expect(rows[0].settled_bytes).toBeNull();

      expect((await stub.claimFetch({ reservationId: rows[0].reservation_id })).decision).toBe("ALREADY_TERMINAL");

      const drained = await callDeletion("drain", media);
      expect(drained.status).toBe(200);
      expect(drained.body.state).toBe("COMPLETED");
      expect((drained.body.evidence as Record<string, unknown>).kind).toBe("independence");
    } finally {
      restoreGroup();
      restoreReader();
    }
  }, 30_000);

  it("cell 4: DENY_FENCED at reserve => 410 MEDIA_DELETION_FENCED passthrough, ZERO Reader calls, no reservation row, totals unchanged", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440257";
    const media = "media-s254-c4";
    const issued = await issueGrant(uuid, media, "20");
    const { raw, stub, fingerprint, name } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    let readerCalls = 0;
    const restoreReader = installReaderFetch(async () => {
      readerCalls += 1;
      return new Response(FULL_BODY, { status: 200, headers: { "Content-Length": "20" } });
    });
    const restoreGroup = wrapGrantGroup(name, "reserveGrantBytes", async (real, args) => {
      await real.installDeletionFence({ mediaId: media, deletionId: DEL_ID, fenceGeneration: 1 });
      return real.reserveGrantBytes(args[0]);
    });
    try {
      const res = await SELF.fetch(issued.url);
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(410);
      expect(body.error).toBe("MEDIA_DELETION_FENCED");
      expect(readerCalls).toBe(0);
      const totals = await stub.grantByteTotals(fingerprint);
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);
    } finally {
      restoreGroup();
      restoreReader();
    }
  }, 30_000);

  it("cell 5: Reader 5xx after reservation => 503 READER_UNAVAILABLE, reservation released (both legs), second GET admits and settles", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440258";
    const media = "media-s254-c5";
    const issued = await issueGrant(uuid, media, "20");
    const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    let mode: "fail" | "ok" = "fail";
    const restoreReader = installReaderFetch(async () =>
      mode === "fail"
        ? new Response("boom", { status: 500 })
        : new Response(FULL_BODY, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } }),
    );
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(503);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("READER_UNAVAILABLE");
      const totals = await stub.grantByteTotals(fingerprint);
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "0", reservedBytes: "0" }));
      const rows = await reservationRows(raw, fingerprint);
      expect(rows).toHaveLength(1);
      expect(rows[0].released).toBe(1);

      mode = "ok";
      const second = await SELF.fetch(issued.url);
      expect(second.status).toBe(200);
      expect(await second.text()).toBe(FULL_BODY);
      const settled = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(settled).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));
    } finally {
      restoreReader();
    }
  }, 30_000);

  it("cell 6: identity unification — reservationId == requestId (Reader X-Request-Id == SQL row id), expected == grant.fileSizeBytes; HEAD log fields agree and HEAD reserves nothing", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440259";
    const media = "media-s254-c6";
    const issued = await issueGrant(uuid, media, "100");
    const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    let capturedRequestId: string | null = null;
    const restoreReader = installReaderFetch(async (req) => {
      capturedRequestId = req.headers.get("X-Request-Id");
      return new Response(FULL_BODY, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
    });
    try {
      // HEAD identity (log fields) + no reservation.
      const cap = captureAll();
      const head = await SELF.fetch(issued.url, { method: "HEAD" });
      expect(head.status).toBe(200);
      const headEvents = byEvent(cap.payloads, "media.delivery.completed");
      cap.stop();
      expect(headEvents).toHaveLength(1);
      expect(headEvents[0].reservationId).toBe(headEvents[0].requestId);
      expect((await stub.grantByteTotals(fingerprint)).reservedBytes).toBe("0");
      expect(await reservationRows(raw, fingerprint)).toHaveLength(0);

      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);
      expect(typeof capturedRequestId).toBe("string");
      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(totals.usedBytes).toBe("20");
      const rows = await reservationRows(raw, fingerprint);
      expect(rows).toHaveLength(1);
      expect(rows[0].reservation_id).toBe(capturedRequestId);
      expect(rows[0].expected_bytes).toBe("100"); // grant.fileSizeBytes, not Reader CL 20
      expect(rows[0].settled_bytes).toBe("20");
      expect(rows[0].completion).toBe("COMPLETED");
      expect(rows[0].released).toBe(0);
    } finally {
      restoreReader();
    }
  }, 30_000);

  it("cell 7: ranged GET 206 settles served bytes only (reserved full grant size returns cleanly for the next GET)", async () => {
    const uuid = "e2548400-e29b-41d4-a716-446655440260";
    const media = "media-s254-c7";
    const issued = await issueGrant(uuid, media, "32");
    const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    const FULL32 = "0123456789abcdef0123456789abcdef";
    const restoreReader = installReaderFetch(async (req) => {
      const range = req.headers.get("Range");
      if (range === "bytes=0-9") {
        return new Response(FULL32.slice(0, 10), {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Length": "10", "Content-Range": "bytes 0-9/32" },
        });
      }
      return new Response(FULL32, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "32" } });
    });
    try {
      const res = await SELF.fetch(issued.url, { headers: { Range: "bytes=0-9" } });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 0-9/32");
      expect(await res.text()).toBe(FULL32.slice(0, 10));
      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "10");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "10", reservedBytes: "0" }));
      const rows = await reservationRows(raw, fingerprint);
      expect(rows).toHaveLength(1);
      expect(rows[0].expected_bytes).toBe("32"); // full grant size reserved pre-Reader
      expect(rows[0].settled_bytes).toBe("10"); // served range only billed

      const again = await SELF.fetch(issued.url, { headers: { Range: "bytes=0-9" } });
      expect(again.status).toBe(206);
      expect(await again.text()).toBe(FULL32.slice(0, 10));
      const totals2 = await pollTotals(stub, fingerprint, (t) => t.usedBytes === "20" && t.reservedBytes === "0");
      expect(totals2.usedBytes).toBe("20");
    } finally {
      restoreReader();
    }
  }, 30_000);
});

describe("Slice 262 cross-group races + eviction + E2E mirror (Slice 234 Task 7)", () => {
  it("t7-cell 1: concurrent double-Begin different ids — exactly one 200, loser 409 DELETION_FENCE_MISMATCH; fenceStatus shows winner; winner drain progresses to COMPLETED, loser drain 409", async () => {
    const uuid = "e2620400-e29b-41d4-a716-446655440261";
    const media = "media-s262-c1";
    const issued = await issueGrant(uuid, media, "20");
    const { stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);
    // A live pending reservation makes the winner's drain a real progression
    // (PENDING before settle, COMPLETED after), not a trivial latch.
    expect(
      (
        await stub.reserveGrantBytes({
          reservationId: "s262-c1-res",
          grantFingerprint: fingerprint,
          expectedBytes: "20",
          byteLimit: null,
          accessMode: "PROVIDER_FETCH",
        })
      ).decision,
    ).toBe("ALLOW");

    const [resA, resB] = await Promise.all([callDeletion("begin", media, DEL_ID), callDeletion("begin", media, DEL_ID_B)]);
    expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const winnerIsA = resA.status === 200;
    const winner = winnerIsA ? resA : resB;
    const loser = winnerIsA ? resB : resA;
    const winnerId = winnerIsA ? DEL_ID : DEL_ID_B;
    const loserId = winnerIsA ? DEL_ID_B : DEL_ID;
    expect(winner.body.success).toBe(true);
    expect(winner.body.fenceGeneration).toBe(1);
    expect(typeof winner.body.tombstoneInstalledAt).toBe("string");
    expect(Number.isFinite(Date.parse(winner.body.tombstoneInstalledAt as string))).toBe(true);
    expectInternalEnvelope(loser.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);

    expect(await facadeStub(media).fenceStatus()).toEqual({
      fenced: true,
      deletionId: winnerId,
      fenceGeneration: 1,
      state: "FENCED",
      fanoutComplete: true,
    });

    const pending = await callDeletion("drain", media, winnerId);
    expect(pending.status).toBe(200);
    expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });

    const loserDrain = await callDeletion("drain", media, loserId);
    expect(loserDrain.status).toBe(409);
    expectInternalEnvelope(loserDrain.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);

    expect(
      (await stub.settleGrantBytes({ reservationId: "s262-c1-res", bytesForwarded: "20", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");

    const completed = await callDeletion("drain", media, winnerId);
    expect(completed.status).toBe(200);
    expect(completed.body.state).toBe("COMPLETED");
    expect(completed.body.deletionId).toBe(winnerId);
    expect(completed.body.evidence as Record<string, unknown>).toEqual(
      expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }),
    );

    const loserDrainAfter = await callDeletion("drain", media, loserId);
    expect(loserDrainAfter.status).toBe(409);
    expectInternalEnvelope(loserDrainAfter.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);
  }, 30_000);

  it("t7-cell 2: eviction mid-drain — held stream + Begin, GrantGroup recover() + fresh facade read keep fence/revocation and PENDING; settle COMPLETED; second recover() re-poll returns identical latched evidence", async () => {
    const uuid = "e2620400-e29b-41d4-a716-446655440262";
    const media = "media-s262-c2";
    const issued = await issueGrant(uuid, media, "20");
    const { stub, fingerprint } = await groupFor(issued.url, uuid);
    await registerFacade(media, uuid, issued, fingerprint);

    const body = pullGatedBody(PART1, PART2);
    let readerCalls = 0;
    const restoreReader = installReaderFetch(async () => {
      readerCalls += 1;
      return new Response(body.stream, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
    });
    let fetchPromise: Promise<Response> | null = null;
    try {
      fetchPromise = SELF.fetch(issued.url);
      fetchPromise.catch(() => undefined);
      // Reader invoked => reserve+claimFetch already happened (new order);
      // the pull-gate now holds the body mid-stream.
      const seen = await waitForCondition(async () => readerCalls === 1, 5_000);
      expect(seen).toBe(true);
      expect((await stub.grantByteTotals(fingerprint)).reservedBytes).toBe("20");

      const begun = await callDeletion("begin", media);
      expect(begun.status).toBe(200);
      expect(begun.body.fenceGeneration).toBe(1);

      // Eviction simulation #1 (mid-drain): journal replay must keep the
      // revocation; the SQL fence row is grants-independent; a fresh facade
      // stub (facade keeps no heap state) still shows the intact fence.
      await stub.recover();
      expect(await stub.deletionFenceStatus(media)).toEqual({
        fenced: true,
        deletionId: DEL_ID,
        fenceGeneration: 1,
        state: "FENCED",
      });
      expect((await stub.resolveGrant(fingerprint))?.status).toBe("REVOKED");
      expect(await facadeStub(media).fenceStatus()).toEqual({
        fenced: true,
        deletionId: DEL_ID,
        fenceGeneration: 1,
        state: "FENCED",
        fanoutComplete: true,
      });

      const pending = await callDeletion("drain", media);
      expect(pending.status).toBe(200);
      expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });

      body.openGate();
      const res = await fetchPromise;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);
      const totals = await pollTotals(stub, fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));

      const completed = await callDeletion("drain", media);
      expect(completed.status).toBe(200);
      expect(completed.body.state).toBe("COMPLETED");
      expect(completed.body.deletionId).toBe(DEL_ID);
      const evidence = completed.body.evidence as Record<string, unknown>;
      expect(evidence).toEqual(expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }));

      // Eviction simulation #2 (after latch): re-poll must return the stored
      // (seq, drainedAt) byte-identical — the latch is SQLite, not heap.
      await stub.recover();
      expect((await stub.resolveGrant(fingerprint))?.status).toBe("REVOKED");
      expect((await stub.deletionFenceStatus(media)).fenced).toBe(true);
      expect(await facadeStub(media).fenceStatus()).toEqual({
        fenced: true,
        deletionId: DEL_ID,
        fenceGeneration: 1,
        state: "DRAINED",
        fanoutComplete: true,
      });

      const repoll = await callDeletion("drain", media);
      expect(repoll.status).toBe(200);
      expect(repoll.body.state).toBe("COMPLETED");
      expect(repoll.body.deletionId).toBe(DEL_ID);
      expect(repoll.body.evidence).toEqual(evidence);
    } finally {
      body.openGate();
      restoreReader();
      if (fetchPromise) await fetchPromise.catch(() => undefined);
    }
  }, 30_000);

  it("t7-cell 4: E2E-05 Worker-local mirror (no staging claim) — Dashboard+Provider two groups, held Provider stream, Begin fences+revokes both, new GETs 410 x2, full body settles once, drain COMPLETED, R2 object untouched, Finalize 200, stale Ensure 409, GET 410", async () => {
    const providerUuid = "e2620400-e29b-41d4-a716-446655440263"; // shard 15 of 32
    const dashUuid = "e2620400-e29b-41d4-a716-446655440264"; // shard 8 of 32
    const media = "media-s262-c4";
    const e2eKey = "user/t/s262-c4.mp4";
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(e2eKey, FULL_BODY, { httpMetadata: { contentType: "video/mp4" } });
    expect(await bucket.get(e2eKey)).not.toBeNull();

    const provider = await issueGrant(providerUuid, media, "20", { r2ObjectKey: e2eKey });
    const dash = await issueGrant(dashUuid, media, "20", {
      r2ObjectKey: e2eKey,
      accessMode: "DASHBOARD_PREVIEW",
      authenticatedUserId: "user-s262-c4",
      providerId: undefined,
    });
    const pGroup = await groupFor(provider.url, providerUuid);
    const dGroup = await groupFor(dash.url, dashUuid);
    expect(dGroup.name).not.toBe(pGroup.name); // two distinct groups (different shards)
    await registerFacade(media, providerUuid, provider, pGroup.fingerprint);
    await registerFacade(media, dashUuid, dash, dGroup.fingerprint);

    const body = pullGatedBody(PART1, PART2);
    let readerCalls = 0;
    const restoreReader = installReaderFetch(async () => {
      readerCalls += 1;
      if (readerCalls === 1) {
        return new Response(body.stream, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
      }
      return new Response(FULL_BODY, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "20" } });
    });
    let fetchPromise: Promise<Response> | null = null;
    try {
      fetchPromise = SELF.fetch(provider.url);
      fetchPromise.catch(() => undefined);
      const seen = await waitForCondition(async () => readerCalls === 1, 5_000);
      expect(seen).toBe(true);

      const begun = await callDeletion("begin", media);
      expect(begun.status).toBe(200);
      expect(begun.body.success).toBe(true);
      expect(begun.body.fenceGeneration).toBe(1);

      // Both groups fenced + revoked (fan-out over both registrations).
      for (const g of [pGroup, dGroup]) {
        expect(await g.stub.deletionFenceStatus(media)).toEqual({
          fenced: true,
          deletionId: DEL_ID,
          fenceGeneration: 1,
          state: "FENCED",
        });
        expect((await g.stub.resolveGrant(g.fingerprint))?.status).toBe("REVOKED");
      }

      // New admissions in both modes are tombstoned before Reader/reserve.
      const pGet = await SELF.fetch(provider.url);
      expect(pGet.status).toBe(410);
      expect(((await pGet.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      const dGet = await SELF.fetch(dash.url);
      expect(dGet.status).toBe(410);
      expect(((await dGet.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(readerCalls).toBe(1);
      expect(await reservationRows(dGroup.raw, dGroup.fingerprint)).toHaveLength(0);

      // Begin does not interrupt: the held stream delivers its full body and
      // settles exactly once (provider group).
      body.openGate();
      const res = await fetchPromise;
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(FULL_BODY);
      const totals = await pollTotals(pGroup.stub, pGroup.fingerprint, (t) => t.reservedBytes === "0" && t.usedBytes === "20");
      expect(totals).toEqual(expect.objectContaining({ usedBytes: "20", reservedBytes: "0" }));
      const rows = await reservationRows(pGroup.raw, pGroup.fingerprint);
      expect(rows).toHaveLength(1);
      expect(rows[0].settled_bytes).toBe("20");
      expect(rows[0].completion).toBe("COMPLETED");
      expect(rows[0].released).toBe(0);

      const completed = await callDeletion("drain", media);
      expect(completed.status).toBe(200);
      expect(completed.body.state).toBe("COMPLETED");
      expect(completed.body.deletionId).toBe(DEL_ID);
      expect(completed.body.evidence as Record<string, unknown>).toEqual(
        expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }),
      );

      // The Worker never deletes R2: the seeded object is still present.
      const obj = await bucket.get(e2eKey);
      expect(obj).not.toBeNull();
      expect(await obj!.text()).toBe(FULL_BODY);

      const finalized = await callDeletion("finalize", media, DEL_ID, {
        deleteAttestation: { deletedAt: new Date(Date.now()).toISOString() },
      });
      expect(finalized.status).toBe(200);
      expect(finalized.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_ID });
      expect(await bucket.get(e2eKey)).not.toBeNull();

      // Post-finalize: stale-hint Ensure 409, GET 410 (terminal retention).
      const stale = await postGrantRaw("e2620400-e29b-41d4-a716-446655440265", media, "20", { r2ObjectKey: e2eKey });
      expect(stale.status).toBe(409);
      expectInternalEnvelope(stale.body, "MEDIA_DELETION_FENCED", "The media resource has been deleted.", false);
      expect(stale.body.url).toBeUndefined();

      const afterGet = await SELF.fetch(provider.url);
      expect(afterGet.status).toBe(410);
      expect(((await afterGet.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(readerCalls).toBe(1);
    } finally {
      body.openGate();
      restoreReader();
      if (fetchPromise) await fetchPromise.catch(() => undefined);
    }
  }, 30_000);
});
