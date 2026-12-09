// Backend → Gateway HMAC (contract §6.4) + keyring selection.
import { assertSecret, constantTimeEqual, hmacHex, sha256Hex } from "./hash";

export function canonicalRequest(input: {
  keyId: string;
  timestampSeconds: string;
  method: string;
  normalizedPath: string;
  idempotencyKey: string;
  rawBody: string;
}): string {
  return [
    "viapost-media-gateway-request-v1",
    input.keyId,
    input.timestampSeconds,
    input.method,
    input.normalizedPath,
    input.idempotencyKey,
    "", // sha256 filled by caller (async)
  ]
    .slice(0, 6)
    .join("\n");
}

export async function verifyBackendSignature(input: {
  secret: string;
  keyId: string;
  timestamp: string;
  method: string;
  normalizedPath: string;
  idempotencyKey: string;
  rawBody: string;
  signature: string;
}): Promise<boolean> {
  assertSecret(input.secret, "BACKEND_HMAC_KEYRING");
  const bodyHash = await sha256Hex(new TextEncoder().encode(input.rawBody));
  const canonical = [
    "viapost-media-gateway-request-v1",
    input.keyId,
    input.timestamp,
    input.method,
    input.normalizedPath,
    input.idempotencyKey,
    bodyHash,
  ].join("\n");
  const expected = await hmacHex(input.secret, canonical);
  return constantTimeEqual(input.signature.toLowerCase(), expected);
}
