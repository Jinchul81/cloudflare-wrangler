// Slice 274 — TEST-ONLY pin: does a media-deletion Begin interrupt an
// in-flight LARGE stream via the D-REVOKE pump predicate?
//
// Code-derived hypothesis (Slice 273 gateway-drain audit §2.2/§4 pin 1,
// re-derived live at slice-274 writing; index.ts sha256
// 9ea85d4d8a153515f07c40cad9b7739903f2c8a7890a6e531adc362d247d08d9):
//   - installDeletionFence sets the media's grants to REVOKED
//     (src/durable-objects/grant-group.ts:933, inside the revokeMatching
//     scan at :929-938; doc :908-918 claims "Begin != interrupt").
//   - The mid-stream predicate reads exactly that status:
//     getGrantStatus(fingerprint) === "REVOKED" -> "GRANT_REVOKED"
//     (src/index.ts:1200-1206, the REVOKED read at :1205; semantics
//     doc :1171-1188). It has no deletion-fence exemption.
//   - The pump evaluates the predicate at a chunk boundary only when
//     due: bytesSinceLastCheck >= pollBytes OR elapsed >= pollMs
//     (src/services/stream-wrap.ts:183-184; defaults 1024*1024 / 1000
//     at :119-120, wired from config helpers at index.ts:1225-1226 ->
//     src/config.ts:158-166, pollBytes default at :159). A non-null
//     reason drops the crossing chunk whole, settles "REVOKED", and
//     emits one media.delivery.revoked_interrupted
//     (stream-wrap.ts:192-211).
//
// Existing "Begin does not interrupt" HTTP pins do not discriminate
// this: they use 20-byte part1+part2 bodies released immediately after
// Begin (test/media-deletion-admission.spec.ts cell 2,
 // PART1+PART2 at :39-41 served at :338-363; t7-cell 4 at :763-817),
// so EOF arrives before either poll trigger can fire and the predicate
// is never evaluated. Entry-read context (Slice 259 W3): the public-GET
// tombstone read sits after grant resolve/expiry and BEFORE the
// revoked gate at live index.ts:528-535 (Slice 259 cited :517-524).
//
// Pins here (honest expected verdicts — do NOT weaken):
//   1. PRIMARY (Begin-does-not-abort at scale, byte trigger): 1 MiB
//      chunk1 + Begin via the REAL signed HTTP Begin/facade path
//      mid-stream + 1100 ms hold, then chunk2. Asserts full delivery +
//      COMPLETED settlement + zero revoked_interrupted. Hypothesis:
//      FAILS today (completion REVOKED at the due poll). The failure
//      diff carries the summary object (received length, terminal,
//      revoked_interrupted fields, totals, reservation row), which
//      IS the finding.
//   2. CONTROL (revoke-does-abort at the same scale): identical shape,
//      mid-stream action is the real GrantGroupDO.revokeGrant revoke
//      path instead of Begin. Asserts REVOKED interrupt. Proves the
//      harness discriminates.
//   3. TIME variant (small body): 16-byte chunk1 + Begin + 1100 ms
//      hold (> the 1000 ms pollMs), then chunk2. Same assertion as
//      pin 1; isolates the elapsed-time trigger from the byte one.
//
// Harness: drevoke-interrupt.spec.ts pull-gated shape (chunk1 on first
// pull, chunk2 only after the gate opens; downstream accumulates
// chunk1 before the mid-stream action) combined with the
// media-deletion-admission.spec.ts signed-issuance / facade
// registration / signed deletion-Begin shapes. K8-admission idiom from
// drevoke-interrupt Slice 243 (issue under a key-8-only ring, present
// under the retained {7,8} ring) so a key-7 revocation in the shared
// RevocationStoreDO can never abort these streams for an unrelated
// reason.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const ROTATED_SIGNING_SECRET = "test-signing-secret-rotated-at-least-32-bytes-02";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const TENANT = "tenant-s274-begin-pump";
const PROVIDER_ID = "provider-slice274";
const REVOKED_EVENT = "media.delivery.revoked_interrupted";

const CHUNK1_LENGTH = 1024 * 1024; // exactly the pollBytes default
const CHUNK2_LENGTH = 16;
const GATE_HOLD_MS = 1100; // strictly past the 1000 ms pollMs default
const SMALL_CHUNK_LENGTH = 16;

const SIGNING_KEYRING_K8_ONLY = JSON.stringify({ 8: ROTATED_SIGNING_SECRET });
const SIGNING_KEYRING_K7_K8 = JSON.stringify({ 7: SIGNING_SECRET, 8: ROTATED_SIGNING_SECRET });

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

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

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
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
    body: rawBody,
  });
}

interface Issued {
  url: string;
  deliveryVersion: number;
  shardId: number;
  groupId: number;
}

async function issueGrant(uuid: string, mediaFileId: string, fileSizeBytes: string): Promise<Issued> {
  const rawBody = JSON.stringify({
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
  });
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, rawBody));
  expect(res.status).toBe(200);
  return (await res.json()) as Issued;
}

interface GroupApi {
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
  resolveGrant(f: string): Promise<{ status: string } | null>;
  revokeGrant(f: string): Promise<boolean>;
  deletionFenceStatus(mediaId: string): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null }>;
}

interface FacadeApi {
  registerGrant(i: { grantFingerprint: string; grantUuid: string; deliveryVersion: number; shardId: number; groupId: number }): Promise<{ status: string }>;
}

function facadeStub(mediaId: string): FacadeApi {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeApi;
}

async function groupFor(url: string, uuid: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi; fingerprint: string }> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const raw = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as DurableObjectStub<GrantGroupDO>;
  return { raw, stub: raw as unknown as GroupApi, fingerprint };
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

/** Signed Begin via the real HTTP deletion route (facade + fan-out). */
async function callBegin(mediaId: string, deletionId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = JSON.stringify({ mediaId, deletionId });
  const res = await SELF.fetch(
    await sign("/_internal/v1/deletions/begin", "POST", `${mediaId}:${deletionId}:begin`, rawBody),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

interface ReservationSqlRow {
  reservation_id: string;
  settled_bytes: string | null;
  completion: string | null;
  released: number;
}

async function reservationRows(raw: DurableObjectStub<GrantGroupDO>, fingerprint: string): Promise<ReservationSqlRow[]> {
  return runInDurableObject(raw, (_instance, state) =>
    state.storage.sql
      .exec(
        "SELECT reservation_id, settled_bytes, completion, released FROM grant_byte_reservations WHERE grant_fingerprint = ? ORDER BY reservation_id",
        fingerprint,
      )
      .toArray() as unknown as ReservationSqlRow[],
  );
}

async function pollTotals(stub: GroupApi, fingerprint: string, timeoutMs = 5_000): Promise<{ usedBytes: string; reservedBytes: string }> {
  let totals = await stub.grantByteTotals(fingerprint);
  const deadline = Date.now() + timeoutMs;
  while (totals.reservedBytes !== "0" && Date.now() < deadline) {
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

interface StreamCtx {
  url: string;
  stub: GroupApi;
  fingerprint: string;
  raw: DurableObjectStub<GrantGroupDO>;
}

interface HeldResult {
  status: number;
  receivedBody: Uint8Array;
  terminal: "completed" | "error" | "done";
  payloads: Payload[];
  ctx: StreamCtx;
}

/**
 * Held-stream driver: issue (key 8) -> register facade -> Reader stub
 * (chunk1 on first pull, chunk2 only after the gate) -> accumulate
 * chunk1 downstream -> run the mid-stream action -> hold GATE_HOLD_MS
 * -> open the gate -> drain capturing any downstream read error as
 * terminal "error" (never thrown past the assertions).
 */
async function runHeldStream(
  uuid: string,
  mediaFileId: string,
  chunk1: Uint8Array,
  chunk2: Uint8Array,
  midStreamAction: (ctx: StreamCtx) => Promise<void>,
): Promise<HeldResult> {
  const totalLength = chunk1.length + chunk2.length;
  const envRecord = env as unknown as Record<string, unknown>;
  const originalSigningKeyring = envRecord.GRANT_URL_SIGNING_KEYRING;
  const restoreSigningKeyring = (): void => {
    if (originalSigningKeyring === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
    else envRecord.GRANT_URL_SIGNING_KEYRING = originalSigningKeyring;
  };
  envRecord.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K8_ONLY;
  let issued: Issued;
  try {
    issued = await issueGrant(uuid, mediaFileId, String(totalLength));
  } catch (error) {
    restoreSigningKeyring();
    throw error;
  }
  envRecord.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K7_K8;

  const { raw, stub, fingerprint } = await groupFor(issued.url, uuid);
  await registerFacade(mediaFileId, uuid, issued, fingerprint);
  const ctx: StreamCtx = { url: issued.url, stub, fingerprint, raw };

  let phase = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) {
        phase = 1;
        c.enqueue(chunk1);
        return;
      }
      if (phase === 1) {
        phase = 2;
        return gate.then(() => {
          try {
            c.enqueue(chunk2);
            c.close();
          } catch { /* reader cancelled — stop */ }
        });
      }
    },
    cancel() {
      phase = 99;
    },
  });
  const restoreReader = installReaderFetch(async () =>
    new Response(source, {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": String(totalLength) },
    }),
  );
  const cap = captureAll();
  const receivedChunks: Uint8Array[] = [];
  let receivedLength = 0;
  let ended: "done" | "error" | null = null;
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let status = 0;
  try {
    const res = await SELF.fetch(issued.url);
    status = res.status;
    expect(res.status).toBe(200);
    streamReader = res.body!.getReader();
    while (receivedLength < chunk1.length && ended === null) {
      try {
        const next = await streamReader.read();
        if (next.done) {
          ended = "done";
          break;
        }
        receivedChunks.push(next.value);
        receivedLength += next.value.length;
      } catch {
        ended = "error";
        break;
      }
    }
    if (ended === null) {
      await midStreamAction(ctx);
      await delay(GATE_HOLD_MS);
      openGate();
      for (;;) {
        try {
          const next = await streamReader.read();
          if (next.done) {
            ended = "done";
            break;
          }
          receivedChunks.push(next.value);
          receivedLength += next.value.length;
        } catch {
          ended = "error";
          break;
        }
      }
    }
    await delay(100);
  } finally {
    cap.stop();
    restoreReader();
    restoreSigningKeyring();
    openGate();
    if (streamReader) {
      try { await streamReader.cancel().catch(() => undefined); } catch { /* already settled */ }
    }
  }
  const receivedBody = new Uint8Array(receivedLength);
  let offset = 0;
  for (const part of receivedChunks) {
    receivedBody.set(part, offset);
    offset += part.length;
  }
  const terminal: HeldResult["terminal"] =
    ended === "error" ? "error" : ended === "done" && receivedLength === totalLength ? "completed" : "done";
  return { status, receivedBody, terminal, payloads: cap.payloads, ctx };
}

/**
 * One summary object carrying every observed settlement fact, so a
 * single failed equality diff reports received length, terminal,
 * revoked_interrupted fields, grant totals, and the durable
 * reservation row together (the Slice 274 finding evidence).
 */
async function observeSummary(result: HeldResult): Promise<Record<string, unknown>> {
  const { stub, fingerprint, raw } = result.ctx;
  const totals = await pollTotals(stub, fingerprint);
  const rows = await reservationRows(raw, fingerprint);
  const revoked = byEvent(result.payloads, REVOKED_EVENT).map((e) => ({
    outcome: e.outcome,
    completion: e.completion,
    bytesForwarded: e.bytesForwarded,
  }));
  return {
    status: result.status,
    receivedLength: result.receivedBody.length,
    terminal: result.terminal,
    revokedInterrupted: revoked,
    usedBytes: totals.usedBytes,
    reservedBytes: totals.reservedBytes,
    reservationRows: rows.map((r) => ({ settled_bytes: r.settled_bytes, completion: r.completion, released: r.released })),
  };
}

describe("Slice 274 Begin-vs-D-REVOKE pump leak pins", () => {
  it(
    "pin 1 (PRIMARY, byte trigger): Begin mid-stream on a >=1MiB stream does NOT abort it -> full body, COMPLETED settlement, zero revoked_interrupted",
    async () => {
      const uuid = "e2748400-e29b-41d4-a716-446655440274";
      const media = "media-s274-p1";
      const deletionId = "27427427-4274-4274-8274-274274274271";
      const chunk1 = new Uint8Array(CHUNK1_LENGTH).fill(0x61);
      const chunk2 = new Uint8Array(CHUNK2_LENGTH).fill(0x62);
      const expectedBody = new Uint8Array(chunk1.length + chunk2.length);
      expectedBody.set(chunk1, 0);
      expectedBody.set(chunk2, chunk1.length);

      const result = await runHeldStream(uuid, media, chunk1, chunk2, async (ctx) => {
        // Real Begin/facade path (signed HTTP -> deletion-service
        // fan-out -> GrantGroupDO.installDeletionFence), NOT a
        // group-level revoke.
        const begun = await callBegin(media, deletionId);
        expect(begun.status).toBe(200);
        expect(begun.body.fenceGeneration).toBe(1);
        // Precondition evidence: the fan-out really did fence this
        // group and flip this grant to REVOKED before chunk2 flows.
        expect(await ctx.stub.deletionFenceStatus(media)).toEqual({
          fenced: true,
          deletionId,
          fenceGeneration: 1,
          state: "FENCED",
        });
        expect((await ctx.stub.resolveGrant(ctx.fingerprint))?.status).toBe("REVOKED");
      });

      const summary = await observeSummary(result);
      expect(summary).toEqual({
        status: 200,
        receivedLength: expectedBody.length,
        terminal: "completed",
        revokedInterrupted: [],
        usedBytes: String(expectedBody.length),
        reservedBytes: "0",
        reservationRows: [{ settled_bytes: String(expectedBody.length), completion: "COMPLETED", released: 0 }],
      });
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
    },
    60_000,
  );

  it(
    "pin 2 (CONTROL, same scale): explicit GrantGroupDO.revokeGrant mid-stream DOES abort the >=1MiB stream -> chunk1 only, one revoked_interrupted (GRANT_REVOKED/REVOKED), enqueued-only settlement",
    async () => {
      const uuid = "e2748400-e29b-41d4-a716-446655440275";
      const media = "media-s274-p2";
      const chunk1 = new Uint8Array(CHUNK1_LENGTH).fill(0x61);
      const chunk2 = new Uint8Array(CHUNK2_LENGTH).fill(0x62);

      const result = await runHeldStream(uuid, media, chunk1, chunk2, async (ctx) => {
        expect(await ctx.stub.revokeGrant(ctx.fingerprint)).toBe(true);
      });

      expect(result.status).toBe(200);
      expect(result.receivedBody.length).toBe(chunk1.length);
      expect(bytesEqual(result.receivedBody, chunk1)).toBe(true);
      expect(["error", "done"]).toContain(result.terminal);
      const events = byEvent(result.payloads, REVOKED_EVENT);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("GRANT_REVOKED");
      expect(events[0].completion).toBe("REVOKED");
      const fullBytes = String(chunk1.length + chunk2.length);
      expect(events[0].bytesForwarded).toBe(fullBytes);
      const summary = await observeSummary(result);
      expect(summary).toEqual({
        status: 200,
        receivedLength: chunk1.length,
        terminal: result.terminal,
        revokedInterrupted: [{ outcome: "GRANT_REVOKED", completion: "REVOKED", bytesForwarded: fullBytes }],
        usedBytes: fullBytes,
        reservedBytes: "0",
        reservationRows: [{ settled_bytes: fullBytes, completion: "REVOKED", released: 0 }],
      });
    },
    60_000,
  );

  it(
    "pin 3 (time trigger, small body): Begin mid-stream + >1000ms hold on a 32-byte stream does NOT abort it -> full body, COMPLETED settlement, zero revoked_interrupted",
    async () => {
      const uuid = "e2748400-e29b-41d4-a716-446655440276";
      const media = "media-s274-p3";
      const deletionId = "27427427-4274-4274-8274-274274274273";
      const chunk1 = new Uint8Array(SMALL_CHUNK_LENGTH).fill(0x61);
      const chunk2 = new Uint8Array(SMALL_CHUNK_LENGTH).fill(0x62);
      const expectedBody = new Uint8Array(chunk1.length + chunk2.length);
      expectedBody.set(chunk1, 0);
      expectedBody.set(chunk2, chunk1.length);

      const result = await runHeldStream(uuid, media, chunk1, chunk2, async (ctx) => {
        const begun = await callBegin(media, deletionId);
        expect(begun.status).toBe(200);
        expect(begun.body.fenceGeneration).toBe(1);
        expect((await ctx.stub.resolveGrant(ctx.fingerprint))?.status).toBe("REVOKED");
      });

      const summary = await observeSummary(result);
      expect(summary).toEqual({
        status: 200,
        receivedLength: expectedBody.length,
        terminal: "completed",
        revokedInterrupted: [],
        usedBytes: String(expectedBody.length),
        reservedBytes: "0",
        reservationRows: [{ settled_bytes: String(expectedBody.length), completion: "COMPLETED", released: 0 }],
      });
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
    },
    60_000,
  );
});
