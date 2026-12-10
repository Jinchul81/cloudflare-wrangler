// Slice 70 (Slice 59 follow-up, Slice 50 G6): structure the two
// remaining unstructured console.error failure sites in src/index.ts:
//   - byte-settlement catch in finalizeOnce
//     (was: console.error("[Gateway] byte settlement failed", e))
//   - heartbeat failure handler onHeartbeatFailure
//     (was: console.error("[Media Gateway] heartbeat failed — cancelling stream", error))
//
// Triggers reuse existing harnesses only (no new rigs):
//   - Settlement: full SELF delivery (event-catalog/provider-error
//     pattern) with the TENANT_QUOTA namespace wrapped so
//     settleTenantBytes throws a secret-bearing error (same injection
//     point family Slice 59 used for the dispatcher branch). The
//     Grant leg and reservation legs delegate to the real DOs, so the
//     throw reaches settleBoth exactly as a production Tenant-leg
//     failure would, and the index.ts catch is the emission site.
//   - Heartbeat: dashboard (lease-bearing) SELF delivery whose
//     Reader stub returns a never-ending 8-byte stream (Reader-stub
//     pattern from event-catalog) with USER_ACCESS wrapped so the
//     heartbeat RPC throws. The heartbeat timer period is the
//     production TTL/2 = 15_000ms (DEFAULT_USER_ACCESS), so this test
//     legitimately takes ~15s; there is no shorter deterministic
//     trigger in the current wiring (heartbeat() is only invoked by
//     the interval).
//
// RED (pre-fix): capture shows the raw console.error string and NO
// structured payload for either site. GREEN (post-fix): exactly one
// allowlisted logError payload per occurrence (Slice 31 scrub via
// logError redacts the secret-bearing throw wholesale), zero raw
// marker strings, and stream/response behaviour unchanged (200 body
// intact for settlement; first chunk delivered then stream settles
// on heartbeat cancellation).
//
// Console capture distinguishes structured payload OBJECTS (the
// logError/logEvent sink shape) from raw STRING arguments (the
// pre-fix unstructured shape), per the Slice 59 harness.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef"); // 32 bytes
const TENANT = "tenant-s70";
const SECRET_MARKER = "s70-secret-marker-value";
const SETTLEMENT_EVENT = "media.settlement.byte_settlement_failed";
const HEARTBEAT_EVENT = "media.stream.heartbeat_failed";
const SETTLEMENT_RAW = "[Gateway] byte settlement failed";
const HEARTBEAT_RAW = "[Media Gateway] heartbeat failed";

type Call = { method: "log" | "warn" | "error"; args: unknown[] };
type Payload = Record<string, unknown>;

/** Capture every console.* call (objects AND raw strings). */
function captureAll(): { calls: Call[]; stop: () => void } {
  const calls: Call[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
    }),
  );
  return { calls, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

/** Structured payload objects only (logger sink shape) — raw strings excluded. */
function payloads(calls: Call[], event: string): Payload[] {
  const out: Payload[] = [];
  for (const c of calls) {
    for (const a of c.args) {
      if (a && typeof a === "object" && (a as Payload).event === event) out.push(a as Payload);
    }
  }
  return out;
}

/** Raw-string console calls containing the pre-fix marker (unstructured shape). */
function rawMarkerCalls(calls: Call[], marker: string): Call[] {
  return calls.filter((c) => c.args.some((a) => typeof a === "string" && a.includes(marker)));
}

function expectClean(payload: Payload, extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, SECRET_MARKER, ORIGINAL_KEY, "token=", ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

async function waitForCondition(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------
// Namespace wrap harness (Slice 44 OWNER_MEDIA getByName precedent):
// delegate every method to the real DO stub except the injected
// failure, so all surrounding Gateway behaviour stays real.
// ---------------------------------------------------------------------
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

// ---------------------------------------------------------------------
// Grant issuance (event-catalog pattern, verbatim secrets/helpers)
// ---------------------------------------------------------------------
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
    mediaFileId: "media-s70", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s70",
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

describe("Slice 70 index.ts failure logs — byte settlement catch", () => {
  it("tenant-leg settle throws on delivery completion -> exactly one media.settlement.byte_settlement_failed (logError, scrubbed), zero raw string, HTTP 200 body unchanged", async () => {
    await putOriginal();
    const url = await issueUrl("d7000000-e29b-41d4-a716-446655440701", { accessMode: "PROVIDER_FETCH" });
    // Wrap TENANT_QUOTA: real reserve/mark/release legs, throwing settle.
    // settleBoth: Grant settle+intent (real) -> Tenant settle (THROWS)
    // -> index.ts finalizeOnce catch is the only emission site.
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
      // Finalize runs fire-and-forget after EOF; poll until the
      // structured event (GREEN) or the raw marker (RED) appears.
      await waitForCondition(
        () => payloads(cap.calls, SETTLEMENT_EVENT).length > 0 || rawMarkerCalls(cap.calls, SETTLEMENT_RAW).length > 0,
        5_000,
      );
    } finally {
      cap.stop();
      restoreTenant();
    }
    // Behaviour unchanged: settlement failure happens after the body
    // was fully delivered; status/body are exactly the pre-fix ones.
    expect(res!.status).toBe(200);
    expect(new Uint8Array(body!)).toEqual(ORIGINAL_BODY);
    // GREEN: exactly one allowlisted structured payload.
    const events = payloads(cap.calls, SETTLEMENT_EVENT);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("BYTE_SETTLEMENT_FAILED");
    expect(events[0].errorCode).toBe("BYTE_SETTLEMENT_FAILED");
    expect(typeof events[0].reservationId).toBe("string");
    expect((events[0].reservationId as string).length).toBeGreaterThan(0);
    expect(typeof events[0].requestId).toBe("string");
    expect(events[0].deliveryId).toBe(events[0].requestId);
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].deliveryVersion).toBe(2);
    expect(events[0].status).toBe(200);
    expect(events[0].bytesForwarded).toBe("32");
    expect(events[0].completion).toBe("COMPLETED");
    // Slice 31 scrub via logError: secret-bearing message redacted wholesale.
    expect(events[0].errorMessage).toBe("[redacted]");
    expectClean(events[0], [url]);
    // Zero raw unstructured calls of the pre-fix shape.
    expect(rawMarkerCalls(cap.calls, SETTLEMENT_RAW)).toHaveLength(0);
    expect(rawMarkerCalls(cap.calls, HEARTBEAT_RAW)).toHaveLength(0);
  });
});

describe("Slice 70 index.ts failure logs — heartbeat catch", () => {
  it(
    "heartbeat RPC throws mid-stream -> exactly one media.stream.heartbeat_failed (logError, scrubbed), zero raw string, stream cancelled",
    async () => {
      await putOriginal();
      const url = await issueUrl("d7000000-e29b-41d4-a716-446655440702", {
        accessMode: "DASHBOARD_PREVIEW",
        authenticatedUserId: "user-s70-hb",
        fileSizeBytes: "16",
      });
      let phase = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((r) => { openGate = r; });
      const source = new ReadableStream<Uint8Array>({
        pull(c) {
          if (phase === 0) {
            phase = 1;
            c.enqueue(new TextEncoder().encode("chunk-70"));
            return;
          }
          if (phase === 1) {
            phase = 2;
            return gate.then(() => {
              try {
                c.enqueue(new TextEncoder().encode("chunk-99"));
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
      // Wrap USER_ACCESS: real session/lease/release legs, throwing heartbeat.
      const restoreUserAccess = patchNamespace(
        (env as unknown as { USER_ACCESS: unknown }).USER_ACCESS,
        (real) => ({
          consumeDashboardSessionToken: (...a: unknown[]) => real.consumeDashboardSessionToken(...a),
          acquireDashboardStreamLease: (...a: unknown[]) => real.acquireDashboardStreamLease(...a),
          releaseLease: (...a: unknown[]) => real.releaseLease(...a),
          authorizeDashboardAccess: (...a: unknown[]) => real.authorizeDashboardAccess(...a),
          getState: (...a: unknown[]) => real.getState(...a),
          heartbeat: async () => {
            throw new Error(`heartbeat rpc failed token=${SECRET_MARKER}`);
          },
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
        expect(new TextDecoder().decode(first.value)).toBe("chunk-70");
        // Pending second read: settles only when heartbeat fail-closed
        // cancels the upstream (error) or the stream otherwise ends.
        const secondPromise = streamReader
          .read()
          .then((v) => ({ kind: v.done ? "done" : "value" }),
            () => ({ kind: "error" }));
        // Heartbeat interval is TTL/2 = 15s; poll generously for the
        // structured event (GREEN) or the raw marker (RED).
        const seen = await waitForCondition(
          () => payloads(cap.calls, HEARTBEAT_EVENT).length > 0 || rawMarkerCalls(cap.calls, HEARTBEAT_RAW).length > 0,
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
      // Behaviour unchanged: fail-closed cancellation settles the
      // pending read (error/done — never a timeout, never more bytes).
      expect(secondState).not.toBe("timeout");
      expect(["error", "done"]).toContain(secondState);
      // GREEN: exactly one allowlisted structured payload.
      const events = payloads(cap.calls, HEARTBEAT_EVENT);
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("HEARTBEAT_FAILED");
      expect(events[0].errorCode).toBe("HEARTBEAT_FAILED");
      expect(typeof events[0].reservationId).toBe("string");
      expect((events[0].reservationId as string).length).toBeGreaterThan(0);
      expect(typeof events[0].requestId).toBe("string");
      expect(events[0].deliveryId).toBe(events[0].requestId);
      expect(events[0].tenantRef).toBe(TENANT);
      expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
      expect(events[0].deliveryVersion).toBe(2);
      expect(events[0].status).toBe(200);
      expect(events[0].errorMessage).toBe("[redacted]");
      expectClean(events[0], [url]);
      expect(rawMarkerCalls(cap.calls, HEARTBEAT_RAW)).toHaveLength(0);
      expect(rawMarkerCalls(cap.calls, SETTLEMENT_RAW)).toHaveLength(0);
      // Selectivity: settlement after cancellation succeeded (real
      // legs), so no byte-settlement failure event accompanies it.
      expect(payloads(cap.calls, SETTLEMENT_EVENT)).toHaveLength(0);
    },
    45_000,
  );
});
