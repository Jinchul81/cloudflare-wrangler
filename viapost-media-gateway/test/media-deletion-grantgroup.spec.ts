// Slice 234 Task 2 (Slice 244) — GrantGroupDO fence replication pins.
// Direct-DO harness (grant-group.spec.ts shape): unique DO name per test,
// initGroup -> createGrant -> cast stub. Fence install is status-only
// revocation (Begin != interrupt): no stream/pump is touched here.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

const DEL1 = "11111111-1111-4111-8111-111111111111";
const DEL2 = "22222222-2222-4222-8222-222222222222";
const T_INSTALL = 1800000000000;
const T_CLAIM = 1800000100000;

interface GroupApi {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  recover(): Promise<void>;
  reserveGrantBytes(i: {
    reservationId: string;
    grantFingerprint: string;
    expectedBytes: string;
    byteLimit: string | null;
    accessMode: string;
  }): Promise<{ decision: string }>;
  settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string; byteLimit: string | null }>;
  installDeletionFence(i: {
    mediaId: string;
    deletionId: string;
    fenceGeneration: number;
    nowMs?: number;
  }): Promise<{ status: string; revokedCount: number }>;
  deletionFenceStatus(mediaId: string): Promise<{
    fenced: boolean;
    deletionId: string | null;
    fenceGeneration: number | null;
    state: string | null;
  }>;
  claimFetch(i: { reservationId: string; nowMs?: number }): Promise<{ decision: string }>;
  drainStatusForMedia(i: {
    mediaId: string;
    deletionId: string;
    nowMs?: number;
  }): Promise<{ state: string; blockingCount: number; terminalCount: number; nextBlockerDueAt: number | null }>;
}

interface FenceSqlRow {
  media_file_id: string;
  deletion_id: string;
  fence_generation: number;
  state: string;
  fenced_at: number;
  drained_at: number | null;
}

interface ReservationSqlRow {
  stream_started_at: number | null;
  reservation_status: string | null;
  released: number;
  settled_bytes: string | null;
}

let counter = 244000;
async function fresh(suffix: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupApi }> {
  counter += 1;
  const raw = env.GRANT_GROUP.getByName(`slice244-${suffix}-${counter}`) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = raw as unknown as GroupApi;
  await stub.initGroup(counter, 2, 0, 64);
  return { raw, stub };
}

function grant(fp: string, mediaFileId: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    requestFingerprint: `req-${fp}`,
    grantFingerprint: fp,
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-s244",
    mediaFileId,
    r2ObjectKey: "user/t/s244.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "1000",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET"],
    deliveryId: "d244",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

async function fenceRow(raw: DurableObjectStub<GrantGroupDO>, mediaId: string): Promise<FenceSqlRow | undefined> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql
      .exec("SELECT media_file_id, deletion_id, fence_generation, state, fenced_at, drained_at FROM deletion_fences WHERE media_file_id = ?", mediaId)
      .toArray() as unknown as FenceSqlRow[];
    return rows[0];
  });
}

async function reservationRow(raw: DurableObjectStub<GrantGroupDO>, reservationId: string): Promise<ReservationSqlRow> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql
      .exec(
        "SELECT stream_started_at, reservation_status, released, settled_bytes FROM grant_byte_reservations WHERE reservation_id = ?",
        reservationId,
      )
      .toArray() as unknown as ReservationSqlRow[];
    return rows[0];
  });
}

function reserve(stub: GroupApi, reservationId: string, fp: string, expectedBytes = "1000") {
  return stub.reserveGrantBytes({
    reservationId,
    grantFingerprint: fp,
    expectedBytes,
    byteLimit: "10000",
    accessMode: "BEARER_DIRECT",
  });
}

describe("Slice 244 GrantGroupDO deletion fence (Task 2)", () => {
  it("cell 1: install revokes only target media x2 grants; journal + fence survive recover()", async () => {
    const { raw, stub } = await fresh("cell1");
    const media = "media-cell1-target";
    const other = "media-cell1-other";
    expect((await stub.createGrant(grant("c1-dash", media, { accessMode: "DASHBOARD_PREVIEW" }))).status).toBe("CREATED");
    expect((await stub.createGrant(grant("c1-prov", media, { accessMode: "PROVIDER_FETCH" }))).status).toBe("CREATED");
    expect((await stub.createGrant(grant("c1-other", other))).status).toBe("CREATED");

    const installed = await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL });
    expect(installed).toEqual({ status: "INSTALLED", revokedCount: 2 });

    expect((await stub.resolveGrant("c1-dash"))?.status).toBe("REVOKED");
    expect((await stub.resolveGrant("c1-prov"))?.status).toBe("REVOKED");
    expect((await stub.resolveGrant("c1-other"))?.status).toBe("ACTIVE");

    const row = await fenceRow(raw, media);
    expect(row).toEqual({
      media_file_id: media,
      deletion_id: DEL1,
      fence_generation: 1,
      state: "FENCED",
      fenced_at: T_INSTALL,
      drained_at: null,
    });

    // Journal replay keeps REVOKED; SQL fence row is grants-independent.
    await stub.recover();
    expect((await stub.resolveGrant("c1-dash"))?.status).toBe("REVOKED");
    expect((await stub.resolveGrant("c1-prov"))?.status).toBe("REVOKED");
    expect((await stub.resolveGrant("c1-other"))?.status).toBe("ACTIVE");
    expect(await stub.deletionFenceStatus(media)).toEqual({
      fenced: true,
      deletionId: DEL1,
      fenceGeneration: 1,
      state: "FENCED",
    });
  });

  it("cell 2: same id+gen reinstall EXISTS with no double side-effects; different id/gen MISMATCH byte-unchanged", async () => {
    const { raw, stub } = await fresh("cell2");
    const media = "media-cell2";
    await stub.createGrant(grant("c2-a", media));
    await stub.createGrant(grant("c2-b", media));
    await stub.createGrant(grant("c2-other", "media-cell2-other"));

    expect(await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).toEqual({
      status: "INSTALLED",
      revokedCount: 2,
    });

    const snapshot = async () =>
      JSON.stringify({
        a: await stub.resolveGrant("c2-a"),
        b: await stub.resolveGrant("c2-b"),
        other: await stub.resolveGrant("c2-other"),
        fence: await stub.deletionFenceStatus(media),
        row: await fenceRow(raw, media),
      });
    const before = await snapshot();

    const again = await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL + 9999 });
    expect(again.status).toBe("EXISTS");
    expect(again.revokedCount).toBe(0);
    expect(await snapshot()).toBe(before);

    expect(await stub.installDeletionFence({ mediaId: media, deletionId: DEL2, fenceGeneration: 1, nowMs: T_INSTALL + 19999 })).toEqual({
      status: "MISMATCH",
      revokedCount: 0,
    });
    expect(await snapshot()).toBe(before);

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 2, nowMs: T_INSTALL + 29999 })).status).toBe("MISMATCH");
    expect(await snapshot()).toBe(before);
  });

  it("cell 3: createGrant post-fence FENCED (resolve null); pre-fence EXISTS replay still reconciles", async () => {
    const { stub } = await fresh("cell3");
    const media = "media-cell3";
    const pre = grant("c3-pre", media);
    expect((await stub.createGrant(pre)).status).toBe("CREATED");

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );

    // Pre-fence grant replay: existing-grant check precedes the fence guard.
    expect((await stub.createGrant(pre)).status).toBe("EXISTS");
    expect((await stub.createGrant(grant("c3-pre", media, { requestFingerprint: "req-other" }))).status).toBe("CONFLICT");

    // New grant for the fenced media is rejected and never stored.
    expect((await stub.createGrant(grant("c3-new", media))).status).toBe("FENCED");
    expect(await stub.resolveGrant("c3-new")).toBeNull();

    // Fence is media-scoped: another media still creates.
    expect((await stub.createGrant(grant("c3-other", "media-cell3-other"))).status).toBe("CREATED");
  });

  it("cell 4: reserveGrantBytes post-fence DENY_FENCED with no row/totals change; same-reservation replay EXISTS", async () => {
    const { stub } = await fresh("cell4");
    const media = "media-cell4";
    await stub.createGrant(grant("c4-a", media));

    expect((await reserve(stub, "c4-res-pre", "c4-a", "500")).decision).toBe("ALLOW");
    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );
    const totalsBefore = await stub.grantByteTotals("c4-a");
    expect(totalsBefore).toEqual({ usedBytes: "0", reservedBytes: "500", byteLimit: "10000" });

    // Same reservation, identical payload, post-fence -> EXISTS (W3 recovery),
    // even though the grant itself is now REVOKED: existing-row check wins.
    expect((await reserve(stub, "c4-res-pre", "c4-a", "500")).decision).toBe("EXISTS");

    // New reservation post-fence -> DENY_FENCED (fence precedes BLOCKED/status),
    // no row created, totals untouched.
    expect((await reserve(stub, "c4-res-new", "c4-a", "500")).decision).toBe("DENY_FENCED");
    expect(await stub.grantByteTotals("c4-a")).toEqual(totalsBefore);
    expect(
      (await stub.settleGrantBytes({ reservationId: "c4-res-new", bytesForwarded: "1", completion: "COMPLETED" })).decision,
    ).toBe("NOT_FOUND");
  });

  it("cell 5: claimFetch matrix (pending/repeat/abort/terminal/unknown/different-media/already-claimed post-fence)", async () => {
    const { raw, stub } = await fresh("cell5");
    const media = "media-cell5-target";
    const otherMedia = "media-cell5-other";
    await stub.createGrant(grant("c5-a", media));
    await stub.createGrant(grant("c5-b", media));
    await stub.createGrant(grant("c5-c", otherMedia));
    await stub.createGrant(grant("c5-d", otherMedia));
    expect((await reserve(stub, "c5-res-a", "c5-a")).decision).toBe("ALLOW");
    expect((await reserve(stub, "c5-res-b", "c5-b")).decision).toBe("ALLOW");
    expect((await reserve(stub, "c5-res-c", "c5-c")).decision).toBe("ALLOW");
    expect((await reserve(stub, "c5-res-d", "c5-d")).decision).toBe("ALLOW");

    // Pending -> CLAIMED stamps stream_started_at + status; repeat is idempotent
    // (no restamp).
    expect((await stub.claimFetch({ reservationId: "c5-res-a", nowMs: T_CLAIM })).decision).toBe("CLAIMED");
    let row = await reservationRow(raw, "c5-res-a");
    expect(row.stream_started_at).toBe(T_CLAIM);
    expect(row.reservation_status).toBe("STREAM_STARTED");
    expect(row.released).toBe(0);
    expect((await stub.claimFetch({ reservationId: "c5-res-a", nowMs: T_CLAIM + 9999 })).decision).toBe("CLAIMED");
    row = await reservationRow(raw, "c5-res-a");
    expect(row.stream_started_at).toBe(T_CLAIM);

    // Settled -> ALREADY_TERMINAL; unknown -> NOT_FOUND.
    expect((await stub.settleGrantBytes({ reservationId: "c5-res-d", bytesForwarded: "1000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await stub.claimFetch({ reservationId: "c5-res-d", nowMs: T_CLAIM })).decision).toBe("ALREADY_TERMINAL");
    expect((await stub.claimFetch({ reservationId: "c5-res-unknown", nowMs: T_CLAIM })).decision).toBe("NOT_FOUND");

    // Fence lands while res-b is still pending -> FENCED_ABORT, row terminal
    // (released=1) and its reserved bytes are refunded.
    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe("INSTALLED");
    expect((await stub.claimFetch({ reservationId: "c5-res-b", nowMs: T_CLAIM + 1000 })).decision).toBe("FENCED_ABORT");
    row = await reservationRow(raw, "c5-res-b");
    expect(row.released).toBe(1);
    expect(row.settled_bytes).toBeNull();
    expect((await stub.grantByteTotals("c5-b")).reservedBytes).toBe("0");
    expect((await stub.claimFetch({ reservationId: "c5-res-b", nowMs: T_CLAIM + 2000 })).decision).toBe("ALREADY_TERMINAL");

    // Already-claimed (stream-started pre-Begin) replay post-fence -> CLAIMED:
    // Begin must not abort a pre-Begin admitted stream (W3 survival).
    expect((await stub.claimFetch({ reservationId: "c5-res-a", nowMs: T_CLAIM + 3000 })).decision).toBe("CLAIMED");
    row = await reservationRow(raw, "c5-res-a");
    expect(row.stream_started_at).toBe(T_CLAIM);
    expect(row.released).toBe(0);
    expect((await stub.grantByteTotals("c5-a")).reservedBytes).toBe("1000");

    // Fencing a different media does not abort this media's pending claim.
    expect((await stub.claimFetch({ reservationId: "c5-res-c", nowMs: T_CLAIM + 4000 })).decision).toBe("CLAIMED");
    row = await reservationRow(raw, "c5-res-c");
    expect(row.stream_started_at).toBe(T_CLAIM + 4000);
    expect(row.released).toBe(0);
  });

  it("cell 6: deletionFenceStatus is a pure read (unfenced echo, fenced echo, no heap side effect)", async () => {
    const { stub } = await fresh("cell6");
    const media = "media-cell6";
    await stub.createGrant(grant("c6-a", media));
    await stub.createGrant(grant("c6-other", "media-cell6-other"));

    expect(await stub.deletionFenceStatus(media)).toEqual({
      fenced: false,
      deletionId: null,
      fenceGeneration: null,
      state: null,
    });

    const grantsSnapshot = async () =>
      JSON.stringify([await stub.resolveGrant("c6-a"), await stub.resolveGrant("c6-other")]);
    const before = await grantsSnapshot();
    await stub.deletionFenceStatus(media);
    await stub.deletionFenceStatus(media);
    await stub.deletionFenceStatus("media-cell6-never-seen");
    expect(await grantsSnapshot()).toBe(before);

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );
    expect(await stub.deletionFenceStatus(media)).toEqual({
      fenced: true,
      deletionId: DEL1,
      fenceGeneration: 1,
      state: "FENCED",
    });
    expect(await stub.deletionFenceStatus("media-cell6-other")).toEqual({
      fenced: false,
      deletionId: null,
      fenceGeneration: null,
      state: null,
    });

    const afterInstall = await grantsSnapshot();
    await stub.deletionFenceStatus(media);
    await stub.deletionFenceStatus(media);
    expect(await grantsSnapshot()).toBe(afterInstall);
  });
});

// Slice 248 (Slice 234 Task 3) — drain enumeration + deadline fallback cells 7-10.
async function reservationTimes(
  raw: DurableObjectStub<GrantGroupDO>,
  reservationId: string,
): Promise<{ expires_at: number | null; created_at: number | null; stream_started_at: number | null }> {
  return runInDurableObject(raw, (_instance, state) => {
    const rows = state.storage.sql
      .exec("SELECT expires_at, created_at, stream_started_at FROM grant_byte_reservations WHERE reservation_id = ?", reservationId)
      .toArray() as unknown as { expires_at: number | null; created_at: number | null; stream_started_at: number | null }[];
    return rows[0];
  });
}

describe("Slice 248 GrantGroupDO drainStatusForMedia (Task 3)", () => {
  it("cell 7: NO_FENCE pre-install, MISMATCH wrong deletionId, zero-row DRAINED with matching fence", async () => {
    const { stub } = await fresh("cell7");
    const media = "media-s248-cell7";
    await stub.createGrant(grant("c7-a", media));

    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: T_INSTALL })).toEqual({
      state: "NO_FENCE",
      blockingCount: 0,
      terminalCount: 0,
      nextBlockerDueAt: null,
    });

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );

    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL2, nowMs: T_INSTALL })).toEqual({
      state: "MISMATCH",
      blockingCount: 0,
      terminalCount: 0,
      nextBlockerDueAt: null,
    });

    // Zero reservation rows is drained for THIS group only because its fence
    // row prevents any future reservation (vacuous per-group truth).
    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: T_INSTALL })).toEqual({
      state: "DRAINED",
      blockingCount: 0,
      terminalCount: 0,
      nextBlockerDueAt: null,
    });
  });

  it("cell 8: pending bucket blocks before expires_at, deadline-terminal exactly at expires_at (pure read)", async () => {
    const { raw, stub } = await fresh("cell8");
    const media = "media-s248-cell8";
    await stub.createGrant(grant("c8-a", media));
    expect((await reserve(stub, "c8-res", "c8-a")).decision).toBe("ALLOW");
    const { expires_at } = await reservationTimes(raw, "c8-res");
    expect(typeof expires_at).toBe("number");

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );

    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: expires_at! - 1 })).toEqual({
      state: "PENDING",
      blockingCount: 1,
      terminalCount: 0,
      nextBlockerDueAt: expires_at,
    });

    // Boundary <= : deadline-terminal at expires_at, without the row being
    // released/settled by the read itself (alarm conversion is the other half).
    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: expires_at! })).toEqual({
      state: "DRAINED",
      blockingCount: 0,
      terminalCount: 1,
      nextBlockerDueAt: null,
    });
    const row = await reservationRow(raw, "c8-res");
    expect(row.released).toBe(0);
    expect(row.settled_bytes).toBeNull();
  });

  it("cell 9: started bucket blocks until stream_started_at+600_000+60_000, DRAINED exactly at that instant", async () => {
    const { raw, stub } = await fresh("cell9");
    const media = "media-s248-cell9";
    await stub.createGrant(grant("c9-a", media));
    expect((await reserve(stub, "c9-res", "c9-a")).decision).toBe("ALLOW");
    expect((await stub.claimFetch({ reservationId: "c9-res", nowMs: T_CLAIM })).decision).toBe("CLAIMED");
    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );

    const due = T_CLAIM + 600_000 + 60_000;
    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: due - 1 })).toEqual({
      state: "PENDING",
      blockingCount: 1,
      terminalCount: 0,
      nextBlockerDueAt: due,
    });
    // Boundary <= mirrors sweepStaleStreamStarted (started+MAX+MARGIN <= now).
    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: due })).toEqual({
      state: "DRAINED",
      blockingCount: 0,
      terminalCount: 1,
      nextBlockerDueAt: null,
    });
    const row = await reservationRow(raw, "c9-res");
    expect(row.stream_started_at).toBe(T_CLAIM);
    expect(row.released).toBe(0);
    expect(row.settled_bytes).toBeNull();
  });

  it("cell 10: mixed settled + claim-abort-released terminal, one pending blocker", async () => {
    const { raw, stub } = await fresh("cell10");
    const media = "media-s248-cell10";
    await stub.createGrant(grant("c10-a", media));
    await stub.createGrant(grant("c10-b", media));
    await stub.createGrant(grant("c10-c", media));
    expect((await reserve(stub, "c10-res-a", "c10-a")).decision).toBe("ALLOW");
    expect((await reserve(stub, "c10-res-b", "c10-b")).decision).toBe("ALLOW");
    expect((await reserve(stub, "c10-res-c", "c10-c")).decision).toBe("ALLOW");
    expect(
      (await stub.settleGrantBytes({ reservationId: "c10-res-a", bytesForwarded: "1000", completion: "COMPLETED" })).decision,
    ).toBe("SETTLED");

    const { expires_at: bExpires } = await reservationTimes(raw, "c10-res-b");
    expect(typeof bExpires).toBe("number");

    expect((await stub.installDeletionFence({ mediaId: media, deletionId: DEL1, fenceGeneration: 1, nowMs: T_INSTALL })).status).toBe(
      "INSTALLED",
    );
    // Released-by-claim-abort is terminal immediately, at any clock.
    expect((await stub.claimFetch({ reservationId: "c10-res-c", nowMs: T_CLAIM })).decision).toBe("FENCED_ABORT");

    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: bExpires! - 1 })).toEqual({
      state: "PENDING",
      blockingCount: 1,
      terminalCount: 2,
      nextBlockerDueAt: bExpires,
    });
    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: 0 })).toEqual({
      state: "PENDING",
      blockingCount: 1,
      terminalCount: 2,
      nextBlockerDueAt: bExpires,
    });

    expect(await stub.drainStatusForMedia({ mediaId: media, deletionId: DEL1, nowMs: bExpires! })).toEqual({
      state: "DRAINED",
      blockingCount: 0,
      terminalCount: 3,
      nextBlockerDueAt: null,
    });
  });
});
