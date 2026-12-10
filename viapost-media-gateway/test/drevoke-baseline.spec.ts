// Slice 218 — D-REVOKE pre-implementation baseline characterization
// (AUDIT-FIRST, TEST-ONLY; zero src edits).
//
// HONEST SCOPE: these tests pin TODAY'S true behavior as regression anchors
// for the future D-REVOKE interruption mechanism (Slice 215 Option A,
// contract media-delivery-v2 §4.2). They do NOT assert mid-stream
// interruption, because that behavior does not exist yet:
//   - Grant status is checked exactly once, pre-admission
//     (src/index.ts:378-381: REVOKED/SUSPENDED -> 403 +
//     media.grant.revoked_attempted), before any accessMode logic.
//   - The only mid-stream abort primitive is Dashboard-lease heartbeat
//     fail-closed (src/index.ts:838-896 -> cancelUpstream at :856;
//     src/services/stream-wrap.ts:112-119). Provider/Bearer streams have
//     no mid-stream check of any kind, and even Dashboard heartbeat
//     re-validates the LEASE, never the grant status.
// Asserting mid-stream Provider/Bearer/Dashboard grant-revoke (or
// emergency KID-revoke) interruption here would be RED-by-design
// fabrication; those cells are mechanism-blocked and are recorded in the
// Slice 218 report instead of being pinned.
//
// Cells pinned HERE (verified missing by audit grep — see report):
//   1-2. Pre-admission SUSPENDED rejection for DASHBOARD_PREVIEW and
//        BEARER_DIRECT. (REVOKED x3 modes + SUSPENDED Provider are already
//        pinned in test/revoked-grant-event.spec.ts; not duplicated.)
//   3.   Natural-expiry non-interruption (§4.2 negative): a Provider
//        stream already admitted keeps delivering after the stored grant
//        status becomes EXPIRED mid-stream. Pins the "EXPIRED = continue"
//        decision the future predicate must preserve. (Pre-admission
//        EXPIRED -> 410 is pinned in test/error-mapping.spec.ts.)
//   4.   Normal-rotation non-interruption (§4.2 negative): a Provider
//        stream already admitted under signing key 7 keeps delivering
//        after the signing keyring rotates mid-stream (key 8 added, key 7
//        retained and NOT revoked). Pins "retained-key rotation =
//        continue". (Pre-admission old-token verify under a retained key
//        is pinned in test/keyring-revocation.spec.ts.)
//
// NOT pinned here (already covered; duplication avoided):
//   - cancelUpstream unit primitive: test/stream-wrap.spec.ts
//     (abort-once + idempotent).
//   - Dashboard heartbeat-throws -> stream cancelled + exactly one
//     media.stream.heartbeat_failed: test/index-failure-logs.spec.ts and
//     test/event-payload-exactness.spec.ts.
//
// Slice 224 (TEST-ONLY): the one sub-path Slice 218 left unpinned —
// Dashboard heartbeat RETURNS NULL (lease expired/max-duration,
// src/index.ts:883-885 -> onHeartbeatFailure -> cancelUpstream) — now
// has a dedicated integration pin at the end of this file. It reuses the
// throw-path harness shape (USER_ACCESS namespace wrap + never-ending
// Reader stub; heartbeat interval is TTL/2 = 15s, same wall-clock the
// throw-path pins already accept) with heartbeat stubbed to return null
// instead of throwing. The distinguishing assertion is errorMessage:
// the null branch's internal Error("lease-expired-or-max-duration")
// survives the logError scrub verbatim (logger.ts UNSAFE regex does not
// match it), unlike the throw path's "[redacted]".
//
// Harness pattern copy-adapted from test/revoked-grant-event.spec.ts
// (issuance + out-of-band setGrantStatus + console capture) and
// test/index-failure-logs.spec.ts (controlled MEDIA_READER stub stream).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
// vitest.config.mts GRANT_URL_SIGNING_KEYRING binding: { 7: SIGNING_SECRET }.
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const ROTATED_SIGNING_SECRET = "test-signing-secret-rotated-at-least-32-bytes-02";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-s218-drevoke-baseline";
const PROVIDER_ID = "provider-slice218";
const EVENT = "media.grant.revoked_attempted";
const HEARTBEAT_EVENT = "media.stream.heartbeat_failed";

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

// Env mutation precedent: test/revocation-event.spec.ts (envRecord +
// restore in afterEach). The rotation test restores in finally AND here.
const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_SIGNING_KEYRING: unknown = envRecord.GRANT_URL_SIGNING_KEYRING;
function restoreSigningKeyring(): void {
  if (ORIGINAL_SIGNING_KEYRING === undefined) delete envRecord.GRANT_URL_SIGNING_KEYRING;
  else envRecord.GRANT_URL_SIGNING_KEYRING = ORIGINAL_SIGNING_KEYRING;
}
afterEach(() => {
  vi.restoreAllMocks();
  restoreSigningKeyring();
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

// Slice 224 helpers, copy-adapted from test/index-failure-logs.spec.ts
// (the proven Dashboard heartbeat harness family): condition polling
// instead of a blind sleep, and a namespace wrap that delegates every
// real DO method except the one injected failure.
async function waitForCondition(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
    mediaFileId: "media-s218-drevoke-baseline", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s218-drevoke-baseline",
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

/** Out-of-band grant status flip (test-only DO setter; pattern from test/revoked-grant-event.spec.ts). */
async function setGrantStatus(url: string, uuid: string, status: string): Promise<void> {
  const token = new URL(url).pathname.split("/")[1];
  const payload = base64UrlDecode(token);
  const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
  const [, shardId, groupId] = text.split("/");
  const fp = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
  const stub = env.GRANT_GROUP.getByName(`v2:s${shardId}:g${groupId}`) as unknown as {
    setGrantStatus(f: string, status: string): Promise<boolean>;
  };
  expect(typeof stub.setGrantStatus).toBe("function");
  expect(await stub.setGrantStatus(fp, status)).toBe(true);
}

describe("Slice 218 D-REVOKE baseline — pre-admission SUSPENDED (missing mode cells)", () => {
  it("SUSPENDED dashboard grant -> HTTP 403 GRANT_SUSPENDED + exactly one media.grant.revoked_attempted (DASHBOARD_PREVIEW, no providerId)", async () => {
    await putOriginal();
    const uuid = "e2188400-e29b-41d4-a716-446655440218";
    const url = await issueUrl(uuid, {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-slice218",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    await setGrantStatus(url, uuid, "SUSPENDED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_SUSPENDED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_SUSPENDED");
    expect(events[0].errorCode).toBe("GRANT_SUSPENDED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBeUndefined();
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });

  it("SUSPENDED bearer grant -> HTTP 403 GRANT_SUSPENDED + exactly one media.grant.revoked_attempted (BEARER_DIRECT, no providerId)", async () => {
    await putOriginal();
    const uuid = "e2188400-e29b-41d4-a716-446655440219";
    const url = await issueUrl(uuid, {
      accessMode: "BEARER_DIRECT",
    });
    await setGrantStatus(url, uuid, "SUSPENDED");
    const cap = captureAll();
    const res = await SELF.fetch(url);
    const text = await res.text().catch(() => "");
    cap.stop();
    expect(res.status).toBe(403);
    expect(JSON.parse(text) as { error: string }).toEqual({ success: false, error: "GRANT_SUSPENDED" });
    const events = byEvent(cap.payloads, EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_SUSPENDED");
    expect(events[0].errorCode).toBe("GRANT_SUSPENDED");
    expect(events[0].status).toBe(403);
    expect(events[0].accessMode).toBe("BEARER_DIRECT");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].providerId).toBeUndefined();
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });
});

// ---------------------------------------------------------------------
// Mid-stream NON-interruption pins (§4.2 negatives). Controlled Reader
// stub (index-failure-logs pattern): first chunk enqueued up front, the
// second chunk is held until the test flips status / rotates keyring
// mid-stream, then released. Provider mode is the representative
// no-lease/no-heartbeat path (Slice 215 §2d coverage gap).
// ---------------------------------------------------------------------
const PART1 = "s218-part1"; // 10 bytes
const PART2 = "s218-part2"; // 10 bytes

async function runHeldProviderStream(
  uuid: string,
  midStreamAction: (url: string) => Promise<void>,
): Promise<{ status: number; body: string; payloads: Payload[] }> {
  await putOriginal();
  const url = await issueUrl(uuid, {
    accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, fileSizeBytes: "20",
  });
  // Pull-based gated source: chunk 1 is produced on first demand;
  // chunk 2 is produced only after the test opens the gate (post-flip).
  // (Experimentally, enqueueing into this stream from the test mainline
  // or from a timer after SELF.fetch starts does not wake the
  // worker-side pump in this pool — cross-context I/O: the pump's
  // pending read is a DrainingReadResult; feeding via pull() is the
  // stream machinery's own demand path.)
  let phase = 0;
  let openGate!: () => void;
  const gate = new Promise<void>((r) => { openGate = r; });
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (phase === 0) {
        phase = 1;
        c.enqueue(new TextEncoder().encode(PART1));
        return;
      }
      if (phase === 1) {
        phase = 2;
        return gate.then(() => {
          try {
            c.enqueue(new TextEncoder().encode(PART2));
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
      headers: { "Content-Type": "video/mp4", "Content-Length": "20" },
    });
  const cap = captureAll();
  try {
    const res = await SELF.fetch(url);
    expect(res.status).toBe(200);
    const streamReader = res.body!.getReader();
    const first = await streamReader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe(PART1);
    // Stream is admitted and in flight: apply the mid-stream change,
    // then release the held chunk and let the transfer complete.
    await midStreamAction(url);
    openGate();
    let body = PART1;
    for (;;) {
      const next = await streamReader.read();
      if (next.done) break;
      body += new TextDecoder().decode(next.value);
    }
    return { status: res.status, body, payloads: cap.payloads };
  } finally {
    cap.stop();
    (reader as Record<string, unknown>).fetch = originalFetch;
    openGate();
  }
}

describe("Slice 218 D-REVOKE baseline — mid-stream non-interruption (§4.2 negatives, Provider)", () => {
  it(
    "natural expiry mid-stream: stored grant status flips to EXPIRED after admission -> Provider stream completes uninterrupted (full body, zero revoked_attempted / heartbeat_failed)",
    async () => {
      const uuid = "e2188400-e29b-41d4-a716-446655440220";
      const { status, body, payloads } = await runHeldProviderStream(uuid, async (url) => {
        // Natural-expiry state reached mid-stream: stored status EXPIRED
        // (the same state resolveGrant's lazy flip / the DO alarm produce
        // past expiresAt). §4.2: natural expiry never interrupts.
        await setGrantStatus(url, uuid, "EXPIRED");
      });
      expect(status).toBe(200);
      expect(body).toBe(PART1 + PART2);
      expect(byEvent(payloads, EVENT)).toHaveLength(0);
      expect(byEvent(payloads, HEARTBEAT_EVENT)).toHaveLength(0);
    },
    30_000,
  );

  it(
    "normal rotation mid-stream: signing keyring gains key 8 while in-flight key 7 is retained (not revoked) -> Provider stream completes uninterrupted (full body, zero revoked_attempted / heartbeat_failed)",
    async () => {
      const uuid = "e2188400-e29b-41d4-a716-446655440221";
      const { status, body, payloads } = await runHeldProviderStream(uuid, async () => {
        envRecord.GRANT_URL_SIGNING_KEYRING = JSON.stringify({
          7: SIGNING_SECRET,
          8: ROTATED_SIGNING_SECRET,
        });
      });
      expect(status).toBe(200);
      expect(body).toBe(PART1 + PART2);
      expect(byEvent(payloads, EVENT)).toHaveLength(0);
      expect(byEvent(payloads, HEARTBEAT_EVENT)).toHaveLength(0);
    },
    30_000,
  );
});

// ---------------------------------------------------------------------
// Slice 224 — Dashboard heartbeat null-return pin (the sub-path Slice
// 218 flagged as unpinned). Real UserAccessDO.heartbeat returns null
// when the lease row is missing/released, past maxDuration, or expired
// (src/durable-objects/user-access.ts:256-259); heartbeatDashboardLease
// maps that to null (src/services/user-access-service.ts:107-108); the
// worker then fails closed (src/index.ts:883-885 ->
// onHeartbeatFailure :838-857 -> cancelUpstream :856).
//
// Drive: USER_ACCESS namespace wrap (index-failure-logs precedent) with
// every real leg delegated and ONLY heartbeat stubbed to return null —
// the same injection point the throw-path pins use, so the null travels
// the real service mapping into the real index.ts branch. No lease TTL
// exists to shorten (streamLeaseTtlMs is a code constant, 30_000:
// user-access.ts:26; interval = TTL/2 at index.ts:896), so the first
// tick lands at ~15s — identical wall-clock to the existing throw-path
// pins, no new sleeps beyond what they already accept. The Reader stub
// is never-ending (one 8-byte chunk, then open) so the stream is still
// in flight when the heartbeat tick fires; the worker must end it.
//
// Distinguishing assertion: errorMessage === "lease-expired-or-max-duration".
// The null branch constructs that internal Error (index.ts:884); the
// logError scrub (observability/logger.ts:144-160) preserves it verbatim
// because it matches no unsafe pattern — unlike the throw path, whose
// secret-bearing message is replaced wholesale with "[redacted]". This
// pins that THIS branch (not throw/deadline/budget) fired.
// ---------------------------------------------------------------------
describe("Slice 224 — Dashboard heartbeat null-return (lease expired/max-duration)", () => {
  it(
    "heartbeat returns null mid-stream -> stream cancelled (pending read settles error/done, no body completion) + exactly one media.stream.heartbeat_failed (errorMessage lease-expired-or-max-duration)",
    async () => {
      await putOriginal();
      const uuid = "e2248400-e29b-41d4-a716-446655440224";
      const url = await issueUrl(uuid, {
        accessMode: "DASHBOARD_PREVIEW",
        authenticatedUserId: "user-s224-hb-null",
        fileSizeBytes: "16",
      });
      let phase = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((r) => { openGate = r; });
      const source = new ReadableStream<Uint8Array>({
        pull(c) {
          if (phase === 0) {
            phase = 1;
            c.enqueue(new TextEncoder().encode("chunk224"));
            return;
          }
          if (phase === 1) {
            phase = 2;
            return gate.then(() => {
              try {
                c.enqueue(new TextEncoder().encode("chunk999"));
                c.close();
              } catch { /* cancelled */ }
            });
          }
        },
        cancel() { phase = 99; },
      });
      const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
      const originalFetch = reader.fetch;
      (reader as Record<string, unknown>).fetch = async () =>
        new Response(source, {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": "16" },
        });
      // Wrap USER_ACCESS: real session/lease/release legs, null heartbeat.
      const restoreUserAccess = patchNamespace(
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
      const cap = captureAll();
      let secondState: string = "pending";
      try {
        const res = await SELF.fetch(url);
        expect(res.status).toBe(200);
        const streamReader = res.body!.getReader();
        const first = await streamReader.read();
        expect(first.done).toBe(false);
        expect(new TextDecoder().decode(first.value)).toBe("chunk224");
        // Pending second read: settles only when heartbeat fail-closed
        // cancels the upstream (error) or the stream otherwise ends.
        const secondPromise = streamReader
          .read()
          .then((v) => ({ kind: v.done ? "done" : "value" }),
            () => ({ kind: "error" }));
        // Heartbeat interval is TTL/2 = 15s; poll generously for the event.
        const seen = await waitForCondition(
          () => byEvent(cap.payloads, HEARTBEAT_EVENT).length > 0,
          30_000,
        );
        expect(seen).toBe(true);
        openGate();
        const second = await Promise.race([
          secondPromise,
          delay(5_000).then(() => ({ kind: "timeout" })),
        ]);
        secondState = second.kind;
        // Let the fire-and-forget finalize (settle+release) land so the
        // settlement-absence assertion below is not racing it.
        await delay(500);
        await streamReader.cancel().catch(() => undefined);
      } finally {
        cap.stop();
        restoreUserAccess();
        (reader as Record<string, unknown>).fetch = originalFetch;
        openGate();
      }
      // Fail-closed cancellation: pending read settles error/done —
      // never a timeout, never more bytes (no body completion).
      expect(secondState).not.toBe("timeout");
      expect(["error", "done"]).toContain(secondState);
      // Exactly one structured heartbeat_failed event for the null branch.
      const events = byEvent(cap.payloads, HEARTBEAT_EVENT);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("HEARTBEAT_FAILED");
      expect(events[0].errorCode).toBe("HEARTBEAT_FAILED");
      expect(events[0].errorMessage).toBe("lease-expired-or-max-duration");
      expect(typeof events[0].reservationId).toBe("string");
      expect((events[0].reservationId as string).length).toBeGreaterThan(0);
      expect(typeof events[0].requestId).toBe("string");
      expect(events[0].deliveryId).toBe(events[0].requestId);
      expect(events[0].tenantRef).toBe(TENANT);
      expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
      expect(events[0].deliveryVersion).toBe(2);
      expect(events[0].status).toBe(200);
      expect(events[0].providerId).toBeUndefined();
      expectClean(events[0], [url]);
      // Selectivity: settlement after cancellation succeeded (real
      // legs), so no byte-settlement failure event accompanies it.
      expect(byEvent(cap.payloads, "media.settlement.byte_settlement_failed")).toHaveLength(0);
    },
    45_000,
  );
});
