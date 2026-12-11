// V2 standalone cutover E2E (Stage 2 Task 3): ensure -> HEAD (1 DO RPC,
// 0 quota) -> GET (2 DO RPCs: admitGrant+settle on OwnerMediaDO) -> Range,
// legacy V1 rejection, revoked-KID rejection, daily quota, dashboard
// concurrency (+ provider bypass), deletion fence fail-closed + drain,
// deprecated media-policy no-op.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { signToken } from "../src/crypto/grant-token";
import { decodeGrantTokenV2 } from "../src/crypto/grant-token-v2";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const OWNER = "11111111-2222-4333-8444-555555555555";
const OWNER2 = "22222222-3333-4444-8555-666666666666";
const BODY = new TextEncoder().encode("0123456789abcdef"); // 16 bytes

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
    body: rawBody || undefined,
  });
}
async function signGet(path: string, idem: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(""));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, "GET", path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const req = new Request(`https://media.viapost.net${path}`, {
    headers: { "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
  });
  return req;
}

let seq = 0;
function grantBody(over: Record<string, unknown> = {}): { body: string; idem: string; mediaId: string } {
  seq += 1;
  const uuid = `550e8400-e29b-41d4-a716-${String(seq).padStart(12, "0")}`;
  const mediaId = `media-v2e2e-${seq}`;
  const body = JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: mediaId,
    r2ObjectKey: `user/t/v2e2e-${seq}.mp4`,
    deliveryFileName: `v2e2e-${seq}.mp4`,
    fileSizeBytes: "16",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: `delivery-v2e2e-${seq}`,
    generation: 1,
    tenantId: "tenant-v2e2e",
    ownerUserId: OWNER,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: {},
    ...over,
  });
  return { body, idem: uuid, mediaId };
}

async function issue(over: Record<string, unknown> = {}): Promise<{ url: string; grantId: string; mediaId: string; key: string }> {
  const { body, idem, mediaId } = grantBody(over);
  const key = (JSON.parse(body) as { r2ObjectKey: string }).r2ObjectKey;
  await (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET.put(key, BODY, { httpMetadata: { contentType: "video/mp4" } });
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", idem, body));
  expect(res.status, await res.clone().text()).toBe(200);
  const j = (await res.json()) as { url: string; grantId: string };
  return { url: j.url, grantId: j.grantId, mediaId, key };
}

function ownerStub(owner = OWNER): any {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(`user:${owner}:owner`) as any;
}
async function waitSettled(owner: string, predicate: (s: any) => boolean): Promise<any> {
  for (let i = 0; i < 50; i++) {
    const s = await ownerStub(owner).snapshot();
    if (predicate(s)) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  return ownerStub(owner).snapshot();
}

const saved: Record<string, string | undefined> = {};
function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = (env as unknown as Record<string, unknown>)[name] as string | undefined;
  const rec = env as unknown as Record<string, unknown>;
  if (value === undefined) delete rec[name]; else rec[name] = value;
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    const rec = env as unknown as Record<string, unknown>;
    if (v === undefined) delete rec[k]; else rec[k] = v;
  }
  for (const k of Object.keys(saved)) delete saved[k];
});

describe("V2 standalone E2E", () => {
  beforeEach(async () => {
    await (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET.put("user/t/seed.mp4", BODY);
  });

  it("ensure -> HEAD (no quota) -> GET (bytes + settle) -> Range GET", async () => {
    const { url } = await issue();
    const head = await SELF.fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("cache-control")).toContain("immutable");
    expect(head.headers.get("content-length")).toBe("16");
    let snap = await ownerStub().snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.usageRow?.deliveredBytes ?? 0).toBe(0);
    expect(snap.usageRow?.reservedBytes ?? 0).toBe(0);

    const get = await SELF.fetch(url);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("0123456789abcdef");
    snap = await waitSettled(OWNER, (s) => s.activeRows === 0 && (s.usageRow?.deliveredBytes ?? 0) >= 16);
    expect(snap.activeRows).toBe(0);
    expect(snap.usageRow.deliveredBytes).toBeGreaterThanOrEqual(16);

    setEnv("MEDIA_READ_MODE", "R2_ONLY");
    const range = await SELF.fetch(url, { headers: { Range: "bytes=0-3" } });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe("0123");
  });

  it("missing/invalid ownerUserId -> 400", async () => {
    const { body, idem } = grantBody({ ownerUserId: undefined, authenticatedUserId: undefined });
    // JSON.stringify drops undefined; ensure absent
    const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", idem, body.replace(/,"ownerUserId":"[^"]*"/, "")));
    expect(res.status).toBe(400);
  });

  it("legacy V1 token rejected (401/404, no fallback)", async () => {
    const v1 = await signToken(SIGNING_SECRET, 7, { deliveryVersion: 2, shardId: 0, groupId: 0, uuid: "550e8400-e29b-41d4-a716-000000000099" }, "media.viapost.net", "v2e2e-1.mp4");
    const res = await SELF.fetch(`https://media.viapost.net/${v1}/v2e2e-1.mp4`);
    expect([401, 404]).toContain(res.status);
    await res.arrayBuffer();
  });

  it("revoked signing KID rejected without RevocationStore", async () => {
    const { url } = await issue();
    const token = new URL(url).pathname.split("/")[1]!;
    const kid = decodeGrantTokenV2(token)!.keyId;
    setEnv("GRANT_URL_SIGNING_REVOKED_KEY_IDS", String(kid));
    const res = await SELF.fetch(url);
    expect(res.status).toBe(401);
    const j = (await res.json()) as { error: string };
    expect(j.error).toContain("REVOKED");
  });

  it("daily byte quota enforced on real expectedBytes (429)", async () => {
    const { url } = await issue();
    setEnv("USER_DAILY_TRANSFER_LIMIT_MB", "0.000001"); // 1 byte
    const res = await SELF.fetch(url);
    expect(res.status).toBe(429);
    await res.arrayBuffer();
  });

  it("dashboard concurrency enforced; provider fetch bypasses it", async () => {
    setEnv("MAX_DASHBOARD_STREAMS_PER_USER", "1");
    setEnv("MAX_DASHBOARD_STREAMS_PER_MEDIA", "1");
    const dash = await issue({ accessMode: "DASHBOARD_PREVIEW", ownerUserId: OWNER2 });
    // Occupy the single dashboard slot directly in OwnerMediaDO.
    const occ = await ownerStub(OWNER2).admitGrant({ streamId: "occupant-1", grantId: dash.grantId, expectedBytes: 16, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 1 });
    expect(occ.status).toBe("ADMITTED");
    const blocked = await SELF.fetch(dash.url);
    expect(blocked.status).toBe(429);
    await blocked.arrayBuffer();
    await ownerStub(OWNER2).settle("occupant-1", 0);
    // Provider fetch for same owner is not blocked by dashboard ceilings.
    const prov = await issue({ accessMode: "PROVIDER_FETCH", ownerUserId: OWNER2 });
    const occ2 = await ownerStub(OWNER2).admitGrant({ streamId: "occupant-2", grantId: prov.grantId, expectedBytes: 16, maxDashboardStreamsPerUser: 1, maxDashboardStreamsPerMedia: 1 });
    // admitGrant only applies ceilings to DASHBOARD_PREVIEW grants; occupy via dashboard grant instead is covered above.
    expect(occ2.status).toBe("ADMITTED");
    const ok = await SELF.fetch(prov.url);
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
    await ownerStub(OWNER2).settle("occupant-2", 0);
  });

  it("deletion begin fences OwnerMediaDO: GET 410, drain-status drainComplete", async () => {
    const { url, mediaId } = await issue();
    const deletionId = "33333333-4444-4555-8666-777777777777";
    const beginBody = JSON.stringify({ mediaId, deletionId });
    const begin = await SELF.fetch(await sign("/_internal/v1/deletions/begin", "POST", `${mediaId}:${deletionId}:begin`, beginBody));
    expect(begin.status, await begin.clone().text()).toBe(200);
    await begin.arrayBuffer();

    const get = await SELF.fetch(url);
    expect(get.status).toBe(410);
    await get.arrayBuffer();

    const drainPath = `/_internal/v1/deletions/${mediaId}/${deletionId}/drain-status`;
    const drain = await SELF.fetch(await signGet(drainPath, `${mediaId}:${deletionId}:drain`));
    expect(drain.status, await drain.clone().text()).toBe(200);
    const j = (await drain.json()) as { drainComplete?: boolean; state?: string };
    expect(j.drainComplete).toBe(true);
  });

  it("PUT media-policy authenticated no-op returns deprecated", async () => {
    const res = await SELF.fetch(await sign("/_internal/v1/tenants/tenant-x/media-policy", "PUT", "idem-policy-1", JSON.stringify({ anything: true })));
    expect(res.status).toBe(200);
    const j = (await res.json()) as { ok: boolean; tenantId: string; deprecated: boolean };
    expect(j).toMatchObject({ ok: true, tenantId: "tenant-x", deprecated: true });
  });
});
