// B18 — OwnerMediaDO usage-sync flight crash recovery (F-01) and
// pending-revision clobber (F-03).
//
// F-01: the in-flight guard must be isolate-scoped, not a persistent
// SQLite row. A crash/eviction while a sync fetch is suspended must not
// wedge every later sync in `already-in-flight` forever — the next sync
// (on the fresh isolate) recovers immediately. Simulated faithfully by
// persisting a legacy `owner_media_flight` row (the exact state a crash
// mid-flight would leave behind), evicting the DO, then syncing: the
// stale row must be ignored and the watermark must advance.
//
// F-03: while a sync for revision N is suspended mid-fetch and revision
// N+1 lands, alarm()->syncPendingUsageOnce() must not re-capture
// (clobbering pending_revision to N+1); the in-flight ACK for N must
// succeed, then a subsequent sync advances to N+1.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { OwnerMediaDO } from "../src/durable-objects/owner-media";
import type { UsageSnapshotBatchDeps } from "../src/services/usage-batch-service";

const DATE = "2026-12-10";
const USER_ID = "b18-user";
const SECRET = "b18-synthetic-secret-at-least-32-bytes!!";

type DOStub = {
  admit(args: Record<string, unknown>): Promise<{ status: string; usageRevision?: number }>;
  syncWatermark(): Promise<number>;
};

function rawOwner(name: string): unknown {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name);
}
function owner(name: string): DOStub {
  return rawOwner(name) as DOStub;
}

function admitArgs(streamId: string, bytes: number, extra: Record<string, unknown> = {}) {
  return {
    grantId: "grant-b18", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DATE,
    forceRollback: false, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-b18",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
    ...extra,
  };
}

interface CapturedRequest {
  body: { userId: string; items: { usageDate: string; deliveredBytes: string; reservedBytes: string; uncertainBytes: string; revision: string }[] };
}

function makeDeps(plan: { type: "applied" | "throw" }, opts?: { gate?: Promise<void>; onEntered?: () => void }) {
  const captured: CapturedRequest[] = [];
  const fetchFn = async (req: Request): Promise<Response> => {
    const text = await req.clone().text();
    const body = JSON.parse(text) as CapturedRequest["body"];
    captured.push({ body });
    opts?.onEntered?.();
    if (opts?.gate) await opts.gate;
    if (plan.type === "throw") throw new TypeError("stub transport failure");
    return new Response(
      JSON.stringify({
        status: 200,
        results: body.items.map((i) => ({ usageDate: i.usageDate, submittedRevision: i.revision, outcome: "APPLIED" })),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const deps: UsageSnapshotBatchDeps = {
    fetchFn,
    baseUrl: "https://backend.internal",
    keyId: "b18-test-key",
    secret: SECRET,
    environment: "local",
    timestampSeconds: "1700000000",
  };
  return { captured, deps };
}

function syncOnce(name: string, deps: UsageSnapshotBatchDeps) {
  return runInDurableObject(rawOwner(name) as never, (instance) =>
    (instance as OwnerMediaDO).syncUsageBatchOnce({ userId: USER_ID, deps }),
  );
}

/** Inject usage-sync env onto the live DO instance (test-only seam, cf. b10). */
async function configureSyncEnv(name: string): Promise<void> {
  await runInDurableObject(rawOwner(name) as never, async (instance) => {
    const value = {
      BACKEND_USAGE_BATCH_URL: "https://backend.internal",
      MEDIA_USAGE_BATCH_HMAC_KEYRING: SECRET,
      MEDIA_USAGE_BATCH_KEY_ID: "b18-key",
      VIAPOST_MEDIA_ENVIRONMENT: "local",
    };
    const inst = instance as unknown as { env: unknown };
    try {
      Object.defineProperty(instance, "env", { value, configurable: true, writable: true });
    } catch {
      inst.env = value;
    }
    expect((instance as unknown as { env: typeof value }).env).toEqual(value);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("B18 F-01 flight crash recovery", () => {
  it("stale persisted flight row + eviction: next sync recovers immediately and advances watermark (never already-in-flight)", async () => {
    const name = "user:b18-crash-recovery:owner";
    const o = owner(name);
    await o.admit(admitArgs("b18-s1", 100)); // revision 1

    // Simulate a crash mid-flight under the old persistent-lock scheme:
    // the flight row was committed, then the isolate died before the
    // completion transaction could clear it.
    await runInDurableObject(rawOwner(name) as never, async (instance, state) => {
      // Task 2: ensureSchema no longer creates owner_media_flight; create it
      // here to simulate a pre-existing (legacy) database row.
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS owner_media_flight (id INTEGER PRIMARY KEY CHECK (id = 1), date TEXT NOT NULL, revision INTEGER NOT NULL)",
      );
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO owner_media_flight (id, date, revision) VALUES (1, ?, 1)",
        DATE,
      );
      void instance;
    });
    await evictDurableObject(rawOwner(name) as never);

    const happy = makeDeps({ type: "applied" });
    const result = await syncOnce(name, happy.deps);
    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.acked).toBe(1);
    expect(result.watermark).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
    expect(happy.captured).toHaveLength(1);
  });

  it("transport throw mid-flight releases the guard: the next sync completes and advances watermark", async () => {
    const name = "user:b18-throw-recovery:owner";
    const o = owner(name);
    await o.admit(admitArgs("b18-s1", 100)); // revision 1

    const failing = makeDeps({ type: "throw" });
    const r1 = await syncOnce(name, failing.deps);
    expect(r1.kind).toBe("completed");
    if (r1.kind !== "completed") return;
    expect(r1.outcome.kind).toBe("failed");
    expect(await o.syncWatermark()).toBe(0);

    const happy = makeDeps({ type: "applied" });
    const r2 = await syncOnce(name, happy.deps);
    expect(r2.kind).toBe("completed");
    if (r2.kind !== "completed") return;
    expect(r2.acked).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
  });

  it("concurrency: second sync while first fetch is pending returns already-in-flight; first completes normally", async () => {
    const name = "user:b18-concurrency:owner";
    const o = owner(name);
    await o.admit(admitArgs("b18-s1", 100)); // revision 1

    const seen = await runInDurableObject(rawOwner(name) as never, async (instance) => {
      const inst = instance as OwnerMediaDO;
      let release!: () => void;
      let enteredResolve!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const first = makeDeps({ type: "applied" }, { gate, onEntered: enteredResolve });
      const second = makeDeps({ type: "applied" });

      const p1 = inst.syncUsageBatchOnce({ userId: USER_ID, deps: first.deps });
      await entered; // first attempt is inside its transport call
      const secondResult = await inst.syncUsageBatchOnce({ userId: USER_ID, deps: second.deps });
      release();
      const firstResult = await p1;
      return { firstResult, secondResult, firstCount: first.captured.length, secondCount: second.captured.length };
    });

    expect(seen.secondResult.kind).toBe("already-in-flight");
    expect(seen.secondCount).toBe(0);
    expect(seen.firstCount).toBe(1);
    expect(seen.firstResult.kind).toBe("completed");
    if (seen.firstResult.kind !== "completed") return;
    expect(seen.firstResult.acked).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
  });
});

describe("B18 F-03 alarm does not clobber pending_revision mid-flight", () => {
  it("alarm() during in-flight rev N sync keeps rev N ACK valid; subsequent sync advances to N+1", async () => {
    const name = "user:b18-f03-alarm:owner";
    await configureSyncEnv(name);
    const o = owner(name);
    await o.admit(admitArgs("b18-s1", 100)); // revision 1

    const seen = await runInDurableObject(rawOwner(name) as never, async (instance) => {
      const inst = instance as OwnerMediaDO;
      let release!: () => void;
      let enteredResolve!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const first = makeDeps({ type: "applied" }, { gate, onEntered: enteredResolve });

      const p1 = inst.syncUsageBatchOnce({ userId: USER_ID, deps: first.deps });
      await entered; // captured revision 1, transport suspended mid-fetch
      await inst.admit(admitArgs("b18-s2", 100)); // revision 2 while rev-1 sync in flight
      await inst.alarm(); // must NOT re-capture pending_revision to 2
      release();
      const firstResult = await p1;
      return { firstResult, firstCaptured: first.captured };
    });

    // The rev-1 ACK must succeed (not discarded as stale).
    expect(seen.firstResult.kind).toBe("completed");
    if (seen.firstResult.kind !== "completed") return;
    expect(seen.firstResult.acked).toBe(1);
    expect(seen.firstResult.watermark).toBe(1);
    expect(seen.firstCaptured[0].body.items[0].revision).toBe("1");
    expect(await o.syncWatermark()).toBe(1);

    // A subsequent sync captures revision 2 and advances the watermark.
    const happy = makeDeps({ type: "applied" });
    const next = await syncOnce(name, happy.deps);
    expect(next.kind).toBe("completed");
    if (next.kind !== "completed") return;
    expect(next.acked).toBe(1);
    expect(next.watermark).toBe(2);
    expect(happy.captured[0].body.items).toEqual([
      { usageDate: DATE, deliveredBytes: "0", reservedBytes: "200", uncertainBytes: "0", revision: "2" },
    ]);
    expect(await o.syncWatermark()).toBe(2);
  });
});
