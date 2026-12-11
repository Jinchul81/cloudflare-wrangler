// Slice 304 (Slice 292 plan Task T2) — GW internal error envelope +
// requestId threading (plan §2.2 rules 1-5, §2.3 status map incl.
// 409-unification and retained 405/415/500 deviation A2).
//
// RED-first pin set (written before any src change): every internal-plane
// error cell must emit `{error:{code,message,requestId,retryable}}` with
// the catalogue message and the frozen retryable derivation; the two
// 409-unification cells (grant-validation + deletion-equality
// IDEMPOTENCY_KEY_MISMATCH, 400 today) pin status 409; the public plane
// (`jsonError`/`methodNotAllowed` sites in handlePublic + /healthz) stays
// byte-identical (raw-text controls). `authenticate()` canonical/signature
// logic is exercised but must behave exactly as before (401 ordering:
// missing headers -> key id -> timestamp format -> freshness -> signature).
// NOTE (concurrent Slice 305 T4): the grant route was renamed
// /_internal/v1/grants -> /_internal/v1/grants/ensure mid-slice; grant
// cells below target the live /ensure route (RED-1 grant cells hit the
// retired path's 404 — recorded in the Slice 304 report).
import { describe, it, expect } from "vitest";
import { env, SELF, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { jsonInternalError } from "../src/http";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const DEL_A = "30403040-3040-4304-8304-304030403040";
const DEL_B = "30413041-3041-4304-8304-304130413041";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function sign(
  path: string,
  method: string,
  idem: string,
  rawBody: string,
  opts: { keyId?: string; secret?: string; timestamp?: string; signingTimestamp?: string; contentType?: string } = {},
): Promise<Request> {
  const keyId = opts.keyId ?? KEY_ID;
  const secret = opts.secret ?? BACKEND_SECRET;
  const timestamp = opts.timestamp ?? String(nowSeconds());
  const signingTimestamp = opts.signingTimestamp ?? timestamp;
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", keyId, signingTimestamp, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": keyId,
    "X-Viapost-Timestamp": timestamp,
    "X-Viapost-Signature": sigHex,
    "Idempotency-Key": idem,
  };
  // U-03 T9: the route-scoped drain GET omits Content-Type and body.
  if (method !== "GET") headers["Content-Type"] = opts.contentType ?? "application/json";
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : rawBody,
  });
}

function grantBody(uuid: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    uuid,
    idempotencyKey: uuid,
    mediaFileId: "media-s304",
    r2ObjectKey: "user/t/s304.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-s304",
    generation: 1,
    ownerUserId: "00000000-0000-4000-8000-000000000001",
    tenantId: "tenant-s304",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  });
}

interface EnvelopeError {
  code: string;
  message: string;
  requestId: string;
  retryable: boolean;
}

/** Exact internal-envelope assertion: shape keys, catalogue message,
 *  retryable derivation, uuid-shaped requestId. Returns the error object. */
async function expectEnvelope(res: Response, status: number, code: string, message: string, retryable: boolean): Promise<EnvelopeError> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: EnvelopeError };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBe(message);
  expect(body.error.retryable).toBe(retryable);
  expect(body.error.requestId).toMatch(UUID_RE);
  return body.error;
}

const MSG = {
  NOT_FOUND: "The requested resource was not found.",
  INTERNAL_ERROR: "An internal error occurred.",
  METHOD_NOT_ALLOWED: "The method is not allowed.",
  UNSUPPORTED_CONTENT_TYPE: "The request content type is not supported.",
  REQUEST_BODY_TOO_LARGE: "The request body is too large.",
  MISSING_AUTHENTICATION_HEADERS: "Authentication headers are missing.",
  INVALID_KEY_ID: "The signing key is not recognized.",
  INVALID_TIMESTAMP: "The request timestamp is invalid.",
  REQUEST_TIMESTAMP_EXPIRED: "The request timestamp has expired.",
  INVALID_SIGNATURE: "The request signature is invalid.",
  INVALID_JSON: "The request body is not valid JSON.",
  INVALID_GRANT: "The grant request is invalid.",
  IDEMPOTENCY_KEY_MISMATCH: "The idempotency key does not match the request.",
  IDEMPOTENCY_CONFLICT: "The idempotency key conflicts with a previous request.",
  CONFIG_ERROR: "The gateway is not configured correctly.",
  INVALID_DELETION: "The deletion request is invalid.",
  INVALID_DELETE_ATTESTATION: "The delete attestation is invalid.",
  DELETION_FENCE_MISMATCH: "The deletion fence does not match.",
  DELETION_NOT_DRAINED: "The deletion has not drained.",
  DELETION_FANOUT_FAILED: "The deletion fan-out failed.",
  INVALID_POLICY: "The policy request is invalid.",
  INVALID_POLICY_REVISION: "The policy revision is invalid.",
} as const;

describe("Slice 304 T2 — dispatcher enveloped cells (404 / 500 / 405)", () => {
  it("unknown _internal route -> 404 NOT_FOUND enveloped, retryable false", async () => {
    const res = await SELF.fetch("https://media.viapost.net/_internal/v1/unknown-route", { method: "POST" });
    await expectEnvelope(res, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
  });

  it("catch-all throw (signed policy tenant segment '%' fails decodeURIComponent after auth) -> 500 INTERNAL_ERROR enveloped, retryable true", async () => {
    const res = await SELF.fetch(
      await sign("/_internal/v1/tenants/%/media-policy", "PUT", crypto.randomUUID(), "{}"),
    );
    await expectEnvelope(res, 500, "INTERNAL_ERROR", MSG.INTERNAL_ERROR, true);
  });

  it("GET on internal grants route -> 405 METHOD_NOT_ALLOWED enveloped + Allow: POST retained (A2)", async () => {
    const res = await SELF.fetch("https://media.viapost.net/_internal/v1/grants/ensure", { method: "GET" });
    await expectEnvelope(res, 405, "METHOD_NOT_ALLOWED", MSG.METHOD_NOT_ALLOWED, false);
    expect(res.headers.get("Allow")).toContain("POST");
  });

  it("requestId is minted per fetch: two identical 404s carry distinct uuids", async () => {
    const a = await SELF.fetch("https://media.viapost.net/_internal/v1/unknown-route", { method: "POST" });
    const b = await SELF.fetch("https://media.viapost.net/_internal/v1/unknown-route", { method: "POST" });
    const ea = await expectEnvelope(a, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
    const eb = await expectEnvelope(b, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
    expect(ea.requestId).not.toBe(eb.requestId);
  });
});

describe("Slice 304 T2 — authenticate() failures enveloped (401 ordering unchanged)", () => {
  it("415 UNSUPPORTED_CONTENT_TYPE enveloped, retryable false (A2 status retained)", async () => {
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), "{}", { contentType: "text/plain" }),
    );
    await expectEnvelope(res, 415, "UNSUPPORTED_CONTENT_TYPE", MSG.UNSUPPORTED_CONTENT_TYPE, false);
  });

  it("413 REQUEST_BODY_TOO_LARGE enveloped (>64 KiB ceiling unchanged), retryable false", async () => {
    const raw = "x".repeat(70 * 1024);
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), raw),
    );
    await expectEnvelope(res, 413, "REQUEST_BODY_TOO_LARGE", MSG.REQUEST_BODY_TOO_LARGE, false);
  });

  it("401 MISSING_AUTHENTICATION_HEADERS enveloped, retryable false", async () => {
    const res = await SELF.fetch("https://media.viapost.net/_internal/v1/grants/ensure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await expectEnvelope(res, 401, "MISSING_AUTHENTICATION_HEADERS", MSG.MISSING_AUTHENTICATION_HEADERS, false);
  });

  it("401 INVALID_KEY_ID enveloped (unknown key id)", async () => {
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), "{}", { keyId: "viapost-unknown-s304" }),
    );
    await expectEnvelope(res, 401, "INVALID_KEY_ID", MSG.INVALID_KEY_ID, false);
  });

  it("401 INVALID_TIMESTAMP enveloped (non-numeric timestamp)", async () => {
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), "{}", { timestamp: "not-a-number" }),
    );
    await expectEnvelope(res, 401, "INVALID_TIMESTAMP", MSG.INVALID_TIMESTAMP, false);
  });

  it("401 REQUEST_TIMESTAMP_EXPIRED enveloped (stale but correctly signed)", async () => {
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), "{}", { timestamp: String(nowSeconds() - 7200) }),
    );
    await expectEnvelope(res, 401, "REQUEST_TIMESTAMP_EXPIRED", MSG.REQUEST_TIMESTAMP_EXPIRED, false);
  });

  it("401 INVALID_SIGNATURE enveloped (tampered signature, fresh timestamp)", async () => {
    const req = await sign("/_internal/v1/grants/ensure", "POST", crypto.randomUUID(), "{}");
    req.headers.set("X-Viapost-Signature", "0".repeat(64));
    const res = await SELF.fetch(req);
    await expectEnvelope(res, 401, "INVALID_SIGNATURE", MSG.INVALID_SIGNATURE, false);
  });
});

describe("Slice 304 T2 — grant handler enveloped cells (400 / 409-unified / 503)", () => {
  it("400 INVALID_JSON enveloped (readJson failure threaded with requestId)", async () => {
    const uuid = crypto.randomUUID();
    const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, "not-json{"));
    await expectEnvelope(res, 400, "INVALID_JSON", MSG.INVALID_JSON, false);
  });

  it("400 INVALID_GRANT enveloped (field validator, catalogue message)", async () => {
    const uuid = crypto.randomUUID();
    const res = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, { ownerUserId: "00000000-0000-4000-8000-000000000001", tenantId: "" })),
    );
    await expectEnvelope(res, 400, "INVALID_GRANT", MSG.INVALID_GRANT, false);
  });

  it("409-unification (grant-validation): header/body idempotency mismatch -> 409 (was 400)", async () => {
    const uuid = crypto.randomUUID();
    const other = crypto.randomUUID();
    const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", other, grantBody(uuid)));
    await expectEnvelope(res, 409, "IDEMPOTENCY_KEY_MISMATCH", MSG.IDEMPOTENCY_KEY_MISMATCH, false);
  });

  it("409 grant-conflict passthrough stays 409 enveloped (same uuid, different request fingerprint)", async () => {
    const uuid = "30424042-4242-4404-8404-424242424242";
    const first = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, { mediaFileId: "media-s304-conflict-a" })),
    );
    expect(first.status).toBe(200);
    const second = await SELF.fetch(
      await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid, { mediaFileId: "media-s304-conflict-b" })),
    );
    await expectEnvelope(second, 409, "IDEMPOTENCY_CONFLICT", MSG.IDEMPOTENCY_CONFLICT, false);
  });

  it("500 INTERNAL_ERROR enveloped, retryable true (direct fetch, signing keyring var removed; pure-V2 grant path has no 503 CONFIG_ERROR emitter)", async () => {
    const uuid = crypto.randomUUID();
    const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid));
    const envArg = { ...(env as unknown as Record<string, unknown>) } as Record<string, unknown>;
    delete envArg.GRANT_URL_SIGNING_KEYRING;
    const res = await worker.fetch(req, envArg as unknown as GatewayEnv, createExecutionContext());
    await expectEnvelope(res, 500, "INTERNAL_ERROR", MSG.INTERNAL_ERROR, true);
  });
});

describe("Slice 304 T2 — deletion handler enveloped cells (400 / 404 / 409-unified / 503)", () => {
  const beginPath = "/_internal/v1/deletions/begin";
  // U-03 T9: drain identity rides signed URL segments on an empty-body GET.
  const drainPath = (mediaId: string, deletionId: string) =>
    `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/drain-status`;
  // T8: finalize identity rides signed URL segments (encoded per segment);
  // the legacy body-only route is retired (404 pin below).
  const finalizePath = (mediaId: string, deletionId: string) =>
    `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/finalize`;
  const idem = (op: string, mediaId: string, deletionId: string) => `${mediaId}:${deletionId}:${op}`;

  it("400 INVALID_DELETION enveloped (empty mediaId)", async () => {
    const media = "";
    const res = await SELF.fetch(
      await sign(beginPath, "POST", idem("begin", media, DEL_A), JSON.stringify({ mediaId: media, deletionId: DEL_A })),
    );
    await expectEnvelope(res, 400, "INVALID_DELETION", MSG.INVALID_DELETION, false);
  });

  it("409-unification (deletion equality): Idempotency-Key != body ids -> 409 (was 400)", async () => {
    const media = "s304-eq-media";
    const res = await SELF.fetch(
      await sign(beginPath, "POST", "s304-wrong-idem", JSON.stringify({ mediaId: media, deletionId: DEL_A })),
    );
    await expectEnvelope(res, 409, "IDEMPOTENCY_KEY_MISMATCH", MSG.IDEMPOTENCY_KEY_MISMATCH, false);
  });

  it("400 INVALID_DELETE_ATTESTATION stays 400 enveloped (finalize without attestation)", async () => {
    const media = "s304-attest-media";
    const res = await SELF.fetch(
      await sign(finalizePath(media, DEL_A), "POST", idem("finalize", media, DEL_A), JSON.stringify({})),
    );
    await expectEnvelope(res, 400, "INVALID_DELETE_ATTESTATION", MSG.INVALID_DELETE_ATTESTATION, false);
  });

  it("404 NOT_FOUND enveloped (drain of unknown deletion)", async () => {
    const media = "s304-unknown-media";
    const res = await SELF.fetch(
      await sign(drainPath(media, DEL_A), "GET", idem("drain", media, DEL_A), ""),
    );
    await expectEnvelope(res, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
  });

  it("409 DELETION_FENCE_MISMATCH enveloped (second Begin with different deletionId)", async () => {
    const media = "s304-fence-media";
    const first = await SELF.fetch(
      await sign(beginPath, "POST", idem("begin", media, DEL_A), JSON.stringify({ mediaId: media, deletionId: DEL_A })),
    );
    expect(first.status).toBe(200);
    const second = await SELF.fetch(
      await sign(beginPath, "POST", idem("begin", media, DEL_B), JSON.stringify({ mediaId: media, deletionId: DEL_B })),
    );
    await expectEnvelope(second, 409, "DELETION_FENCE_MISMATCH", MSG.DELETION_FENCE_MISMATCH, false);
  });

  it("409 DELETION_NOT_DRAINED enveloped (finalize before any drain latch)", async () => {
    const media = "s304-notdrained-media";
    const begun = await SELF.fetch(
      await sign(beginPath, "POST", idem("begin", media, DEL_A), JSON.stringify({ mediaId: media, deletionId: DEL_A })),
    );
    expect(begun.status).toBe(200);
    const res = await SELF.fetch(
      await sign(
        finalizePath(media, DEL_A),
        "POST",
        idem("finalize", media, DEL_A),
        JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } }),
      ),
    );
    await expectEnvelope(res, 409, "DELETION_NOT_DRAINED", MSG.DELETION_NOT_DRAINED, false);
  });

  it("503 DELETION_FANOUT_FAILED enveloped, retryable true (facade beginDeletion throws once)", async () => {
    const media = "s304-fanout-media";
    const ns = env.MEDIA_DELETION as unknown as { getByName(name: string): unknown };
    const original = ns.getByName;
    const bound = original.bind(ns);
    ns.getByName = (name: string) => {
      const real = bound(name) as object;
      if (name !== `media:${media}:deletion`) return real;
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "beginDeletion") {
            return async () => {
              throw new Error("slice304 simulated facade outage");
            };
          }
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
        },
      });
    };
    try {
      const res = await SELF.fetch(
        await sign(beginPath, "POST", idem("begin", media, DEL_A), JSON.stringify({ mediaId: media, deletionId: DEL_A })),
      );
      await expectEnvelope(res, 503, "DELETION_FANOUT_FAILED", MSG.DELETION_FANOUT_FAILED, true);
    } finally {
      ns.getByName = original;
    }
  });
});

describe("T8 finalize path — enveloped dispatch cells", () => {
  const beginPath = "/_internal/v1/deletions/begin";
  // U-03 T9: drain identity rides signed URL segments on an empty-body GET.
  const drainPath = (mediaId: string, deletionId: string) =>
    `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/drain-status`;
  const finalizePath = (mediaId: string, deletionId: string) =>
    `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/finalize`;
  const idem = (op: string, mediaId: string, deletionId: string) => `${mediaId}:${deletionId}:${op}`;
  const attestation = () => JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });

  async function begunAndDrained(media: string): Promise<void> {
    const begun = await SELF.fetch(
      await sign(beginPath, "POST", idem("begin", media, DEL_A), JSON.stringify({ mediaId: media, deletionId: DEL_A })),
    );
    expect(begun.status).toBe(200);
    const drained = await SELF.fetch(
      await sign(drainPath(media, DEL_A), "GET", idem("drain", media, DEL_A), ""),
    );
    expect(drained.status).toBe(200);
  }

  it("legacy body-only finalize route -> 404 NOT_FOUND enveloped (drained media, would-be 200 shape)", async () => {
    const media = "t8-env-legacy-media";
    await begunAndDrained(media);
    const res = await SELF.fetch(
      await sign(
        "/_internal/v1/deletions/finalize",
        "POST",
        idem("finalize", media, DEL_A),
        JSON.stringify({ mediaId: media, deletionId: DEL_A, deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } }),
      ),
    );
    await expectEnvelope(res, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
  });

  it("wrong method on segment finalize route -> 405 METHOD_NOT_ALLOWED enveloped + Allow: POST", async () => {
    const res = await SELF.fetch(`https://media.viapost.net${finalizePath("t8-env-method-media", DEL_A)}`, { method: "GET" });
    await expectEnvelope(res, 405, "METHOD_NOT_ALLOWED", MSG.METHOD_NOT_ALLOWED, false);
    expect(res.headers.get("Allow")).toContain("POST");
  });

  it("signature binds to pathname: tampered segment -> 401 INVALID_SIGNATURE enveloped", async () => {
    const media = "t8-env-sig-media";
    const rawBody = attestation();
    const signed = await sign(finalizePath(media, DEL_A), "POST", idem("finalize", media, DEL_A), rawBody);
    const tampered = new Request(`https://media.viapost.net${finalizePath("t8-env-sig-other", DEL_A)}`, {
      method: "POST",
      headers: signed.headers,
      body: rawBody,
    });
    const res = await SELF.fetch(tampered);
    await expectEnvelope(res, 401, "INVALID_SIGNATURE", MSG.INVALID_SIGNATURE, false);
  });

  it("key mismatch vs decoded path ids -> 409 IDEMPOTENCY_KEY_MISMATCH enveloped", async () => {
    const media = "t8-env-key-media";
    const res = await SELF.fetch(await sign(finalizePath(media, DEL_A), "POST", "t8-env-wrong-idem", attestation()));
    await expectEnvelope(res, 409, "IDEMPOTENCY_KEY_MISMATCH", MSG.IDEMPOTENCY_KEY_MISMATCH, false);
  });

  it("malformed percent segment after auth -> 400 INVALID_DELETION enveloped; without auth -> 401 (no pre-auth decode)", async () => {
    const malformedPath = `/_internal/v1/deletions/%zz/${DEL_A}/finalize`;
    const authed = await SELF.fetch(await sign(malformedPath, "POST", `x:${DEL_A}:finalize`, attestation()));
    await expectEnvelope(authed, 400, "INVALID_DELETION", MSG.INVALID_DELETION, false);

    const unauthenticated = await SELF.fetch(`https://media.viapost.net${malformedPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: attestation(),
    });
    await expectEnvelope(unauthenticated, 401, "MISSING_AUTHENTICATION_HEADERS", MSG.MISSING_AUTHENTICATION_HEADERS, false);
  });

  it("encoded slash segment -> 400 INVALID_DELETION enveloped", async () => {
    const path = `/_internal/v1/deletions/${encodeURIComponent("t8/env-x")}/${DEL_A}/finalize`;
    const res = await SELF.fetch(await sign(path, "POST", `t8/env-x:${DEL_A}:finalize`, attestation()));
    await expectEnvelope(res, 400, "INVALID_DELETION", MSG.INVALID_DELETION, false);
  });

  it("contradictory body ids -> 400 INVALID_DELETION enveloped", async () => {
    const media = "t8-env-bodyids-media";
    const res = await SELF.fetch(
      await sign(
        finalizePath(media, DEL_A),
        "POST",
        idem("finalize", media, DEL_A),
        JSON.stringify({ mediaId: media, deletionId: DEL_B, deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } }),
      ),
    );
    await expectEnvelope(res, 400, "INVALID_DELETION", MSG.INVALID_DELETION, false);
  });
});

describe("pure-V2 media-policy deprecated no-op (authenticated 200)", () => {
  const path = "/_internal/v1/tenants/tenant-s304/media-policy";

  it("authenticated PUT with {} body -> 200 {ok:true,tenantId,deprecated:true}", async () => {
    const res = await SELF.fetch(await sign(path, "PUT", crypto.randomUUID(), "{}"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, tenantId: "tenant-s304", deprecated: true });
  });

  it("authenticated PUT with legacy invalid-revision body still -> 200 deprecated no-op (body ignored)", async () => {
    const res = await SELF.fetch(
      await sign(path, "PUT", crypto.randomUUID(), JSON.stringify({ effectivePolicy: {}, platformPolicyRevision: "one", tenantPolicyVersion: 1 })),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, tenantId: "tenant-s304", deprecated: true });
  });
});

describe("Slice 304 T2 — envelope helper unit cells (catalogue fallback + retryable derivation)", () => {
  it("unknown code -> generic per-status message, never derived from the code string (rule 1)", async () => {
    const rid = crypto.randomUUID();
    const res = jsonInternalError(400, "SOME_UNKNOWN_CODE_XYZ", rid);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: EnvelopeError };
    expect(body.error.code).toBe("SOME_UNKNOWN_CODE_XYZ");
    expect(body.error.message).toBe("The request is invalid.");
    expect(body.error.message).not.toContain("SOME_UNKNOWN_CODE_XYZ");
    expect(body.error.requestId).toBe(rid);
    expect(body.error.retryable).toBe(false);
  });

  it("retryable derivation frozen per §2.3: 429/500/503 true; 400/401/404/405/409/413/415 false", async () => {
    const rid = crypto.randomUUID();
    for (const status of [400, 401, 404, 405, 409, 413, 415]) {
      const res = jsonInternalError(status, "WHATEVER", rid);
      const body = (await res.json()) as { error: EnvelopeError };
      expect(body.error.retryable, `status ${status}`).toBe(false);
    }
    for (const status of [429, 500, 503]) {
      const res = jsonInternalError(status, "WHATEVER", rid);
      const body = (await res.json()) as { error: EnvelopeError };
      expect(body.error.retryable, `status ${status}`).toBe(true);
    }
  });
});

describe("Slice 304 T2 — public-plane byte-identity controls (raw text unchanged)", () => {
  it("unknown host -> 404 legacy body byte-identical", async () => {
    const res = await SELF.fetch("https://evil.example/x/f.txt");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"success":false,"error":"NOT_FOUND"}');
  });

  it("loopback host with flag absent -> 404 NOT_FOUND legacy byte-identical (Slice 295 gate untouched)", async () => {
    const res = await SELF.fetch(new Request("http://127.0.0.1:8791/x/f.txt"));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"success":false,"error":"NOT_FOUND"}');
  });

  it("http on allowlisted host -> 400 INVALID_PROTOCOL legacy byte-identical", async () => {
    const res = await SELF.fetch("http://media.viapost.net/x/f.txt");
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"success":false,"error":"INVALID_PROTOCOL"}');
  });

  it("bogus token -> 401 INVALID_GRANT legacy byte-identical (pure V2)", async () => {
    const res = await SELF.fetch("https://media.viapost.net/x/f.txt");
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('{"success":false,"error":"INVALID_GRANT"}');
  });

  it("POST on public route -> 405 legacy body byte-identical + Allow retained", async () => {
    const res = await SELF.fetch("https://media.viapost.net/x/f.txt", { method: "POST" });
    expect(res.status).toBe(405);
    expect(await res.text()).toBe('{"success":false,"error":"METHOD_NOT_ALLOWED"}');
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("POST /healthz -> 405 legacy byte-identical (healthz excluded from envelope map, P9)", async () => {
    const res = await SELF.fetch("https://media.viapost.net/healthz", { method: "POST" });
    expect(res.status).toBe(405);
    expect(await res.text()).toBe('{"success":false,"error":"METHOD_NOT_ALLOWED"}');
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
  });

  it("GET /healthz still 200 OK (control)", async () => {
    const res = await SELF.fetch("https://media.viapost.net/healthz");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
  });
});
