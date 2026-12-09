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
