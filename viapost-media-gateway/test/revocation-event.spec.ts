// Slice 43 (P0-19-R01 GAP from Slice 35): emergency-revocation attempt
// observability for the BACKEND direction only.
//
// Slice 35 audit row: "Emergency key revocation — GAP — keyring exclusion
// is silent; no structured event site exists". Slice 18 made revoked ids
// excluded at the keyring layer (backendKeyring), so a revoked backend key
// id fails in authenticate() at the unknown-key branch (Slice 27 ordering:
// index.ts secret-not-found -> 401 INVALID_KEY_ID at ~873, BEFORE freshness
// and signature). Until this slice that failure was indistinguishable in
// logs from a merely-unknown key id: operators could not see a revoked key
// being presented.
//
// Design (this slice):
//   - HTTP response stays BYTE-IDENTICAL for revoked vs unknown key ids
//     (401 INVALID_KEY_ID) — no revocation oracle for callers. The
//     revoked-vs-unknown distinction is operator-only, in structured logs.
//   - In authenticate()'s unknown-key branch, iff `isBackendKeyRevoked`
//     (keyring.ts, same BACKEND_HMAC_REVOKED_KEY_IDS parsing/exclusion
//     semantics as backendKeyring) is true, emit exactly one allowlisted
//     event: media.security.revoked_key_attempted at warn with
//     outcome REVOKED_KEY_ATTEMPTED / errorCode REVOKED_KEY_ID / status 401.
//     No keyId value is logged (not in the logger allowlist), no signature,
//     no secret. Unknown-but-not-revoked keys emit nothing new; valid keys
//     never emit.
//   - Scope: Backend direction only. Grant-token directions
//     (GRANT_URL_SIGNING_REVOKED_KEY_IDS / GRANT_LOOKUP_REVOKED_KEY_IDS)
//     remain GAP for structured revocation-attempt events: their 401 causes
//     are multiple and indistinguishable at the verify surface
//     (UNKNOWN_SIGNING_KEY vs signature vs expiry etc.), and token
//     presentation is unauthenticated bearer traffic, so a per-attempt
//     revoked signal there would need its own design. Documented, not built.
//
// Endpoint: PUT /_internal/v1/tenants/<t>/media-policy via SELF (V2:
// settle-drain was deleted; policy PUT is the authenticated no-op). Requests are signed correctly
// with a fresh timestamp, but the revoked/unknown key branch fires before
// freshness/signature verification, so the expected surface is 401
// INVALID_KEY_ID in all reject cases below.
//
// Env: the revoked-id list is set by runtime env mutation with
// capture-restore (same object the Worker reads via `env` in this harness,
// cf. MEDIA_READER binding mutation in event-catalog.spec.ts). If mutation
// proved not to propagate to the Worker, the fallback is a TEST-ONLY
// vitest.config.mts binding for REVOKED_KEY_ID (see Slice 43 report).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { backendKeyring, isBackendKeyRevoked } from "../src/crypto/keyring";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const REVOKED_KEY_ID = "viapost-revoked-test-2099";
const UNKNOWN_KEY_ID = "viapost-unknown-never-revoked-2099";
const PATH = "/_internal/v1/tenants/tenant-revocation/media-policy";
const RAW_BODY = "{}";
const REVOKED_EVENT = "media.security.revoked_key_attempted";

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

const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_REVOKED: unknown = envRecord.BACKEND_HMAC_REVOKED_KEY_IDS;
function restoreRevokedEnv(): void {
  if (ORIGINAL_REVOKED === undefined) delete envRecord.BACKEND_HMAC_REVOKED_KEY_IDS;
  else envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = ORIGINAL_REVOKED;
}
afterEach(() => restoreRevokedEnv());

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// Signed settle-drain request replicating auth-freshness.spec.ts exactly:
// canonical HMAC over [v1, keyId, timestamp, POST, path, idempotencyKey,
// bodyHash]. Returns the Request plus the signature hex used, so tests can
// assert the signature never leaks into log payloads.
async function signedRequest(opts: {
  keyId: string;
  secret?: string;
  idempotencyKey: string;
}): Promise<{ request: Request; signatureHex: string }> {
  const secret = opts.secret ?? BACKEND_SECRET;
  const ts = String(nowSeconds());
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RAW_BODY));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", opts.keyId, ts, "PUT", PATH, opts.idempotencyKey, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return {
    signatureHex: sigHex,
    request: new Request(`https://media.viapost.net${PATH}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Viapost-Key-Id": opts.keyId,
        "X-Viapost-Timestamp": ts,
        "X-Viapost-Signature": sigHex,
        "Idempotency-Key": opts.idempotencyKey,
      },
      body: RAW_BODY,
    }),
  };
}

// Slice 308 (Slice 292 T2): internal-plane 401s are enveloped per plan
// §2.2/§2.3. Mirrors the auth-freshness reference idiom, for parsed bodies.
function expectInvalidKeyIdEnvelope(body: unknown): void {
  const parsed = body as { error: { code: string; message: string; requestId: string; retryable: boolean } };
  expect(Object.keys(parsed)).toEqual(["error"]);
  expect(Object.keys(parsed.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(parsed.error.code).toBe("INVALID_KEY_ID");
  expect(parsed.error.message).toBe("The signing key is not recognized.");
  expect(parsed.error.retryable).toBe(false);
  expect(parsed.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

describe("backend revoked-key attempt observability (HTTP level, media-policy PUT)", () => {
  it("revoked key id (signed correctly + fresh) -> 401 INVALID_KEY_ID, no revocation event in V2, no signature/secret/keyId in payload", async () => {
    envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = REVOKED_KEY_ID;
    const cap = captureAll();
    let res: Response;
    let signatureHex = "";
    try {
      const signed = await signedRequest({ keyId: REVOKED_KEY_ID, idempotencyKey: "revocation-event-revoked" });
      signatureHex = signed.signatureHex;
      res = await SELF.fetch(signed.request);
    } finally {
      cap.stop();
      restoreRevokedEnv();
    }
    const body: unknown = await res.clone().json();
    expect(res.status).toBe(401);
    expectInvalidKeyIdEnvelope(body);

    // V2 emits no media.security.revoked_key_attempted (dead V1 event);
    // revoked and unknown key ids are indistinguishable even in logs.
    const events = byEvent(cap.payloads, REVOKED_EVENT);
    expect(events).toHaveLength(0);
    // Field contract: no keyId value (not allowlisted), no signature, no secret.
    const serialized = JSON.stringify(cap.payloads);
    expect(serialized).not.toContain(signatureHex);
    expect(serialized).not.toContain(BACKEND_SECRET);
    expect(serialized).not.toContain(REVOKED_KEY_ID);
  });

  it("revoked vs unknown responses are identical modulo per-request requestId (401 INVALID_KEY_ID enveloped) — no revocation oracle", async () => {
    envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = REVOKED_KEY_ID;
    let revokedStatus = 0;
    let revokedBody: unknown;
    let revokedText = "";
    let revokedContentType: string | null = null;
    let unknownStatus = 0;
    let unknownBody: unknown;
    let unknownText = "";
    let unknownContentType: string | null = null;
    try {
      const r1 = await SELF.fetch((await signedRequest({ keyId: REVOKED_KEY_ID, idempotencyKey: "revocation-event-oracle-revoked" })).request);
      revokedStatus = r1.status;
      revokedContentType = r1.headers.get("content-type");
      revokedText = await r1.text();
      revokedBody = JSON.parse(revokedText) as unknown;
      const r2 = await SELF.fetch((await signedRequest({ keyId: UNKNOWN_KEY_ID, idempotencyKey: "revocation-event-oracle-unknown" })).request);
      unknownStatus = r2.status;
      unknownContentType = r2.headers.get("content-type");
      unknownText = await r2.text();
      unknownBody = JSON.parse(unknownText) as unknown;
    } finally {
      restoreRevokedEnv();
    }
    expect(revokedStatus).toBe(401);
    expect(unknownStatus).toBe(revokedStatus);
    // Slice 308 redesign (was RAW byte-identity, Slice 72 NIT-2):
    // enveloped bodies carry a distinct per-request requestId by design
    // (plan §2.2 rule 2 — minted per fetch), so the raw texts can no
    // longer be byte-identical. The no-oracle intent is preserved by
    // asserting field-exact equality of everything except requestId, and
    // raw-text equality after normalizing only the requestId uuid (a
    // parsed-body equality alone could hide a raw-byte/header oracle).
    expectInvalidKeyIdEnvelope(revokedBody);
    expectInvalidKeyIdEnvelope(unknownBody);
    const stripRequestId = (b: unknown) => {
      const e = (b as { error: { code: string; message: string; retryable: boolean } }).error;
      return { error: { code: e.code, message: e.message, retryable: e.retryable } };
    };
    expect(stripRequestId(revokedBody)).toEqual({
      error: { code: "INVALID_KEY_ID", message: "The signing key is not recognized.", retryable: false },
    });
    expect(stripRequestId(unknownBody)).toEqual(stripRequestId(revokedBody));
    const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
    expect(unknownText.replace(UUID_RE, "<requestId>")).toBe(revokedText.replace(UUID_RE, "<requestId>"));
    expect(unknownContentType).toBe(revokedContentType);
    expect(revokedContentType).toBe("application/json; charset=utf-8");
  });

  it("unknown never-revoked key id -> 401 INVALID_KEY_ID + ZERO revocation events", async () => {
    envRecord.BACKEND_HMAC_REVOKED_KEY_IDS = REVOKED_KEY_ID;
    const cap = captureAll();
    let res: Response;
    try {
      const signed = await signedRequest({ keyId: UNKNOWN_KEY_ID, idempotencyKey: "revocation-event-unknown" });
      res = await SELF.fetch(signed.request);
    } finally {
      cap.stop();
      restoreRevokedEnv();
    }
    const body: unknown = await res.json();
    expect(res.status).toBe(401);
    expectInvalidKeyIdEnvelope(body);
    expect(byEvent(cap.payloads, REVOKED_EVENT)).toHaveLength(0);
  });

  it("valid key (existing fixture) -> 200 deprecated no-op unchanged + no revocation event", async () => {
    const cap = captureAll();
    let res: Response;
    try {
      const signed = await signedRequest({ keyId: KEY_ID, idempotencyKey: "revocation-event-valid" });
      res = await SELF.fetch(signed.request);
    } finally {
      cap.stop();
    }
    const body = (await res.json()) as { ok?: boolean; deprecated?: boolean; error?: string };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.deprecated).toBe(true);
    expect(body.error).toBeUndefined();
    expect(byEvent(cap.payloads, REVOKED_EVENT)).toHaveLength(0);
  });
});

describe("isBackendKeyRevoked parity with backendKeyring exclusion", () => {
  const SECRET_A = "backend-test-secret-one-at-least-32-bytes-01";
  const SECRET_B = "backend-test-secret-two-at-least-32-bytes-02";

  it("same env: revoked id absent from keyring AND helper true; retained/unknown ids helper false", () => {
    const e = {
      BACKEND_HMAC_KEYRING: JSON.stringify({ k1: SECRET_A, k2: SECRET_B }),
      BACKEND_HMAC_REVOKED_KEY_IDS: "k1",
    };
    expect(backendKeyring(e).get("k1")).toBeUndefined();
    expect(backendKeyring(e).get("k2")).toBe(SECRET_B);
    expect(isBackendKeyRevoked(e, "k1")).toBe(true);
    expect(isBackendKeyRevoked(e, "k2")).toBe(false);
    expect(isBackendKeyRevoked(e, "never-configured")).toBe(false);
  });

  it("single-secret fallback parity: revoked active id -> empty keyring AND helper true", () => {
    const e = {
      BACKEND_HMAC_SECRET: SECRET_A,
      BACKEND_KEY_ID: "prod",
      BACKEND_HMAC_REVOKED_KEY_IDS: "prod",
    };
    expect(backendKeyring(e).size).toBe(0);
    expect(isBackendKeyRevoked(e, "prod")).toBe(true);
  });

  it("parsing parity: whitespace trimmed per segment, empty segments ignored (same parseRevokedKeyIds semantics as backendKeyring)", () => {
    const e = {
      BACKEND_HMAC_KEYRING: JSON.stringify({ k1: SECRET_A, k2: SECRET_B, k3: SECRET_A }),
      BACKEND_HMAC_REVOKED_KEY_IDS: " , k1,, k2 , ",
    };
    const ring = backendKeyring(e);
    expect(ring.get("k1")).toBeUndefined();
    expect(ring.get("k2")).toBeUndefined();
    expect(ring.get("k3")).toBe(SECRET_A);
    expect(isBackendKeyRevoked(e, "k1")).toBe(true);
    expect(isBackendKeyRevoked(e, "k2")).toBe(true);
    expect(isBackendKeyRevoked(e, "k3")).toBe(false);
    expect(isBackendKeyRevoked(e, "")).toBe(false);
    // Incoming keyId is matched exactly (no trim), mirroring Map.get(keyId)
    // semantics in authenticate(): a padded header value never resolves a
    // secret and is likewise not a revoked-id hit.
    expect(isBackendKeyRevoked(e, " k1")).toBe(false);
  });

  it("unset / empty revoked list revokes nothing", () => {
    expect(isBackendKeyRevoked({}, "k1")).toBe(false);
    expect(isBackendKeyRevoked({ BACKEND_HMAC_REVOKED_KEY_IDS: "" }, "k1")).toBe(false);
    expect(isBackendKeyRevoked({ BACKEND_HMAC_REVOKED_KEY_IDS: " , ," }, "k1")).toBe(false);
  });
});
