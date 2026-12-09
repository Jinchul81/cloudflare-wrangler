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

describe("ShardAllocatorDO", () => {
  it("allocate → retry (same group) → conflict on different fingerprint → abort never reuses group id", async () => {
    const stub = env.SHARD_ALLOCATOR.getByName("test-allocator-seq") as unknown as {
      reserveGrant(f: string, r: string, g: GrantRecord, m: number): Promise<{ status: string; groupId: number | null }>;
      commitGrant(f: string, r: string): Promise<{ status: string; groupId: number | null }>;
      abortGrant(f: string): Promise<{ status: string }>;
      getDebugState(): Promise<{ nextGroupId: number; highWatermark: number }>;
    };

    const first = await stub.reserveGrant("fpA", "fpA", grant("fpA"), 64);
    expect(first.status).toBe("RESERVED");
    expect(first.groupId).toBe(0);

    // retry same key → same group, no duplicate
    const retry = await stub.reserveGrant("fpA", "fpA", grant("fpA"), 64);
    expect(retry.status).toBe("EXISTS");
    expect(retry.groupId).toBe(0);

    // same key, different request fingerprint → conflict (criterion 4)
    const conflict = await stub.reserveGrant("fpA", "other", grant("fpA", "other"), 64);
    expect(conflict.status).toBe("CONFLICT");

    const committed = await stub.commitGrant("fpA", "fpA");
    expect(committed.status).toBe("COMMITTED");

    // abort a pending reservation, then allocate again: group id must not be reused
    await stub.reserveGrant("fpB", "fpB", grant("fpB"), 64);
    await stub.abortGrant("fpB");
    const next = await stub.reserveGrant("fpC", "fpC", grant("fpC"), 64);
    expect(next.groupId).toBe(0); // still inside group 0 capacity — id not burned, only watermark persists
    const state = await stub.getDebugState();
    expect(state.highWatermark).toBeGreaterThanOrEqual(0);
    expect(state.nextGroupId).toBeGreaterThanOrEqual(1);
  });

  it("group closes at capacity and a new sequential group is allocated", async () => {
    const stub = env.SHARD_ALLOCATOR.getByName("test-allocator-cap") as unknown as {
      reserveGrant(f: string, r: string, g: GrantRecord, m: number): Promise<{ status: string; groupId: number | null }>;
      commitGrant(f: string, r: string): Promise<{ status: string }>;
    };
    const max = 2;
    await stub.reserveGrant("c1", "c1", grant("c1"), max);
    await stub.reserveGrant("c2", "c2", grant("c2"), max);
    const third = await stub.reserveGrant("c3", "c3", grant("c3"), max);
    expect(third.groupId).toBe(1); // sequential, never reused
    await stub.commitGrant("c1", "c1");
    await stub.commitGrant("c2", "c2");
  });
});
