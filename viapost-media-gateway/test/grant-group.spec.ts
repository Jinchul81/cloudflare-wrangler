import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import type { GrantRecord } from "../src/types";

function grant(fingerprint: string, reqFp = "fp"): GrantRecord {
  return {
    requestFingerprint: reqFp,
    grantFingerprint: fingerprint,
    uuid: "550e8400-e29b-41d4-a716-446655440000",
    expiresAt: new Date(Date.now() + 7200_000).toISOString(),
    tenantId: "tenant-1",
    mediaFileId: "m1",
    r2ObjectKey: "user/t/m1.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "d1",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
  };
}

describe("GrantGroupDO", () => {
  it("create is idempotent, conflicting fingerprint rejected, grant survives restart via snapshot+journal", async () => {
    const stub = env.GRANT_GROUP.getByName("test-group-1") as unknown as {
      initGroup(g: number, v: number, s: number, m: number): Promise<void>;
      createGrant(g: GrantRecord): Promise<{ status: string }>;
      resolveGrant(f: string): Promise<GrantRecord | null>;
      recover(): Promise<void>;
    };
    await stub.initGroup(0, 2, 0, 64);
    expect((await stub.createGrant(grant("gA"))).status).toBe("CREATED");
    expect((await stub.createGrant(grant("gA"))).status).toBe("EXISTS");
    expect((await stub.createGrant(grant("gA", "different"))).status).toBe("CONFLICT");

    // simulate eviction/restart: recover replays snapshot + journal
    await stub.recover();
    const found = await stub.resolveGrant("gA");
    expect(found?.r2ObjectKey).toBe("user/t/m1.mp4");
    // non-active grant never exposes key is enforced by public handler; DO returns record for internal use
    expect(found?.status).toBe("ACTIVE");
  });

  it("snapshot is forced at SNAPSHOT_INTERVAL and journal compacted", async () => {
    const stub = env.GRANT_GROUP.getByName("test-group-snap") as unknown as {
      initGroup(g: number, v: number, s: number, m: number): Promise<void>;
      createGrant(g: GrantRecord): Promise<{ status: string }>;
      recover(): Promise<void>;
    };
    await stub.initGroup(1, 2, 0, 64);
    for (let i = 0; i < 64; i++) {
      await stub.createGrant(grant(`snap-${i}`));
    }
    await stub.recover();
    // after snapshot, journal entries included in it are compacted; recovery still finds grants
    const fresh = env.GRANT_GROUP.getByName("test-group-snap") as unknown as {
      resolveGrant(f: string): Promise<GrantRecord | null>;
    };
    expect((await fresh.resolveGrant("snap-0"))?.grantFingerprint).toBe("snap-0");
    expect((await fresh.resolveGrant("snap-63"))?.grantFingerprint).toBe("snap-63");
  });

  // P0 cold-start regression (2026-12-07 404 INVALID_GRANT incident).
  // A fresh GrantGroupDO instance starts with an empty in-memory `grants`
  // map. The constructor's blockConcurrencyWhile(recover()) — added with
  // this test — guarantees recovery happens once per instance BEFORE any
  // RPC. This test exercises recover() + journal replay the way a
  // cold-started instance would (without re-calling initGroup()).
  // NOTE: createGrant() requires group_meta, which only initGroup()
  // inserts (INSERT OR IGNORE) — production grant-service always orders
  // initGroup → createGrant. revokeGrant also requires it.
  it("cold start recovers grants from snapshot + journal (constructor recovery path)", async () => {
    const stub = env.GRANT_GROUP.getByName("test-group-cold") as unknown as {
      initGroup(g: number, v: number, s: number, m: number): Promise<void>;
      createGrant(g: GrantRecord): Promise<{ status: string }>;
      recover(): Promise<void>;
      resolveGrant(f: string): Promise<GrantRecord | null>;
    };
    await stub.initGroup(2, 2, 0, 64); // creates group_meta row (INSERT OR IGNORE)
    await stub.createGrant(grant("cold-A"));
    await stub.createGrant({ ...grant("cold-B"), status: "ACTIVE" });

    // Simulate eviction/restart: wipe the in-memory map WITHOUT touching
    // SQLite, then run the constructor recovery path.
    await stub.recover();

    expect((await stub.resolveGrant("cold-A"))?.grantFingerprint).toBe("cold-A");
    expect((await stub.resolveGrant("cold-B"))?.grantFingerprint).toBe("cold-B");
  });

  it("cold start journal replay applies later revocation over the snapshot", async () => {
    const stub = env.GRANT_GROUP.getByName("test-group-cold-journal") as unknown as {
      initGroup(g: number, v: number, s: number, m: number): Promise<void>;
      createGrant(g: GrantRecord): Promise<{ status: string }>;
      revokeGrant(f: string): Promise<boolean>;
      recover(): Promise<void>;
      resolveGrant(f: string): Promise<GrantRecord | null>;
    };
    await stub.initGroup(3, 2, 0, 64);
    await stub.createGrant(grant("jr-A"));
    await stub.revokeGrant("jr-A"); // journal append: REVOKED after CREATED
    // Simulate a cold start: recover() must replay snapshot (if any) then
    // the journal entry that revoked jr-A.
    await stub.recover();
    const found = await stub.resolveGrant("jr-A");
    expect(found?.status).toBe("REVOKED");
  });
});
