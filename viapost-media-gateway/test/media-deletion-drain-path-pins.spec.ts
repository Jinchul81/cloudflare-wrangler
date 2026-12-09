// U-03 T9 — drain-status dispatch is the approved route-scoped GET variant
// (Slice 324 B3-C, spec B3/B7): GET
// /_internal/v1/deletions/{mediaId}/{deletionId}/drain-status, NO body and
// NO Content-Type, signed over pathname + GET method + sha256("") with the
// Task 1/2 eight-line canonical; idem equality `${mediaId}:${deletionId}:drain`
// vs the PATH ids. Identity never comes from unsigned query params. The
// retired POST body-shape route (`/_internal/v1/deletions/drain-status`)
// stays disabled, and POST on the path-param route is 405 Allow GET.
import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";
import type { GrantRecord, GrantRoutingRef } from "../src/types";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const DEL_A = "32632632-6326-4326-8326-326326326326";
const DEL_B = "32732733-7327-4327-8327-327327327327";
const GRANT_UUID = "550e8400-e29b-41d4-a716-446655440000";
const BEGIN_PATH = "/_internal/v1/deletions/begin";
const LEGACY_DRAIN_PATH = "/_internal/v1/deletions/drain-status";

function drainTargetPath(mediaId: string, deletionId: string): string {
  return `/_internal/v1/deletions/${mediaId}/${deletionId}/drain-status`;
}

function drainIdem(mediaId: string, deletionId: string): string {
  return `${mediaId}:${deletionId}:drain`;
}

async function signedRequest(opts: {
  pathname: string;
  method: string;
  idem: string;
  rawBody?: string;
  query?: string;
}): Promise<Request> {
  const rawBody = opts.rawBody ?? "";
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, opts.method, opts.pathname, opts.idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": KEY_ID,
    "X-Viapost-Timestamp": ts,
    "X-Viapost-Signature": sigHex,
    "Idempotency-Key": opts.idem,
  };
  const init: RequestInit = { method: opts.method, headers };
  if (opts.method !== "GET") {
    // Route-scoped GET omits Content-Type (empty body); other methods keep it.
    headers["Content-Type"] = "application/json";
    init.body = rawBody;
  }
  return new Request(`https://media.viapost.net${opts.pathname}${opts.query ?? ""}`, init);
}

// Re-send a request signed for one pathname to a DIFFERENT pathname
// (tampered-segment cell): headers/signature stay byte-identical, so
// only the path-param segment differs from what was signed.
function resendTo(signed: Request, url: string, method: string, rawBody: string): Request {
  const init: RequestInit = { method, headers: signed.headers };
  if (method !== "GET") init.body = rawBody;
  return new Request(url, init);
}

async function callBeginControl(mediaId: string, deletionId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await SELF.fetch(
    await signedRequest({ pathname: BEGIN_PATH, method: "POST", idem: `${mediaId}:${deletionId}:begin`, rawBody: JSON.stringify({ mediaId, deletionId }) }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function callDrainGet(mediaId: string, deletionId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await SELF.fetch(await signedRequest({ pathname: drainTargetPath(mediaId, deletionId), method: "GET", idem: drainIdem(mediaId, deletionId) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

interface FacadeStub {
  registerGrant(input: {
    grantFingerprint: string;
    grantUuid: string;
    deliveryVersion: number;
    shardId: number;
    groupId: number;
  }): Promise<{ status: string }>;
}

function facade(mediaId: string): FacadeStub {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeStub;
}

interface GroupMini {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  reserveGrantBytes(i: {
    reservationId: string;
    grantFingerprint: string;
    expectedBytes: string;
    byteLimit: string | null;
    accessMode: string;
  }): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
}

let groupCounter = 326000;
// Trimmed copy of the media-deletion-http.spec.ts seededGroup idiom
// (unique media/group per cell; live-reservation pending fixture).
async function seededGroup(mediaId: string, fp: string): Promise<GroupMini> {
  groupCounter += 1;
  const coords: GrantRoutingRef = { deliveryVersion: 2, shardId: 90, groupId: groupCounter };
  const name = `v${coords.deliveryVersion}:s${coords.shardId}:g${coords.groupId}`;
  const stub = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO> as unknown as GroupMini;
  await stub.initGroup(coords.groupId, coords.deliveryVersion, coords.shardId, 64);
  const grantRec: GrantRecord = {
    requestFingerprint: `req-${fp}`,
    grantFingerprint: fp,
    uuid: GRANT_UUID,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-s326",
    mediaFileId: mediaId,
    r2ObjectKey: "user/t/s326.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "1000",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d326",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
  expect((await stub.createGrant(grantRec)).status).toBe("CREATED");
  expect(
    (
      await facade(mediaId).registerGrant({
        grantFingerprint: fp,
        grantUuid: GRANT_UUID,
        deliveryVersion: coords.deliveryVersion,
        shardId: coords.shardId,
        groupId: coords.groupId,
      })
    ).status,
  ).toBe("REGISTERED");
  return stub;
}

function expectIso(value: unknown): string {
  expect(typeof value).toBe("string");
  const s = value as string;
  expect(Number.isFinite(Date.parse(s))).toBe(true);
  expect(new Date(Date.parse(s)).toISOString()).toBe(s);
  return s;
}

function expectCompletedShape(body: Record<string, unknown>, deletionId: string): void {
  expect(Object.keys(body).sort()).toEqual(["deletionId", "evidence", "state", "success"]);
  expect(body.success).toBe(true);
  expect(body.state).toBe("COMPLETED");
  expect(body.deletionId).toBe(deletionId);
  const evidence = body.evidence as Record<string, unknown>;
  expect(Object.keys(evidence).sort()).toEqual(["drainedAt", "generation", "kind", "seq"]);
  expect(evidence.generation).toBe(1);
  expect(evidence.seq).toBe(1);
  expect(evidence.kind).toBe("independence");
  expectIso(evidence.drainedAt);
}

async function expectEnvelope(
  res: Response,
  status: number,
  code: string,
  message: string,
  retryable: boolean,
): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: { code: string; message: string; requestId: string; retryable: boolean } };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(body.error.code).toBe(code);
  expect(body.error.message).toBe(message);
  expect(body.error.retryable).toBe(retryable);
  expect(body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

const MSG = {
  METHOD_NOT_ALLOWED: "The method is not allowed.",
  MISSING_AUTHENTICATION_HEADERS: "Authentication headers are missing.",
  INVALID_SIGNATURE: "The request signature is invalid.",
  IDEMPOTENCY_KEY_MISMATCH: "The idempotency key does not match the request.",
  NOT_FOUND: "The requested resource was not found.",
} as const;

describe("U-03 T9 drain-status: route-scoped GET dispatch", () => {
  it("COMPLETED: GET {mediaId}/{deletionId}/drain-status, no body, no Content-Type -> 200 byte-shape; latched replay byte-identical", async () => {
    const media = "s326-tc-completed";
    const begun = await callBeginControl(media, DEL_A);
    expect(begun.status).toBe(200);

    const res = await SELF.fetch(await signedRequest({ pathname: drainTargetPath(media, DEL_A), method: "GET", idem: drainIdem(media, DEL_A) }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expectCompletedShape(body, DEL_A);

    const replay = await callDrainGet(media, DEL_A);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(body);
  });

  it("PENDING: GET path-param -> 200 exact PENDING body", async () => {
    const media = "s326-tc-pending";
    const seeded = await seededGroup(media, "fp-326-tc");
    expect(
      (
        await seeded.reserveGrantBytes({
          reservationId: "s326-tc-res",
          grantFingerprint: "fp-326-tc",
          expectedBytes: "1000",
          byteLimit: "10000",
          accessMode: "BEARER_DIRECT",
        })
      ).decision,
    ).toBe("ALLOW");
    const begun = await callBeginControl(media, DEL_A);
    expect(begun.status).toBe(200);

    const pending = await callDrainGet(media, DEL_A);
    expect(pending.status).toBe(200);
    expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });
  });

  it("tampered segment: GET signed for DEL_A path, sent to DEL_B path -> enveloped 401 INVALID_SIGNATURE", async () => {
    const media = "s326-tc-tamper";
    const signed = await signedRequest({ pathname: drainTargetPath(media, DEL_A), method: "GET", idem: drainIdem(media, DEL_A) });
    const res = await SELF.fetch(resendTo(signed, `https://media.viapost.net${drainTargetPath(media, DEL_B)}`, "GET", ""));
    await expectEnvelope(res, 401, "INVALID_SIGNATURE", MSG.INVALID_SIGNATURE, false);
  });

  it("missing headers: unsigned GET path-param -> enveloped 401 MISSING_AUTHENTICATION_HEADERS", async () => {
    const media = "s326-tc-missing";
    const res = await SELF.fetch(`https://media.viapost.net${drainTargetPath(media, DEL_A)}`, { method: "GET" });
    await expectEnvelope(res, 401, "MISSING_AUTHENTICATION_HEADERS", MSG.MISSING_AUTHENTICATION_HEADERS, false);
  });

  it("query injection: signed GET path identity DEL_A + foreign ?mediaId/?deletionId -> 200 drains PATH identity, never query identity", async () => {
    const media = "s326-tc-query";
    const begun = await callBeginControl(media, DEL_A);
    expect(begun.status).toBe(200);
    const control = await callDrainGet(media, DEL_A);
    expect(control.status).toBe(200);

    const res = await SELF.fetch(
      await signedRequest({
        pathname: drainTargetPath(media, DEL_A),
        method: "GET",
        idem: drainIdem(media, DEL_A),
        query: `?mediaId=s326-other-media&deletionId=${DEL_B}`,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.deletionId).toBe(DEL_A);
    expect(body).toEqual(control.body);
  });

  it("wrong method: POST on path-param route -> enveloped 405 METHOD_NOT_ALLOWED + Allow GET", async () => {
    const media = "s326-tc-wrongmethod";
    const res = await SELF.fetch(`https://media.viapost.net${drainTargetPath(media, DEL_A)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "",
    });
    await expectEnvelope(res, 405, "METHOD_NOT_ALLOWED", MSG.METHOD_NOT_ALLOWED, false);
    expect(res.headers.get("Allow")).toContain("GET");
  });

  it("idem binding: GET signed with foreign Idempotency-Key -> enveloped 409 IDEMPOTENCY_KEY_MISMATCH (equality vs PATH ids)", async () => {
    const media = "s326-tc-idem";
    const begun = await callBeginControl(media, DEL_A);
    expect(begun.status).toBe(200);

    const res = await SELF.fetch(
      await signedRequest({ pathname: drainTargetPath(media, DEL_A), method: "GET", idem: "s326-wrong-idem-key" }),
    );
    await expectEnvelope(res, 409, "IDEMPOTENCY_KEY_MISMATCH", MSG.IDEMPOTENCY_KEY_MISMATCH, false);
  });

  it("legacy POST body-shape route stays disabled: signed POST /_internal/v1/deletions/drain-status -> enveloped 404 NOT_FOUND", async () => {
    const media = "s326-tc-legacy";
    const begun = await callBeginControl(media, DEL_A);
    expect(begun.status).toBe(200);

    const res = await SELF.fetch(
      await signedRequest({
        pathname: LEGACY_DRAIN_PATH,
        method: "POST",
        idem: drainIdem(media, DEL_A),
        rawBody: JSON.stringify({ mediaId: media, deletionId: DEL_A }),
      }),
    );
    await expectEnvelope(res, 404, "NOT_FOUND", MSG.NOT_FOUND, false);
  });
});
