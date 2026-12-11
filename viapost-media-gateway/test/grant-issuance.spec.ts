// Integration: grant issuance over real DOs via env namespace stubs (unit style).
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const UUID = "550e8400-e29b-41d4-a716-446655440000";

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Viapost-Key-Id": KEY_ID,
      "X-Viapost-Timestamp": ts,
      "X-Viapost-Signature": sigHex,
      "Idempotency-Key": idem,
    },
    body: rawBody,
  });
}

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    idempotencyKey: UUID,
    uuid: UUID,
    mediaFileId: "media-1",
    r2ObjectKey: "user/t/m1.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-1",
    generation: 1,
    ownerUserId: "00000000-0000-4000-8000-000000000001",
    tenantId: "tenant-issuance",
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
    ...overrides,
  });
}

describe("grant issuance (DO-backed)", () => {
  it("401 without signature header", async () => {
    const res = await SELF.fetch("https://media.viapost.net/_internal/v1/grants/ensure", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("issues a grant, retry returns the identical URL (criterion 1)", async () => {
    const raw = grantBody();
    const req1 = await sign("/_internal/v1/grants/ensure", "POST", UUID, raw);
    const res1 = await SELF.fetch(req1);
    expect(res1.status).toBe(200);
    const b1 = (await res1.json()) as { url: string; shardId: number; groupId: number };
    expect(b1.url).toContain("media.viapost.net");

    const req2 = await sign("/_internal/v1/grants/ensure", "POST", UUID, raw);
    const res2 = await SELF.fetch(req2);
    expect(res2.status).toBe(200);
    const b2 = (await res2.json()) as { url: string };
    expect(b2.url).toBe(b1.url);
  });

  it("same UUID with a different object key → 409 (criterion 4)", async () => {
    const raw = grantBody({ r2ObjectKey: "user/t/other.mp4" });
    const req = await sign("/_internal/v1/grants/ensure", "POST", UUID, raw);
    const res = await SELF.fetch(req);
    expect(res.status).toBe(409);
  });

  it("bad signature → 401", async () => {
    const req = await sign("/_internal/v1/grants/ensure", "POST", UUID, grantBody());
    req.headers.set("X-Viapost-Signature", "0".repeat(64));
    const res = await SELF.fetch(req);
    expect(res.status).toBe(401);
  });

  // Slice 305 T4: old path retired — signed POST to /_internal/v1/grants
  // must fall through the internal dispatcher to the current internal
  // 404 idiom (index.ts jsonError(404, "NOT_FOUND")). Accept the
  // enveloped shape {error:{code}} if Slice 304 has landed it; the
  // status+code pin is identical either way.
  it("old grants path → 404 NOT_FOUND (Slice 305 T4 rename)", async () => {
    const req = await sign("/_internal/v1/grants", "POST", UUID, grantBody());
    const res = await SELF.fetch(req);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { success?: unknown; error?: unknown };
    const code = typeof body.error === "string" ? body.error : (body.error as { code?: unknown } | null)?.code;
    expect(code).toBe("NOT_FOUND");
  });
});
