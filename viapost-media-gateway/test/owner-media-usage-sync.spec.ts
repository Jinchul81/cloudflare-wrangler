// Slice 8a (OwnerMediaDO usage sync capture semantics, P0-18-R03).
// The Alarm-driven batch capture and scoped-acknowledgement logic is
// exercised here without network: capture exact (date, revision) pairs and
// the durable submission boundary, then advance the watermark only to
// captured accepted revisions — never to N+1, never backward.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type DOStub = {
  admit(args: {
    grantId: string; streamId: string; expectedBytes: number; fileSizeBytes: number;
    grantStatus: "ACTIVE"; includeQuotaInTx: boolean; utcDate: string;
    forceRollback: boolean; dailyLimitBytes: number | null;
    accessType: "PROVIDER_FETCH"; mediaId: string;
    maxDashboardStreamsPerUser: number; maxDashboardStreamsPerMedia: number;
  }): Promise<{ status: string; usageRevision?: number }>;
  settle(streamId: string, enqueuedBytes: number): Promise<{ status: string }>;
  capturePendingSubmissions(): Promise<{ date: string; revision: number; deliveredBytes: number; reservedBytes: number; uncertainBytes: number }[]>;
  ackSubmissions(acks: { date: string; revision: number }[]): Promise<{ acked: number; watermark: number }>;
  syncWatermark(): Promise<number>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    `user:${name}:owner`,
  ) as unknown as DOStub;
}

function admitArgs(streamId: string, bytes: number) {
  return {
    grantId: "grant-sync", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: "2026-12-08",
    forceRollback: false, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-sync",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
  };
}

describe("OwnerMediaDO usage sync capture (slice 8a, P0-18-R03)", () => {
  it("T03: ack for N does not advance N+1; watermark never lowers", async () => {
    const o = owner("sync-a");
    const first = await o.admit(admitArgs("sync-s1", 10));
    expect(first.usageRevision).toBe(1);
    const captured = await o.capturePendingSubmissions();
    expect(captured).toEqual([{ date: "2026-12-08", revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 }]);
    // A mutation commits after capture (N+1) before the ack lands.
    const second = await o.admit(admitArgs("sync-s2", 10));
    expect(second.usageRevision).toBe(2);
    // Ack only the captured revision N=1.
    const res = await o.ackSubmissions([{ date: "2026-12-08", revision: 1 }]);
    expect(res.acked).toBe(1);
    // Watermark is 1, not 2: the N+1 mutation is still pending.
    expect(await o.syncWatermark()).toBe(1);
    // N+1 remains pending for a later submission.
    expect(await o.capturePendingSubmissions()).toEqual([{ date: "2026-12-08", revision: 2, deliveredBytes: 0, reservedBytes: 20, uncertainBytes: 0 }]);
  });

  it("T03: unknown ack (nothing captured) advances nothing", async () => {
    const o = owner("sync-b");
    await o.admit(admitArgs("sync-s1", 10));
    const res = await o.ackSubmissions([{ date: "2026-12-08", revision: 99 }]);
    expect(res.acked).toBe(0);
    expect(await o.syncWatermark()).toBe(0);
    expect(await o.capturePendingSubmissions()).toEqual([{ date: "2026-12-08", revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 }]);
  });

  it("T10/T11 capture: counters are a same-revision snapshot that survives later row mutation", async () => {
    const o = owner("sync-capture-counters");
    await o.admit(admitArgs("cap-s1", 100));
    const captured = await o.capturePendingSubmissions();
    expect(captured).toEqual([
      { date: "2026-12-08", revision: 1, deliveredBytes: 0, reservedBytes: 100, uncertainBytes: 0 },
    ]);
    // Later mutations (new reservation + settlement moving reserved->delivered)
    // must not retroactively change the captured snapshot object.
    await o.admit(admitArgs("cap-s2", 10));
    await o.settle("cap-s1", 30);
    expect(captured).toEqual([
      { date: "2026-12-08", revision: 1, deliveredBytes: 0, reservedBytes: 100, uncertainBytes: 0 },
    ]);
    // Acking the captured revision still works; the unseen rev-3 is not acked.
    const res = await o.ackSubmissions([{ date: "2026-12-08", revision: 1 }]);
    expect(res.acked).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
    // Next capture reflects the current row at its own revision.
    expect(await o.capturePendingSubmissions()).toEqual([
      { date: "2026-12-08", revision: 3, deliveredBytes: 30, reservedBytes: 10, uncertainBytes: 0 },
    ]);
  });

  it("T10/T11 capture: ack for an unseen revision (after mutation) advances nothing", async () => {
    const o = owner("sync-unseen-ack");
    await o.admit(admitArgs("unseen-s1", 10));
    await o.capturePendingSubmissions(); // captures revision 1 only
    await o.admit(admitArgs("unseen-s2", 10)); // revision 2, never captured
    const res = await o.ackSubmissions([{ date: "2026-12-08", revision: 2 }]);
    expect(res.acked).toBe(0);
    expect(await o.syncWatermark()).toBe(0);
    // Revision 1 remains ackable.
    expect((await o.ackSubmissions([{ date: "2026-12-08", revision: 1 }])).acked).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
  });
});
