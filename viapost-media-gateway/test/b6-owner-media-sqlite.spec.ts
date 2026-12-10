// B6 — OwnerMediaDO SQLite persistence: admit/settle state lives in
// SQLite tables (not JS heap mirrors) and survives DO eviction;
// forceRollback leaves the tables unchanged.
import { describe, it, expect } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { OwnerMediaDO } from "../src/durable-objects/owner-media";

const DATE = "2026-12-08";

type DOStub = {
  admit(args: Record<string, unknown>): Promise<{ status: string; reason?: string; usageRevision?: number }>;
  settle(streamId: string, enqueuedBytes: number): Promise<{ status: string; deliveredBytes?: number }>;
  snapshot(): Promise<{
    activeRows: number;
    settledMarkers: number;
    usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
  }>;
  streamDeadline(streamId: string): Promise<{ leaseDeadlineMs: number | null; maxDeadlineMs: number | null } | null>;
};

function rawOwner(name: string): unknown {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name);
}
function owner(name: string): DOStub {
  return rawOwner(name) as DOStub;
}

function admitArgs(streamId: string, bytes: number, forceRollback = false) {
  return {
    grantId: "grant-b6", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DATE,
    forceRollback, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-b6",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
    nowMs: 1_000_000,
  };
}

async function sqlRows(name: string, sql: string): Promise<Record<string, unknown>[]> {
  return runInDurableObject(rawOwner(name) as never, (instance) => {
    const state = (instance as OwnerMediaDO & { ctx: DurableObjectState<never> }).ctx;
    return state.storage.sql.exec(sql).toArray() as Record<string, unknown>[];
  });
}

describe("B6 OwnerMediaDO SQLite persistence", () => {
  it("admit + settle state is in SQLite tables and survives eviction (fresh instance read-through)", async () => {
    const name = "user:b6-persist:owner";
    const o = owner(name);
    const admitted = await o.admit(admitArgs("b6-s1", 100));
    expect(admitted.status).toBe("ADMITTED");
    expect(admitted.usageRevision).toBe(1);

    // Direct SQLite readback: the reservation row + usage day row exist.
    const active = await sqlRows(name, "SELECT stream_id, media_id, expected_bytes, lease_deadline_ms, max_deadline_ms FROM owner_media_active");
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ stream_id: "b6-s1", media_id: "media-b6", expected_bytes: 100 });
    expect(typeof active[0].lease_deadline_ms).toBe("number");
    const day = await sqlRows(name, "SELECT date, revision, reserved_bytes, delivered_bytes, uncertain_bytes FROM owner_media_usage_day WHERE id = 1");
    expect(day).toEqual([{ date: DATE, revision: 1, reserved_bytes: 100, delivered_bytes: 0, uncertain_bytes: 0 }]);

    // Evict: a NEW instance must reconstruct active/deadline/day from SQL only.
    await evictDurableObject(rawOwner(name) as never);
    const o2 = owner(name);
    const snapAfterEvict = await o2.snapshot();
    expect(snapAfterEvict.activeRows).toBe(1);
    expect(snapAfterEvict.usageRow).toEqual({ date: DATE, revision: 1, reservedBytes: 100, deliveredBytes: 0, uncertainBytes: 0 });
    const dl = await o2.streamDeadline("b6-s1");
    expect(dl?.leaseDeadlineMs).toBeGreaterThan(1_000_000);
    expect(dl?.maxDeadlineMs).toBeGreaterThan(1_000_000);

    // Settle on the fresh instance, evict again, state still read-through.
    expect((await o2.settle("b6-s1", 30)).status).toBe("SETTLED");
    await evictDurableObject(rawOwner(name) as never);
    const o3 = owner(name);
    const snapSettled = await o3.snapshot();
    expect(snapSettled.activeRows).toBe(0);
    expect(snapSettled.settledMarkers).toBe(1);
    expect(snapSettled.usageRow).toEqual({ date: DATE, revision: 2, reservedBytes: 0, deliveredBytes: 30, uncertainBytes: 0 });

    const settled = await sqlRows(name, "SELECT stream_id FROM owner_media_settled");
    expect(settled).toEqual([{ stream_id: "b6-s1" }]);
    const activeAfter = await sqlRows(name, "SELECT stream_id FROM owner_media_active");
    expect(activeAfter).toEqual([]);
  });

  it("forceRollback: true genuinely rolls back the SQLite transaction (0 active rows, 0 reserved bytes)", async () => {
    const name = "user:b6-rollback:owner";
    const o = owner(name);
    const failing = o.admit(admitArgs("b6-fail", 100, true));
    const failure = await failing.then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("STORE_FAILURE");

    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.settledMarkers).toBe(0);
    expect(snap.usageRow).toBeNull();

    // Tables exist (snapshot ensured schema) and are genuinely empty/unadvanced.
    expect(await sqlRows(name, "SELECT stream_id FROM owner_media_active")).toEqual([]);
    expect(await sqlRows(name, "SELECT stream_id FROM owner_media_settled")).toEqual([]);
    const day = await sqlRows(name, "SELECT reserved_bytes FROM owner_media_usage_day WHERE id = 1");
    expect(day).toEqual([]);
  });

  it("forceRollback after prior committed state leaves the committed SQLite rows unchanged", async () => {
    const name = "user:b6-rollback-prior:owner";
    const o = owner(name);
    expect((await o.admit(admitArgs("b6-ok", 40))).status).toBe("ADMITTED");
    const failing = o.admit({ ...admitArgs("b6-fail2", 60, true), utcDate: "2026-12-09" });
    const failure = await failing.then(
      () => null,
      (err: unknown) => err,
    );
    expect((failure as Error).message).toContain("STORE_FAILURE");

    // Day switch attempted inside the rolled-back tx must not leak.
    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(1);
    expect(snap.usageRow).toEqual({ date: DATE, revision: 1, reservedBytes: 40, deliveredBytes: 0, uncertainBytes: 0 });
    expect(await sqlRows(name, "SELECT stream_id FROM owner_media_active")).toEqual([{ stream_id: "b6-ok" }]);
  });
});
