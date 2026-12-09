// V2 grant URL token — docs/contracts/media-delivery-v2.md §2.
// Logical schema ONLY. Binary layout (widths, endianness, padding, canonical
// filename, domain separator) is OPEN under U-02 and deliberately not pinned.
// The signature bytes are the same HMAC-SHA256 construction as the V1 token
// (same domain discipline) but over the V2 logical field set — used here as a
// fail-closed test harness, not as a byte-level fixture. Cross-runtime
// byte-identical fixtures turn executable when U-02 closes.
// Logical field set (fixed order): user UUID -> grant ID -> filename -> key ID.
// V1 routing fields (deliveryVersion / shardId / groupId) MUST NOT appear here.
import { assertSecret, constantTimeEqual, bytesToHex } from "./hash";
import { base64UrlEncode, base64UrlDecode } from "./base64url";
import { isCanonicalUuidV4 } from "./grant-token";

export const V2_TOKEN_FORMAT_VERSION = 2;
export const V2_TOKEN_DOMAIN_SEPARATOR = "viapost-media-grant-token-v2";

export interface V2TokenPayload {
  userUuid: string;
  grantId: string;
  filename: string;
  keyId: number;
}

export interface V2RoutingPayload {
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  uuid: string;
}

const enc = new TextEncoder();

/** Logical payload bytes: fields in fixed order, newline-separated, filename last. */
function payloadBytes(p: V2TokenPayload): Uint8Array {
  return enc.encode(`${p.userUuid}\n${p.grantId}\n${p.filename}`);
}

function hmacInput(keyId: number, payload: Uint8Array, audience: string): Uint8Array {
  const head = [enc.encode(V2_TOKEN_DOMAIN_SEPARATOR), new Uint8Array([V2_TOKEN_FORMAT_VERSION, keyId])]
    .reduce((acc, cur) => {
      const out = new Uint8Array(acc.length + cur.length);
      out.set(acc, 0);
      out.set(cur, acc.length);
      return out;
    }, new Uint8Array(0));
  const parts = [head, enc.encode(audience), payload];
  return parts.reduce((acc, cur) => {
    const out = new Uint8Array(acc.length + cur.length);
    out.set(acc, 0);
    out.set(cur, acc.length);
    return out;
  }, new Uint8Array(0));
}

async function signRaw(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

export function isV2TokenPayload(value: unknown): value is V2TokenPayload {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.userUuid === "string" &&
    isCanonicalUuidV4(p.userUuid) &&
    typeof p.grantId === "string" &&
    p.grantId.length > 0 &&
    typeof p.filename === "string" &&
    p.filename.length > 0 &&
    typeof p.keyId === "number" &&
    Number.isInteger(p.keyId) &&
    p.keyId >= 0 &&
    p.keyId <= 255
  );
}

export async function signTokenV2(
  secret: string,
  keyId: number,
  payload: V2TokenPayload,
  audience: string,
): Promise<string> {
  assertSecret(secret, "GRANT_URL_SIGNING_KEYRING");
  const body = payloadBytes(payload);
  const mac = await signRaw(secret, hmacInput(keyId, body, audience));
  const blob = new Uint8Array(2 + body.length + mac.length);
  blob[0] = V2_TOKEN_FORMAT_VERSION;
  blob[1] = keyId;
  blob.set(body, 2);
  blob.set(mac, 2 + body.length);
  return base64UrlEncode(blob);
}

export type V2VerifyResult =
  | { ok: true; payload: V2TokenPayload }
  | { ok: false; reason: string };

export async function verifyTokenV2(
  token: string,
  keys: { id: number; secret: string }[],
  audience: string,
): Promise<V2VerifyResult> {
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(token);
  } catch {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }
  if (bytes.length < 2 + 32 + 1) return { ok: false, reason: "MALFORMED_TOKEN" };
  const formatVersion = bytes[0];
  const keyId = bytes[1];
  if (formatVersion !== V2_TOKEN_FORMAT_VERSION) return { ok: false, reason: "UNSUPPORTED_FORMAT_VERSION" };
  const key = keys.find((k) => k.id === keyId);
  if (!key) return { ok: false, reason: "UNKNOWN_SIGNING_KEY" };
  assertSecret(key.secret, "GRANT_URL_SIGNING_KEYRING");
  const macLen = 32;
  const payload = bytes.slice(2, bytes.length - macLen);
  const receivedMac = bytesToHex(bytes.slice(bytes.length - macLen));
  const expectedMac = bytesToHex(await signRaw(key.secret, hmacInput(keyId, payload, audience)));
  if (!constantTimeEqual(receivedMac, expectedMac)) return { ok: false, reason: "INVALID_SIGNATURE" };
  const text = new TextDecoder("utf-8").decode(payload);
  const parts = text.split("\n");
  if (parts.length !== 3) return { ok: false, reason: "MALFORMED_PAYLOAD" };
  const [userUuid, grantId, filename] = parts;
  if (!isCanonicalUuidV4(userUuid) || grantId.length === 0 || filename.length === 0) {
    return { ok: false, reason: "MALFORMED_PAYLOAD" };
  }
  return { ok: true, payload: { userUuid, grantId, filename, keyId } };
}
