// T10/T11 Task 4 — DO-level usage-batch hookup (local, synthetic only).
//
// One capture -> decimal-string DTO -> real `sendUsageSnapshotBatch`
// sender with an injected stubbed transport -> selective ack through the
// DO seam `syncUsageBatchOnce`. No public route, scheduler, production
// config, or real traffic: the fetch is a stub, invoked via
// runInDurableObject (a function-valued transport cannot cross RPC).
//
// Overlap invariant: at most one sync attempt is in flight per DO. A
// second attempt while one is in flight is refused without capturing or
// fetching. An attempt whose captured (date, revision) boundary was
// superseded by a different capture while its transport was in flight is
// "stale": its outcome advances no watermark and deletes no pending
// boundary belonging to the newer capture.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { OwnerMediaDO } from "../src/durable-objects/owner-media";
import type { UsageSnapshotBatchDeps } from "../src/services/usage-batch-service";

const USER_ID = "task4-task4-0000-4000-8000-000000000004";
const DATE = "2026-12-08";

type DOStub = {
  admit(args: Record<string, unknown>): Promise<{ status: string; usageRevision?: number }>;
  capturePendingSubmissions(): Promise<{ date: string; revision: number }[]>;
  syncWatermark(): Promise<number>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    `user:${name}:owner`,
  ) as unknown as DOStub;
}

function rawOwner(name: string): unknown {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
    `user:${name}:owner`,
  );
}

function admitArgs(streamId: string, bytes: number) {
  return {
    grantId: "grant-task4", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DATE,
    forceRollback: false, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-task4",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
  };
}

interface CapturedRequest {
  method: string;
  pathname: string;
  body: { userId: string; items: { usageDate: string; deliveredBytes: string; reservedBytes: string; uncertainBytes: string; revision: string }[] };
}

type Plan =
  | { type: "applied" }
  | { type: "omitted" }
  | { type: "malformed" }
  | { type: "failed503" }
  | { type: "throw" };

// Builds deps whose fetchFn records the request, optionally waits on a
// gate (signalling `entered`), then answers per plan. "applied" echoes
// the captured items back as APPLIED results for their exact pairs.
function makeDeps(plan: Plan, opts?: { gate?: Promise<void>; onEntered?: () => void }) {
  const captured: CapturedRequest[] = [];
  const fetchFn = async (req: Request): Promise<Response> => {
    const text = await req.clone().text();
    const body = JSON.parse(text) as CapturedRequest["body"];
    captured.push({ method: req.method, pathname: new URL(req.url).pathname, body });
    opts?.onEntered?.();
    if (opts?.gate) await opts.gate;
    if (plan.type === "throw") throw new TypeError("stub transport failure");
    if (plan.type === "omitted") {
      return new Response(JSON.stringify({ status: 200, results: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (plan.type === "malformed") {
      return new Response(JSON.stringify({ status: 200, results: "nope" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (plan.type === "failed503") {
      return new Response(
        JSON.stringify({ error: { code: "BATCH_APPLY_FAILED", message: "CANARY-T4-DO-NOT-SURFACE", requestId: USER_ID, retryable: true } }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }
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
    keyId: "task4-test-key",
    secret: "task4-synthetic-secret-at-least-32-bytes!",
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

describe("Task 4 DO-level usage batch hookup (synthetic transport)", () => {
  it("happy: one capture -> decimal-string DTO -> stubbed sender -> selective ack advances watermark exactly to captured revision", async () => {
    const o = owner("task4-happy");
    await o.admit(admitArgs("t4-s1", 100));
    const { captured, deps } = makeDeps({ type: "applied" });

    const result = await syncOnce("task4-happy", deps);

    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.outcome.kind).toBe("results");
    expect(result.acked).toBe(1);
    expect(result.watermark).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("PUT");
    expect(captured[0].pathname).toBe("/_internal/v1/usage/snapshots:batch");
    expect(captured[0].body).toEqual({
      userId: USER_ID,
      items: [{ usageDate: DATE, deliveredBytes: "0", reservedBytes: "100", uncertainBytes: "0", revision: "1" }],
    });

    // Nothing pending now: a second sync captures nothing and sends nothing.
    const again = await syncOnce("task4-happy", deps);
    expect(again.kind).toBe("no-pending");
    expect(captured).toHaveLength(1);
  });

  it("omitted/fenced result: watermark unchanged, exactly one attempt, next sync can still ack the same revision", async () => {
    const o = owner("task4-omitted");
    await o.admit(admitArgs("t4-s1", 10));
    const omitted = makeDeps({ type: "omitted" });

    const result = await syncOnce("task4-omitted", omitted.deps);

    expect(result.kind).toBe("completed");
    if (result.kind !== "completed") return;
    expect(result.outcome.kind).toBe("results");
    expect(result.acked).toBe(0);
    expect(result.watermark).toBe(0);
    expect(await o.syncWatermark()).toBe(0);
    expect(omitted.captured).toHaveLength(1);

    const happy = makeDeps({ type: "applied" });
    const retry = await syncOnce("task4-omitted", happy.deps);
    expect(retry.kind).toBe("completed");
    if (retry.kind !== "completed") return;
    expect(retry.acked).toBe(1);
    expect(await o.syncWatermark()).toBe(1);
  });

  it("malformed 200 and transport failure: watermark unchanged, one attempt each, no raw text surfaced", async () => {
    const o = owner("task4-malformed");
    await o.admit(admitArgs("t4-s1", 10));

    const malformed = makeDeps({ type: "malformed" });
    const r1 = await syncOnce("task4-malformed", malformed.deps);
    expect(r1.kind).toBe("completed");
    if (r1.kind !== "completed") return;
    expect(r1.outcome.kind).toBe("protocol-error");
    expect(r1.acked).toBe(0);
    expect(await o.syncWatermark()).toBe(0);
    expect(malformed.captured).toHaveLength(1);

    const failing = makeDeps({ type: "throw" });
    const r2 = await syncOnce("task4-malformed", failing.deps);
    expect(r2.kind).toBe("completed");
    if (r2.kind !== "completed") return;
    expect(r2.outcome.kind).toBe("failed");
    expect(JSON.stringify(r2)).not.toContain("stub transport failure");
    expect(r2.acked).toBe(0);
    expect(await o.syncWatermark()).toBe(0);
    expect(failing.captured).toHaveLength(1);

    const unavailable = makeDeps({ type: "failed503" });
    const r3 = await syncOnce("task4-malformed", unavailable.deps);
    expect(r3.kind).toBe("completed");
    if (r3.kind !== "completed") return;
    expect(r3.outcome.kind).toBe("failed");
    expect(JSON.stringify(r3)).not.toContain("CANARY-T4");
    expect(await o.syncWatermark()).toBe(0);
  });

  it("overlap is prevented: a second sync while one is in flight captures nothing, fetches nothing, and the first still acks its own capture", async () => {
    const o = owner("task4-overlap");
    await o.admit(admitArgs("t4-s1", 10)); // revision 1

    const seen = await runInDurableObject(rawOwner("task4-overlap") as never, async (instance) => {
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

  it("stale outcome cannot advance a different capture: boundary superseded mid-flight -> stale, watermark unchanged, newer capture preserved", async () => {
    const o = owner("task4-stale");
    await o.admit(admitArgs("t4-s1", 10)); // revision 1

    const seen = await runInDurableObject(rawOwner("task4-stale") as never, async (instance) => {
      const inst = instance as OwnerMediaDO;
      let release!: () => void;
      let enteredResolve!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const first = makeDeps({ type: "applied" }, { gate, onEntered: enteredResolve });

      const p1 = inst.syncUsageBatchOnce({ userId: USER_ID, deps: first.deps });
      await entered; // captured revision 1, transport in flight
      await inst.admit(admitArgs("t4-s2", 10)); // revision 2 (never sent by p1)
      const recaptured = await inst.capturePendingSubmissions(); // pending boundary now revision 2
      release();
      const firstResult = await p1;
      return { firstResult, recaptured, fetchCount: first.captured.length };
    });

    expect(seen.recaptured).toEqual([{ date: DATE, revision: 2, deliveredBytes: 0, reservedBytes: 20, uncertainBytes: 0 }]);
    expect(seen.fetchCount).toBe(1);
    expect(seen.firstResult.kind).toBe("stale");
    if (seen.firstResult.kind !== "stale") return;
    expect(seen.firstResult.acked).toBe(0);
    expect(await o.syncWatermark()).toBe(0);

    // The newer capture is intact: the next sync sends revision 2 and acks it.
    const happy = makeDeps({ type: "applied" });
    const next = await syncOnce("task4-stale", happy.deps);
    expect(next.kind).toBe("completed");
    if (next.kind !== "completed") return;
    expect(next.acked).toBe(1);
    expect(happy.captured[0].body.items).toEqual([
      { usageDate: DATE, deliveredBytes: "0", reservedBytes: "20", uncertainBytes: "0", revision: "2" },
    ]);
    expect(await o.syncWatermark()).toBe(2);
  });
});
