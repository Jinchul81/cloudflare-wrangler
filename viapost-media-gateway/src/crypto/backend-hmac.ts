// Backend → Gateway HMAC (contract §6.4) + keyring selection.
import { assertSecret, constantTimeEqual, hmacHex, sha256Hex } from "./hash";

const ENVIRONMENTS: ReadonlySet<string> = new Set(["local", "staging", "production"]);
const DIRECTIONS: ReadonlySet<string> = new Set(["be-to-gw", "gw-to-be"]);

/** Locally derived audience `viapost-media:{env}:{direction}:v1`; never taken from a header. Fails closed on missing/unknown values. */
export function deriveAudience(environment: string | undefined, direction: string): string {
  if (!environment || !ENVIRONMENTS.has(environment)) {
    throw new Error("VIAPOST_MEDIA_ENVIRONMENT must be one of local|staging|production");
  }
  if (!DIRECTIONS.has(direction)) {
    throw new Error(`Unknown signing direction: ${direction}`);
  }
  return `viapost-media:${environment}:${direction}:v1`;
}

function hasLineBreak(value: string): boolean {
  return value.includes("\n") || value.includes("\r");
}

export async function verifyBackendSignature(input: {
  secret: string;
  audience: string;
  keyId: string;
  timestamp: string;
  method: string;
  normalizedPath: string;
  idempotencyKey: string;
  rawBodyBytes: Uint8Array;
  signature: string;
}): Promise<boolean> {
  assertSecret(input.secret, "BACKEND_HMAC_KEYRING");
  // Exactly 64 hex chars, case-insensitive (spec B4/B6).
  if (!/^[0-9a-fA-F]{64}$/.test(input.signature)) return false;
  // Uppercase method from the matched route; line breaks would corrupt the canonical layout.
  if (input.method !== input.method.toUpperCase() || !input.method) return false;
  if ([input.audience, input.keyId, input.timestamp, input.method, input.normalizedPath, input.idempotencyKey].some(hasLineBreak)) return false;
  const bodyHash = await sha256Hex(input.rawBodyBytes);
  const canonical = [
    "viapost-media-gateway-request-v1",
    input.audience,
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
