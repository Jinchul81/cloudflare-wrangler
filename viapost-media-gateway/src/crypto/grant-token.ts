// Signed grant URL token — contract §3.1 + infrastructure prompt §7.
// Binary format: formatVersion(1B) || signingKeyId(1B) || routingPayload || HMAC-SHA256(32B)
// routingPayload (ASCII): "{deliveryVersion}/{shardId}/{groupId}/{uuid}"
// Token: Base64URL(no padding) of the whole binary blob.
// HMAC input: domain || formatVersion || keyId || routingPayload || audience || filename
import { assertSecret, constantTimeEqual } from "./hash";
import { base64UrlEncode, base64UrlDecode } from "./base64url";
import { bytesToHex } from "./hash";

export const TOKEN_FORMAT_VERSION = 1;
export const TOKEN_DOMAIN_SEPARATOR = "viapost-media-grant-token-v1";

export interface RoutingPayload {
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  uuid: string;
}

const enc = new TextEncoder();

function routingBytes(r: RoutingPayload): Uint8Array {
  return enc.encode(`${r.deliveryVersion}/${r.shardId}/${r.groupId}/${r.uuid}`);
}

function hmacInput(keyId: number, routing: Uint8Array, audience: string, filename: string): Uint8Array {
  const head = [enc.encode(TOKEN_DOMAIN_SEPARATOR), new Uint8Array([TOKEN_FORMAT_VERSION, keyId]), routing]
    .reduce((acc, cur) => {
      const out = new Uint8Array(acc.length + cur.length);
      out.set(acc, 0);
      out.set(cur, acc.length);
      return out;
    }, new Uint8Array(0));
  const parts = [head, enc.encode(audience), enc.encode(filename)];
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

export async function signToken(
  secret: string,
  keyId: number,
  routing: RoutingPayload,
  audience: string,
  filename: string,
): Promise<string> {
  assertSecret(secret, "GRANT_URL_SIGNING_KEYRING");
  // V1 carries the KID in a single byte; uint16 kids (B8/V2) must not truncate.
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 255) throw new Error("invalid V1 key id");
  const payload = routingBytes(routing);
  const mac = await signRaw(secret, hmacInput(keyId, payload, audience, filename));
  const blob = new Uint8Array(2 + payload.length + mac.length);
  blob[0] = TOKEN_FORMAT_VERSION;
  blob[1] = keyId;
  blob.set(payload, 2);
  blob.set(mac, 2 + payload.length);
  return base64UrlEncode(blob);
}

export type VerifyResult =
  | { ok: true; routing: RoutingPayload; keyId: number }
  | { ok: false; reason: "MALFORMED_TOKEN" | "UNSUPPORTED_FORMAT_VERSION" | "UNKNOWN_SIGNING_KEY" | "INVALID_SIGNATURE" | "MALFORMED_ROUTING" };

export async function verifyToken(
  token: string,
  keys: { id: number; secret: string }[],
  audience: string,
  filename: string,
): Promise<VerifyResult> {
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(token);
  } catch {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }
  if (bytes.length < 2 + 32 + 1) return { ok: false, reason: "MALFORMED_TOKEN" };
  const formatVersion = bytes[0];
  const keyId = bytes[1];
  if (formatVersion !== TOKEN_FORMAT_VERSION) return { ok: false, reason: "UNSUPPORTED_FORMAT_VERSION" };
  const key = keys.find((k) => k.id === keyId);
  if (!key) return { ok: false, reason: "UNKNOWN_SIGNING_KEY" };
  assertSecret(key.secret, "GRANT_URL_SIGNING_KEYRING");
  const macLen = 32;
  const payload = bytes.slice(2, bytes.length - macLen);
  const receivedMac = bytesToHex(bytes.slice(bytes.length - macLen));
  const expectedMac = bytesToHex(await signRaw(key.secret, hmacInput(keyId, payload, audience, filename)));
  if (!constantTimeEqual(receivedMac, expectedMac)) return { ok: false, reason: "INVALID_SIGNATURE" };
  const text = new TextDecoder("utf-8").decode(payload);
  const parts = text.split("/");
  if (parts.length !== 4) return { ok: false, reason: "MALFORMED_ROUTING" };
  const [v, s, g, uuid] = parts;
  if (!/^\d+$/.test(v) || !/^\d+$/.test(s) || !/^\d+$/.test(g) || !isCanonicalUuidV4(uuid)) {
    return { ok: false, reason: "MALFORMED_ROUTING" };
  }
  return {
    ok: true,
    routing: { deliveryVersion: Number(v), shardId: Number(s), groupId: Number(g), uuid },
    keyId,
  };
}

export function isCanonicalUuidV4(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(value);
}
