// GrantGroupDO byte accounting (infra prompt §13/§14):
// reserve → settle/release → idempotency → BLOCKED gating (BEARER_DIRECT).
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

function grantFP(fingerprint: string): GrantRecord {
  return {
    requestFingerprint: fingerprint,
    grantFingerprint: fingerprint,
    uuid: fingerprint,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: "tenant-byte",
    mediaFileId: "media-byte",
    r2ObjectKey: "user/t/m1.mp4",
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "BEARER_DIRECT",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-byte",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
  };
}

describe("GrantGroupDO byte accounting", () => {
  let stub: DurableObjectStub<GrantGroupDO>;
  const FP = "fp-byte-1";
  const FP2 = "fp-byte-2";
  let seat = 1000;

  beforeEach(async () => {
    // Fresh DO per test: miniflare DO state persists by name across tests.
    seat++;
    stub = env.GRANT_GROUP.getByName(`v1:s0:g${seat}`) as unknown as DurableObjectStub<GrantGroupDO>;
    await (stub as unknown as { initGroup(g: number, v: number, s: number, m: number): Promise<void> }).initGroup(seat, 1, 0, 64);
    const created = await (stub as unknown as { createGrant(g: GrantRecord): Promise<{ status: string }> }).createGrant(grantFP(FP));
    expect(created.status).toBe("CREATED");
    const created2 = await (stub as unknown as { createGrant(g: GrantRecord): Promise<{ status: string }> }).createGrant(grantFP(FP2));
    expect(created2.status).toBe("CREATED");
  });

  it("BEARER_DIRECT: reserve within limit → ALLOW, then used increments after settle", async () => {
    const r1 = await (stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
    }).reserveGrantBytes({ reservationId: "res-1", grantFingerprint: FP, expectedBytes: "1000", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(r1.decision).toBe("ALLOW");
    const s1 = await (stub as unknown as { settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }> }).settleGrantBytes({ reservationId: "res-1", bytesForwarded: "900", completion: "COMPLETED" });
    expect(s1.decision).toBe("SETTLED");
    const totals = await (stub as unknown as { grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }> }).grantByteTotals(FP);
    expect(totals.usedBytes).toBe("900");
    expect(totals.reservedBytes).toBe("0");
  });

  it("same reservationId + same payload → EXISTS (idempotent resume)", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-dup", grantFingerprint: FP, expectedBytes: "500", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    const again = await api.reserveGrantBytes({ reservationId: "res-dup", grantFingerprint: FP, expectedBytes: "500", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(again.decision).toBe("EXISTS");
  });

  it("same reservationId + different expectedBytes → CONFLICT", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-conf", grantFingerprint: FP, expectedBytes: "500", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    const conflict = await api.reserveGrantBytes({ reservationId: "res-conf", grantFingerprint: FP, expectedBytes: "999", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(conflict.decision).toBe("CONFLICT");
  });

  it("already-settled reservationId → SETTLED (no double bill)", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
      settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-set", grantFingerprint: FP, expectedBytes: "700", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    await api.settleGrantBytes({ reservationId: "res-set", bytesForwarded: "700", completion: "COMPLETED" });
    const repeat = await api.reserveGrantBytes({ reservationId: "res-set", grantFingerprint: FP, expectedBytes: "700", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(repeat.decision).toBe("SETTLED");
    const settleAgain = await api.settleGrantBytes({ reservationId: "res-set", bytesForwarded: "700", completion: "COMPLETED" });
    expect(settleAgain.decision).toBe("SETTLED");
  });

  it("released reservation → settle returns RELEASED, reserved refunded", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
      settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
      releaseGrantReservation(id: string): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-rel", grantFingerprint: FP, expectedBytes: "800", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    const rel = await api.releaseGrantReservation("res-rel");
    expect(rel.decision).toBe("RELEASED");
    const settle = await api.settleGrantBytes({ reservationId: "res-rel", bytesForwarded: "800", completion: "COMPLETED" });
    expect(settle.decision).toBe("RELEASED");
    const totals = await (stub as unknown as { grantByteTotals(f: string): Promise<{ usedBytes: string; reservedBytes: string }> }).grantByteTotals(FP);
    expect(totals.usedBytes).toBe("0");
    expect(totals.reservedBytes).toBe("0");
  });

  it("over limit → DENY_LIMIT and grant BLOCKED (BEARER_DIRECT)", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
      settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-a", grantFingerprint: FP, expectedBytes: "6000", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    await api.settleGrantBytes({ reservationId: "res-a", bytesForwarded: "6000", completion: "COMPLETED" });
    const denied = await api.reserveGrantBytes({ reservationId: "res-b", grantFingerprint: FP, expectedBytes: "5000", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(denied.decision).toBe("DENY_LIMIT");
    const next = await api.reserveGrantBytes({ reservationId: "res-c", grantFingerprint: FP, expectedBytes: "1", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    expect(next.decision).toBe("DENY_BLOCKED");
  });

  it("UNCERTAIN completion bills the full outstanding reservation", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
      settleGrantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
    };
    await api.reserveGrantBytes({ reservationId: "res-unc", grantFingerprint: FP, expectedBytes: "4000", byteLimit: "10000", accessMode: "BEARER_DIRECT" });
    const settle = await api.settleGrantBytes({ reservationId: "res-unc", bytesForwarded: "0", completion: "UNCERTAIN" });
    expect(settle.decision).toBe("SETTLED");
    const totals = await (stub as unknown as { grantByteTotals(f: string): Promise<{ usedBytes: string }> }).grantByteTotals(FP);
    expect(totals.usedBytes).toBe("4000");
  });

  it("DASHBOARD_PREVIEW with null byteLimit is unbounded here (tenant quota decides)", async () => {
    const api = stub as unknown as {
      reserveGrantBytes(i: { reservationId: string; grantFingerprint: string; expectedBytes: string; byteLimit: string | null; accessMode: string }): Promise<{ decision: string }>;
    };
    const r = await api.reserveGrantBytes({ reservationId: "res-dash", grantFingerprint: FP2, expectedBytes: "999999999999999", byteLimit: null, accessMode: "DASHBOARD_PREVIEW" });
    expect(r.decision).toBe("ALLOW");
  });
});
