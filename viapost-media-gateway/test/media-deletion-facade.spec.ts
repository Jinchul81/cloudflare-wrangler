// Slice 234 Task 1 — MediaDeletionDO facade direct-DO pins (cells 1-8).
// Harness: env.MEDIA_DELETION.getByName(`media:{mediaId}:deletion`) cast stub
// (Slice 218 / grant-group.spec idiom); unique DO name per cell. No routes yet.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import type {
  BeginDeletionResult,
  GrantRecord,
  GrantRoutingRef,
  LatchDrainedResult,
  MarkFanoutCompleteResult,
  MediaDeletionFenceStatus,
} from "../src/types";
import { beginDeletionFlow, drainStatusFlow, finalizeDeletionFlow } from "../src/services/deletion-service";
import type { GatewayEnv } from "../src/config";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";

type FacadeStub = {
  registerGrant(input: {
    grantFingerprint: string;
    grantUuid: string;
    deliveryVersion: number;
    shardId: number;
    groupId: number;
  }): Promise<{ status: "REGISTERED" | "EXISTS" | "FENCED" }>;
  beginDeletion(input: { deletionId: string; nowMs?: number }): Promise<BeginDeletionResult>;
  markFanoutComplete(input: { deletionId: string }): Promise<MarkFanoutCompleteResult>;
  fenceStatus(): Promise<MediaDeletionFenceStatus>;
  listGrantRegistrations(): Promise<GrantRoutingRef[]>;
  latchDrained(input: { deletionId: string; kind: "independence"; nowMs?: number }): Promise<LatchDrainedResult>;
  finalizeDeletion(input: { deletionId: string; deletedAt: string; nowMs?: number }): Promise<{ status: string }>;
};

function facade(mediaId: string): FacadeStub {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as FacadeStub;
}

const DELETION_A = "11111111-1111-4111-8111-111111111111";
const DELETION_B = "22222222-2222-4222-8222-222222222222";
const GRANT_UUID = "550e8400-e29b-41d4-a716-446655440000";
const T0 = 1_700_000_000_000;

describe("MediaDeletionDO facade (Slice 234 T1)", () => {
  it("cell 1: registerGrant REGISTERED then EXISTS; fenceStatus unfenced", async () => {
    const stub = facade("s240-c1-media");
    const input = {
      grantFingerprint: "fp-240-c1",
      grantUuid: GRANT_UUID,
      deliveryVersion: 2,
      shardId: 3,
      groupId: 5,
    };
    expect((await stub.registerGrant(input)).status).toBe("REGISTERED");
    expect((await stub.registerGrant(input)).status).toBe("EXISTS");
    expect(await stub.fenceStatus()).toEqual({
      fenced: false,
      deletionId: null,
      fenceGeneration: null,
      state: null,
      fanoutComplete: false,
    });
    expect(await stub.listGrantRegistrations()).toEqual([input]);
  });

  it("cell 2: beginDeletion mints generation 1 at injected nowMs; same-id re-begin identical ack", async () => {
    const stub = facade("s240-c2-media");
    const first = await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    expect(first).toEqual({
      status: "FENCED",
      fenceGeneration: 1,
      tombstoneInstalledAt: T0,
      alreadyFenced: false,
    });
    const again = await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 + 9_999 });
    expect(again).toEqual({
      status: "FENCED",
      fenceGeneration: 1,
      tombstoneInstalledAt: T0,
      alreadyFenced: true,
    });
  });

  it("cell 3: different-id begin MISMATCH; original fence/generation/installedAt unchanged", async () => {
    const stub = facade("s240-c3-media");
    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    expect(await stub.beginDeletion({ deletionId: DELETION_B, nowMs: T0 + 1_000 })).toEqual({
      status: "MISMATCH",
    });
    expect(await stub.fenceStatus()).toEqual({
      fenced: true,
      deletionId: DELETION_A,
      fenceGeneration: 1,
      state: "FENCED",
      fanoutComplete: false,
    });
    // Same-id re-begin proves tombstoneInstalledAt was not overwritten by the loser.
    expect(await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 + 2_000 })).toEqual({
      status: "FENCED",
      fenceGeneration: 1,
      tombstoneInstalledAt: T0,
      alreadyFenced: true,
    });
  });

  it("cell 4: registerGrant after fence -> FENCED and excluded from registrations", async () => {
    const stub = facade("s240-c4-media");
    const good = {
      grantFingerprint: "fp-240-c4-good",
      grantUuid: GRANT_UUID,
      deliveryVersion: 2,
      shardId: 1,
      groupId: 2,
    };
    expect((await stub.registerGrant(good)).status).toBe("REGISTERED");
    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    const late = { ...good, grantFingerprint: "fp-240-c4-late" };
    expect((await stub.registerGrant(late)).status).toBe("FENCED");
    expect(await stub.listGrantRegistrations()).toEqual([good]);
  });

  it("cell 5: begin with zero registrations acks FENCED (Backend-known no-grant media)", async () => {
    const stub = facade("s240-c5-media");
    expect(await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 })).toEqual({
      status: "FENCED",
      fenceGeneration: 1,
      tombstoneInstalledAt: T0,
      alreadyFenced: false,
    });
    expect(await stub.listGrantRegistrations()).toEqual([]);
    expect((await stub.fenceStatus()).fenced).toBe(true);
  });

  it("cell 6: markFanoutComplete NOT_FOUND before begin, MISMATCH wrong id, MARKED right id", async () => {
    const stub = facade("s240-c6-media");
    expect(await stub.markFanoutComplete({ deletionId: DELETION_A })).toEqual({ status: "NOT_FOUND" });
    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    expect((await stub.fenceStatus()).fanoutComplete).toBe(false);
    expect(await stub.markFanoutComplete({ deletionId: DELETION_B })).toEqual({ status: "MISMATCH" });
    expect((await stub.fenceStatus()).fanoutComplete).toBe(false);
    expect(await stub.markFanoutComplete({ deletionId: DELETION_A })).toEqual({ status: "MARKED" });
    expect(await stub.fenceStatus()).toEqual({
      fenced: true,
      deletionId: DELETION_A,
      fenceGeneration: 1,
      state: "FENCED",
      fanoutComplete: true,
    });
    // Idempotent re-mark.
    expect(await stub.markFanoutComplete({ deletionId: DELETION_A })).toEqual({ status: "MARKED" });
  });

  it("cell 7: finalizeDeletion guard matrix leaves fenceStatus byte-unchanged on every reject", async () => {
    const stub = facade("s240-c7-media");
    const validDeletedAt = new Date(T0 + 60_000).toISOString();

    const unfencedBefore = await stub.fenceStatus();
    expect(await stub.finalizeDeletion({ deletionId: DELETION_A, deletedAt: validDeletedAt })).toEqual({
      status: "NOT_FOUND",
    });
    expect(await stub.fenceStatus()).toEqual(unfencedBefore);

    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    const fencedBefore = await stub.fenceStatus();

    expect(await stub.finalizeDeletion({ deletionId: DELETION_B, deletedAt: validDeletedAt })).toEqual({
      status: "MISMATCH",
    });
    expect(await stub.fenceStatus()).toEqual(fencedBefore);

    expect(await stub.finalizeDeletion({ deletionId: DELETION_A, deletedAt: validDeletedAt })).toEqual({
      status: "NOT_DRAINED",
    });
    expect(await stub.fenceStatus()).toEqual(fencedBefore);

    expect(await stub.finalizeDeletion({ deletionId: DELETION_A, deletedAt: "not-a-date" })).toEqual({
      status: "INVALID_ATTESTATION",
    });
    expect(await stub.fenceStatus()).toEqual(fencedBefore);

    // Latch setup (happy finalize path is Task 3): drained + malformed attestation
    // is still INVALID_ATTESTATION with zero state change; latch seq stable at 1.
    const latchNow = T0 + 120_000;
    expect(await stub.latchDrained({ deletionId: DELETION_A, kind: "independence", nowMs: latchNow })).toEqual({
      status: "LATCHED",
      fenceGeneration: 1,
      evidenceSeq: 1,
      drainedAt: latchNow,
    });
    expect(await stub.latchDrained({ deletionId: DELETION_A, kind: "independence", nowMs: latchNow + 5_000 })).toEqual({
      status: "ALREADY_LATCHED",
      fenceGeneration: 1,
      evidenceSeq: 1,
      drainedAt: latchNow,
    });
    const drainedBefore = await stub.fenceStatus();
    expect(drainedBefore.state).toBe("DRAINED");
    expect(await stub.finalizeDeletion({ deletionId: DELETION_A, deletedAt: "not-a-date" })).toEqual({
      status: "INVALID_ATTESTATION",
    });
    expect(await stub.fenceStatus()).toEqual(drainedBefore);
  });

  it("cell 8: fresh stub re-reads fence + registrations intact (eviction shape, SQL-only facade)", async () => {
    const name = "s240-c8-media";
    const stub = facade(name);
    const reg1 = {
      grantFingerprint: "fp-240-c8-a",
      grantUuid: GRANT_UUID,
      deliveryVersion: 2,
      shardId: 7,
      groupId: 11,
    };
    const reg2 = {
      grantFingerprint: "fp-240-c8-b",
      grantUuid: "550e8400-e29b-41d4-a716-446655441111",
      deliveryVersion: 2,
      shardId: 8,
      groupId: 12,
    };
    await stub.registerGrant(reg1);
    await stub.registerGrant(reg2);
    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    await stub.markFanoutComplete({ deletionId: DELETION_A });

    const fresh = facade(name);
    expect(await fresh.fenceStatus()).toEqual({
      fenced: true,
      deletionId: DELETION_A,
      fenceGeneration: 1,
      state: "FENCED",
      fanoutComplete: true,
    });
    expect(await fresh.listGrantRegistrations()).toEqual([reg1, reg2]);
    expect(await fresh.beginDeletion({ deletionId: DELETION_A, nowMs: T0 + 3_000 })).toEqual({
      status: "FENCED",
      fenceGeneration: 1,
      tombstoneInstalledAt: T0,
      alreadyFenced: true,
    });
  });
});

// Slice 248 (Slice 234 Task 3) — deletion-service flows, cells 11-16.
// Harness: real DO stubs via env namespaces; throw injection via a
// delegating Proxy wrap on a flow-local env object (no global env patch).
interface GroupMini {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  reserveGrantBytes(i: {
    reservationId: string;
    grantFingerprint: string;
    expectedBytes: string;
    byteLimit: string | null;
    accessMode: string;
  }): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  installDeletionFence(i: {
    mediaId: string;
    deletionId: string;
    fenceGeneration: number;
    nowMs?: number;
  }): Promise<{ status: string; revokedCount: number }>;
  deletionFenceStatus(mediaId: string): Promise<{ fenced: boolean; deletionId: string | null; fenceGeneration: number | null; state: string | null }>;
}

const flowEnvDefault = env as unknown as GatewayEnv;

let s248Counter = 248000;
interface SeededGroup {
  coords: GrantRoutingRef;
  name: string;
  stub: GroupMini;
}

async function seededGroup(suffix: string, mediaId: string, fp: string): Promise<SeededGroup> {
  s248Counter += 1;
  const coords: GrantRoutingRef = { deliveryVersion: 2, shardId: 90, groupId: s248Counter };
  const name = `v${coords.deliveryVersion}:s${coords.shardId}:g${coords.groupId}`;
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = raw as unknown as GroupMini;
  await stub.initGroup(coords.groupId, coords.deliveryVersion, coords.shardId, 64);
  const grantRec: GrantRecord = {
    requestFingerprint: `req-${fp}`,
    grantFingerprint: fp,
    uuid: GRANT_UUID,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-s248",
    mediaFileId: mediaId,
    r2ObjectKey: "user/t/s248.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "1000",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d248",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
  };
  expect((await stub.createGrant(grantRec)).status).toBe("CREATED");
  return { coords, name, stub };
}

async function registerGroup(mediaId: string, fp: string, coords: GrantRoutingRef): Promise<void> {
  const stub = facade(mediaId);
  expect(
    (
      await stub.registerGrant({
        grantFingerprint: fp,
        grantUuid: GRANT_UUID,
        deliveryVersion: coords.deliveryVersion,
        shardId: coords.shardId,
        groupId: coords.groupId,
      })
    ).status,
  ).toBe("REGISTERED");
}

/** Flow-local env whose GRANT_GROUP namespace delegates to real stubs,
 *  except `wrap(name, real)` may return a throwing proxy for one group. */
function flowEnvWithGroupWrap(wrap?: (name: string, real: unknown) => unknown): GatewayEnv {
  const realNs = env.GRANT_GROUP as unknown as { getByName(name: string): unknown };
  const wrappedNs = {
    getByName(name: string) {
      const realStub = realNs.getByName(name);
      return wrap ? wrap(name, realStub) : realStub;
    },
  };
  return { GRANT_GROUP: wrappedNs, MEDIA_DELETION: env.MEDIA_DELETION } as unknown as GatewayEnv;
}

function throwingProxy(real: object, method: string, once: boolean): object {
  let used = false;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === method) {
        return async (...args: unknown[]) => {
          if (once) {
            if (used) return (target as Record<string, (...a: unknown[]) => unknown>)[method](...args);
            used = true;
          }
          throw new Error(`slice248 simulated ${method} outage`);
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  });
}

const T_DRAIN = 1_700_000_200_000;

describe("Slice 248 deletion-service flows (Task 3)", () => {
  it("cell 11: COMPLETED-before-Begin impossible (NOT_FOUND, then PENDING pre-fanout-complete, MISMATCH wrong id)", async () => {
    const media = "s248-c11-media";
    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A })).toEqual({ kind: "NOT_FOUND" });

    const stub = facade(media);
    await stub.beginDeletion({ deletionId: DELETION_A, nowMs: T0 });
    // Zero reservations, but fan-out not complete: absence is not evidence.
    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A })).toEqual({
      kind: "PENDING",
      fenceGeneration: 1,
    });
    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_B })).toEqual({ kind: "MISMATCH" });
  });

  it("cell 12: full two-group flow — pending in group B, settle, latched COMPLETED with stable evidence", async () => {
    const media = "s248-c12-media";
    const ga = await seededGroup("c12a", media, "fp-248-c12-a");
    const gb = await seededGroup("c12b", media, "fp-248-c12-b");
    await registerGroup(media, "fp-248-c12-a", ga.coords);
    await registerGroup(media, "fp-248-c12-b", gb.coords);

    expect(
      (
        await gb.stub.reserveGrantBytes({
          reservationId: "c12-res-b",
          grantFingerprint: "fp-248-c12-b",
          expectedBytes: "1000",
          byteLimit: "10000",
          accessMode: "BEARER_DIRECT",
        })
      ).decision,
    ).toBe("ALLOW");

    const ack = await beginDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A });
    expect(ack.kind).toBe("ACK");
    if (ack.kind === "ACK") {
      expect(ack.fenceGeneration).toBe(1);
      const again = await facade(media).beginDeletion({ deletionId: DELETION_A, nowMs: T0 + 9999 });
      expect(again.status).toBe("FENCED");
      if (again.status === "FENCED") expect(ack.tombstoneInstalledAt).toBe(new Date(again.tombstoneInstalledAt).toISOString());
    }
    expect((await ga.stub.deletionFenceStatus(media)).fenced).toBe(true);
    expect((await gb.stub.deletionFenceStatus(media)).fenced).toBe(true);

    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: Date.now() })).toEqual({
      kind: "PENDING",
      fenceGeneration: 1,
    });

    expect(
      (await gb.stub.settleGrantBytes({ reservationId: "c12-res-b", bytesForwarded: "1000", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");

    const completed = await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN });
    expect(completed).toEqual({
      kind: "COMPLETED",
      fenceGeneration: 1,
      evidence: { generation: 1, seq: 1, kind: "independence", drainedAt: new Date(T_DRAIN).toISOString() },
    });

    // Latched re-poll: identical evidence regardless of the later clock.
    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN + 9999 })).toEqual(
      completed,
    );
    expect((await facade(media).fenceStatus()).state).toBe("DRAINED");
  });

  it("cell 13: group drain throw degrades to PENDING, facade remains unlatched", async () => {
    const media = "s248-c13-media";
    const ga = await seededGroup("c13a", media, "fp-248-c13-a");
    await registerGroup(media, "fp-248-c13-a", ga.coords);

    expect((await beginDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A })).kind).toBe("ACK");

    const throwingEnv = flowEnvWithGroupWrap((name, real) =>
      name === ga.name ? throwingProxy(real as object, "drainStatusForMedia", false) : real,
    );
    expect(await drainStatusFlow(throwingEnv, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN })).toEqual({
      kind: "PENDING",
      fenceGeneration: 1,
    });
    expect((await facade(media).fenceStatus()).state).not.toBe("DRAINED");
    expect((await facade(media).fenceStatus()).state).toBe("FENCED");
  });

  it("cell 14: Begin fan-out partial failure UPSTREAM_ERROR without fanout-complete; retry ACKs, union routings deduped", async () => {
    const media = "s248-c14-media";
    const ga = await seededGroup("c14a", media, "fp-248-c14-a");
    const gb = await seededGroup("c14b", media, "fp-248-c14-b");
    // Group C: grant exists but is NOT registered in the facade — only the
    // supplied grantRoutings union can reach it.
    const gc = await seededGroup("c14c", media, "fp-248-c14-c");
    await registerGroup(media, "fp-248-c14-a", ga.coords);
    await registerGroup(media, "fp-248-c14-b", gb.coords);
    const supplied: GrantRoutingRef[] = [
      gc.coords,
      ga.coords,
      ga.coords,
      gb.coords,
      gc.coords,
    ];

    const flakyEnv = flowEnvWithGroupWrap((name, real) =>
      name === gb.name ? throwingProxy(real as object, "installDeletionFence", true) : real,
    );
    expect(await beginDeletionFlow(flakyEnv, { mediaId: media, deletionId: DELETION_A, grantRoutings: supplied })).toEqual({
      kind: "UPSTREAM_ERROR",
    });
    expect((await facade(media).fenceStatus()).fanoutComplete).toBe(false);
    // Sorted deterministic fan-out: A (smaller groupId) installed before B threw.
    expect((await ga.stub.deletionFenceStatus(media)).fenced).toBe(true);
    expect((await gb.stub.deletionFenceStatus(media)).fenced).toBe(false);
    expect((await gc.stub.deletionFenceStatus(media)).fenced).toBe(false);

    const facadeAgain = await facade(media).beginDeletion({ deletionId: DELETION_A, nowMs: T0 + 7777 });
    expect(facadeAgain.status).toBe("FENCED");

    const retry = await beginDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, grantRoutings: supplied });
    expect(retry.kind).toBe("ACK");
    if (retry.kind === "ACK" && facadeAgain.status === "FENCED") {
      expect(retry.fenceGeneration).toBe(facadeAgain.fenceGeneration);
      expect(retry.tombstoneInstalledAt).toBe(new Date(facadeAgain.tombstoneInstalledAt).toISOString());
    }
    expect((await facade(media).fenceStatus()).fanoutComplete).toBe(true);
    expect((await ga.stub.deletionFenceStatus(media)).fenced).toBe(true);
    expect((await gb.stub.deletionFenceStatus(media)).fenced).toBe(true);
    // Union evidence: routing-only group C was fenced (and its grant revoked).
    expect((await gc.stub.deletionFenceStatus(media)).fenced).toBe(true);
    expect((await gc.stub.resolveGrant("fp-248-c14-c"))?.status).toBe("REVOKED");
    // A was already installed on retry: an explicit reinstall returns EXISTS.
    expect(
      (
        await ga.stub.installDeletionFence({
          mediaId: media,
          deletionId: DELETION_A,
          fenceGeneration: 1,
          nowMs: T_DRAIN,
        })
      ).status,
    ).toBe("EXISTS");
  });

  it("cell 15: zero-registration/zero-routing media — ACK then trivial COMPLETED evidence (seq 1)", async () => {
    const media = "s248-c15-media";
    const ack = await beginDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A });
    expect(ack.kind).toBe("ACK");
    if (ack.kind === "ACK") {
      expect(ack.fenceGeneration).toBe(1);
      expect(Number.isFinite(Date.parse(ack.tombstoneInstalledAt))).toBe(true);
    }
    const completed = await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN });
    expect(completed).toEqual({
      kind: "COMPLETED",
      fenceGeneration: 1,
      evidence: { generation: 1, seq: 1, kind: "independence", drainedAt: new Date(T_DRAIN).toISOString() },
    });
    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN + 4242 })).toEqual(
      completed,
    );
  });

  it("cell 16: finalize happy path + idempotent replay mapped FINALIZED; post-finalize drain latched; fence+registrations retained", async () => {
    const media = "s248-c16-media";
    const ga = await seededGroup("c16a", media, "fp-248-c16-a");
    await registerGroup(media, "fp-248-c16-a", ga.coords);

    expect((await beginDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A })).kind).toBe("ACK");
    const validDeletedAt = new Date(T_DRAIN + 60_000).toISOString();
    // Before drain: NOT_DRAINED passthrough, no state change.
    expect(await finalizeDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, deletedAt: validDeletedAt })).toEqual({
      status: "NOT_DRAINED",
    });

    const completed = await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN });
    expect(completed.kind).toBe("COMPLETED");

    expect(await finalizeDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, deletedAt: validDeletedAt })).toEqual({
      status: "FINALIZED",
    });
    // Replay: facade ALREADY_FINALIZED is mapped to FINALIZED (idempotent).
    expect(await finalizeDeletionFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, deletedAt: validDeletedAt })).toEqual({
      status: "FINALIZED",
    });

    expect(await drainStatusFlow(flowEnvDefault, { mediaId: media, deletionId: DELETION_A, nowMs: T_DRAIN + 9999 })).toEqual(
      completed,
    );
    const status = await facade(media).fenceStatus();
    expect(status.fenced).toBe(true);
    expect(status.state).toBe("FINALIZED");
    expect(await facade(media).listGrantRegistrations()).toEqual([
      {
        grantFingerprint: "fp-248-c16-a",
        grantUuid: GRANT_UUID,
        deliveryVersion: ga.coords.deliveryVersion,
        shardId: ga.coords.shardId,
        groupId: ga.coords.groupId,
      },
    ]);
  });
});
