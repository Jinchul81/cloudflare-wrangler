// B10 — OwnerMediaDO.alarm() wiring for usage-batch sync.
//
// settle() (and recoverLease()) advance usage_revision and create pending
// submissions. When usage-sync env is configured
// (BACKEND_USAGE_BATCH_URL + MEDIA_USAGE_BATCH_HMAC_KEYRING [+ key id] +
// VIAPOST_MEDIA_ENVIRONMENT), settle() seeds a DO alarm; alarm() then runs
// syncUsageBatchOnce() over the global fetch, preserving lease-recovery
// work, never throwing, and rescheduling with a bounded delay while work
// remains. Without that env, alarm() is a safe no-op for sync.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { OwnerMediaDO } from "../src/durable-objects/owner-media";

const DATE = "2026-12-10";
const SECRET = "b10-synthetic-secret-at-least-32-bytes!!";

type DOStub = {
  admit(args: Record<string, unknown>): Promise<{ status: string; usageRevision?: number }>;
  settle(streamId: string, bytes: number): Promise<{ status: string }>;
  syncWatermark(): Promise<number>;
  snapshot(): Promise<{ activeRows: number; usageRow: { revision: number; uncertainBytes: number } | null }>;
};

function rawOwner(name: string): unknown {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name);
}
function owner(name: string): DOStub {
  return rawOwner(name) as DOStub;
}

function admitArgs(streamId: string, bytes: number, extra: Record<string, unknown> = {}) {
  return {
    grantId: "grant-b10", streamId, expectedBytes: bytes, fileSizeBytes: 10000,
    grantStatus: "ACTIVE" as const, includeQuotaInTx: true, utcDate: DATE,
    forceRollback: false, dailyLimitBytes: 100000,
    accessType: "PROVIDER_FETCH" as const, mediaId: "media-b10",
    maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
    ...extra,
  };
}

/** Inject usage-sync env onto the live DO instance (test-only seam). */
async function configureSyncEnv(name: string, configured: boolean): Promise<void> {
  await runInDurableObject(rawOwner(name) as never, async (instance) => {
    const value = configured
      ? {
          BACKEND_USAGE_BATCH_URL: "https://backend.internal",
          MEDIA_USAGE_BATCH_HMAC_KEYRING: SECRET,
          MEDIA_USAGE_BATCH_KEY_ID: "b10-key",
          VIAPOST_MEDIA_ENVIRONMENT: "local",
        }
      : {};
    const inst = instance as unknown as { env: unknown };
    try {
      Object.defineProperty(instance, "env", { value, configurable: true, writable: true });
    } catch {
      inst.env = value;
    }
    // Sanity: the seam must actually take effect, else these tests are void.
    expect((instance as unknown as { env: typeof value }).env).toEqual(value);
  });
}

async function getAlarm(name: string): Promise<number | null> {
  return runInDurableObject(rawOwner(name) as never, async (_instance, state) => await state.storage.getAlarm());
}

/** Stub the global fetch the alarm path must use; records requests. */
function stubFetch(plan: "applied" | "failed503") {
  const captured: { url: string; method: string; body: { userId: string; items: { usageDate: string; revision: string }[] } }[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, _init);
    const text = await req.clone().text();
    const body = JSON.parse(text) as { userId: string; items: { usageDate: string; revision: string }[] };
    captured.push({ url: req.url, method: req.method, body });
    if (plan === "failed503") {
      return new Response(
        JSON.stringify({ error: { code: "BATCH_APPLY_FAILED", message: "CANARY-B10", retryable: true } }),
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
  });
  vi.stubGlobal("fetch", fetchFn);
  return { captured, fetchFn };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("B10 OwnerMediaDO alarm usage sync", () => {
  it("settle() schedules alarm when sync env configured; alarm() syncs and advances synced_revision", async () => {
    const name = "user:b10-user-happy:owner";
    await configureSyncEnv(name, true);
    const o = owner(name);
    await o.admit(admitArgs("b10-s1", 100)); // revision 1
    const { captured } = stubFetch("applied");

    const settled = await o.settle("b10-s1", 40); // revision 2, pending
    expect(settled.status).toBe("SETTLED");

    const before = Date.now();
    const alarm = await getAlarm(name);
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeGreaterThan(before);

    expect(await runDurableObjectAlarm(rawOwner(name) as never)).toBe(true);

    expect(captured).toHaveLength(1);
    expect(captured[0].method).toBe("PUT");
    expect(new URL(captured[0].url).pathname).toBe("/_internal/v1/usage/snapshots:batch");
    expect(captured[0].body.userId).toBe("b10-user-happy");
    expect(captured[0].body.items).toEqual([
      { usageDate: DATE, deliveredBytes: "40", reservedBytes: "0", uncertainBytes: "0", revision: "2" },
    ]);
    expect(await o.syncWatermark()).toBe(2);
  });

  it("retryable 503 during alarm() does not throw, leaves watermark, and reschedules", async () => {
    const name = "user:b10-user-retry:owner";
    await configureSyncEnv(name, true);
    const o = owner(name);
    await o.admit(admitArgs("b10-s1", 100));
    stubFetch("failed503");
    await o.settle("b10-s1", 10);

    const before = Date.now();
    await expect(runDurableObjectAlarm(rawOwner(name) as never)).resolves.toBe(true);

    expect(await o.syncWatermark()).toBe(0);
    const alarm = await getAlarm(name);
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeGreaterThan(before);
    // Bounded backoff: reschedule is in the future but not unboundedly far.
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
  });

  it("when sync env is NOT configured, alarm() is a safe no-op for sync (no fetch, no throw)", async () => {
    const name = "user:b10-user-unconfigured:owner";
    await configureSyncEnv(name, false);
    const o = owner(name);
    await o.admit(admitArgs("b10-s1", 100));
    const { fetchFn } = stubFetch("applied");
    await o.settle("b10-s1", 10);

    // Fire alarm() directly regardless of whether one was seeded.
    await runInDurableObject(rawOwner(name) as never, async (instance) => {
      await (instance as OwnerMediaDO).alarm();
    });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(await o.syncWatermark()).toBe(0);
  });

  it("alarm() still performs lease recovery for expired active leases", async () => {
    const name = "user:b10-user-lease:owner";
    await configureSyncEnv(name, true);
    const o = owner(name);
    // Admission anchored 2h in the past with a 15m lease -> already expired.
    await o.admit(admitArgs("b10-s1", 100, { nowMs: Date.now() - 2 * 60 * 60 * 1000, leaseTtlMs: 900_000 }));
    stubFetch("applied");

    await runInDurableObject(rawOwner(name) as never, async (instance) => {
      await (instance as OwnerMediaDO).alarm();
    });

    const snap = await o.snapshot();
    expect(snap.activeRows).toBe(0);
    expect(snap.usageRow?.uncertainBytes).toBe(100);
  });
});
