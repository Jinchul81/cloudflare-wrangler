// B13 (P0-11): emergency signing-key response — active stream interruption
// & re-issuance under a remaining active KID.
//
// Two distinct revocation mechanisms are exercised (do not conflate):
//  1. RevocationStoreDO.revokeKey(kid) — the singleton DO consulted by the
//     mid-stream `shouldInterrupt` predicate in src/index.ts, bound to the
//     stream's own verified signingKeyId. A held stream signed under the
//     revoked KID must abort at the next chunk boundary (outcome
//     KID_REVOKED, crossing chunk dropped whole), while a held stream
//     signed under a different, unrevoked KID completes uninterrupted.
//     Both V1 and V2 (GRANT_TOKEN_FORMAT="v2") tokens must behave this way
//     (V2's signingKeyId comes from the verified payload).
//  2. GRANT_URL_SIGNING_REVOKED_KEY_IDS env revocation — excluded at the
//     keyring layer (B12): tokens signed under the revoked KID fail
//     admission with 401, while fresh issuance picks the remaining active
//     key and serves 200.
//
// Ordering note: RevocationStoreDO is a persistent singleton, so each KID
// is revoked at most once and tests must not assume a KID revoked by an
// earlier test is still live. Distinct KID pairs per scenario:
//   V1 interrupt:      KID 7  revoked mid-stream (default test ring kid)
//   V2 selectivity:    KID 10 stream survives revoking KID 9 mid-stream
//   V2 interrupt:      KID 11 revoked mid-stream
// Held-stream harness copy-adapted from test/drevoke-interrupt.spec.ts
// (pull-gated Reader stub, console capture), trimmed to the B13 contract.
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { env, SELF, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SECRET_A = "test-signing-secret-at-least-32-bytes-long-0001";
const SECRET_B = "test-signing-secret-rotated-at-least-32-bytes-02";
const SECRET_C = "test-signing-secret-third-at-least-32-bytes-003";
const SECRET_D = "test-signing-secret-fourth-at-least-32-bytes-04";
const KEY_ID = "viapost-prod-2026-01";
const OBJECT_KEY = "user/t/b13-interruption.mp4";
const BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-b13";
const PROVIDER_ID = "provider-b13";
const REVOKED_INTERRUPTED_EVENT = "media.delivery.revoked_interrupted";

const CHUNK1_LENGTH = 1024 * 1024; // == default revocation poll byte trigger
const GATE_HOLD_MS = 1100; // > default revocation poll time trigger (1000 ms)

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// --- RevocationStoreDO stub (drevoke-interrupt idiom) --------------------
type RevocationStoreStub = {
  revokeKey(keyId: number): Promise<{ revoked: true }>;
  isKeyRevoked(keyId: number): Promise<boolean>;
};
function revocationStoreStub(): RevocationStoreStub {
  const namespace = (env as unknown as { REVOCATION_STORE?: { getByName(n: string): RevocationStoreStub } }).REVOCATION_STORE;
  expect(namespace).toBeDefined();
  return namespace!.getByName("global");
}
async function revokeKid(keyId: number): Promise<void> {
  const stub = revocationStoreStub();
  expect(typeof stub.revokeKey).toBe("function");
  expect(await stub.revokeKey(keyId)).toEqual({ revoked: true });
  expect(await stub.isKeyRevoked(keyId)).toBe(true);
}

// --- Backend-signed Ensure (B12 idiom) -----------------------------------
async function signEnsure(uuid: string, expiresAt: string): Promise<Request> {
  const rawBody = JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: `media-${uuid.slice(-4)}`,
    r2ObjectKey: OBJECT_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "32",
    contentType: "video/mp4",
    etag: null,
    expiresAt,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-b13",
    generation: 1,
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": uuid },
    body: rawBody,
  });
}

function fetchWithEnv(req: Request, overrides: Record<string, string> = {}): Promise<Response> {
  const envArg = { ...env, ...overrides } as unknown as GatewayEnv;
  return worker.fetch(req, envArg, createExecutionContext());
}

async function ensureOk(uuid: string, overrides: Record<string, string> = {}): Promise<string> {
  const req = await signEnsure(uuid, new Date(Date.now() + 3600_000).toISOString());
  const res = await fetchWithEnv(req, overrides);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { url: string };
  expect(body.url).toBeTruthy();
  return body.url;
}

// --- Held-stream driver (SELF + pull-gated Reader stub) ------------------
type HeldOpts = {
  issueRing: string;
  streamRing: string;
  formatV2: boolean;
  revokeKidId: number;
};
type HeldResult = {
  status: number;
  receivedBody: Uint8Array;
  terminal: "completed" | "error" | "done";
  payloads: Payload[];
  url: string;
};

async function issueViaSelf(uuid: string, opts: HeldOpts): Promise<string> {
  const envRecord = env as unknown as Record<string, unknown>;
  const savedRing = envRecord.GRANT_URL_SIGNING_KEYRING;
  const savedFormat = envRecord.GRANT_TOKEN_FORMAT;
  envRecord.GRANT_URL_SIGNING_KEYRING = opts.issueRing;
  if (opts.formatV2) envRecord.GRANT_TOKEN_FORMAT = "v2";
  try {
    const total = CHUNK1_LENGTH + 16;
    const base = JSON.parse(JSON.stringify({
      idempotencyKey: uuid, uuid, mediaFileId: `media-${uuid.slice(-4)}`, r2ObjectKey: OBJECT_KEY,
      deliveryFileName: "video.mp4", fileSizeBytes: String(total), contentType: "video/mp4", etag: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(), accessMode: "PROVIDER_FETCH",
      methods: ["GET", "HEAD"], deliveryId: "delivery-b13", generation: 1, tenantId: TENANT,
      platformPolicyRevision: 1, tenantPolicyVersion: 1, providerId: PROVIDER_ID,
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    })) as Record<string, unknown>;
    const rawBody = JSON.stringify(base);
    const ts = String(Math.floor(Date.now() / 1000));
    const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
    const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
    const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", "/_internal/v1/grants/ensure", uuid, hex].join("\n");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
    const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
    const req = new Request("https://media.viapost.net/_internal/v1/grants/ensure", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": uuid },
      body: rawBody,
    });
    const res = await SELF.fetch(req);
    expect(res.status).toBe(200);
    return ((await res.json()) as { url: string }).url;
  } finally {
    if (savedRing === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
    else envRecord.GRANT_URL_SIGNING_KEYRING = savedRing;
    if (savedFormat === undefined) delete envRecord.GRANT_TOKEN_FORMAT;
    else envRecord.GRANT_TOKEN_FORMAT = savedFormat;
  }
}

async function runHeldStream(uuid: string, opts: HeldOpts): Promise<HeldResult> {
  const chunk1 = new Uint8Array(CHUNK1_LENGTH).fill(0x61);
  const chunk2 = new Uint8Array(16).fill(0x62);
  const totalLength = chunk1.length + chunk2.length;
  const url = await issueViaSelf(uuid, opts);

  const envRecord = env as unknown as Record<string, unknown>;
  const savedRing = envRecord.GRANT_URL_SIGNING_KEYRING;
  envRecord.GRANT_URL_SIGNING_KEYRING = opts.streamRing;

  let phase = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((r) => { openGate = r; });
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) { phase = 1; c.enqueue(chunk1); return; }
      if (phase === 1) {
        phase = 2;
        return gate.then(() => {
          try { c.enqueue(chunk2); c.close(); } catch { /* reader cancelled */ }
        });
      }
    },
    cancel() { phase = 99; },
  });
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const originalFetch = reader.fetch;
  (reader as Record<string, unknown>).fetch = async () =>
    new Response(source, { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": String(totalLength) } });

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
    while (receivedLength < chunk1.length && ended === null) {
      try {
        const next = await streamReader.read();
        if (next.done) { ended = "done"; break; }
        receivedChunks.push(next.value);
        receivedLength += next.value.length;
      } catch { ended = "error"; break; }
    }
    if (ended === null) {
      await revokeKid(opts.revokeKidId);
      await delay(GATE_HOLD_MS);
      openGate();
      for (;;) {
        try {
          const next = await streamReader.read();
          if (next.done) { ended = "done"; break; }
          receivedChunks.push(next.value);
          receivedLength += next.value.length;
        } catch { ended = "error"; break; }
      }
    }
    await delay(100);
  } finally {
    cap.stop();
    (reader as Record<string, unknown>).fetch = originalFetch;
    if (savedRing === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
    else envRecord.GRANT_URL_SIGNING_KEYRING = savedRing;
    openGate();
    if (streamReader) { try { await streamReader.cancel().catch(() => undefined); } catch { /* settled */ } }
  }
  const receivedBody = new Uint8Array(receivedLength);
  let offset = 0;
  for (const part of receivedChunks) { receivedBody.set(part, offset); offset += part.length; }
  const terminal: HeldResult["terminal"] =
    ended === "error" ? "error" : ended === "done" && receivedLength === totalLength ? "completed" : "done";
  return { status, receivedBody, terminal, payloads: cap.payloads, url };
}

function expectKidInterrupted(result: HeldResult, chunk1Length: number): void {
  expect(result.status).toBe(200);
  expect(result.receivedBody.length).toBe(chunk1Length);
  expect(result.receivedBody.every((b) => b === 0x61)).toBe(true);
  expect(["error", "done"]).toContain(result.terminal);
  const events = byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT);
  expect(events).toHaveLength(1);
  expect(events[0].outcome).toBe("KID_REVOKED");
  expect(events[0].completion).toBe("REVOKED");
  // B29: full-size accounting
  expect(events[0].bytesForwarded).toBe(String(chunk1Length + 16));
  expect(JSON.stringify(events[0])).not.toContain(result.url);
}

describe("B13 emergency key response: active stream interruption & re-issuance", () => {
  beforeAll(async () => {
    const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
    await bucket.put(OBJECT_KEY, BODY, { httpMetadata: { contentType: "video/mp4" } });
  });

  it("V1: held stream signed under KID 7 is interrupted mid-stream when KID 7 is revoked in RevocationStoreDO", async () => {
    const ring = JSON.stringify({ 7: SECRET_A, 8: SECRET_B });
    const result = await runHeldStream("b1300000-0000-4000-8000-000000001301", {
      issueRing: JSON.stringify({ 7: SECRET_A }),
      streamRing: ring,
      formatV2: false,
      revokeKidId: 7,
    });
    expectKidInterrupted(result, CHUNK1_LENGTH);
    const store = revocationStoreStub();
    expect(await store.isKeyRevoked(7)).toBe(true);
    expect(await store.isKeyRevoked(8)).toBe(false);
  }, 60_000);

  it("V2 selectivity: held stream signed under unrevoked KID 10 completes cleanly when KID 9 is revoked mid-stream", async () => {
    const result = await runHeldStream("b1300000-0000-4000-8000-000000001302", {
      issueRing: JSON.stringify({ 10: SECRET_B }),
      streamRing: JSON.stringify({ 9: SECRET_A, 10: SECRET_B }),
      formatV2: true,
      revokeKidId: 9,
    });
    const expected = new Uint8Array(CHUNK1_LENGTH + 16);
    expected.fill(0x61, 0, CHUNK1_LENGTH);
    expected.fill(0x62, CHUNK1_LENGTH);
    expect(result.status).toBe(200);
    expect(result.terminal).toBe("completed");
    expect(bytesEqual(result.receivedBody, expected)).toBe(true);
    expect(byEvent(result.payloads, REVOKED_INTERRUPTED_EVENT)).toHaveLength(0);
    const store = revocationStoreStub();
    expect(await store.isKeyRevoked(9)).toBe(true);
    expect(await store.isKeyRevoked(10)).toBe(false);
  }, 60_000);

  it("V2: held stream signed under KID 11 is interrupted mid-stream when KID 11 is revoked in RevocationStoreDO", async () => {
    const result = await runHeldStream("b1300000-0000-4000-8000-000000001303", {
      issueRing: JSON.stringify({ 11: SECRET_C }),
      streamRing: JSON.stringify({ 11: SECRET_C, 12: SECRET_D }),
      formatV2: true,
      revokeKidId: 11,
    });
    expectKidInterrupted(result, CHUNK1_LENGTH);
    const store = revocationStoreStub();
    expect(await store.isKeyRevoked(11)).toBe(true);
    expect(await store.isKeyRevoked(12)).toBe(false);
  }, 60_000);

  it("env revocation: after GRANT_URL_SIGNING_REVOKED_KEY_IDS=7, V1/V2 tokens under KID 7 return 401 and fresh issuance under remaining KID 8 serves 200", async () => {
    const ring78 = JSON.stringify({ 7: SECRET_A, 8: SECRET_B });
    const revoked7 = { GRANT_URL_SIGNING_REVOKED_KEY_IDS: "7", GRANT_URL_SIGNING_KEYRING: ring78 };

    // Tokens minted under KID 7 before the emergency revocation.
    const v1Old = await ensureOk("b1300000-0000-4000-8000-000000001304", { GRANT_URL_SIGNING_KEYRING: ring78 });
    const v2Old = await ensureOk("b1300000-0000-4000-8000-000000001305", { GRANT_URL_SIGNING_KEYRING: ring78, GRANT_TOKEN_FORMAT: "v2" });

    for (const old of [v1Old, v2Old]) {
      const denied = await fetchWithEnv(new Request(old), revoked7);
      expect(denied.status).toBe(401);
      expect(await denied.text()).not.toContain("0123456789abcdef");
    }

    // Fresh issuance now signs under the remaining active key (8) and serves.
    for (const [uuid, extra] of [
      ["b1300000-0000-4000-8000-000000001306", {}],
      ["b1300000-0000-4000-8000-000000001307", { GRANT_TOKEN_FORMAT: "v2" }],
    ] as const) {
      const url = await ensureOk(uuid, { ...revoked7, ...extra });
      const served = await fetchWithEnv(new Request(url), revoked7);
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(BODY);
    }
  }, 60_000);
});
