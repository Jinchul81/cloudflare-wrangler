// Slice 72 (code-review MINOR-2): admission reason mapping hardening pins.
//
// Slice 47 closed the DO-reason -> errorCode mapping at the single
// media.admission.rejected emit site, but only CONCURRENCY_LIMIT was
// asserted E2E (admission-rejected-event.spec.ts); the provider-error
// (e) stub returned QUOTA_EXCEEDED without asserting errorCode, and the
// unknown-reason fallback was unpinned. The five reason literals also
// lived in two places (index.ts comparison chain vs untyped
// `reason: string` in owner-media.ts), so a DO-side rename could drift
// silently. Slice 267: the inventory extended to the 6th code
// MEDIA_DELETION_FENCED (Slice 259 / W3, owner-media.ts:22) — it passes
// through as errorCode like the others but maps to HTTP 410, not 429
// (index.ts admissionHttpStatus), so the table below pins per-reason
// status instead of a blanket 429.
//
// This slice (behavior-preserving):
//   - owner-media.ts exports the single source of truth:
//     ADMISSION_REJECTION_REASONS (const array) +
//     ADMISSION_REJECTION_REASON_SET (membership) +
//     AdmissionRejectionReason (narrowed union used by AdmissionResult).
//   - index.ts consumes the shared set (membership -> pass-through,
//     unknown/missing -> ADMISSION_REJECTED generic).
//   - HTTP body remains byte-identical: raw reason still returned
//     (jsonError(429, admitted.reason ?? "ADMISSION_REJECTED")).
//
// Pins here stub the OWNER_MEDIA DO return (same technique as
// provider-error-event.spec.ts (e): getByName monkey-patch returning
// REJECTED with an arbitrary reason) because most DO reasons
// are HTTP-unreachable through the real Gateway caller (hardcoded
// ACTIVE / 0 / 0 / dailyLimitBytes:null) and the unknown reason is
// unreachable without a stub. This pins the Gateway translation site
// only; it does NOT claim a reachable DO rejection reason.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { ADMISSION_REJECTION_REASONS, ADMISSION_REJECTION_REASON_SET } from "../src/durable-objects/owner-media";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const WRONG_SECRET = "wrong-secret-wrong-secret-wrong-00000";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-admission-72";
const PROVIDER_ID = "provider-slice72";
const UNKNOWN_REASON = "SOME_FUTURE_REASON";

// The DO reason inventory (owner-media.ts admit()), as literals — NOT
// derived from the exported const, so a drift in the shared set fails.
const EXPECTED_REASONS = [
  "ALREADY_SETTLED",
  // Slice 267: drain-added 6th code (Slice 259), second in admit() order.
  "MEDIA_DELETION_FENCED",
  "GRANT_NOT_ACTIVE",
  "METADATA_MISMATCH",
  "CONCURRENCY_LIMIT",
  "QUOTA_EXCEEDED",
] as const;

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

async function sign(path: string, method: string, idem: string, rawBody: string, secret = BACKEND_SECRET): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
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
    mediaFileId: "media-slice72", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-slice72",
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

/**
 * Provider-mode fetch with the OWNER_MEDIA DO return stubbed to
 * REJECTED with `reason` (provider-error (e) technique: monkey-patch
 * the namespace getByName, restore in finally). Returns the raw HTTP
 * text/status and every captured log payload.
 */
async function stubbedRejection(reason: string, uuid: string): Promise<{ status: number; text: string; payloads: Payload[]; url: string }> {
  await putOriginal();
  const url = await issueUrl(uuid, {
    accessMode: "PROVIDER_FETCH", providerId: PROVIDER_ID, providerByteBudget: "104857600",
  });
  const namespace = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA;
  const originalGetByName = namespace.getByName;
  (namespace as Record<string, unknown>).getByName = () => ({
    admit: async () => ({ status: "REJECTED", reason }),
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
  return { status: res.status, text, payloads: cap.payloads, url };
}

describe("Slice 72 shared admission-reason set (single source in owner-media.ts)", () => {
  it("exported reasons/set equal the literal DO inventory (6 codes, no more, no less)", () => {
    expect(ADMISSION_REJECTION_REASONS).toBeDefined();
    expect(ADMISSION_REJECTION_REASON_SET).toBeDefined();
    expect([...ADMISSION_REJECTION_REASONS]).toEqual([...EXPECTED_REASONS]);
    expect(ADMISSION_REJECTION_REASON_SET.size).toBe(EXPECTED_REASONS.length);
    expect([...ADMISSION_REJECTION_REASON_SET]).toEqual([...EXPECTED_REASONS]);
    for (const reason of EXPECTED_REASONS) {
      expect(ADMISSION_REJECTION_REASON_SET.has(reason)).toBe(true);
    }
    // The generic fallback and arbitrary future strings are NOT members.
    expect(ADMISSION_REJECTION_REASON_SET.has("ADMISSION_REJECTED")).toBe(false);
    expect(ADMISSION_REJECTION_REASON_SET.has(UNKNOWN_REASON)).toBe(false);
    expect(ADMISSION_REJECTION_REASON_SET.has("")).toBe(false);
  });
});

describe("Slice 72 admission reason -> errorCode mapping pins (stubbed DO return)", () => {
  // (a) QUOTA_EXCEEDED + (c) every other pass-through code, table-driven.
  // CONCURRENCY_LIMIT is additionally pinned E2E against the real DO in
  // admission-rejected-event.spec.ts; it is included here for a complete
  // literal inventory at this translation site.
  // Slice 267: MEDIA_DELETION_FENCED is the lone 410 (terminal-gone,
  // index.ts:739 admissionHttpStatus); every other reason stays 429.
  // Body + errorCode passthrough are identical for all six codes.
  it.each(EXPECTED_REASONS.map((reason, i) => ({
    reason,
    uuid: `d7200000-e29b-41d4-a716-44665544000${i}`,
    expectedStatus: reason === "MEDIA_DELETION_FENCED" ? 410 : 429,
  })))(
    "stubbed DO reason $reason -> $expectedStatus errorCode passthrough, HTTP body byte-identical raw reason",
    async ({ reason, uuid, expectedStatus }) => {
      const { status, text, payloads, url } = await stubbedRejection(reason, uuid);
      expect(status).toBe(expectedStatus);
      // HTTP surface unchanged: raw reason, byte-exact jsonError body.
      expect(text).toBe(JSON.stringify({ success: false, error: reason }));
      const events = byEvent(payloads, "media.admission.rejected");
      expect(events).toHaveLength(1);
      expect(events[0].outcome).toBe("ADMISSION_REJECTED");
      expect(events[0].errorCode).toBe(reason);
      expect(events[0].status).toBe(expectedStatus);
      expect(events[0].accessMode).toBe("PROVIDER_FETCH");
      expect(events[0].tenantRef).toBe(TENANT);
      expect(events[0].providerId).toBe(PROVIDER_ID);
      expect(events[0].requestId).toBe(events[0].deliveryId);
      expect(events[0].reservationId).toBeUndefined();
      expectClean(events[0], [url]);
    },
  );

  it("(b) unknown stubbed reason SOME_FUTURE_REASON -> errorCode ADMISSION_REJECTED generic, raw string absent from log payloads, HTTP body still raw", async () => {
    const { status, text, payloads, url } = await stubbedRejection(UNKNOWN_REASON, "d7200000-e29b-41d4-a716-446655440009");
    expect(status).toBe(429);
    // HTTP body unchanged: the raw (unknown) reason is still returned.
    expect(text).toBe(JSON.stringify({ success: false, error: UNKNOWN_REASON }));
    const events = byEvent(payloads, "media.admission.rejected");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("ADMISSION_REJECTED");
    expect(events[0].errorCode).toBe("ADMISSION_REJECTED");
    expect(events[0].status).toBe(429);
    // Closed mapping: the raw arbitrary string never reaches the log —
    // neither the admission event nor any other captured payload.
    expect(JSON.stringify(events[0])).not.toContain(UNKNOWN_REASON);
    expect(JSON.stringify(payloads)).not.toContain(UNKNOWN_REASON);
    expectClean(events[0], [url]);
  });
});
