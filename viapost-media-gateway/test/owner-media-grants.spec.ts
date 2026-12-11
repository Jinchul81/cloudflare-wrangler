// Task 2 (Stage 2 V2 cutover): OwnerMediaDO V2 grants/fences + MediaDeletionDO owners.
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";

type GrantResult = any;
type Stub = {
  ensureGrant(input: any): Promise<GrantResult>;
  getGrant(grantId: string, nowMs?: number): Promise<any>;
  admitGrant(args: any): Promise<any>;
  installDeletionFence(input: any): Promise<any>;
  drainStatusForMedia(input: any): Promise<any>;
  revokeMediaGrants(mediaId: string, reason: string, nowMs?: number): Promise<any>;
  snapshot(): Promise<any>;
  settle(streamId: string, n: number, nowMs?: number): Promise<any>;
  registerGrantRoute(r: any): Promise<void>;
  lookupGrantRoute(id: string): Promise<any>;
};
function stub(name = "user:grants1:owner"): Stub {
  return (env as any).OWNER_MEDIA.getByName(name) as Stub;
}
const NOW = 1_800_000_000_000;
function grantInput(over: any = {}): any {
  return {
    grantId: "grant-1", idempotencyKey: "idem-1", requestFingerprint: "fp-1",
    tenantId: "t1", mediaId: "media-1", objectKey: "k/1.mp4", accessType: "DASHBOARD_PREVIEW",
    contentType: "video/mp4", sizeBytes: 1000, signedUrl: "https://x/signed1",
    ttlMs: 60_000, nowMs: NOW, renewBeforeMs: 10_000, ...over,
  };
}
function admitArgs(over: any = {}): any {
  return {
    grantId: "grant-1", streamId: "stream-1", utcDate: "2026-01-01",
    dailyLimitBytes: 10_000, maxDashboardStreamsPerUser: 10, maxDashboardStreamsPerMedia: 10,
    nowMs: NOW, ...over,
  };
}

describe("OwnerMediaDO grants", () => {
  it("ensureGrant creates, replays idempotently, rejects conflict", async () => {
    const s = stub("user:grants-create:owner");
    const c = await s.ensureGrant(grantInput());
    expect(c.status).toBe("CREATED");
    expect(c.grant.grantId).toBe("grant-1");
    expect(c.grant.expiresAtMs).toBe(NOW + 60_000);
    expect(c.grant.status).toBe("ACTIVE");
    const r = await s.ensureGrant(grantInput());
    expect(r.status).toBe("EXISTS");
    expect(r.grant.grantId).toBe("grant-1");
    expect(r.grant.renewedCount).toBe(0);
    const conflict = await s.ensureGrant(grantInput({ requestFingerprint: "other", grantId: "g2" }));
    expect(conflict.status).toBe("REJECTED");
    expect(conflict.reason).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("ensureGrant renews near expiry", async () => {
    const s = stub("user:grants-renew:owner");
    await s.ensureGrant(grantInput());
    const renewed = await s.ensureGrant(grantInput({ nowMs: NOW + 55_000, signedUrl: "https://x/new" }));
    expect(renewed.status).toBe("RENEWED");
    expect(renewed.grant.expiresAtMs).toBe(NOW + 55_000 + 60_000);
    expect(renewed.grant.renewedCount).toBe(1);
    expect(renewed.grant.signedUrl).toBe("https://x/new");
  });

  it("getGrant returns grant + fence status without consuming quota", async () => {
    const s = stub("user:grants-get:owner");
    await s.ensureGrant(grantInput());
    const before = await s.snapshot();
    const got = await s.getGrant("grant-1", NOW);
    expect(got.grant.grantId).toBe("grant-1");
    expect(got.fenced).toBe(false);
    expect((await s.snapshot()).usageRow).toEqual(before.usageRow);
    expect((await s.getGrant("nope", NOW)).grant).toBeNull();
  });

  it("ensureGrant rejects fenced media with MEDIA_DELETED", async () => {
    const s = stub("user:grants-fenced:owner");
    await s.installDeletionFence({ mediaId: "media-1", deletionId: "del-1", fenceGeneration: 1, nowMs: NOW });
    const r = await s.ensureGrant(grantInput());
    expect(r.status).toBe("REJECTED");
    expect(r.reason).toBe("MEDIA_DELETED");
  });

  it("admitGrant enforces real expectedBytes quota (default grant size)", async () => {
    const s = stub("user:grants-quota:owner");
    await s.ensureGrant(grantInput());
    const over = await s.admitGrant(admitArgs({ expectedBytes: 1000, dailyLimitBytes: 500 }));
    expect(over.status).toBe("REJECTED"); expect(over.reason).toBe("QUOTA_EXCEEDED");
    const meta = await s.admitGrant(admitArgs({ streamId: "s-meta", expectedBytes: 1001 }));
    // 1001 <= quota but > grant size -> metadata mismatch takes precedence? quota check order: metadata first
    expect(meta.status).toBe("REJECTED"); expect(meta.reason).toBe("METADATA_MISMATCH");
    const ok = await s.admitGrant(admitArgs({ streamId: "s-ok" })); // expectedBytes omitted -> grant.sizeBytes 1000
    expect(ok.status).toBe("ADMITTED");
    const snap = await s.snapshot();
    expect(snap.usageRow.reservedBytes).toBe(1000);
    // replay same stream -> ADMITTED no double charge
    const replay = await s.admitGrant(admitArgs({ streamId: "s-ok" }));
    expect(replay.status).toBe("ADMITTED");
    expect((await s.snapshot()).usageRow.reservedBytes).toBe(1000);
  });

  it("admitGrant concurrency ceiling + fence + expired/revoked", async () => {
    const s = stub("user:grants-conc:owner");
    await s.ensureGrant(grantInput());
    await s.ensureGrant(grantInput({ grantId: "grant-2", idempotencyKey: "idem-2", requestFingerprint: "fp-2", signedUrl: "u2" }));
    const a1 = await s.admitGrant(admitArgs({ extraGrant: true, maxDashboardStreamsPerUser: 1 }));
    expect(a1.status).toBe("ADMITTED");
    const a2 = await s.admitGrant(admitArgs({ grantId: "grant-2", streamId: "stream-2", maxDashboardStreamsPerUser: 1 }));
    expect(a2.status).toBe("REJECTED"); expect(a2.reason).toBe("CONCURRENCY_LIMIT");
    // fence rejects new streams (even settled? active replay precedence tested separately)
    await s.installDeletionFence({ mediaId: "media-1", deletionId: "del-1", fenceGeneration: 1, nowMs: NOW });
    const fenced = await s.admitGrant(admitArgs({ grantId: "grant-2", streamId: "stream-3" }));
    expect(fenced.status).toBe("REJECTED"); expect(fenced.reason).toBe("MEDIA_DELETED");
    const got = await s.getGrant("grant-2", NOW);
    expect(got.fenced).toBe(true);
    expect(got.grant.status).toBe("REVOKED");
  });

  it("admitGrant rejects unknown / expired grant", async () => {
    const s = stub("user:grants-exp:owner");
    expect((await s.admitGrant(admitArgs({ grantId: "nope" }))).reason).toBe("GRANT_NOT_FOUND");
    await s.ensureGrant(grantInput({ ttlMs: 1000 }));
    const exp = await s.admitGrant(admitArgs({ nowMs: NOW + 2000 }));
    expect(exp.status).toBe("REJECTED"); expect(exp.reason).toBe("GRANT_NOT_ACTIVE");
  });

  it("installDeletionFence revokes, drainStatusForMedia recovers expired leases", async () => {
    const s = stub("user:grants-drain:owner");
    await s.ensureGrant(grantInput());
    const ad = await s.admitGrant(admitArgs({ leaseTtlMs: 1000, maxStreamDurationMs: 500 }));
    expect(ad.status).toBe("ADMITTED");
    const beforeDrain = await s.drainStatusForMedia({ mediaId: "media-1", deletionId: "del-1", nowMs: NOW });
    expect(beforeDrain.fenced).toBe(false); expect(beforeDrain.activeStreams).toBe(1); expect(beforeDrain.drainComplete).toBe(false);
    await s.installDeletionFence({ mediaId: "media-1", deletionId: "del-1", fenceGeneration: 1, nowMs: NOW });
    // active replay still admitted? settled/active precedence: active row exists, same stream should replay ADMITTED per admit() legacy
    const ds = await s.drainStatusForMedia({ mediaId: "media-1", deletionId: "del-1", nowMs: NOW + 2000 });
    expect(ds.fenced).toBe(true); expect(ds.activeStreams).toBe(0); expect(ds.drainComplete).toBe(true);
  });

  it("admitGrant rejects negative and NaN expectedBytes with METADATA_MISMATCH", async () => {
    const s = stub("user:grants-negbytes:owner");
    await s.ensureGrant(grantInput());
    for (const [streamId, expectedBytes] of [["s-neg", -1], ["s-nan", NaN]] as const) {
      const r = await s.admitGrant(admitArgs({ streamId, expectedBytes }));
      expect(r.status).toBe("REJECTED");
      expect(r.reason).toBe("METADATA_MISMATCH");
    }
    const snap = await s.snapshot();
    expect(snap.usageRow?.reservedBytes ?? 0).toBe(0);
    expect(snap.activeRows).toBe(0);
  });

  it("drainStatusForMedia recovering expired lease advances revision, settles, and seeds alarm", async () => {
    const raw = (env as any).OWNER_MEDIA.getByName("user:grants-drain-alarm:owner");
    const s = raw as unknown as Stub;
    await s.ensureGrant(grantInput());
    const ad = await s.admitGrant(admitArgs({ leaseTtlMs: 1000, maxStreamDurationMs: 500 }));
    expect(ad.status).toBe("ADMITTED");
    const revAfterAdmit = (await s.snapshot()).usageRow.revision;
    // Isolate drain's seeding from admit's: clear any alarm admit set.
    const runIdo: any = runInDurableObject as any;
    await runIdo(raw, async (_i: any, state: any) => { await state.storage.deleteAlarm(); });
    const ds = await s.drainStatusForMedia({ mediaId: "media-1", deletionId: "del-1", nowMs: NOW + 2000 });
    expect(ds.activeStreams).toBe(0);
    const snap = await s.snapshot();
    expect(snap.usageRow.revision).toBe(revAfterAdmit + 1);
    expect(snap.usageRow.uncertainBytes).toBe(1000);
    expect(snap.settledMarkers).toBe(1);
    const alarm = await runIdo(raw, async (_i: any, state: any) => await state.storage.getAlarm());
    expect(alarm).toBe(NOW + 2000 + 86_400_000);
  });

  it("revokeMediaGrants revokes active grants", async () => {
    const s = stub("user:grants-revoke:owner");
    await s.ensureGrant(grantInput());
    const r = await s.revokeMediaGrants("media-1", "MANUAL", NOW);
    expect(r.revoked ?? r.revokedCount).toBe(1);
    expect((await s.getGrant("grant-1", NOW)).grant.status).toBe("REVOKED");
    expect((await s.admitGrant(admitArgs())).reason).toBe("GRANT_NOT_ACTIVE");
  });

  it("settle records settled_at_ms and alarm prunes >24h", async () => {
    const raw = (env as any).OWNER_MEDIA.getByName("user:grants-prune:owner");
    const s = raw as unknown as Stub;
    await s.ensureGrant(grantInput());
    await s.admitGrant(admitArgs({ nowMs: Date.now() }));
    await s.settle("stream-1", 100, Date.now());
    expect((await s.snapshot()).settledMarkers).toBe(1);
    // backdate settled_at_ms beyond 24h via test-only SQL, seed alarm in future, fire
    const runIdo: any = runInDurableObject as any;
    await runIdo(raw, async (_i: any, state: any) => {
      state.storage.sql.exec("UPDATE owner_media_settled SET settled_at_ms = ? WHERE stream_id = ?", Date.now() - 86_400_001, "stream-1");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    const runAlarm: any = runDurableObjectAlarm as any;
    expect(await runAlarm(raw)).toBe(true);
    expect((await s.snapshot()).settledMarkers).toBe(0);
  });

  it("legacy grant routes still work in Task 2 (Task 3 removes)", async () => {
    const s = stub("user:grants-legacy:owner");
    await s.registerGrantRoute({ grantId: "lg1", deliveryVersion: 2, shardId: 1, groupId: 2, issuanceKid: 7, accessType: 0 });
    expect((await s.lookupGrantRoute("lg1"))?.grantId).toBe("lg1");
  });
});

describe("MediaDeletionDO owners", () => {
  it("registerOwner/listOwners dedupe and persist", async () => {
    const raw = (env as any).MEDIA_DELETION.getByName("media:m-owners:deletion") as any;
    await raw.registerOwner("user-a");
    await raw.registerOwner("user-a");
    await raw.registerOwner("user-b");
    const owners = await raw.listOwners();
    expect(owners).toEqual(expect.arrayContaining(["user-a", "user-b"]));
    expect(owners.filter((x: string) => x === "user-a")).toHaveLength(1);
    // existing methods still work
    expect((await raw.fenceStatus()).fenced).toBe(false);
    expect((await raw.beginDeletion({ deletionId: "d1", nowMs: NOW })).status).toBe("FENCED");
    expect((await raw.fenceStatus()).fenced).toBe(true);
  });
});
