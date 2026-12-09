// Slice 251 (Slice 234 Task 4) — W1/W2/W2b HTTP wire pins (cells 1-7).
// Harness: SELF.fetch + signed requests (sign() copy-adapted from
// grant-issuance.spec.ts); unique media/group per cell. Seeding uses direct
// DO stubs (facade registerGrant + group create/reserve, Slice 248 shapes).
// Slice 262 (Slice 234 Task 7) — finalize redelivery + Begin redelivery
// after ack loss appended as the second describe (t7-cells 3, 5); no
// Slice 251 cell or assertion is altered.
import { describe, it, expect } from "vitest";
import { env, SELF, runInDurableObject } from "cloudflare:test";
import worker from "../src/index";
import type { GrantRecord, GrantRoutingRef } from "../src/types";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import { beginDeletionFlow } from "../src/services/deletion-service";
import type { GatewayEnv } from "../src/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const DEL_A = "11111111-1111-4111-8111-111111111111";
const DEL_B = "22222222-2222-4222-8222-222222222222";
const DEL_C = "33333333-3333-4333-8333-333333333333";
const GRANT_UUID = "550e8400-e29b-41d4-a716-446655440000";

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": KEY_ID,
    "X-Viapost-Timestamp": ts,
    "X-Viapost-Signature": sigHex,
    "Idempotency-Key": idem,
  };
  // U-03 T9: the route-scoped drain GET omits Content-Type and body.
  if (method !== "GET") headers["Content-Type"] = "application/json";
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : rawBody,
  });
}

type DeletionOp = "begin" | "drain" | "finalize";
// T8: the legacy body-only finalize path is retired (enveloped 404 pin
// below); finalize identity rides signed URL segments, encoded per segment.
const OP_PATH: Record<Exclude<DeletionOp, "finalize">, string> = {
  begin: "/_internal/v1/deletions/begin",
  drain: "/_internal/v1/deletions/drain-status",
};

function finalizePath(mediaId: string, deletionId: string): string {
  return `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/finalize`;
}

function idemKey(op: DeletionOp, mediaId: string, deletionId: string): string {
  return `${mediaId}:${deletionId}:${op}`;
}

async function callDeletion(
  op: DeletionOp,
  body: Record<string, unknown>,
  opts: { idem?: string; rawBody?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const mediaId = String(body.mediaId);
  const deletionId = String(body.deletionId);
  // Finalize: ids move to the signed path; the wire body carries only the
  // attestation (callers keep passing ids in `body` for path/idem derivation).
  const wireBody: Record<string, unknown> =
    op === "finalize" ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== "mediaId" && k !== "deletionId")) : body;
  // U-03 T9: drain rides signed path segments on an empty-body GET.
  const path =
    op === "finalize"
      ? finalizePath(mediaId, deletionId)
      : op === "drain"
        ? `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(deletionId)}/drain-status`
        : OP_PATH[op as Exclude<DeletionOp, "finalize" | "drain">];
  const rawBody = opts.rawBody ?? JSON.stringify(wireBody);
  const idem = opts.idem ?? idemKey(op, mediaId, deletionId);
  const res = await SELF.fetch(await sign(path, op === "drain" ? "GET" : "POST", idem, op === "drain" ? "" : rawBody));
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
  beginDeletion(input: { deletionId: string }): Promise<{ status: string; fenceGeneration?: number; tombstoneInstalledAt?: number }>;
  fenceStatus(): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null; fanoutComplete: boolean }>;
  listGrantRegistrations(): Promise<GrantRoutingRef[]>;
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
  resolveGrant(f: string): Promise<GrantRecord | null>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
  deletionFenceStatus(mediaId: string): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null }>;
}

let groupCounter = 251000;
async function seededGroup(mediaId: string, fp: string): Promise<{ coords: GrantRoutingRef; name: string; stub: GroupMini }> {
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
    tenantId: "tenant-s251",
    mediaFileId: mediaId,
    r2ObjectKey: "user/t/s251.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "1000",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d251",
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
  return { coords, name, stub };
}

function expectIso(value: unknown): string {
  expect(typeof value).toBe("string");
  const s = value as string;
  expect(Number.isFinite(Date.parse(s))).toBe(true);
  expect(new Date(Date.parse(s)).toISOString()).toBe(s);
  return s;
}

// Slice 308 (Slice 292 T2): internal-plane errors are enveloped per
// plan §2.2/§2.3 — `{error:{code,message,requestId,retryable}}` with the
// fixed catalogue message (src/http.ts) and retryable by status
// (true only for 429/500/503). Mirrors the auth-freshness /
// internal-error-envelope reference idiom, for already-parsed bodies.
function expectInternalEnvelope(body: Record<string, unknown>, code: string, message: string, retryable: boolean): void {
  expect(Object.keys(body)).toEqual(["error"]);
  const error = body.error as { code: string; message: string; requestId: string; retryable: boolean };
  expect(Object.keys(error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
  expect(error.code).toBe(code);
  expect(error.message).toBe(message);
  expect(error.retryable).toBe(retryable);
  expect(error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

describe("Slice 251 deletion HTTP routes W1/W2/W2b (Task 4)", () => {
  it("cell 1: Begin happy 200 ack; identical re-Begin 200 same ack (idempotent)", async () => {
    const media = "s251-c1-media";
    const first = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);
    expect(first.body.fenceGeneration).toBe(1);
    const installedAt = expectIso(first.body.tombstoneInstalledAt);

    const again = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ success: true, fenceGeneration: 1, tombstoneInstalledAt: installedAt });
  });

  it("cell 2: Begin different deletionId 409 DELETION_FENCE_MISMATCH; original-id drain still 200", async () => {
    const media = "s251-c2-media";
    const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(begun.status).toBe(200);

    const loser = await callDeletion("begin", { mediaId: media, deletionId: DEL_B });
    expect(loser.status).toBe(409);
    expectInternalEnvelope(loser.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);

    const drain = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(drain.status).toBe(200);
    expect(drain.body.success).toBe(true);
    expect(drain.body.state).toBe("COMPLETED");
    expect(drain.body.deletionId).toBe(DEL_A);
  });

  it("cell 3: never-registered Begin 200 (never 404); immediate DrainStatus 200 COMPLETED trivial evidence", async () => {
    const media = "s251-c3-media";
    const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(begun.status).toBe(200);
    expect(begun.body.fenceGeneration).toBe(1);
    expectIso(begun.body.tombstoneInstalledAt);

    const drain = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(drain.status).toBe(200);
    expect(drain.body.success).toBe(true);
    expect(drain.body.state).toBe("COMPLETED");
    expect(drain.body.deletionId).toBe(DEL_A);
    const evidence = drain.body.evidence as Record<string, unknown>;
    expect(evidence.generation).toBe(1);
    expect(evidence.seq).toBe(1);
    expect(evidence.kind).toBe("independence");
    expectIso(evidence.drainedAt);
  });

  it("cell 4: live pending PENDING / wrong-id 409 / unknown 404 / settle -> COMPLETED echo+evidence (latched)", async () => {
    const media = "s251-c4-media";
    const seeded = await seededGroup(media, "fp-251-c4");
    expect(
      (
        await seeded.stub.reserveGrantBytes({
          reservationId: "s251-c4-res",
          grantFingerprint: "fp-251-c4",
          expectedBytes: "1000",
          byteLimit: "10000",
          accessMode: "BEARER_DIRECT",
        })
      ).decision,
    ).toBe("ALLOW");

    const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(begun.status).toBe(200);
    expect(begun.body.fenceGeneration).toBe(1);

    const pending = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(pending.status).toBe(200);
    expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });

    const wrongId = await callDeletion("drain", { mediaId: media, deletionId: DEL_B });
    expect(wrongId.status).toBe(409);
    expectInternalEnvelope(wrongId.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);

    const unknown = await callDeletion("drain", { mediaId: "s251-c4-unknown", deletionId: DEL_A });
    expect(unknown.status).toBe(404);
    expectInternalEnvelope(unknown.body, "NOT_FOUND", "The requested resource was not found.", false);

    expect(
      (await seeded.stub.settleGrantBytes({ reservationId: "s251-c4-res", bytesForwarded: "1000", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");

    const completed = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(completed.status).toBe(200);
    expect(completed.body.success).toBe(true);
    expect(completed.body.state).toBe("COMPLETED");
    expect(completed.body.deletionId).toBe(DEL_A);
    const evidence = completed.body.evidence as Record<string, unknown>;
    expect(evidence.generation).toBeGreaterThanOrEqual(1);
    expect(evidence.generation).toBe(1);
    expect(evidence.seq).toBe(1);
    expect(evidence.kind).toBe("independence");
    expectIso(evidence.drainedAt);

    const repoll = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(repoll.status).toBe(200);
    expect(repoll.body.evidence).toEqual(evidence);
  });

  it("cell 5: Finalize matrix 409-before-drain / 400-missing / 400-malformed / 200-valid; state unchanged after rejects", async () => {
    const media = "s251-c5-media";
    const validDeletedAt = new Date(Date.now() - 60_000).toISOString();
    const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(begun.status).toBe(200);

    const beforeDrain = await callDeletion("finalize", {
      mediaId: media,
      deletionId: DEL_A,
      deleteAttestation: { deletedAt: validDeletedAt },
    });
    expect(beforeDrain.status).toBe(409);
    expectInternalEnvelope(beforeDrain.body, "DELETION_NOT_DRAINED", "The deletion has not drained.", false);
    // Provably unchanged before any latch exists: direct facade read (no drain poll).
    expect(await facade(media).fenceStatus()).toEqual({
      fenced: true,
      deletionId: DEL_A,
      fenceGeneration: 1,
      state: "FENCED",
      fanoutComplete: true,
    });

    const drained = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(drained.status).toBe(200);
    expect(drained.body.state).toBe("COMPLETED");
    const evidence = drained.body.evidence as Record<string, unknown>;
    expect(evidence.seq).toBe(1);

    const missing = await callDeletion("finalize", { mediaId: media, deletionId: DEL_A });
    expect(missing.status).toBe(400);
    expectInternalEnvelope(missing.body, "INVALID_DELETE_ATTESTATION", "The delete attestation is invalid.", false);

    const malformed = await callDeletion("finalize", {
      mediaId: media,
      deletionId: DEL_A,
      deleteAttestation: { deletedAt: "not-a-date" },
    });
    expect(malformed.status).toBe(400);
    expectInternalEnvelope(malformed.body, "INVALID_DELETE_ATTESTATION", "The delete attestation is invalid.", false);

    // State provably unchanged after both rejects: latched evidence identical.
    const redrain = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(redrain.status).toBe(200);
    expect(redrain.body.state).toBe("COMPLETED");
    expect(redrain.body.evidence).toEqual(evidence);
    expect((await facade(media).fenceStatus()).state).toBe("DRAINED");

    const finalized = await callDeletion("finalize", {
      mediaId: media,
      deletionId: DEL_A,
      deleteAttestation: { deletedAt: validDeletedAt },
    });
    expect(finalized.status).toBe(200);
    expect(finalized.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });
  });

  it("cell 6: auth/validation — unsigned 401 / tampered 401 / idem-mismatch 409 / non-JSON 400 / empty mediaId 400 / non-UUID 400 / GET-on-route pin-actual 405 METHOD_NOT_ALLOWED", async () => {
    const media = "s251-c6-media";

    // Unsigned -> 401 MISSING_AUTHENTICATION_HEADERS.
    const unsigned = await SELF.fetch("https://media.viapost.net/_internal/v1/deletions/begin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaId: media, deletionId: DEL_A }),
    });
    expect(unsigned.status).toBe(401);
    expectInternalEnvelope(
      (await unsigned.json()) as Record<string, unknown>,
      "MISSING_AUTHENTICATION_HEADERS",
      "Authentication headers are missing.",
      false,
    );

    // Tampered signature -> 401 INVALID_SIGNATURE.
    const tamperedReq = await sign(
      "/_internal/v1/deletions/begin",
      "POST",
      idemKey("begin", media, DEL_A),
      JSON.stringify({ mediaId: media, deletionId: DEL_A }),
    );
    tamperedReq.headers.set("X-Viapost-Signature", "0".repeat(64));
    const tampered = await SELF.fetch(tamperedReq);
    expect(tampered.status).toBe(401);
    expectInternalEnvelope(
      (await tampered.json()) as Record<string, unknown>,
      "INVALID_SIGNATURE",
      "The request signature is invalid.",
      false,
    );

    // Idempotency-Key not matching body (signature valid for the sent key) -> 409 (§2.3 unification).
    const idemMismatch = await callDeletion(
      "begin",
      { mediaId: media, deletionId: DEL_A },
      { idem: "s251-wrong-idem-key" },
    );
    expect(idemMismatch.status).toBe(409);
    expectInternalEnvelope(idemMismatch.body, "IDEMPOTENCY_KEY_MISMATCH", "The idempotency key does not match the request.", false);

    // Non-JSON body (correctly signed over the raw bytes) -> 400 INVALID_JSON.
    const nonJson = await callDeletion(
      "begin",
      { mediaId: media, deletionId: DEL_A },
      { rawBody: "not-json{" },
    );
    expect(nonJson.status).toBe(400);
    expectInternalEnvelope(nonJson.body, "INVALID_JSON", "The request body is not valid JSON.", false);

    // Empty mediaId -> 400.
    const emptyMedia = await callDeletion("begin", { mediaId: "", deletionId: DEL_A });
    expect(emptyMedia.status).toBe(400);
    expectInternalEnvelope(emptyMedia.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    // mediaId containing a slash -> 400 (validator: no control chars/slash).
    const slashMedia = await callDeletion("begin", { mediaId: "s251/c6", deletionId: DEL_A });
    expect(slashMedia.status).toBe(400);
    expectInternalEnvelope(slashMedia.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    // Non-UUID deletionId -> 400.
    const nonUuid = await callDeletion("begin", { mediaId: media, deletionId: "not-a-uuid" });
    expect(nonUuid.status).toBe(400);
    expectInternalEnvelope(nonUuid.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    // GET on a deletion route: pin-actual 405 METHOD_NOT_ALLOWED (route method gate).
    const getRes = await SELF.fetch("https://media.viapost.net/_internal/v1/deletions/begin", { method: "GET" });
    expect(getRes.status).toBe(405);
    expectInternalEnvelope(
      (await getRes.json()) as Record<string, unknown>,
      "METHOD_NOT_ALLOWED",
      "The method is not allowed.",
      false,
    );
    expect(getRes.headers.get("Allow")).toContain("POST");
  });

  it("cell 7: fan-out throw once -> 503 DELETION_FANOUT_FAILED; retry same key/id 200 same generation+tombstone", async () => {
    const media = "s251-c7-media";
    const seeded = await seededGroup(media, "fp-251-c7");

    // Namespace wrap (drevoke-baseline patchNamespace shape): delegate every
    // real method except installDeletionFence, which throws exactly once.
    const ns = env.GRANT_GROUP as unknown as { getByName(name: string): unknown };
    const original = ns.getByName;
    const bound = original.bind(ns);
    let used = false;
    ns.getByName = (name: string) => {
      const real = bound(name) as object;
      if (name !== seeded.name) return real;
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "installDeletionFence") {
            return async (...args: unknown[]) => {
              if (!used) {
                used = true;
                throw new Error("slice251 simulated installDeletionFence outage");
              }
              return (target as Record<string, (...a: unknown[]) => unknown>).installDeletionFence(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
        },
      });
    };
    try {
      const first = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
      expect(first.status).toBe(503);
      expectInternalEnvelope(first.body, "DELETION_FANOUT_FAILED", "The deletion fan-out failed.", true);
      expect((await facade(media).fenceStatus()).fanoutComplete).toBe(false);

      // The facade fence from the failed attempt is the generation/tombstone source.
      const facadeRow = await facade(media).beginDeletion({ deletionId: DEL_A });
      expect(facadeRow.status).toBe("FENCED");
      expect(facadeRow.fenceGeneration).toBe(1);
      const originalInstalledAt = new Date(facadeRow.tombstoneInstalledAt as number).toISOString();

      const retry = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual({
        success: true,
        fenceGeneration: facadeRow.fenceGeneration,
        tombstoneInstalledAt: originalInstalledAt,
      });
      expect((await facade(media).fenceStatus()).fanoutComplete).toBe(true);
    } finally {
      ns.getByName = original;
    }
  });
});

describe("Slice 262 finalize + Begin redelivery (Slice 234 Task 7)", () => {
  it("t7-cell 3: Finalize redelivery — drained Finalize 200, repeat x2 200 FINALIZED with facade row/grants/totals byte-identical after first, third id 409 state stays FINALIZED", async () => {
    const media = "s262-c3-media";
    const seeded = await seededGroup(media, "fp-262-c3");
    expect(
      (
        await seeded.stub.reserveGrantBytes({
          reservationId: "s262-c3-res",
          grantFingerprint: "fp-262-c3",
          expectedBytes: "1000",
          byteLimit: "10000",
          accessMode: "BEARER_DIRECT",
        })
      ).decision,
    ).toBe("ALLOW");

    const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
    expect(begun.status).toBe(200);
    expect(begun.body.fenceGeneration).toBe(1);

    const pending = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(pending.status).toBe(200);
    expect(pending.body).toEqual({ success: true, state: "PENDING", fenceGeneration: 1 });

    expect(
      (await seeded.stub.settleGrantBytes({ reservationId: "s262-c3-res", bytesForwarded: "1000", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");

    const drained = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(drained.status).toBe(200);
    expect(drained.body.state).toBe("COMPLETED");
    expect(drained.body.deletionId).toBe(DEL_A);
    const evidence = drained.body.evidence as Record<string, unknown>;
    expect(evidence).toEqual(expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }));
    expectIso(evidence.drainedAt);

    // Byte-identical snapshot: facade SQL rows (incl. finalized_at) +
    // fenceStatus + registrations + the group grant record + totals.
    // Deep-copied through JSON so later heap mutation cannot alias it.
    async function snapshot(): Promise<unknown> {
      const facadeRaw = env.MEDIA_DELETION.getByName(`media:${media}:deletion`);
      const fenceRows = await runInDurableObject(facadeRaw as never, (_i, state) =>
        state.storage.sql.exec("SELECT * FROM deletion_fence WHERE id = 1").toArray(),
      );
      const registrationRows = await runInDurableObject(facadeRaw as never, (_i, state) =>
        state.storage.sql.exec("SELECT * FROM grant_registrations ORDER BY grant_fingerprint").toArray(),
      );
      return JSON.parse(
        JSON.stringify({
          fenceStatus: await facade(media).fenceStatus(),
          registrations: await facade(media).listGrantRegistrations(),
          fenceRows,
          registrationRows,
          grant: await seeded.stub.resolveGrant("fp-262-c3"),
          totals: await seeded.stub.grantByteTotals("fp-262-c3"),
        }),
      ) as unknown;
    }

    const deletedAt = new Date(Date.now() - 60_000).toISOString();
    const first = await callDeletion("finalize", { mediaId: media, deletionId: DEL_A, deleteAttestation: { deletedAt } });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });

    const afterFirst = (await snapshot()) as {
      fenceStatus: Record<string, unknown>;
      grant: { status: string } | null;
      totals: Record<string, unknown>;
    };
    expect(afterFirst.fenceStatus).toEqual({
      fenced: true,
      deletionId: DEL_A,
      fenceGeneration: 1,
      state: "FINALIZED",
      fanoutComplete: true,
    });
    expect(afterFirst.grant?.status).toBe("REVOKED");
    expect(afterFirst.totals).toEqual({ usedBytes: "1000", reservedBytes: "0", byteLimit: "10000" });

    // Identical redelivery x2: HTTP 200 FINALIZED and zero side effects.
    for (let i = 0; i < 2; i += 1) {
      const repeat = await callDeletion("finalize", { mediaId: media, deletionId: DEL_A, deleteAttestation: { deletedAt } });
      expect(repeat.status).toBe(200);
      expect(repeat.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });
      expect(await snapshot()).toEqual(afterFirst);
    }

    // A third deletion id is a mismatch: 409, state and snapshot unchanged,
    // and the original-id drain still returns the latched evidence.
    const third = await callDeletion("finalize", { mediaId: media, deletionId: DEL_C, deleteAttestation: { deletedAt } });
    expect(third.status).toBe(409);
    expectInternalEnvelope(third.body, "DELETION_FENCE_MISMATCH", "The deletion fence does not match.", false);
    expect(await snapshot()).toEqual(afterFirst);
    expect((await facade(media).fenceStatus()).state).toBe("FINALIZED");

    const redrain = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
    expect(redrain.status).toBe(200);
    expect(redrain.body.state).toBe("COMPLETED");
    expect(redrain.body.evidence).toEqual(evidence);
  });

  it("t7-cell 5: Begin redelivery after ack loss (service level) — installDeletionFence throws first attempt only => UPSTREAM_ERROR; retry same id ACKs with SAME fenceGeneration/tombstoneInstalledAt as first attempt's facade row (no re-mint)", async () => {
    const media = "s262-c5-media";
    const seeded = await seededGroup(media, "fp-262-c5");

    // Flow-local env (Slice 248 flowEnvWithGroupWrap shape): delegate every
    // real leg except installDeletionFence for the seeded group, which
    // throws exactly once (ack-loss / fan-out crash window).
    let installAttempts = 0;
    let thrown = false;
    const realNs = env.GRANT_GROUP as unknown as { getByName(name: string): unknown };
    const boundNs = realNs.getByName.bind(realNs);
    const wrappedNs = {
      getByName(name: string) {
        const real = boundNs(name) as object;
        if (name !== seeded.name) return real;
        return new Proxy(real, {
          get(target, prop) {
            if (prop === "installDeletionFence") {
              return async (...args: unknown[]) => {
                installAttempts += 1;
                if (!thrown) {
                  thrown = true;
                  throw new Error("slice262 simulated installDeletionFence outage");
                }
                return (target as Record<string, (...a: unknown[]) => unknown>).installDeletionFence(...args);
              };
            }
            const value = Reflect.get(target, prop, target);
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => (target as Record<string, (...a: unknown[]) => unknown>)[prop as string](...args);
          },
        });
      },
    };
    const flakyEnv = { GRANT_GROUP: wrappedNs, MEDIA_DELETION: env.MEDIA_DELETION } as unknown as GatewayEnv;

    const first = await beginDeletionFlow(flakyEnv, { mediaId: media, deletionId: DEL_A });
    expect(first).toEqual({ kind: "UPSTREAM_ERROR" });
    expect(installAttempts).toBe(1);
    expect((await facade(media).fenceStatus()).fanoutComplete).toBe(false);
    expect((await seeded.stub.deletionFenceStatus(media)).fenced).toBe(false);

    // The first attempt's facade row is the no-re-mint source: a same-id
    // facade read returns the original generation/installedAt.
    const facadeRow = await facade(media).beginDeletion({ deletionId: DEL_A });
    expect(facadeRow.status).toBe("FENCED");
    expect(facadeRow.fenceGeneration).toBe(1);
    const originalInstalledAt = facadeRow.tombstoneInstalledAt as number;
    expect(typeof originalInstalledAt).toBe("number");

    const second = await beginDeletionFlow(flakyEnv, { mediaId: media, deletionId: DEL_A });
    expect(installAttempts).toBe(2);
    expect(second).toEqual({
      kind: "ACK",
      fenceGeneration: facadeRow.fenceGeneration,
      tombstoneInstalledAt: new Date(originalInstalledAt).toISOString(),
    });
    expect((await facade(media).fenceStatus()).fanoutComplete).toBe(true);
    expect((await seeded.stub.deletionFenceStatus(media)).fenced).toBe(true);
    expect((await seeded.stub.resolveGrant("fp-262-c5"))?.status).toBe("REVOKED");
  });
});

// ---------------------------------------------------------------------
// T8 finalize path-param dispatch (2026-12-09-t8-finalize-path, Task 2):
// identity moves from the JSON body to signed URL segments
// (POST /_internal/v1/deletions/{mediaId}/{deletionId}/finalize, each
// segment encodeURIComponent-encoded; key `${mediaId}:${deletionId}:finalize`
// from the original ids; body carries only deleteAttestation).
// Gateway: capture raw segments -> authenticate -> decode -> validate.
// ---------------------------------------------------------------------

async function callFinalizeRaw(
  path: string,
  idem: string,
  rawBody: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await SELF.fetch(await sign(path, "POST", idem, rawBody));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function begunAndDrained(media: string): Promise<void> {
  const begun = await callDeletion("begin", { mediaId: media, deletionId: DEL_A });
  expect(begun.status).toBe(200);
  const drained = await callDeletion("drain", { mediaId: media, deletionId: DEL_A });
  expect(drained.status).toBe(200);
  expect(drained.body.state).toBe("COMPLETED");
}

describe("T8 finalize path-param dispatch", () => {
  it("successful finalize on the segment route + repeat ack (attestation-only body)", async () => {
    const media = "t8-success-media";
    await begunAndDrained(media);
    const rawBody = JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });
    const first = await callFinalizeRaw(finalizePath(media, DEL_A), idemKey("finalize", media, DEL_A), rawBody);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });

    const repeat = await callFinalizeRaw(finalizePath(media, DEL_A), idemKey("finalize", media, DEL_A), rawBody);
    expect(repeat.status).toBe(200);
    expect(repeat.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });
  });

  it("legacy body-only finalize route -> enveloped 404, drained state unchanged", async () => {
    const media = "t8-legacy-media";
    await begunAndDrained(media);
    const rawBody = JSON.stringify({
      mediaId: media,
      deletionId: DEL_A,
      deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    const res = await callFinalizeRaw("/_internal/v1/deletions/finalize", idemKey("finalize", media, DEL_A), rawBody);
    expect(res.status).toBe(404);
    expectInternalEnvelope(res.body, "NOT_FOUND", "The requested resource was not found.", false);
    expect((await facade(media).fenceStatus()).state).toBe("DRAINED");
  });

  it("wrong method on the segment route -> 405 enveloped + Allow: POST", async () => {
    const res = await SELF.fetch(`https://media.viapost.net${finalizePath("t8-method-media", DEL_A)}`, { method: "GET" });
    expect(res.status).toBe(405);
    expectInternalEnvelope(
      (await res.json()) as Record<string, unknown>,
      "METHOD_NOT_ALLOWED",
      "The method is not allowed.",
      false,
    );
    expect(res.headers.get("Allow")).toContain("POST");
  });

  it("signature binds to the pathname: tampered segment after signing -> 401 INVALID_SIGNATURE", async () => {
    const media = "t8-sigbind-media";
    const other = "t8-sigbind-other";
    const rawBody = JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });
    const signed = await sign(finalizePath(media, DEL_A), "POST", idemKey("finalize", media, DEL_A), rawBody);
    const tampered = new Request(`https://media.viapost.net${finalizePath(other, DEL_A)}`, {
      method: "POST",
      headers: signed.headers,
      body: rawBody,
    });
    const res = await SELF.fetch(tampered);
    expect(res.status).toBe(401);
    expectInternalEnvelope(
      (await res.json()) as Record<string, unknown>,
      "INVALID_SIGNATURE",
      "The request signature is invalid.",
      false,
    );
  });

  it("key mismatch vs decoded path ids -> 409 IDEMPOTENCY_KEY_MISMATCH", async () => {
    const media = "t8-keymismatch-media";
    const rawBody = JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });
    const res = await callFinalizeRaw(finalizePath(media, DEL_A), "t8-wrong-idem-key", rawBody);
    expect(res.status).toBe(409);
    expectInternalEnvelope(res.body, "IDEMPOTENCY_KEY_MISMATCH", "The idempotency key does not match the request.", false);
  });

  it("malformed segment rejected after auth: authenticated %zz -> 400 INVALID_DELETION; unauthenticated %zz -> 401 (no pre-auth decode)", async () => {
    const rawBody = JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });
    const malformedPath = `/_internal/v1/deletions/%zz/${DEL_A}/finalize`;
    const authed = await callFinalizeRaw(malformedPath, `decoded-media:${DEL_A}:finalize`, rawBody);
    expect(authed.status).toBe(400);
    expectInternalEnvelope(authed.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    const nonUuid = await callFinalizeRaw(
      `/_internal/v1/deletions/t8-nonuuid-media/not-a-uuid/finalize`,
      "t8-nonuuid-media:not-a-uuid:finalize",
      rawBody,
    );
    expect(nonUuid.status).toBe(400);
    expectInternalEnvelope(nonUuid.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    const unauthenticated = await SELF.fetch(`https://media.viapost.net${malformedPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    });
    expect(unauthenticated.status).toBe(401);
    expectInternalEnvelope(
      (await unauthenticated.json()) as Record<string, unknown>,
      "MISSING_AUTHENTICATION_HEADERS",
      "Authentication headers are missing.",
      false,
    );
  });

  it("encoded slash segment decodes to an invalid id -> 400 INVALID_DELETION", async () => {
    const rawBody = JSON.stringify({ deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() } });
    // Original mediaId "a/b" encodes to segment "a%2Fb"; the signed key is
    // derived from the original (decoded) ids, per the T8 contract.
    const path = `/_internal/v1/deletions/${encodeURIComponent("t8/a-b")}/${DEL_A}/finalize`;
    const res = await callFinalizeRaw(path, `t8/a-b:${DEL_A}:finalize`, rawBody);
    expect(res.status).toBe(400);
    expectInternalEnvelope(res.body, "INVALID_DELETION", "The deletion request is invalid.", false);
  });

  it("contradictory body ids -> 400 INVALID_DELETION; matching duplicate body ids accepted (path identity wins)", async () => {
    const media = "t8-bodyids-media";
    await begunAndDrained(media);
    const deletedAt = new Date(Date.now() - 60_000).toISOString();

    const wrongMedia = await callFinalizeRaw(
      finalizePath(media, DEL_A),
      idemKey("finalize", media, DEL_A),
      JSON.stringify({ mediaId: "t8-bodyids-other", deletionId: DEL_A, deleteAttestation: { deletedAt } }),
    );
    expect(wrongMedia.status).toBe(400);
    expectInternalEnvelope(wrongMedia.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    const wrongDeletion = await callFinalizeRaw(
      finalizePath(media, DEL_A),
      idemKey("finalize", media, DEL_A),
      JSON.stringify({ mediaId: media, deletionId: DEL_B, deleteAttestation: { deletedAt } }),
    );
    expect(wrongDeletion.status).toBe(400);
    expectInternalEnvelope(wrongDeletion.body, "INVALID_DELETION", "The deletion request is invalid.", false);

    const matching = await callFinalizeRaw(
      finalizePath(media, DEL_A),
      idemKey("finalize", media, DEL_A),
      JSON.stringify({ mediaId: media, deletionId: DEL_A, deleteAttestation: { deletedAt } }),
    );
    expect(matching.status).toBe(200);
    expect(matching.body).toEqual({ success: true, state: "FINALIZED", deletionId: DEL_A });
  });

  it("template-only path telemetry: media.path span attribute uses the finalize template, never actual ids", () => {
    // Source-locus pin (the workerd test pool does not surface span
    // attributes in-process; mirrors the retained-version source-guard
    // idiom): the exported fetch handler must set media.path to the
    // literal route template when the finalize segment route matches.
    const src = String(worker.fetch);
    expect(src).toMatch(/media\.path[\s\S]{0,300}\/_internal\/v1\/deletions\/\{mediaId\}\/\{deletionId\}\/finalize/);
  });
});
