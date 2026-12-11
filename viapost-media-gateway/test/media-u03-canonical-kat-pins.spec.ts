// U-03 Task 2 — Gateway verifier KAT pins (8-line canonical).
//
// Fixture: ./fixtures/u03-canonical-vectors.json, byte-identical to the
// Backend copy (Task 1 handoff, sha256 89974f0de768535e…). Synthetic
// TEST-ONLY secret only; all verification is in-process (no live traffic).
//
// Semantics: POSITIVE vectors verify under their own locally-derived
// audience; cross-environment and cross-direction signatures (same secret
// bytes) must fail; legacy 7-line and both 6-line layouts must fail;
// wrong-hex (non-hex / wrong length) signatures must fail while uppercase
// hex of a valid signature is accepted case-insensitively.
import { describe, it, expect } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";
import { deriveAudience, verifyBackendSignature } from "../src/crypto/backend-hmac";
import fixture from "./fixtures/u03-canonical-vectors.json";

const SECRET: string = fixture.metadata.testSecret;

interface KatVector {
  id: string;
  classification: string;
  environment?: string;
  direction?: string;
  audience: string;
  legacyLayout?: string;
  inputs: {
    domain: string;
    keyId: string;
    timestamp: string;
    method: string;
    normalizedPath: string;
    idempotencyKey: string;
    rawBody: string;
  };
  canonicalString: string;
  bodyHashHex: string;
  signatureHex: string;
}
const VECTORS = fixture.vectors as unknown as KatVector[];
const byId = (id: string): KatVector => {
  const v = VECTORS.find((x) => x.id === id);
  if (!v) throw new Error(`fixture vector missing: ${id}`);
  return v;
};
const KEY_ID = byId("be-to-gw-local-post").inputs.keyId;

async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacHex(secret: string, canonical: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function canonical8(audience: string, keyId: string, ts: string, method: string, path: string, idem: string, bodyHash: string): string {
  return ["viapost-media-gateway-request-v1", audience, keyId, ts, method, path, idem, bodyHash].join("\n");
}

function katEnv(overrides: Record<string, unknown> = {}): GatewayEnv {
  const e = { ...(env as unknown as Record<string, unknown>), ...overrides };
  e.BACKEND_HMAC_KEYRING = JSON.stringify({ [KEY_ID]: SECRET });
  if (!("VIAPOST_MEDIA_ENVIRONMENT" in overrides)) e.VIAPOST_MEDIA_ENVIRONMENT = "local";
  return e as unknown as GatewayEnv;
}

function nowTs(): string { return String(Math.floor(Date.now() / 1000)); }
async function nowAtSecondStart(): Promise<number> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const ms = Date.now() % 1000;
    if (ms < 50) return Math.floor(Date.now() / 1000);
    if (Date.now() > deadline) throw new Error("timed out waiting for a fresh wall-clock second");
    await new Promise((r) => setTimeout(r, Math.min(1000 - ms + 5, 50)));
  }
}

interface FetchOutcome { status: number; code: string | null }
async function fetchSigned(opts: {
  path: string; method: string; body: string | Uint8Array; idem: string;
  signature: string; ts: string; envOverrides?: Record<string, unknown>;
}): Promise<FetchOutcome> {
  const req = new Request(`https://media.viapost.net${opts.path}`, {
    method: opts.method,
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": opts.ts,
      "X-Viapost-Signature": opts.signature,
      "Idempotency-Key": opts.idem,
    },
    body: opts.body as BodyInit,
  });
  const res = await worker.fetch(req, katEnv(opts.envOverrides), createExecutionContext());
  const text = await res.text();
  let code: string | null = null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    code = typeof parsed.error?.code === "string" ? parsed.error.code : null;
  } catch { /* non-json downstream */ }
  return { status: res.status, code };
}

describe("U-03 fixture self-consistency", () => {
  it("9 vectors: bodyHash + HMAC over fixture canonicalString reproduce fixture signatures", async () => {
    expect(VECTORS).toHaveLength(9);
    for (const v of VECTORS) {
      expect(await sha256Hex(new TextEncoder().encode(v.inputs.rawBody)), `${v.id} bodyHashHex`).toBe(v.bodyHashHex);
      expect(await hmacHex(SECRET, v.canonicalString), `${v.id} signatureHex`).toBe(v.signatureHex);
      expect(v.canonicalString.split("\n")).toHaveLength(v.classification === "POSITIVE" ? 8 : v.legacyLayout === "7line" ? 7 : 6);
    }
  });
});

describe("U-03 deriveAudience", () => {
  it("derives be-to-gw / gw-to-be audiences for allowed environments", () => {
    expect(deriveAudience("local", "be-to-gw")).toBe("viapost-media:local:be-to-gw:v1");
    expect(deriveAudience("staging", "gw-to-be")).toBe("viapost-media:staging:gw-to-be:v1");
    expect(deriveAudience("production", "be-to-gw")).toBe("viapost-media:production:be-to-gw:v1");
  });
  it("fails closed on missing/unknown environment or direction", () => {
    expect(() => deriveAudience(undefined, "be-to-gw")).toThrow();
    expect(() => deriveAudience("", "be-to-gw")).toThrow();
    expect(() => deriveAudience("dev", "be-to-gw")).toThrow();
    expect(() => deriveAudience("LOCAL", "be-to-gw")).toThrow();
    expect(() => deriveAudience("local", "gw2be")).toThrow();
  });
});

function verifyInput(v: KatVector, audience: string, signature: string) {
  return {
    secret: SECRET,
    audience,
    keyId: v.inputs.keyId,
    timestamp: v.inputs.timestamp,
    method: v.inputs.method,
    normalizedPath: v.inputs.normalizedPath,
    idempotencyKey: v.inputs.idempotencyKey,
    rawBodyBytes: new TextEncoder().encode(v.inputs.rawBody),
    signature,
  };
}

describe("U-03 verifyBackendSignature against fixture", () => {
  it("accepts every POSITIVE vector under its own audience", async () => {
    for (const v of VECTORS.filter((x) => x.classification === "POSITIVE")) {
      expect(await verifyBackendSignature(verifyInput(v, v.audience, v.signatureHex)), v.id).toBe(true);
    }
  });

  it("rejects cross-environment signature (production vector verified as local)", async () => {
    const v = byId("be-to-gw-production-post");
    expect(await verifyBackendSignature(verifyInput(v, "viapost-media:local:be-to-gw:v1", v.signatureHex))).toBe(false);
  });

  it("rejects cross-direction signature (gw-to-be vector verified as be-to-gw)", async () => {
    const v = byId("gw-to-be-local-post");
    expect(await verifyBackendSignature(verifyInput(v, "viapost-media:local:be-to-gw:v1", v.signatureHex))).toBe(false);
  });

  it("rejects legacy 7-line and both 6-line layouts under the local audience", async () => {
    for (const id of ["legacy-7line-rejected", "legacy-6line-no-idem-rejected", "legacy-6line-no-hash-rejected"]) {
      const v = byId(id);
      expect(await verifyBackendSignature(verifyInput(v, v.audience, v.signatureHex)), id).toBe(false);
    }
  });

  it("rejects wrong-hex signatures and accepts uppercase hex case-insensitively", async () => {
    const v = byId("be-to-gw-local-post");
    expect(await verifyBackendSignature(verifyInput(v, v.audience, "z".repeat(64)))).toBe(false);
    expect(await verifyBackendSignature(verifyInput(v, v.audience, "0g".repeat(32)))).toBe(false);
    expect(await verifyBackendSignature(verifyInput(v, v.audience, v.signatureHex.slice(0, 63)))).toBe(false);
    expect(await verifyBackendSignature(verifyInput(v, v.audience, `${v.signatureHex}00`))).toBe(false);
    expect(await verifyBackendSignature(verifyInput(v, v.audience, v.signatureHex.toUpperCase()))).toBe(true);
  });

  it("rejects line breaks in canonical fields", async () => {
    const v = byId("be-to-gw-local-post");
    const bad = { ...verifyInput(v, v.audience, v.signatureHex), idempotencyKey: "x\ninjected" };
    expect(await verifyBackendSignature(bad)).toBe(false);
  });

  it("signed raw bytes that differ from a text roundtrip verify; the roundtripped bytes do not", async () => {
    const v = byId("be-to-gw-local-non-ascii-body");
    // 0xFF is not valid UTF-8: TextDecoder replaces it with U+FFFD, whose
    // UTF-8 re-encoding (EF BF BD) differs from the signed original byte.
    const rawBytes = new Uint8Array([...new TextEncoder().encode('{"note":"'), 0xff, ...new TextEncoder().encode('"}')]);
    const roundtripBytes = new TextEncoder().encode(new TextDecoder().decode(rawBytes));
    expect(Array.from(roundtripBytes)).not.toEqual(Array.from(rawBytes));
    const bodyHash = await sha256Hex(rawBytes);
    const canonical = canonical8(v.audience, v.inputs.keyId, v.inputs.timestamp, "POST", "/_internal/v1/grants", "idem-raw-bytes", bodyHash);
    const sig = await hmacHex(SECRET, canonical);
    const base = {
      secret: SECRET, audience: v.audience, keyId: v.inputs.keyId, timestamp: v.inputs.timestamp,
      method: "POST", normalizedPath: "/_internal/v1/grants", idempotencyKey: "idem-raw-bytes", signature: sig,
    };
    expect(await verifyBackendSignature({ ...base, rawBodyBytes: rawBytes })).toBe(true);
    expect(await verifyBackendSignature({ ...base, rawBodyBytes: roundtripBytes })).toBe(false);
  });
});

describe("U-03 gateway fetch: 8-line acceptance and rejection", () => {
  it("fixture be-to-gw-local-post with fresh ts -> auth passes (not 401 INVALID_SIGNATURE)", async () => {
    const v = byId("be-to-gw-local-post");
    const ts = nowTs();
    const fresh = v.canonicalString.split("\n").map((l) => (l === v.inputs.timestamp ? ts : l)).join("\n");
    const sig = await hmacHex(SECRET, fresh);
    const out = await fetchSigned({ path: v.inputs.normalizedPath, method: "POST", body: v.inputs.rawBody, idem: v.inputs.idempotencyKey, signature: sig, ts });
    expect(out.code, `observed ${out.status} ${out.code}`).not.toBe("INVALID_SIGNATURE");
    expect(out.status).not.toBe(401);
  });

  it("cross-environment (production-signed, local gateway) fetch -> 401 INVALID_SIGNATURE", async () => {
    const prod = byId("be-to-gw-production-post");
    const ts = nowTs();
    const fresh = prod.canonicalString.split("\n").map((l) => (l === prod.inputs.timestamp ? ts : l)).join("\n");
    const sig = await hmacHex(SECRET, fresh);
    const out = await fetchSigned({ path: prod.inputs.normalizedPath, method: "POST", body: prod.inputs.rawBody, idem: prod.inputs.idempotencyKey, signature: sig, ts });
    expect(out.status).toBe(401);
    expect(out.code).toBe("INVALID_SIGNATURE");
  });

  it("missing VIAPOST_MEDIA_ENVIRONMENT fails closed -> 401 INVALID_SIGNATURE", async () => {
    const v = byId("be-to-gw-local-post");
    const ts = nowTs();
    const fresh = v.canonicalString.split("\n").map((l) => (l === v.inputs.timestamp ? ts : l)).join("\n");
    const sig = await hmacHex(SECRET, fresh);
    const out = await fetchSigned({
      path: v.inputs.normalizedPath, method: "POST", body: v.inputs.rawBody, idem: v.inputs.idempotencyKey,
      signature: sig, ts, envOverrides: { VIAPOST_MEDIA_ENVIRONMENT: undefined },
    });
    expect(out.status).toBe(401);
    expect(out.code).toBe("INVALID_SIGNATURE");
  });

  it("raw-byte signed body over the wire verifies on original bytes (0xFF inside JSON string)", async () => {
    const path = "/_internal/v1/grants/ensure";
    const rawBytes = new Uint8Array([...new TextEncoder().encode('{"note":"'), 0xff, ...new TextEncoder().encode('"}')]);
    const ts = nowTs();
    const bodyHash = await sha256Hex(rawBytes);
    const sig = await hmacHex(SECRET, canonical8("viapost-media:local:be-to-gw:v1", KEY_ID, ts, "POST", path, "idem-raw-fetch", bodyHash));
    const out = await fetchSigned({ path, method: "POST", body: rawBytes, idem: "idem-raw-fetch", signature: sig, ts });
    // Auth must pass on the original bytes; downstream validation then fails (400), not 401.
    expect(out.code, `observed ${out.status} ${out.code}`).not.toBe("INVALID_SIGNATURE");
    expect(out.status).toBe(400);
  });
});

describe("U-03 gateway fetch: skew endpoints (default 300s window)", () => {
  const SKEW = 300;
  // V2 deleted POST /_internal/v1/settle-drain (404 pre-auth). The
  // authenticated no-op PUT media-policy route is the live route whose
  // 200/401 surface proves the skew window unchanged.
  const SKEW_PATH = "/_internal/v1/tenants/tenant-u03/media-policy";
  async function settleDrainAt(ts: string): Promise<FetchOutcome> {
    const body = "{}";
    const bodyHash = await sha256Hex(new TextEncoder().encode(body));
    const sig = await hmacHex(SECRET, canonical8("viapost-media:local:be-to-gw:v1", KEY_ID, ts, "PUT", SKEW_PATH, "idem-skew", bodyHash));
    return fetchSigned({ path: SKEW_PATH, method: "PUT", body, idem: "idem-skew", signature: sig, ts });
  }

  it("now - skew exactly passes", async () => {
    const now = await nowAtSecondStart();
    const out = await settleDrainAt(String(now - SKEW));
    expect(out.status, `observed ${out.status} ${out.code}`).toBe(200);
  });
  it("now + skew exactly passes", async () => {
    const now = await nowAtSecondStart();
    const out = await settleDrainAt(String(now + SKEW));
    expect(out.status, `observed ${out.status} ${out.code}`).toBe(200);
  });
  it("now - skew - 1 is rejected REQUEST_TIMESTAMP_EXPIRED", async () => {
    const now = await nowAtSecondStart();
    const out = await settleDrainAt(String(now - SKEW - 1));
    expect(out.status).toBe(401);
    expect(out.code).toBe("REQUEST_TIMESTAMP_EXPIRED");
  });
  it("now + skew + 1 is rejected REQUEST_TIMESTAMP_EXPIRED", async () => {
    const now = await nowAtSecondStart();
    const out = await settleDrainAt(String(now + SKEW + 1));
    expect(out.status).toBe(401);
    expect(out.code).toBe("REQUEST_TIMESTAMP_EXPIRED");
  });
});
