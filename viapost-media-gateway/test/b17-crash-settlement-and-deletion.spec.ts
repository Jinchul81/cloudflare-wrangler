// B17 — Forced-crash / DO eviction exactly-once settlement & deletion
// outbox drain verification.
//
// 1. OwnerMediaDO: settle S1, evict the DO instance (forced crash/restart),
//    replay the same settlement on the fresh instance — must be an
//    idempotent no-op (delivered stays exactly N, revision does not
//    double-increment). Then leak S2 (admitted, never settled), evict
//    mid-lease, advance past the lease TTL, fire alarm() lease recovery —
//    the leaked lease is recovered as uncertain and no longer blocks a
//    subsequent dashboard stream under a 1-stream concurrency ceiling.
// 2. MediaDeletionDO: Begin a deletion fence over HTTP, evict the facade
//    DO mid-flow, verify public GET is 410 MEDIA_DELETION_FENCED and that
//    duplicate Begin / drain-status retries are idempotent (same
//    generation, same tombstone, same latched drain evidence).
import { describe, it, expect } from "vitest";
import { env, SELF, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { base64UrlDecode } from "../src/crypto/base64url";
import type { OwnerMediaDO } from "../src/durable-objects/owner-media";

const DATE = "2026-12-10";
const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const DEL_ID = "b17b17b1-7b17-417b-817b-17b17b17b170";

// ---------------------------------------------------------------------------
// OwnerMediaDO helpers (copy-adapted from b6 / b10 specs)
// ---------------------------------------------------------------------------

type OwnerStub = {
  admit(args: Record<string, unknown>): Promise<{ status: string; reason?: string; usageRevision?: number }>;
  settle(streamId: string, enqueuedBytes: number): Promise<{ status: string; deliveredBytes?: number }>;
  snapshot(): Promise<{
    activeRows: number;
    settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
};

function rawOwner(name: string): unknown {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name);
}
function owner(name: string): OwnerStub {
  return rawOwner(name) as OwnerStub;
}

function admitArgs(streamId: string, bytes: number, extra: Record<string, unknown> = {}) {
  return {
    grantId: "grant-b17", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DATE,
    forceRollback: false, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-b17",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Deletion HTTP helpers (copy-adapted from media-deletion-w3.spec.ts)
// ---------------------------------------------------------------------------

async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem,
  };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : rawBody,
  });
}

async function issueOk(uuid: string, mediaFileId: string): Promise<{ url: string; deliveryVersion: number; shardId: number; groupId: number }> {
  const rawBody = JSON.stringify({
    uuid,
    idempotencyKey: uuid,
    mediaFileId,
    r2ObjectKey: "user/t/b17.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "20",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    providerId: "provider-b17",
    methods: ["GET", "HEAD"],
    deliveryId: `delivery-${mediaFileId}`,
    generation: 1,
    tenantId: `tenant-b17-${mediaFileId}`,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, rawBody));
  expect(res.status).toBe(200);
  return (await res.json()) as { url: string; deliveryVersion: number; shardId: number; groupId: number };
}

interface FacadeApi {
  registerGrant(i: { grantFingerprint: string; grantUuid: string; deliveryVersion: number; shardId: number; groupId: number }): Promise<{ status: string }>;
  fenceStatus(): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null; fanoutComplete: boolean }>;
}
function facadeStub(mediaId: string): FacadeApi {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeApi;
}
function rawFacade(mediaId: string): unknown {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`);
}

async function callDeletion(op: "begin" | "drain", mediaId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const path =
    op === "begin"
      ? "/_internal/v1/deletions/begin"
      : `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(DEL_ID)}/drain-status`;
  const rawBody = op === "drain" ? "" : JSON.stringify({ mediaId, deletionId: DEL_ID });
  const res = await SELF.fetch(await sign(path, op === "drain" ? "GET" : "POST", `${mediaId}:${DEL_ID}:${op}`, rawBody));
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function installReaderSpy(): { calls: () => number; restore: () => void } {
  let calls = 0;
  const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
  const original = reader.fetch;
  (reader as Record<string, unknown>).fetch = async () => {
    calls += 1;
    return new Response("b17-body", { status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "8", ETag: '"b17-etag"' } });
  };
  return { calls: () => calls, restore: () => { (reader as Record<string, unknown>).fetch = original; } };
}

// ---------------------------------------------------------------------------

describe("B17 crash/eviction exactly-once settlement (OwnerMediaDO)", () => {
  it("settle S1, evict DO, replay settle: delivered stays exactly N and revision does not double-increment", async () => {
    const name = "user:b17-settle-replay:owner";
    const N = 40;
    const o = owner(name);
    expect((await o.admit(admitArgs("b17-s1", 100))).status).toBe("ADMITTED"); // revision 1

    const first = await o.settle("b17-s1", N);
    expect(first.status).toBe("SETTLED");
    expect(first.deliveredBytes).toBe(N);
    const before = await o.snapshot();
    expect(before.usageRow).toEqual({ date: DATE, revision: 2, reservedBytes: 0, deliveredBytes: N, uncertainBytes: 0 });
    expect(before.settledMarkers).toBe(1);

    // Forced crash / restart: fresh instance, state read-through from SQLite.
    await evictDurableObject(rawOwner(name) as never);
    const o2 = owner(name);
    expect((await o2.snapshot()).usageRow).toEqual(before.usageRow);

    // Replay settlement for the same stream id after eviction: no-op.
    const replay = await o2.settle("b17-s1", N);
    expect(replay.status).toBe("ALREADY_SETTLED");
    const after = await o2.snapshot();
    expect(after.usageRow).toEqual({ date: DATE, revision: 2, reservedBytes: 0, deliveredBytes: N, uncertainBytes: 0 });
    expect(after.activeRows).toBe(0);
    expect(after.settledMarkers).toBe(1);

    // A second replay (even with a different byte count) is still a no-op:
    // never 2N, never a revision advance.
    const replay2 = await o2.settle("b17-s1", 9999);
    expect(replay2.status).toBe("ALREADY_SETTLED");
    expect((await o2.snapshot()).usageRow).toEqual(after.usageRow);
  });

  it("leaked lease S2: evict mid-lease, raw alarm() past TTL recovers it and unblocks subsequent streams", async () => {
    const name = "user:b17-leaked-lease:owner";
    const o = owner(name);
    const dashboard = {
      accessType: "DASHBOARD_PREVIEW" as const,
      maxDashboardStreamsPerUser: 1,
      maxDashboardStreamsPerMedia: 1,
    };
    // Admitted 2h ago with a 15m lease -> lease already expired, never settled.
    const admitted = await o.admit(
      admitArgs("b17-s2", 100, { ...dashboard, nowMs: Date.now() - 2 * 60 * 60 * 1000, leaseTtlMs: 900_000 }),
    );
    expect(admitted.status).toBe("ADMITTED");

    // Crash mid-lease: the active row must survive on the fresh instance.
    await evictDurableObject(rawOwner(name) as never);
    const o2 = owner(name);
    const leaked = await o2.snapshot();
    expect(leaked.activeRows).toBe(1);
    expect(leaked.usageRow).toEqual({ date: DATE, revision: 1, reservedBytes: 100, deliveredBytes: 0, uncertainBytes: 0 });

    // While the lease is leaked, a new dashboard stream is blocked by the ceiling.
    const blocked = await o2.admit(admitArgs("b17-s3-probe", 10, { ...dashboard, nowMs: Date.now() }));
    expect(blocked.status).toBe("REJECTED");
    expect(blocked.reason).toBe("CONCURRENCY_LIMIT");

    // alarm() lease-recovery sweep (direct fire: deterministic regardless of
    // the seeded alarm instant, cf. b10 spec).
    await runInDurableObject(rawOwner(name) as never, async (instance) => {
      await (instance as OwnerMediaDO).alarm();
    });

    const recovered = await o2.snapshot();
    expect(recovered.activeRows).toBe(0);
    expect(recovered.settledMarkers).toBe(1);
    // Reservation moved reserved -> uncertain exactly once; revision 1 -> 2.
    expect(recovered.usageRow).toEqual({ date: DATE, revision: 2, reservedBytes: 0, deliveredBytes: 0, uncertainBytes: 100 });

    // Subsequent streams are no longer blocked.
    const admittedAfter = await o2.admit(admitArgs("b17-s3", 10, { ...dashboard, nowMs: Date.now() }));
    expect(admittedAfter.status).toBe("ADMITTED");

    // Re-running the sweep is a no-op (recovered marker prevents double recovery).
    await runInDurableObject(rawOwner(name) as never, async (instance) => {
      await (instance as OwnerMediaDO).alarm();
    });
    const snap = await o2.snapshot();
    expect(snap.activeRows).toBe(1); // only b17-s3 remains
    expect(snap.usageRow?.uncertainBytes).toBe(100);
    expect(snap.usageRow?.revision).toBe(3); // admit s3 advanced once; sweep added nothing
  });
});

describe("B17 deletion fence + drain retryability (MediaDeletionDO)", () => {
  it("Begin over HTTP, evict facade DO, public GET 410; duplicate Begin/drain retries idempotent", async () => {
    const uuid = "b17b17b1-7b17-417b-817b-17b17b17b171";
    const media = "media-b17-deletion";
    const issued = await issueOk(uuid, media);

    // Register the grant routing on the facade (W3 harness convention) so
    // Begin fan-out targets the real grant group.
    const fingerprint = await grantLookupFingerprint(LOOKUP_SECRET, uuid);
    // Sanity: the token coordinates decode to the issued routing.
    const token = new URL(issued.url).pathname.split("/")[1];
    const payload = base64UrlDecode(token);
    const text = new TextDecoder("utf-8").decode(payload.slice(2, payload.length - 32));
    expect(text.startsWith(`${issued.deliveryVersion}/${issued.shardId}/${issued.groupId}/`)).toBe(true);
    const reg = await facadeStub(media).registerGrant({
      grantFingerprint: fingerprint,
      grantUuid: uuid,
      deliveryVersion: issued.deliveryVersion,
      shardId: issued.shardId,
      groupId: issued.groupId,
    });
    expect(["REGISTERED", "EXISTS"]).toContain(reg.status);

    const begun = await callDeletion("begin", media);
    expect(begun.status).toBe(200);
    expect(begun.body.success).toBe(true);
    expect(begun.body.fenceGeneration).toBe(1);
    expect(typeof begun.body.tombstoneInstalledAt).toBe("string");

    // Forced crash of the deletion facade mid-flow.
    await evictDurableObject(rawFacade(media) as never);
    expect(await facadeStub(media).fenceStatus()).toMatchObject({
      fenced: true,
      deletionId: DEL_ID,
      fenceGeneration: 1,
    });

    // Public GET on the fenced media: 410, Reader never called.
    const spy = installReaderSpy();
    try {
      const res = await SELF.fetch(issued.url);
      expect(res.status).toBe(410);
      expect(((await res.json()) as Record<string, unknown>).error).toBe("MEDIA_DELETION_FENCED");
      expect(spy.calls()).toBe(0);
    } finally {
      spy.restore();
    }

    // Duplicate Begin (retried after ack loss / crash): same generation and
    // same tombstone installed-at — no re-mint.
    const again = await callDeletion("begin", media);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(begun.body);

    // Drain-status: first poll latches evidence (trivially drained here);
    // retried polls return byte-identical evidence.
    const drain1 = await callDeletion("drain", media);
    expect(drain1.status).toBe(200);
    expect(drain1.body.success).toBe(true);
    expect(drain1.body.state).toBe("COMPLETED");
    expect(drain1.body.deletionId).toBe(DEL_ID);
    const evidence = drain1.body.evidence as Record<string, unknown>;
    expect(evidence).toEqual(expect.objectContaining({ generation: 1, seq: 1, kind: "independence" }));

    const drain2 = await callDeletion("drain", media);
    expect(drain2.status).toBe(200);
    expect(drain2.body.state).toBe("COMPLETED");
    expect(drain2.body.evidence).toEqual(evidence);

    // Evict once more and re-drain: latched evidence survives restart.
    await evictDurableObject(rawFacade(media) as never);
    const drain3 = await callDeletion("drain", media);
    expect(drain3.status).toBe(200);
    expect(drain3.body.evidence).toEqual(evidence);
  }, 30_000);
});
