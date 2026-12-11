// Shared HTTP helpers (CORS, JSON errors, no-store).

import type { GatewayEnv } from "./config";

export function noStoreHeaders(additional?: HeadersInit): Headers {
  const headers = new Headers(additional);
  headers.set("Cache-Control", "private, no-store, max-age=0");
  headers.set("Pragma", "no-cache");
  headers.set("Expires", "0");
  return headers;
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: noStoreHeaders({ "Content-Type": "application/json; charset=utf-8" }),
  });
}

export function jsonError(status: number, code: string): Response {
  return json(status, { success: false, error: code });
}

// Slice 304 (Slice 292 T2): internal-plane error envelope
// `{error:{code,message,requestId,retryable}}` (plan §2.2/§2.3). Internal
// routes ONLY — the public delivery plane keeps `jsonError` byte-identical
// above (§2.2 rule 4). `message` comes from the fixed per-code catalogue
// below (rule 1): no interpolation of ids, paths, reasons, or upstream
// text; unknown codes fall back to a generic per-status message.
// `retryable` is emitter-frozen by status (rule 3): true for 429/500/503,
// false otherwise (incl. retained 405/415 per the §2.3 A2 deviation row).
const INTERNAL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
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
  INVALID_OWNER_USER_ID: "The owner user id is invalid.",
  MEDIA_DELETED: "The media resource has been deleted.",
  IDEMPOTENCY_CONFLICT: "The idempotency key conflicts with a previous request.",
  INVALID_IDEMPOTENCY_KEY: "The idempotency key is invalid.",
  IDEMPOTENCY_KEY_MISMATCH: "The idempotency key does not match the request.",
  INVALID_OBJECT_REFERENCE: "The object reference is invalid.",
  INVALID_FILE_NAME: "The file name is invalid.",
  INVALID_FILE_SIZE: "The file size is invalid.",
  INVALID_EXPIRATION: "The expiration time is invalid.",
  INVALID_ACCESS_MODE: "The access mode is invalid.",
  GET_METHOD_REQUIRED: "The grant must allow GET.",
  UNSUPPORTED_METHOD: "The grant includes an unsupported method.",
  GRANT_ALREADY_EXPIRED: "The grant is already expired.",
  GRANT_TTL_TOO_LONG: "The grant TTL is too long.",
  CONFIG_ERROR: "The gateway is not configured correctly.",
  MEDIA_DELETION_FENCED: "The media resource has been deleted.",
  RENEWAL_REFUSED: "The grant renewal was refused.",
  GRANT_PREVIOUSLY_FAILED: "The grant previously failed.",
  INVALID_DELETION: "The deletion request is invalid.",
  INVALID_DELETE_ATTESTATION: "The delete attestation is invalid.",
  DELETION_FENCE_MISMATCH: "The deletion fence does not match.",
  DELETION_NOT_DRAINED: "The deletion has not drained.",
  DELETION_FANOUT_FAILED: "The deletion fan-out failed.",
  INVALID_POLICY: "The policy request is invalid.",
  INVALID_POLICY_REVISION: "The policy revision is invalid.",
};

const INTERNAL_STATUS_FALLBACK_MESSAGES: Readonly<Record<number, string>> = {
  400: "The request is invalid.",
  401: "Authentication failed.",
  403: "Forbidden.",
  404: "The requested resource was not found.",
  405: "The method is not allowed.",
  409: "The request conflicts with current state.",
  413: "The request body is too large.",
  415: "The request content type is not supported.",
  422: "The request is semantically invalid.",
  429: "Too many requests.",
  500: "An internal error occurred.",
  503: "The service is temporarily unavailable.",
};

export function internalErrorMessage(status: number, code: string): string {
  return INTERNAL_ERROR_MESSAGES[code] ?? INTERNAL_STATUS_FALLBACK_MESSAGES[status] ?? "The request failed.";
}

export function internalRetryable(status: number): boolean {
  return status === 429 || status === 500 || status === 503;
}

export function jsonInternalError(status: number, code: string, requestId: string, headers?: HeadersInit, reason?: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code,
        ...(reason ? { reason } : {}),
        message: internalErrorMessage(status, code),
        requestId,
        retryable: internalRetryable(status),
      },
    }),
    { status, headers: noStoreHeaders({ "Content-Type": "application/json; charset=utf-8", ...headers }) },
  );
}

// Internal-plane 405 (A2 retained exception): envelope shape with the
// `Allow` header preserved. Public/healthz sites keep `methodNotAllowed`.
export function internalMethodNotAllowed(allowed: string[], requestId: string): Response {
  return jsonInternalError(405, "METHOD_NOT_ALLOWED", requestId, { Allow: allowed.join(", ") });
}

export function methodNotAllowed(allowed: string[]): Response {
  return new Response(JSON.stringify({ success: false, error: "METHOD_NOT_ALLOWED" }), {
    status: 405,
    headers: noStoreHeaders({ "Content-Type": "application/json; charset=utf-8", Allow: allowed.join(", ") }),
  });
}

export function allowedOrigins(env: GatewayEnv): Set<string> {
  return new Set((env.CORS_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean));
}

export function applyCors(request: Request, headers: Headers, env: GatewayEnv): void {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).has(origin)) return;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified");
  const vary = headers.get("Vary");
  headers.set("Vary", vary ? `${vary}, Origin` : "Origin");
}

export function preflight(request: Request, env: GatewayEnv): Response {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).has(origin)) return jsonError(403, "CORS_ORIGIN_NOT_ALLOWED");
  const headers = noStoreHeaders({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-Range, Content-Type",
    "Access-Control-Max-Age": "600",
  });
  headers.set("Vary", "Origin");
  return new Response(null, { status: 204, headers });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
