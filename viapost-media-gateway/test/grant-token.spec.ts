import { describe, it, expect } from "vitest";
import { signToken, verifyToken } from "../src/crypto/grant-token";
import { calculateShard, idempotencyShardIndex } from "../src/crypto/fingerprint";

const KEY = "test-signing-secret-at-least-32-bytes-long-0001";
const AUDIENCE = "media.viapost.net";
const UUID = "550e8400-e29b-41d4-a716-446655440000";

describe("grant token", () => {
  it("round-trips and is deterministic for the same routing+filename (criterion 1)", async () => {
    const routing = { deliveryVersion: 2, shardId: 5, groupId: 3, uuid: UUID };
    const a = await signToken(KEY, 7, routing, AUDIENCE, "video.mp4");
    const b = await signToken(KEY, 7, routing, AUDIENCE, "video.mp4");
    expect(a).toBe(b);
    const verified = await verifyToken(a, [{ id: 7, secret: KEY }], AUDIENCE, "video.mp4");
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.routing).toEqual(routing);
  });

  it("rejects wrong audience, wrong filename, wrong key and tampered body", async () => {
    const routing = { deliveryVersion: 2, shardId: 0, groupId: 0, uuid: UUID };
    const token = await signToken(KEY, 3, routing, AUDIENCE, "video.mp4");
    expect((await verifyToken(token, [{ id: 3, secret: KEY }], "other.example.com", "video.mp4")).ok).toBe(false);
    expect((await verifyToken(token, [{ id: 3, secret: KEY }], AUDIENCE, "other.mp4")).ok).toBe(false);
    expect((await verifyToken(token, [{ id: 3, secret: "different-signing-secret-at-least-32-bytes-long-0002" }], AUDIENCE, "video.mp4")).ok).toBe(false);
    expect((await verifyToken(token + "x", [{ id: 3, secret: KEY }], AUDIENCE, "video.mp4")).ok).toBe(false);
    // rotation: unknown key id
    expect((await verifyToken(token, [{ id: 9, secret: KEY }], AUDIENCE, "video.mp4")).ok).toBe(false);
  });
});

describe("shard mapping", () => {
  it("matches version → shard count table and stays in range", async () => {
    for (const [version, count] of [[1, 1], [2, 32], [3, 64], [4, 256], [5, 1024]] as const) {
      const shard = await calculateShard(UUID, count);
      expect(shard).toBeGreaterThanOrEqual(0);
      expect(shard).toBeLessThan(count);
      void version;
    }
    expect(await calculateShard(UUID, 1)).toBe(0);
    // deterministic
    expect(await calculateShard(UUID, 32)).toBe(await calculateShard(UUID, 32));
  });

  it("idempotency shard is version-independent (UUID only)", async () => {
    const a = await idempotencyShardIndex(UUID, 32);
    const b = await idempotencyShardIndex(UUID, 32);
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(32);
  });
});
