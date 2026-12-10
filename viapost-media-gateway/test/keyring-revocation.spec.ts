// P0-06-R02/R03 (Gateway): emergency keyring revocation + direction
// separation negatives. Test secrets only (fake strings >= 32 bytes where
// assertSecret applies); never real keys.
//
// Revocation convention pinned here (one consistent shape, all directions):
// companion env vars listing revoked key ids, comma-separated:
//   BACKEND_HMAC_REVOKED_KEY_IDS         (string ids, X-Viapost-Key-Id)
//   GRANT_URL_SIGNING_REVOKED_KEY_IDS    (numeric ids 0..255)
//   GRANT_LOOKUP_REVOKED_KEY_IDS         (string ids)
// Revoked ids are excluded at the keyring layer (keyring.ts), so downstream
// fail-closed paths are reused unchanged: UNKNOWN_SIGNING_KEY (grant-token
// verify), lookup miss / not-configured, backend secret-not-found
// (index.ts authenticate -> INVALID_KEY_ID). No new error surfaces.
import { describe, it, expect } from "vitest";
import {
  backendKeyring,
  signingKeyring,
  lookupKeys,
  lookupActive,
} from "../src/crypto/keyring";
import { signToken, verifyToken } from "../src/crypto/grant-token";
import { signTokenV2, verifyTokenV2, V2_ACCESS_DASHBOARD_PREVIEW, type V2TokenPayload } from "../src/crypto/grant-token-v2";
import { verifyBackendSignature } from "../src/crypto/backend-hmac";
import { hmacHex, sha256Hex, bytesToHex, hexToBytes } from "../src/crypto/hash";
import { base64UrlEncode, base64UrlDecode } from "../src/crypto/base64url";

const BACKEND_SECRET_1 = "backend-test-secret-one-at-least-32-bytes-01";
const BACKEND_SECRET_2 = "backend-test-secret-two-at-least-32-bytes-02";
const SIGNING_SECRET_OLD = "signing-old-test-secret-at-least-32-bytes-001";
const SIGNING_SECRET_NEW = "signing-new-test-secret-at-least-32-bytes-002";
const LOOKUP_SECRET_1 = "lookup-test-secret-one-at-least-32-bytes-0001";
const LOOKUP_SECRET_2 = "lookup-test-secret-two-at-least-32-bytes-0002";
const SHARED_SECRET = "shared-cross-direction-secret-at-least-32-bytes-0";
const AUDIENCE = "media.viapost.net";
const FILENAME = "clip.mp4";
const UUID = "550e8400-e29b-41d4-a716-446655440000";
const ROUTING = { deliveryVersion: 2, shardId: 5, groupId: 3, uuid: UUID };

/** Backend-direction signature exactly as verifyBackendSignature builds it
 *  (backend-hmac.ts canonical lines) — used only to produce test inputs. */
async function backendSignature(
  secret: string,
  input: { keyId: string; timestamp: string; method: string; normalizedPath: string; idempotencyKey: string; rawBody: string },
): Promise<string> {
  const bodyHash = await sha256Hex(new TextEncoder().encode(input.rawBody));
  const canonical = [
    "viapost-media-gateway-request-v1",
    "viapost-media:local:be-to-gw:v1",
    input.keyId,
    input.timestamp,
    input.method,
    input.normalizedPath,
    input.idempotencyKey,
    bodyHash,
  ].join("\n");
  return hmacHex(secret, canonical);
}

describe("P0-06-R03 emergency revocation at the keyring layer", () => {
  it("backendKeyring excludes revoked ids (JSON map and single-secret fallback)", () => {
    const ring = backendKeyring({
      BACKEND_HMAC_KEYRING: JSON.stringify({ k1: BACKEND_SECRET_1, k2: BACKEND_SECRET_2 }),
      BACKEND_HMAC_REVOKED_KEY_IDS: "k1",
    });
    expect(ring.get("k1")).toBeUndefined();
    expect(ring.get("k2")).toBe(BACKEND_SECRET_2);
    // Fail-closed downstream reuse (index.ts:800-801): a revoked id resolves
    // to no secret, i.e. the existing INVALID_KEY_ID path.
    expect(ring.get("k1")).toBeUndefined();

    const single = backendKeyring({
      BACKEND_HMAC_SECRET: BACKEND_SECRET_1,
      BACKEND_KEY_ID: "prod",
      BACKEND_HMAC_REVOKED_KEY_IDS: "prod",
    });
    expect(single.size).toBe(0);
  });

  it("signingKeyring excludes revoked ids and the active (first) signing key is never revoked", () => {
    // grant-service.ts selects the active signing key as signingKeyring(env)[0]
    // (line 122). With id 1 revoked, selection must land on id 2, never id 1.
    const keys = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: SIGNING_SECRET_OLD, 2: SIGNING_SECRET_NEW }),
      GRANT_URL_SIGNING_REVOKED_KEY_IDS: "1",
    });
    expect(keys.map((k) => k.id)).toEqual([2]);
    expect(keys[0]?.id).toBe(2);

    // Single-secret form with the active id revoked yields no signing key.
    const single = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: SIGNING_SECRET_OLD,
      GRANT_SIGNING_KEY_ID: "1",
      GRANT_URL_SIGNING_REVOKED_KEY_IDS: "1",
    });
    expect(single).toEqual([]);
  });

  it("lookupKeys excludes revoked ids; lookupActive is the first non-revoked key; all-revoked fails closed", () => {
    const env = {
      GRANT_LOOKUP_KEYRING: JSON.stringify({ 1: LOOKUP_SECRET_1, 2: LOOKUP_SECRET_2 }),
      GRANT_LOOKUP_REVOKED_KEY_IDS: "1",
    };
    expect(lookupKeys(env)).toEqual([{ id: "2", secret: LOOKUP_SECRET_2 }]);
    expect(lookupActive(env)).toEqual({ id: "2", secret: LOOKUP_SECRET_2 });
    expect(() =>
      lookupKeys({
        GRANT_LOOKUP_KEYRING: JSON.stringify({ 1: LOOKUP_SECRET_1 }),
        GRANT_LOOKUP_REVOKED_KEY_IDS: "1",
      }),
    ).toThrow();
  });

  it("normal rotation (old key retained, not revoked) still verifies old V1 tokens", async () => {
    const token = await signToken(SIGNING_SECRET_OLD, 1, ROUTING, AUDIENCE, FILENAME);
    const retained = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: SIGNING_SECRET_OLD, 2: SIGNING_SECRET_NEW }),
    });
    const res = await verifyToken(token, retained, AUDIENCE, FILENAME);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.routing).toEqual(ROUTING);
  });

  it("emergency revocation rejects all V1 tokens of the revoked key; re-issuance preserves uuid under the active key", async () => {
    const oldToken = await signToken(SIGNING_SECRET_OLD, 1, ROUTING, AUDIENCE, FILENAME);
    const revokedRing = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: SIGNING_SECRET_OLD, 2: SIGNING_SECRET_NEW }),
      GRANT_URL_SIGNING_REVOKED_KEY_IDS: "1",
    });
    // Existing fail-closed surface: unknown key (grant-token.ts:92-93).
    expect(await verifyToken(oldToken, revokedRing, AUDIENCE, FILENAME)).toEqual({
      ok: false,
      reason: "UNKNOWN_SIGNING_KEY",
    });

    // Re-issuance: same routing payload (delivery identity incl. uuid),
    // minted under the active key (grant-service selects keys[0]).
    const active = revokedRing[0]!;
    expect(active.id).toBe(2);
    const reissued = await signToken(active.secret, active.id, ROUTING, AUDIENCE, FILENAME);
    const res = await verifyToken(reissued, revokedRing, AUDIENCE, FILENAME);
    expect(res.ok).toBe(true);
    // Grant identity never changes when keys rotate/revoke.
    if (res.ok) expect(res.routing.uuid).toBe(UUID);
  });

  it("V2: revoked key fails UNKNOWN_SIGNING_KEY; re-issuance under active key preserves grantId", async () => {
    const payload: V2TokenPayload = {
      userUuid: UUID,
      grantId: "660e8400-e29b-41d4-a716-446655440001",
      filename: FILENAME,
      keyId: 1,
      accessType: V2_ACCESS_DASHBOARD_PREVIEW,
    };
    const oldToken = await signTokenV2(SIGNING_SECRET_OLD, 1, payload, AUDIENCE);
    const revokedRing = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: SIGNING_SECRET_OLD, 2: SIGNING_SECRET_NEW }),
      GRANT_URL_SIGNING_REVOKED_KEY_IDS: "1",
    });
    expect(await verifyTokenV2(oldToken, revokedRing, AUDIENCE, FILENAME)).toEqual({
      ok: false,
      reason: "UNKNOWN_SIGNING_KEY",
    });

    const active = revokedRing[0]!;
    const reissued = await signTokenV2(active.secret, active.id, { ...payload, keyId: active.id }, AUDIENCE);
    const res = await verifyTokenV2(reissued, revokedRing, AUDIENCE, FILENAME);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.payload.grantId).toBe(payload.grantId);
      expect(res.payload.userUuid).toBe(payload.userUuid);
      expect(res.payload.keyId).toBe(active.id);
    }
  });
});

describe("P0-06-R02 direction separation negatives (logical part)", () => {
  it("keyring isolation: each parser returns only its own direction's secrets", () => {
    const backend = backendKeyring({
      BACKEND_HMAC_KEYRING: JSON.stringify({ k1: BACKEND_SECRET_1 }),
    });
    const signing = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 1: SIGNING_SECRET_OLD }),
    });
    const lookup = lookupKeys({
      GRANT_LOOKUP_KEYRING: JSON.stringify({ 1: LOOKUP_SECRET_1 }),
    });
    expect([...backend.values()]).toEqual([BACKEND_SECRET_1]);
    expect(signing.map((k) => k.secret)).toEqual([SIGNING_SECRET_OLD]);
    expect(lookup.map((k) => k.secret)).toEqual([LOOKUP_SECRET_1]);
    expect([...backend.values()]).not.toContain(SIGNING_SECRET_OLD);
    expect(signing.map((k) => k.secret)).not.toContain(BACKEND_SECRET_1);
    expect(lookup.map((k) => k.secret)).not.toContain(BACKEND_SECRET_1);
    expect(lookup.map((k) => k.secret)).not.toContain(SIGNING_SECRET_OLD);
  });

  it("cross-direction forgery fails even when the same secret bytes are configured in both rings", async () => {
    const backendInput = {
      keyId: "7",
      timestamp: "1700000000",
      method: "POST",
      normalizedPath: "/grants",
      idempotencyKey: "idem-1",
      rawBody: '{"hello":"world"}',
    };
    const backendSig = await backendSignature(SHARED_SECRET, backendInput);
    const { rawBody: backendRawBody, ...backendRest } = backendInput;
    // Positive control: the backend signature validates in its own direction.
    expect(
      await verifyBackendSignature({ secret: SHARED_SECRET, audience: "viapost-media:local:be-to-gw:v1", ...backendRest, rawBodyBytes: new TextEncoder().encode(backendRawBody), signature: backendSig }),
    ).toBe(true);

    const grantToken = await signToken(SHARED_SECRET, 7, ROUTING, AUDIENCE, FILENAME);
    const signingRing = signingKeyring({
      GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 7: SHARED_SECRET }),
    });
    expect((await verifyToken(grantToken, signingRing, AUDIENCE, FILENAME)).ok).toBe(true);

    const decoded = base64UrlDecode(grantToken);

    // Backend-direction MAC transplanted into a grant token -> must not validate.
    const forged = new Uint8Array(decoded);
    forged.set(hexToBytes(backendSig), forged.length - 32);
    const forgedRes = await verifyToken(base64UrlEncode(forged), signingRing, AUDIENCE, FILENAME);
    expect(forgedRes.ok).toBe(false);

    // Grant-token MAC presented as a backend signature -> must not validate.
    const grantMacHex = bytesToHex(decoded.slice(decoded.length - 32));
    expect(
      await verifyBackendSignature({ secret: SHARED_SECRET, audience: "viapost-media:local:be-to-gw:v1", ...backendRest, rawBodyBytes: new TextEncoder().encode(backendRawBody), signature: grantMacHex }),
    ).toBe(false);
  });

  it("timestamp sensitivity (pure helper): a backend signature for ts T1 does not verify for ts T2", async () => {
    // verifyBackendSignature is pure (backend-hmac.ts:25-48); freshness
    // tolerance itself is caller-side (index.ts:804, authClockSkewSeconds in
    // config.ts) and P0-03-owned — no tolerance bound is asserted here.
    const base = {
      keyId: "k1",
      method: "POST",
      normalizedPath: "/grants",
      idempotencyKey: "idem-1",
      rawBody: '{"hello":"world"}',
    };
    const sigT1 = await backendSignature(BACKEND_SECRET_1, { ...base, timestamp: "1700000000" });
    const { rawBody, ...baseRest } = base;
    expect(
      await verifyBackendSignature({ secret: BACKEND_SECRET_1, audience: "viapost-media:local:be-to-gw:v1", ...baseRest, timestamp: "1700000000", rawBodyBytes: new TextEncoder().encode(rawBody), signature: sigT1 }),
    ).toBe(true);
    expect(
      await verifyBackendSignature({ secret: BACKEND_SECRET_1, audience: "viapost-media:local:be-to-gw:v1", ...baseRest, timestamp: "1700003600", rawBodyBytes: new TextEncoder().encode(rawBody), signature: sigT1 }),
    ).toBe(false);
  });
});
