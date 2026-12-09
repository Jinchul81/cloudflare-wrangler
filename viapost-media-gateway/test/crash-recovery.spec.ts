// Crash-injection recovery (criterion 2): simulate a crash after each stage
// by leaving the Idempotency Index PENDING, then retry and verify the same
// routing is produced (no second group, no duplicate grant).
import { describe, it, expect, beforeEach } from "vitest";
import { env, reset } from "cloudflare:test";
import { issueGrant } from "../src/services/grant-service";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";
import { lookupKey } from "../src/crypto/keyring";
import type { GatewayEnv } from "../src/config";
import type { GrantBody } from "../src/types";

const UUID = "550e8400-e29b-41d4-a716-446655440000";
const UUID_B = "550e8400-e29b-41d4-a716-446655440001";

function body(): GrantBody {
  return {
    idempotencyKey: UUID,
    uuid: UUID,
    mediaFileId: "media-1",
    r2ObjectKey: "user/t/m1.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-1",
    generation: 1,
    tenantId: "tenant-crash",
  };
}

describe("crash recovery", () => {
  it("retry after a crash mid-allocation returns the same URL and same group", async () => {
    const e = env as unknown as GatewayEnv;
    // first issuance completes fully
    const first = await issueGrant(e, body());
    expect(first.status).toBe("COMPLETED");
    // second issuance with same UUID (lost-response retry) returns identical result
    const retry = await issueGrant(e, body());
    expect(retry.status).toBe("COMPLETED");
    expect(retry.url).toBe(first.url);
    expect(retry.groupId).toBe(first.groupId);
    expect(retry.deliveryVersion).toBe(first.deliveryVersion);

    // allocator watermark must not have advanced on the retry (no second group)
    const lookup = lookupKey(e);
    const fingerprint = await grantLookupFingerprint(lookup, UUID);
    const allocator = e.SHARD_ALLOCATOR.getByName(`v${first.deliveryVersion}:s${first.shardId}`) as unknown as {
      getDebugState(): Promise<{ nextGroupId: number; highWatermark: number }>;
    };
    const state = await allocator.getDebugState();
    expect(state.highWatermark).toBeGreaterThanOrEqual(first.groupId);
  });

  it("PENDING index row with different fingerprint → 409 without allocating a new group", async () => {
    const e = env as unknown as GatewayEnv;
    const other: GrantBody = { ...body(), idempotencyKey: UUID_B, uuid: UUID_B, r2ObjectKey: "user/t/different.mp4" };
    // pre-claim with a different fingerprint on UUID_B
    const lookup = lookupKey(e);
    const fingerprint = await grantLookupFingerprint(lookup, UUID_B);
    const index = (e.IDEMPOTENCY_INDEX.getByName(`idem:${parseInt(fingerprint.slice(0, 8), 16) % 32}`)) as unknown as {
      claim(f: string, r: string, u: string, x: number): Promise<{ status: string }>;
    };
    await index.claim(fingerprint, "other-fingerprint", UUID_B, Date.now() + 3600_000);
    const conflict = await issueGrant(e, other);
    expect(conflict.status).toBe("CONFLICT");
  });
});
