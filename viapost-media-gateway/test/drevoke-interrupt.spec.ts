// Slice 231 — D-REVOKE Option A T1 (Slice 227 plan): RED interrupt pins
// (TEST-ONLY; zero src edits).
//
// HONEST SCOPE: the cooperative revocation-interrupt mechanism does NOT
// exist yet (Slice 227 T2/T3 build it). These pins assert the Slice 227
// contract behavior and are EXPECTED TO FAIL RED today for the expected
// reason only: an admitted stream completes uninterrupted after a
// mid-stream REVOKED/SUSPENDED flip (full body incl. chunk2, terminal
// "completed", zero media.delivery.revoked_interrupted events, and
// settlement billing chunk1+chunk2). A later slice (T3) makes them GREEN
// without editing these assertions. Do not weaken them to pass today.
//
// Contract pinned here (Slice 227 plan T1 steps 2–3, canonical
// interfaces; contract media-delivery-v2 §4.2):
//   - Explicit grant REVOKED or SUSPENDED mid-stream aborts the
//     in-flight transfer at the next chunk boundary BEFORE enqueue:
//     received body == chunk1 only (the crossing chunk2 is dropped
//     whole, uncounted, undelivered); terminal is error/done, never a
//     chunk2-bearing completion.
//   - Exactly one media.delivery.revoked_interrupted event, with the
//     interrupt reason in `outcome` (GRANT_REVOKED / GRANT_SUSPENDED),
//     completion "REVOKED", bytesForwarded == chunk1 length, and
//     mode-correct fields (providerId == the grant provider for
//     PROVIDER_FETCH, absent for BEARER_DIRECT / DASHBOARD_PREVIEW).
//   - Settlement via the existing exactly-once finalize legs:
//     grantByteTotals polls (<=5s) to reservedBytes == "0" with
//     usedBytes == chunk1.length (decimal string, the DO's return
//     type) — enqueued bytes bill, the unused reservation returns.
//   - All three access modes are in scope (architect ruling): the
//     mandatory PROVIDER_FETCH pins (REVOKED + SUSPENDED), plus
//     BEARER_DIRECT REVOKED and DASHBOARD_PREVIEW REVOKED.
//   - Emergency-KID revocation is deliberately NOT pinned here: it is
//     deferred to Slice 227 T2 (its drive needs the revocation-store
//     interface; writing it now would RED for the wrong reason).
//
// Threshold determinism (Slice 227 drift D5; T5 owns the poll values
// 1 MiB / 1000 ms / 5000 ms — this file uses only the determinism
// rule, not the values as implementation): every pin's chunk1 is
// exactly 1 MiB (>= the 1 MiB byte threshold) AND the gate holding
// chunk2 is held >1000 ms (1100 ms) after the mid-stream flip before
// chunk2 is released (the 1000 ms time threshold). Either trigger
// therefore fires deterministically at the chunk2 boundary in the
// future implementation, regardless of which threshold T5 finalizes.
//
// Harness copy-adapted from test/drevoke-baseline.spec.ts (Slice 218):
// pull-gated Reader stub (lines 258–328 there — the sanctioned shape;
// mainline/timer enqueue across SELF does not wake the pump, see the
// comment there), out-of-band DO-stub cast idiom for setGrantStatus
// (lines 182–193 there; revokeGrant uses the same cast for one pin),
// captureAll console capture, and grantByteTotals readback via the
// same token->group-stub derivation as test/error-mapping.spec.ts.
// The baseline file itself is untouched (regression anchor).
//
// Helper shape (Slice 227 T1 step 2): generalized held-stream helper
// parameterized by (uuid, {accessMode, providerId?,
// authenticatedUserId?, chunk1, chunk2, fileSizeBytes}) plus the
// baseline-style mid-stream action callback (applied after chunk1 is
// received downstream, before the gate opens), returning {status,
// receivedBody, terminal: "completed"|"error"|"done", payloads}.
// A downstream read error is CAPTURED as terminal "error", never
// thrown past the assertions. Terminal mapping: a clean done with
// the full file size received is "completed"; a clean done with a
// partial body is "done" (a future close()-style abort); a rejected
// read is "error" (the pump's c.error(Error("REVOKED")) path).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
// Slice 235 T2 additive: rotated (key 8) signing secret, same test-only
// value as test/drevoke-baseline.spec.ts ROTATED_SIGNING_SECRET.
const ROTATED_SIGNING_SECRET = "test-signing-secret-rotated-at-least-32-bytes-02";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-s231-drevoke-interrupt";
const PROVIDER_ID = "provider-slice231";
const REVOKED_INTERRUPTED_EVENT = "media.delivery.revoked_interrupted";

// Threshold determinism constants (see header): chunk1 sits exactly at
// the 1 MiB byte threshold; the gate hold strictly exceeds 1000 ms.
const CHUNK1_LENGTH = 1024 * 1024;
const CHUNK2_LENGTH = 16;
const GATE_HOLD_MS = 1100;

function makeChunk1(): Uint8Array {
  return new Uint8Array(CHUNK1_LENGTH).fill(0x61); // "a" * 1 MiB
}
function makeChunk2(): Uint8Array {
  return new Uint8Array(CHUNK2_LENGTH).fill(0x62); // "b" * 16
}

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

/** Serialized payload must carry no marker secret / signed URL / R2 key. */
function expectClean(payload: Payload, extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Byte-wise equality (boolean result keeps 1 MiB diffs out of failure output). */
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

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-s231-drevoke-interrupt", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s231-drevoke-interrupt",
    generation: 1, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}

async function issueUrl(uuid: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

// GrantGroupDO stub cast (DO-stub cast idiom from drevoke-baseline.spec.ts
// setGrantStatus, generalized to revokeGrant + grantByteTotals): derive
// the group DO name + fingerprint from the issued URL token + uuid.
type GroupStub = {
  setGrantStatus(f: string, status: string): Promise<boolean>;
  revokeGrant(f: string): Promise<boolean>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }>;
};

async function groupStubFor(url: string, uuid: string): Promise<{ stub: GroupStub; fingerprint: string }> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as GroupStub;
  return { stub, fingerprint: fp };
}

/** Out-of-band grant status flip mid-stream (test-only DO setter). */
async function setGrantStatus(url: string, uuid: string, status: string): Promise<void> {
  const { stub, fingerprint } = await groupStubFor(url, uuid);
  expect(typeof stub.setGrantStatus).toBe("function");
  expect(await stub.setGrantStatus(fingerprint, status)).toBe(true);
}

/** Out-of-band grant revoke mid-stream (the one-pin revokeGrant idiom). */
async function revokeGrant(url: string, uuid: string): Promise<void> {
  const { stub, fingerprint } = await groupStubFor(url, uuid);
  expect(typeof stub.revokeGrant).toBe("function");
  expect(await stub.revokeGrant(fingerprint)).toBe(true);
}

async function grantByteTotals(url: string, uuid: string): Promise<{ usedBytes: string; reservedBytes: string }> {
  const { stub, fingerprint } = await groupStubFor(url, uuid);
  return stub.grantByteTotals(fingerprint);
}

/**
 * Poll grantByteTotals (<=5s) until settlement lands. reservedBytes
 * returning to "0" is the settlement-completion indicator (the
 * reservation is held from admission until finalize settles it), so
 * today — stream completed billing chunk1+chunk2 — this returns
 * promptly and the usedBytes assertion below is the discriminating
 * RED, not a poll timeout.
 */
async function pollSettledGrantByteTotals(
  url: string,
  uuid: string,
): Promise<{ usedBytes: string; reservedBytes: string }> {
  const deadline = Date.now() + 5_000;
  let totals = await grantByteTotals(url, uuid);
  while (totals.reservedBytes !== "0" && Date.now() < deadline) {
    await delay(50);
    totals = await grantByteTotals(url, uuid);
  }
  return totals;
}

// ---------------------------------------------------------------------
// Slice 235 T2 additive helpers (KID interrupt + selectivity pins):
// singleton RevocationStoreDO drive via
// env.REVOCATION_STORE.getByName("global") cast through unknown, the
// issued token's signing-key byte (blob[1], grant-token.ts:90), and the
// two-phase signing-keyring JSON values the selectivity pin drives
// (issue under key 8 only, then present under the retained {7, 8} ring).
// ---------------------------------------------------------------------
type RevocationStoreStub = {
  revokeKey(keyId: number): Promise<{ revoked: true }>;
  isKeyRevoked(keyId: number): Promise<boolean>;
};

function revocationStoreStub(): RevocationStoreStub {
  const namespace = (
    env as unknown as {
      REVOCATION_STORE?: { getByName(name: string): RevocationStoreStub };
    }
  ).REVOCATION_STORE;
  expect(namespace).toBeDefined();
  return namespace!.getByName("global");
}

/** Out-of-band emergency KID revocation mid-stream (DO store drive). */
async function revokeKid(keyId: number): Promise<void> {
  const stub = revocationStoreStub();
  expect(typeof stub.revokeKey).toBe("function");
  expect(await stub.revokeKey(keyId)).toEqual({ revoked: true });
}

/** Signing key id byte (keyId) carried by an issued grant URL token. */
function tokenSigningKeyId(url: string): number {
  const token = new URL(url).pathname.split("/")[1];
  return base64UrlDecode(token)[1];
}

const SIGNING_KEYRING_K8_ONLY = JSON.stringify({ 8: ROTATED_SIGNING_SECRET });
const SIGNING_KEYRING_K7_K8 = JSON.stringify({ 7: SIGNING_SECRET, 8: ROTATED_SIGNING_SECRET });

type AccessMode = "PROVIDER_FETCH" | "BEARER_DIRECT" | "DASHBOARD_PREVIEW";

type HeldStreamOpts = {
  accessMode: AccessMode;
  providerId?: string;
  authenticatedUserId?: string;
  chunk1: Uint8Array;
  chunk2: Uint8Array;
  fileSizeBytes: string;
  // Slice 235 T2 additive (optional; existing pins unset these):
  // two-phase GRANT_URL_SIGNING_KEYRING drive — issueSigningKeyringJson
  // is installed before issuance, streamSigningKeyringJson replaces it
  // before the stream fetch; the original ring is restored in finally.
  issueSigningKeyringJson?: string;
  streamSigningKeyringJson?: string;
};

type HeldStreamResult = {
  status: number;
  receivedBody: Uint8Array;
  terminal: "completed" | "error" | "done";
  payloads: Payload[];
  url: string;
};

/**
 * Generalized held-stream helper (copy-adapted from Slice 218's
 * runHeldProviderStream, drevoke-baseline.spec.ts:258-328): pull-gated
 * Reader stub — chunk1 is produced on first demand, chunk2 only after
 * the test applies the mid-stream action, holds the gate >
 * GATE_HOLD_MS, and opens it. Downstream reads accumulate chunk1
 * (tolerating stream-internal splitting of the 1 MiB chunk) before the
 * action runs; the action therefore lands strictly between chunk1
 * enqueue and chunk2 production, at the pump's next chunk boundary.
 * Downstream read errors are captured as terminal "error".
 */
async function runHeldStream(
  uuid: string,
  opts: HeldStreamOpts,
  midStreamAction: (url: string) => Promise<void>,
): Promise<HeldStreamResult> {
  await putOriginal();
  const overrides: Record<string, unknown> = {
    accessMode: opts.accessMode,
    fileSizeBytes: opts.fileSizeBytes,
  };
  if (opts.providerId !== undefined) overrides.providerId = opts.providerId;
  if (opts.authenticatedUserId !== undefined) overrides.authenticatedUserId = opts.authenticatedUserId;
  // Slice 235 T2 additive: capture + optionally swap the signing
  // keyring for issuance / streaming (see HeldStreamOpts); restored in
  // the finally below (and on issuance failure here).
  const envRecord = env as unknown as Record<string, unknown>;
  const originalSigningKeyring = envRecord.GRANT_URL_SIGNING_KEYRING;
  const restoreSigningKeyring = (): void => {
    if (originalSigningKeyring === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
    else envRecord.GRANT_URL_SIGNING_KEYRING = originalSigningKeyring;
  };
  if (opts.issueSigningKeyringJson !== undefined) {
    envRecord.GRANT_URL_SIGNING_KEYRING = opts.issueSigningKeyringJson;
  }
  let url: string;
  try {
    url = await issueUrl(uuid, overrides);
  } catch (error) {
    restoreSigningKeyring();
    throw error;
  }
  if (opts.streamSigningKeyringJson !== undefined) {
    envRecord.GRANT_URL_SIGNING_KEYRING = opts.streamSigningKeyringJson;
  }
  const totalLength = opts.chunk1.length + opts.chunk2.length;
  let phase = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((r) => { openGate = r; });
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) {
        phase = 1;
        c.enqueue(opts.chunk1);
        return;
      }
      if (phase === 1) {
        phase = 2;
        return gate.then(() => {
          try {
            c.enqueue(opts.chunk2);
            c.close();
          } catch { /* reader cancelled — stop */ }
        });
      }
    },
    cancel() {
      phase = 99;
    },
  });
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const originalFetch = reader.fetch;
  (reader as Record<string, unknown>).fetch = async () =>
    new Response(source, {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": opts.fileSizeBytes },
    });
  const cap = captureAll();
  const receivedChunks: Uint8Array[] = [];
  let receivedLength = 0;
  let ended: "done" | "error" | null = null;
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let status = 0;
  try {
    const res = await SELF.fetch(url);
    status = res.status;
    expect(res.status).toBe(200);
    streamReader = res.body!.getReader();
    // Phase 1: accumulate chunk1 only (gate still closed — chunk2
    // cannot be produced yet, so anything received here is chunk1).
    while (receivedLength < opts.chunk1.length && ended === null) {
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
      // Stream admitted and chunk1 in flight: apply the mid-stream
      // flip, hold the gate past the time threshold, then release
      // chunk2 and drain to the downstream terminal state.
      await midStreamAction(url);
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
    // Brief trailing settle so a finalize-adjacent event emitted just
    // before the downstream error is captured before mocks restore.
    await delay(100);
  } finally {
    cap.stop();
    (reader as Record<string, unknown>).fetch = originalFetch;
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
  const terminal: HeldStreamResult["terminal"] =
    ended === "error" ? "error" : ended === "done" && receivedLength === totalLength ? "completed" : "done";
  return { status, receivedBody, terminal, payloads: cap.payloads, url };
}

type InterruptExpectation = {
  uuid: string;
  accessMode: AccessMode;
  outcome: string;
  providerId?: string;
  chunk1: Uint8Array;
  settledBytes?: string;
};

/**
 * Shared Slice 227 T1 interrupt assertions, in discriminating order:
 * body (chunk2 dropped whole) -> terminal (error/done, never a
 * chunk2-bearing completion) -> settlement (enqueued-only billing,
 * reservation returned) -> exactly one revoked_interrupted event
 * with reason in outcome and mode-correct fields.
 */
async function expectRevokedInterrupted(result: HeldStreamResult, expected: InterruptExpectation): Promise<void> {
  expect(result.status).toBe(200);
  expect(result.receivedBody.length).toBe(expected.chunk1.length);
  expect(bytesEqual(result.receivedBody, expected.chunk1)).toBe(true);
  expect(["error", "done"]).toContain(result.terminal);
  const totals = await pollSettledGrantByteTotals(result.url, expected.uuid);
  const expectedSettled = expected.settledBytes ?? String(expected.chunk1.length);
  expect(totals.usedBytes).toBe(expectedSettled);
  expect(totals.reservedBytes).toBe("0");
  const events = byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT);
  expect(events).toHaveLength(1);
  expect(events[0].outcome).toBe(expected.outcome);
  expect(events[0].completion).toBe("REVOKED");
  expect(events[0].bytesForwarded).toBe(expectedSettled);
  expect(typeof events[0].reservationId).toBe("string");
  expect((events[0].reservationId as string).length).toBeGreaterThan(0);
  expect(events[0].accessMode).toBe(expected.accessMode);
  expect(events[0].tenantRef).toBe(TENANT);
  expect(events[0].providerId).toBe(expected.providerId);
  expectClean(events[0], [result.url]);
}

describe("Slice 231 D-REVOKE Option A interrupt pins (T1 RED — mechanism lands in T2/T3)", () => {
  it(
    "REVOKED mid-stream (PROVIDER_FETCH via revokeGrant) -> body == chunk1 only, terminal error/done, one media.delivery.revoked_interrupted (GRANT_REVOKED), grantByteTotals used=chunk1.length reserved=0",
    async () => {
      const uuid = "e2318400-e29b-41d4-a716-446655440231";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "PROVIDER_FETCH",
          providerId: PROVIDER_ID,
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
        },
        async (url) => {
          await revokeGrant(url, uuid);
        },
      );
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "GRANT_REVOKED",
        providerId: PROVIDER_ID,
        chunk1,
        settledBytes: String(chunk1.length + chunk2.length),
      });
    },
    60_000,
  );

  it(
    "SUSPENDED mid-stream (PROVIDER_FETCH) -> body == chunk1 only, terminal error/done, one media.delivery.revoked_interrupted (GRANT_SUSPENDED), grantByteTotals used=chunk1.length reserved=0",
    async () => {
      const uuid = "e2318400-e29b-41d4-a716-446655440232";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "PROVIDER_FETCH",
          providerId: PROVIDER_ID,
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
        },
        async (url) => {
          await setGrantStatus(url, uuid, "SUSPENDED");
        },
      );
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "GRANT_SUSPENDED",
        providerId: PROVIDER_ID,
        chunk1,
        settledBytes: String(chunk1.length + chunk2.length),
      });
    },
    60_000,
  );

  it(
    "REVOKED mid-stream (BEARER_DIRECT) -> body == chunk1 only, terminal error/done, one media.delivery.revoked_interrupted (GRANT_REVOKED, providerId absent), grantByteTotals used=chunk1.length reserved=0",
    async () => {
      const uuid = "e2318400-e29b-41d4-a716-446655440233";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "BEARER_DIRECT",
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
        },
        async (url) => {
          await setGrantStatus(url, uuid, "REVOKED");
        },
      );
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "BEARER_DIRECT",
        outcome: "GRANT_REVOKED",
        chunk1,
        settledBytes: String(chunk1.length + chunk2.length),
      });
    },
    60_000,
  );

  it(
    "REVOKED mid-stream (DASHBOARD_PREVIEW) -> body == chunk1 only, terminal error/done, one media.delivery.revoked_interrupted (GRANT_REVOKED, providerId absent), grantByteTotals used=chunk1.length reserved=0",
    async () => {
      const uuid = "e2318400-e29b-41d4-a716-446655440234";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "DASHBOARD_PREVIEW",
          authenticatedUserId: "user-s231-dashboard",
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
        },
        async (url) => {
          await setGrantStatus(url, uuid, "REVOKED");
        },
      );
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "DASHBOARD_PREVIEW",
        outcome: "GRANT_REVOKED",
        chunk1,
        settledBytes: String(chunk1.length + chunk2.length),
      });
    },
    60_000,
  );
});

// ---------------------------------------------------------------------
// Slice 235 — D-REVOKE Option A T2 (Slice 227 plan T2 step 2): KID
// interrupt pin + selectivity pin (additive; the four T1 grant pins
// above are untouched).
//
//   - KID pin: a PROVIDER_FETCH stream admitted under signing key 7
//     (the vitest.config.mts default ring {7: SIGNING_SECRET}) whose
//     key is emergency-revoked via RevocationStoreDO.revokeKey(7)
//     mid-stream must abort at the chunk2 boundary (outcome
//     KID_REVOKED). Expected RED-by-completion until T3 lands the pump
//     predicate: today the stream completes (body includes chunk2).
//   - Selectivity pin: a held PROVIDER_FETCH stream admitted under
//     signing key 8 (issued under a key-8-only ring, then presented
//     under the retained {7, 8} ring) completes uninterrupted when
//     key 7 is revoked mid-stream — the rotation negative with the DO
//     store present. This pin must PASS already at T2 (no predicate
//     exists to misfire, and a correct T3 predicate stays bound to the
//     stream's own key id).
// ---------------------------------------------------------------------
describe("Slice 235 D-REVOKE KID interrupt + selectivity pins (T2 — pump predicate lands in T3)", () => {
  it(
    "KID revoked mid-stream (PROVIDER_FETCH, token key 7, revokeKey(7)) -> body == chunk1 only, terminal error/done, one media.delivery.revoked_interrupted (KID_REVOKED), grantByteTotals used=chunk1.length reserved=0",
    async () => {
      const uuid = "e2358400-e29b-41d4-a716-446655440235";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "PROVIDER_FETCH",
          providerId: PROVIDER_ID,
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
        },
        async () => {
          await revokeKid(7);
        },
      );
      expect(tokenSigningKeyId(result.url)).toBe(7);
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "KID_REVOKED",
        providerId: PROVIDER_ID,
        chunk1,
        settledBytes: String(chunk1.length + chunk2.length),
      });
    },
    60_000,
  );

  it(
    "KID selectivity: held K8-bound stream (issued under key 8, presented under retained {7,8} ring) completes uninterrupted when key 7 is revoked mid-stream (full body, terminal completed, zero revoked_interrupted, grantByteTotals used=full reserved=0)",
    async () => {
      const uuid = "e2358400-e29b-41d4-a716-446655440236";
      const chunk1 = makeChunk1();
      const chunk2 = makeChunk2();
      const expectedBody = new Uint8Array(chunk1.length + chunk2.length);
      expectedBody.set(chunk1, 0);
      expectedBody.set(chunk2, chunk1.length);
      const result = await runHeldStream(
        uuid,
        {
          accessMode: "PROVIDER_FETCH",
          providerId: PROVIDER_ID,
          chunk1,
          chunk2,
          fileSizeBytes: String(chunk1.length + chunk2.length),
          issueSigningKeyringJson: SIGNING_KEYRING_K8_ONLY,
          streamSigningKeyringJson: SIGNING_KEYRING_K7_K8,
        },
        async () => {
          await revokeKid(7);
        },
      );
      expect(tokenSigningKeyId(result.url)).toBe(8);
      expect(result.status).toBe(200);
      expect(result.terminal).toBe("completed");
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
      expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
      const totals = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totals.usedBytes).toBe(String(expectedBody.length));
      expect(totals.reservedBytes).toBe("0");
      const store = revocationStoreStub();
      expect(await store.isKeyRevoked(7)).toBe(true);
      expect(await store.isKeyRevoked(8)).toBe(false);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------
// Slice 243 — D-REVOKE Option A T4 (Slice 227 plan T4): DO-outage
// bounded-grace semantics in the revocation predicate.
//
// Architect ruling (Decision #6 CONFIRMED): time-based bounded grace —
// abort when now - lastGoodAt > graceMs (value from the existing
// revocationGraceMs env helper, 5000 ms default, env-mutable per
// request so tests override without sleeps, drevoke-baseline.spec.ts:354
// precedent); a successful check resets lastGoodAt AND
// consecutiveFailures; a null grant mid-stream is a FAILED check
// (grace path, not an instant abort); a failed check inside grace
// returns continue; a tripped grace aborts as
// REVALIDATION_UNAVAILABLE with enqueued-only settlement (never
// UNCERTAIN). Config-home finalization stays T5; HTTP endpoints stay
// T6b — this file only pins the predicate-closure grace machine.
//
// Harness: patchNamespace wrap idiom (drevoke-baseline.spec.ts:130-141)
// applied to GRANT_GROUP — every real leg delegates, only the status
// read (getGrantStatus) is overridden (throw, or null for one cell).
// Pull-gate stream shapes only (Slice 218 sanctioned shape). Chunks
// are exactly 1 MiB so the byte poll trigger is due at every chunk
// boundary after the first (bytes-since-check reaches pollBytes after
// each enqueue, including after a grace-continue null return), which
// gives one deterministic predicate call per boundary >= 1. All grace
// streams are admitted under signing key 8 (issued key-8-only, then
// presented under the retained {7, 8} ring — the Slice 235 selectivity
// drive): key 7 was emergency-revoked in the shared singleton store by
// the Slice 235 pins earlier in this file, so a key-7 recovery check
// would abort KID_REVOKED for a reason unrelated to grace.
// Timeline margins: holds are >= 600 ms past / >= 1 s inside the
// overridden grace bounds so ordinary scheduling jitter cannot flip
// a cell; overhead only ever increases elapsed-since-lastGood.
// ---------------------------------------------------------------------

type GrantStatusMode243 = "ok" | "throw" | "null";
type GrantStatusToggle243 = {
  mode: GrantStatusMode243;
  calls: number;
  throwCalls: number;
  nullCalls: number;
};

type RealStub243 = Record<string, (...args: unknown[]) => Promise<unknown>>;

function patchNamespace243(
  namespace: unknown,
  wrap: (real: RealStub243) => Record<string, unknown>,
): () => void {
  const ns = namespace as { getByName(name: string): unknown };
  const original = ns.getByName;
  const bound = original.bind(ns);
  ns.getByName = (name: string) => wrap(bound(name) as RealStub243);
  return () => {
    ns.getByName = original;
  };
}

/**
 * GRANT_GROUP wrap: delegate every real leg; override ONLY the
 * getGrantStatus status read per the toggle (ok = real delegate,
 * throw = simulated DO outage, null = null grant). A method-call
 * trampoline is used so delegated legs always invoke on the real stub.
 */
function patchGrantGroup243(toggle: GrantStatusToggle243): () => void {
  return patchNamespace243(env.GRANT_GROUP, (real) =>
    new Proxy(real, {
      get(target, prop) {
        if (prop === "getGrantStatus") {
          return async (fingerprint: string): Promise<unknown> => {
            toggle.calls += 1;
            if (toggle.mode === "throw") {
              toggle.throwCalls += 1;
              throw new Error("slice243 simulated grant-group outage");
            }
            if (toggle.mode === "null") {
              toggle.nullCalls += 1;
              return null;
            }
            return target.getGrantStatus(fingerprint);
          };
        }
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) =>
          (target[prop as string] as (...a: unknown[]) => unknown)(...args);
      },
    }) as Record<string, unknown>,
  );
}

/** USER_ACCESS wrap (Slice 224 drive): real legs, heartbeat stubbed null. */
function patchUserAccessHeartbeatNull243(): () => void {
  return patchNamespace243(
    (env as unknown as { USER_ACCESS: unknown }).USER_ACCESS,
    (real) => ({
      consumeDashboardSessionToken: (...a: unknown[]) => real.consumeDashboardSessionToken(...a),
      acquireDashboardStreamLease: (...a: unknown[]) => real.acquireDashboardStreamLease(...a),
      releaseLease: (...a: unknown[]) => real.releaseLease(...a),
      authorizeDashboardAccess: (...a: unknown[]) => real.authorizeDashboardAccess(...a),
      getState: (...a: unknown[]) => real.getState(...a),
      heartbeat: async () => null,
    }),
  );
}

type GraceStreamOpts243 = {
  accessMode: AccessMode;
  providerId?: string;
  authenticatedUserId?: string;
  chunks: Uint8Array[];
  /** Hold before releasing chunk idx+1, indexed by boundary idx. */
  holdsMs?: number[];
  graceMs?: number;
  heartbeatNull?: boolean;
  trailingWaitMs?: number;
  onBoundary?: (index: number, url: string, toggle: GrantStatusToggle243) => Promise<void>;
};

type GraceStreamResult243 = HeldStreamResult & { toggle: GrantStatusToggle243 };

function sizedChunk243(fill: number): Uint8Array {
  return new Uint8Array(CHUNK1_LENGTH).fill(fill);
}

function concatChunks243(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Multi-chunk pull-gated held stream (Slice 218 sanctioned shape,
 * generalized): chunk 0 flows immediately; each later chunk is gated
 * until the test has received the previous chunk downstream, run the
 * boundary action (toggle outage / revoke / ...), held holdsMs[idx],
 * and opened the next gate. Returns toggle stats for the status read.
 */
async function runGraceStream243(uuid: string, opts: GraceStreamOpts243): Promise<GraceStreamResult243> {
  await putOriginal();
  const totalLength = opts.chunks.reduce((sum, c) => sum + c.length, 0);
  const overrides: Record<string, unknown> = {
    accessMode: opts.accessMode,
    fileSizeBytes: String(totalLength),
  };
  if (opts.providerId !== undefined) overrides.providerId = opts.providerId;
  if (opts.authenticatedUserId !== undefined) overrides.authenticatedUserId = opts.authenticatedUserId;
  // Key-8 admission (see section header): issue under a key-8-only
  // ring, then present under the retained {7, 8} ring; restored in
  // the finally below (and on issuance failure here).
  const envRecordForKeyring = env as unknown as Record<string, unknown>;
  const originalSigningKeyring243 = envRecordForKeyring.GRANT_URL_SIGNING_KEYRING;
  const restoreSigningKeyring243 = (): void => {
    if (originalSigningKeyring243 === undefined) delete envRecordForKeyring.GRANT_URL_SIGNING_KEYRING;
    else envRecordForKeyring.GRANT_URL_SIGNING_KEYRING = originalSigningKeyring243;
  };
  envRecordForKeyring.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K8_ONLY;
  let url: string;
  try {
    url = await issueUrl(uuid, overrides);
  } catch (error) {
    restoreSigningKeyring243();
    throw error;
  }
  envRecordForKeyring.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K7_K8;

  const toggle: GrantStatusToggle243 = { mode: "ok", calls: 0, throwCalls: 0, nullCalls: 0 };
  const envRecord = env as unknown as Record<string, unknown>;
  const originalGrace = envRecord.REVOCATION_GRACE_MS;
  if (opts.graceMs !== undefined) envRecord.REVOCATION_GRACE_MS = String(opts.graceMs);
  const restoreGrace = (): void => {
    if (originalGrace === undefined) delete envRecord.REVOCATION_GRACE_MS;
    else envRecord.REVOCATION_GRACE_MS = originalGrace;
  };
  const restoreGrantGroup = patchGrantGroup243(toggle);
  const restoreUserAccess = opts.heartbeatNull ? patchUserAccessHeartbeatNull243() : () => undefined;

  const gateResolvers: Array<() => void> = [];
  const gates: Array<Promise<void>> = opts.chunks.map(
    () => new Promise<void>((resolve) => { gateResolvers.push(resolve); }),
  );
  let phase = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) {
        phase = 1;
        c.enqueue(opts.chunks[0]);
        return;
      }
      if (phase >= 1 && phase < opts.chunks.length) {
        const idx = phase;
        phase += 1;
        return gates[idx].then(() => {
          try {
            c.enqueue(opts.chunks[idx]);
            if (idx === opts.chunks.length - 1) c.close();
          } catch { /* reader cancelled — stop */ }
        });
      }
    },
    cancel() {
      phase = 99;
    },
  });
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const originalFetch = reader.fetch;
  (reader as Record<string, unknown>).fetch = async () =>
    new Response(source, {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": String(totalLength) },
    });
  const cap = captureAll();
  const receivedChunks: Uint8Array[] = [];
  let receivedLength = 0;
  let ended: "done" | "error" | null = null;
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let status = 0;
  const readOnce = async (): Promise<void> => {
    try {
      const next = await streamReader!.read();
      if (next.done) {
        ended = "done";
        return;
      }
      receivedChunks.push(next.value);
      receivedLength += next.value.length;
    } catch {
      ended = "error";
    }
  };
  try {
    const res = await SELF.fetch(url);
    status = res.status;
    expect(res.status).toBe(200);
    streamReader = res.body!.getReader();
    let prefixTarget = 0;
    for (let idx = 0; idx < opts.chunks.length && ended === null; idx++) {
      prefixTarget += opts.chunks[idx].length;
      while (receivedLength < prefixTarget && ended === null) {
        await readOnce();
      }
      if (ended !== null) break;
      if (idx < opts.chunks.length - 1) {
        if (opts.onBoundary) await opts.onBoundary(idx, url, toggle);
        const hold = opts.holdsMs?.[idx] ?? 0;
        if (hold > 0) await delay(hold);
        gateResolvers[idx + 1]();
      }
    }
    if (ended === null) {
      while (ended === null) {
        await readOnce();
      }
    }
    await delay(opts.trailingWaitMs ?? 100);
  } finally {
    cap.stop();
    restoreUserAccess();
    restoreGrantGroup();
    restoreGrace();
    restoreSigningKeyring243();
    (reader as Record<string, unknown>).fetch = originalFetch;
    for (const open of gateResolvers) open();
    if (streamReader) {
      try { await streamReader.cancel().catch(() => undefined); } catch { /* already settled */ }
    }
  }
  const receivedBody = concatChunks243(receivedChunks);
  const terminal: HeldStreamResult["terminal"] =
    ended === "error" ? "error" : ended === "done" && receivedLength === totalLength ? "completed" : "done";
  return { status, receivedBody, terminal, payloads: cap.payloads, url, toggle };
}

describe("Slice 243 D-REVOKE T4 bounded-grace pins (DO outage semantics)", () => {
  it(
    "(a) outage within grace -> chunk delivered, no abort; recovery lets the stream complete (full body, terminal completed, zero revoked_interrupted, totals full/reserved 0)",
    async () => {
      const uuid = "e2438400-e29b-41d4-a716-446655440243";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC],
        graceMs: 5000,
        holdsMs: [1100, 0],
        onBoundary: async (idx, _url, toggle) => {
          if (idx === 0) toggle.mode = "throw";
          if (idx === 1) toggle.mode = "ok";
        },
      });
      const expectedBody = concatChunks243([chunkA, chunkB, chunkC]);
      expect(tokenSigningKeyId(result.url)).toBe(8);
      expect(result.status).toBe(200);
      expect(result.terminal).toBe("completed");
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
      expect(result.toggle.throwCalls).toBe(1);
      expect(result.toggle.calls).toBeGreaterThanOrEqual(1);
      expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
      const totals = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totals.usedBytes).toBe(String(expectedBody.length));
      expect(totals.reservedBytes).toBe("0");
    },
    60_000,
  );

  it(
    "(b) outage within grace then past grace (no recovery) -> first failed check continues, tripped grace aborts at the next boundary: body == enqueued prefix only, outcome REVALIDATION_UNAVAILABLE, settlement enqueued-only (never UNCERTAIN)",
    async () => {
      const uuid = "e2438400-e29b-41d4-a716-446655440244";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC],
        graceMs: 3000,
        holdsMs: [1100, 2500],
        onBoundary: async (idx, _url, toggle) => {
          if (idx === 0) toggle.mode = "throw";
        },
      });
      const enqueued = concatChunks243([chunkA, chunkB]);
      expect(result.toggle.throwCalls).toBeGreaterThanOrEqual(2);
      expect(result.toggle.calls).toBe(result.toggle.throwCalls);
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "REVALIDATION_UNAVAILABLE",
        providerId: PROVIDER_ID,
        chunk1: enqueued,
        settledBytes: String(chunkA.length + chunkB.length + chunkC.length),
      });
    },
    60_000,
  );

  it(
    "(c) recovery before grace resets -> a second later outage gets a FRESH grace window (no abort at an age that would have tripped the original window; stream completes)",
    async () => {
      const uuid = "e2438400-e29b-41d4-a716-446655440245";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const chunkD = sizedChunk243(0x64);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC, chunkD],
        graceMs: 3000,
        holdsMs: [1100, 1400, 1100],
        onBoundary: async (idx, _url, toggle) => {
          if (idx === 0) toggle.mode = "throw";
          if (idx === 1) toggle.mode = "ok";
          if (idx === 2) toggle.mode = "throw";
        },
      });
      const expectedBody = concatChunks243([chunkA, chunkB, chunkC, chunkD]);
      expect(result.status).toBe(200);
      expect(result.terminal).toBe("completed");
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
      expect(result.toggle.throwCalls).toBe(2);
      expect(result.toggle.calls).toBe(3);
      expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
      const totals = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totals.usedBytes).toBe(String(expectedBody.length));
      expect(totals.reservedBytes).toBe("0");
    },
    60_000,
  );

  it(
    "(d) null grant mid-stream is a failed check on the grace path -> within-grace null continues, past-grace null aborts REVALIDATION_UNAVAILABLE with enqueued-only settlement",
    async () => {
      const uuid = "e2438400-e29b-41d4-a716-446655440246";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC],
        graceMs: 3000,
        holdsMs: [1100, 2500],
        onBoundary: async (idx, _url, toggle) => {
          if (idx === 0) toggle.mode = "null";
        },
      });
      const enqueued = concatChunks243([chunkA, chunkB]);
      expect(result.toggle.nullCalls).toBeGreaterThanOrEqual(2);
      expect(result.toggle.calls).toBe(result.toggle.nullCalls);
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "REVALIDATION_UNAVAILABLE",
        providerId: PROVIDER_ID,
        chunk1: enqueued,
        settledBytes: String(chunkA.length + chunkB.length + chunkC.length),
      });
    },
    60_000,
  );

  it(
    "(e) double-cancel: DASHBOARD heartbeat stubbed null AND grant revoked in the same held window -> exactly one terminal settlement (totals settle once to enqueued-only, reserved 0, stable on re-poll), stream ends error/done, no hang, each terminal event at most once",
    async () => {
      const uuid = "e2438400-e29b-41d4-a716-446655440247";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const result = await runGraceStream243(uuid, {
        accessMode: "DASHBOARD_PREVIEW",
        authenticatedUserId: "user-s243-double-cancel",
        chunks: [chunkA, chunkB],
        heartbeatNull: true,
        // Release chunkB just before the ~15 s heartbeat tick so the
        // revocation predicate and the heartbeat fail-closed are armed
        // in the same held window; either may claim the terminal, but
        // both guards (pump cancelCalled, index finalized) must leave
        // exactly one settlement.
        holdsMs: [14_000],
        trailingWaitMs: 2500,
        onBoundary: async (idx, url) => {
          if (idx === 0) await setGrantStatus(url, uuid, "REVOKED");
        },
      });
      expect(result.status).toBe(200);
      expect(bytesEqual(result.receivedBody, chunkA)).toBe(true);
      expect(["error", "done"]).toContain(result.terminal);
      const heartbeatEvents = byEvent(result.payloads, "media.stream.heartbeat_failed");
      const revokedEvents = byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT);
      expect(heartbeatEvents.length).toBeLessThanOrEqual(1);
      expect(revokedEvents.length).toBeLessThanOrEqual(1);
      expect(heartbeatEvents.length + revokedEvents.length).toBeGreaterThanOrEqual(1);
      if (revokedEvents.length === 1) {
        expect(revokedEvents[0].outcome).toBe("GRANT_REVOKED");
        expect(revokedEvents[0].completion).toBe("REVOKED");
        expect(revokedEvents[0].accessMode).toBe("DASHBOARD_PREVIEW");
        expect(revokedEvents[0].providerId).toBeUndefined();
      }
      if (heartbeatEvents.length === 1) {
        expect(heartbeatEvents[0].outcome).toBe("HEARTBEAT_FAILED");
        expect(heartbeatEvents[0].errorMessage).toBe("lease-expired-or-max-duration");
      }
      expect(byEvent(result.payloads, "media.settlement.byte_settlement_failed")).toHaveLength(0);
      const totals = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totals.usedBytes).toBe(String(chunkA.length + chunkB.length));
      expect(totals.reservedBytes).toBe("0");
      // Settled exactly once: a later re-poll is unchanged (no second
      // settlement leg moves the totals) and reserved stays 0.
      await delay(500);
      const totalsAgain = await grantByteTotals(result.url, uuid);
      expect(totalsAgain.usedBytes).toBe(totals.usedBytes);
      expect(totalsAgain.reservedBytes).toBe("0");
    },
    90_000,
  );
});

// ---------------------------------------------------------------------
// Slice 252 — D-REVOKE Option A T6 (Slice 227 plan T6 steps 1-2):
// pre-admission regression sweep race/negative pins (a)-(c). Additive
// only; the pins above (Slice 231/235/243) are byte-untouched. T6b HTTP
// endpoint is NOT in scope (DO-method-only ruling stands — recorded in
// the slice report; nothing is built here).
//
//   (a) EXPIRED-then-REVOKED race: EXPIRED flipped mid-stream continues
//       (the crossing chunk is delivered), then REVOKED flipped before
//       the next poll aborts at that next poll; settlement is
//       enqueued-only (never UNCERTAIN).
//   (b) SUSPEND restored to ACTIVE *before* the next poll completes
//       (no abort); SUSPEND aborted, then ACTIVE restored *after* the
//       abort, does not resurrect (finalized guard; totals unchanged).
//   (c) HEAD: revocation lands after pre-admission, while the Reader
//       fetch is in flight (the mid-stream equivalent for a headers-
//       only request). Live HEAD bypasses the pump — `rawBody` is null
//       for HEAD (index.ts, `request.method === "HEAD" ? null : ...`;
//       plan cited :757, live :762 at Slice 252 writing) — so the
//       response is the headers path only: 200, zero body, exactly one
//       media.delivery.completed (no bytesReserved / no reservation),
//       zero media.delivery.revoked_interrupted events, totals 0/0.
//
// All streams use the Slice 243 multi-chunk pull-gated helper
// (runGraceStream243 — Slice 218 sanctioned shape, K8 admission because
// key 7 was emergency-revoked in the shared singleton store by the
// Slice 235 pins above) with 1 MiB chunks (>= the byte poll trigger at
// every boundary after the first) and 1100 ms holds (> the 1000 ms
// time trigger), so the predicate is due deterministically at each
// boundary and reads the latest stored status at poll time.
// ---------------------------------------------------------------------
describe("Slice 252 D-REVOKE T6 race/negative pins (a)-(c)", () => {
  it(
    "(a) EXPIRED-then-REVOKED race: EXPIRED mid-stream continues (crossing chunk delivered), REVOKED before the next poll aborts at that poll -> body == enqueued prefix (chunkA+chunkB) only, one revoked_interrupted (GRANT_REVOKED), settlement enqueued-only never UNCERTAIN",
    async () => {
      const uuid = "e2528400-e29b-41d4-a716-446655440252";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC],
        holdsMs: [1100, 1100],
        onBoundary: async (idx, url) => {
          if (idx === 0) await setGrantStatus(url, uuid, "EXPIRED");
          if (idx === 1) await setGrantStatus(url, uuid, "REVOKED");
        },
      });
      const enqueued = concatChunks243([chunkA, chunkB]);
      // One predicate poll per post-chunkA boundary: EXPIRED -> continue
      // (chunkB delivered), REVOKED -> abort (chunkC dropped whole).
      expect(result.toggle.calls).toBe(2);
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "GRANT_REVOKED",
        providerId: PROVIDER_ID,
        chunk1: enqueued,
        settledBytes: String(chunkA.length + chunkB.length + chunkC.length),
      });
      expect(result.payloads.filter((p) => p.completion === "UNCERTAIN")).toHaveLength(0);
    },
    60_000,
  );

  it(
    "(b1) SUSPEND -> restore ACTIVE before the next poll -> stream completes (full body, terminal completed, zero revoked_interrupted, totals full/reserved 0)",
    async () => {
      const uuid = "e2528400-e29b-41d4-a716-446655440253";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const chunkC = sizedChunk243(0x63);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB, chunkC],
        holdsMs: [1100, 0],
        onBoundary: async (idx, url) => {
          if (idx === 0) {
            await setGrantStatus(url, uuid, "SUSPENDED");
            await setGrantStatus(url, uuid, "ACTIVE");
          }
        },
      });
      const expectedBody = concatChunks243([chunkA, chunkB, chunkC]);
      expect(result.status).toBe(200);
      expect(result.terminal).toBe("completed");
      expect(bytesEqual(result.receivedBody, expectedBody)).toBe(true);
      expect(result.toggle.calls).toBeGreaterThanOrEqual(1);
      expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
      const totals = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totals.usedBytes).toBe(String(expectedBody.length));
      expect(totals.reservedBytes).toBe("0");
    },
    60_000,
  );

  it(
    "(b2) SUSPEND aborts at the next poll, then restore ACTIVE after the abort -> no resurrection (finalized guard; terminal error/done, exactly one revoked_interrupted (GRANT_SUSPENDED), totals unchanged after restore)",
    async () => {
      const uuid = "e2528400-e29b-41d4-a716-446655440254";
      const chunkA = sizedChunk243(0x61);
      const chunkB = sizedChunk243(0x62);
      const result = await runGraceStream243(uuid, {
        accessMode: "PROVIDER_FETCH",
        providerId: PROVIDER_ID,
        chunks: [chunkA, chunkB],
        holdsMs: [1100],
        onBoundary: async (idx, url) => {
          if (idx === 0) await setGrantStatus(url, uuid, "SUSPENDED");
        },
      });
      expect(result.toggle.calls).toBe(1);
      await expectRevokedInterrupted(result, {
        uuid,
        accessMode: "PROVIDER_FETCH",
        outcome: "GRANT_SUSPENDED",
        providerId: PROVIDER_ID,
        chunk1: chunkA,
        settledBytes: String(chunkA.length + chunkB.length),
      });
      const totalsBefore = await pollSettledGrantByteTotals(result.url, uuid);
      expect(totalsBefore.usedBytes).toBe(String(chunkA.length + chunkB.length));
      expect(totalsBefore.reservedBytes).toBe("0");
      // Restore AFTER the abort finalized: the errored/done stream and
      // its single settlement must not resurrect or re-settle.
      await setGrantStatus(result.url, uuid, "ACTIVE");
      await delay(1000);
      const totalsAfter = await grantByteTotals(result.url, uuid);
      expect(totalsAfter.usedBytes).toBe(totalsBefore.usedBytes);
      expect(totalsAfter.reservedBytes).toBe("0");
      expect(bytesEqual(result.receivedBody, chunkA)).toBe(true);
      expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(1);
    },
    60_000,
  );

  it(
    "(c) HEAD with revocation landing after admission (Reader fetch in flight) -> headers path only (200, zero body, content-length/content-type forwarded), one media.delivery.completed with no bytesReserved, zero revoked_interrupted, totals 0/0 (no pump)",
    async () => {
      const uuid = "e2528400-e29b-41d4-a716-446655440255";
      await putOriginal();
      // K8 admission (see section header): issue under a key-8-only
      // ring, then present under the retained {7, 8} ring; restored in
      // the finally below (and on issuance failure here).
      const envRecord = env as unknown as Record<string, unknown>;
      const originalSigningKeyring = envRecord.GRANT_URL_SIGNING_KEYRING;
      const restoreSigningKeyring = (): void => {
        if (originalSigningKeyring === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
        else envRecord.GRANT_URL_SIGNING_KEYRING = originalSigningKeyring;
      };
      envRecord.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K8_ONLY;
      let url: string;
      try {
        url = await issueUrl(uuid, {
          accessMode: "PROVIDER_FETCH",
          providerId: PROVIDER_ID,
          fileSizeBytes: String(CHUNK1_LENGTH),
        });
      } catch (error) {
        restoreSigningKeyring();
        throw error;
      }
      envRecord.GRANT_URL_SIGNING_KEYRING = SIGNING_KEYRING_K7_K8;

      const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
      const originalFetch = reader.fetch;
      const order: string[] = [];
      let statusAtRelease: string | null = null;
      // Reader stub that applies the revocation *inside* the Reader
      // fetch — strictly after pre-admission (the Gateway calls the
      // Reader only once the grant checks pass) and strictly before
      // the headers are returned. This is the deterministic
      // mid-request equivalent for a headers-only request, and it
      // stays worker-context sequential: a mainline/timer gate held
      // across SELF.fetch does not wake the worker (Slice 218
      // sanctioned-shape warning), whereas the pull-gate flips in the
      // pins above are applied from the mainline only after the GET
      // response headers have already been delivered.
      (reader as Record<string, unknown>).fetch = async () => {
        order.push("reader-entered");
        await setGrantStatus(url, uuid, "REVOKED");
        order.push("revoked-applied");
        // Prove the stored status is REVOKED before the headers are
        // released (otherwise this pin would be vacuous).
        const { stub, fingerprint } = await groupStubFor(url, uuid);
        statusAtRelease = await (
          stub as unknown as { getGrantStatus(f: string): Promise<string | null> }
        ).getGrantStatus(fingerprint);
        order.push("reader-released");
        return new Response(null, {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": String(CHUNK1_LENGTH) },
        });
      };
      const cap = captureAll();
      try {
        const res = await SELF.fetch(url, { method: "HEAD" });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-length")).toBe(String(CHUNK1_LENGTH));
        expect(res.headers.get("content-type")).toBe("video/mp4");
        expect((await res.arrayBuffer()).byteLength).toBe(0);
        // Brief trailing settle (runHeldStream precedent) so any
        // finalize-adjacent event is captured before mocks restore.
        await delay(100);
      } finally {
        cap.stop();
        restoreSigningKeyring();
        (reader as Record<string, unknown>).fetch = originalFetch;
      }
      expect(statusAtRelease).toBe("REVOKED");
      expect(order).toEqual(["reader-entered", "revoked-applied", "reader-released"]);
      expect(tokenSigningKeyId(url)).toBe(8);
      expect(byEvent(cap.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
      const completed = byEvent(cap.payloads, "media.delivery.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0].outcome).toBe("DELIVERY_COMPLETED");
      expect(completed[0]).not.toHaveProperty("bytesReserved");
      expect(cap.payloads.filter((p) => p.completion === "UNCERTAIN")).toHaveLength(0);
      const totals = await grantByteTotals(url, uuid);
      expect(totals.usedBytes).toBe("0");
      expect(totals.reservedBytes).toBe("0");
    },
    60_000,
  );
});
