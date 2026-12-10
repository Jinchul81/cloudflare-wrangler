// Stage 1 Task 1 — cron/DO reduction: retained versions, once-per-shard
// listGroups sharing between drain and reclaim phases, and failure isolation.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import { RETAINED_DELIVERY_VERSIONS } from "../src/config";
import type { GatewayEnv } from "../src/config";

type ScheduledFn = (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void>;

describe("Stage1 Task1: cron/DO reduction", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  async function runScheduled(env: GatewayEnv): Promise<void> {
    await (worker as unknown as { scheduled: ScheduledFn }).scheduled({}, env, {});
  }

  function makeEnv(opts: {
    groups: number[];
    failFirstShardKey?: string;
    throwOnFirstVersionRead?: boolean;
  }): { env: GatewayEnv; counts: Map<string, number> } {
    const counts = new Map<string, number>();
    const env: Record<string, unknown> = {
      ACTIVE_DELIVERY_VERSION: "2",
      SHARD_ALLOCATOR: {
        getByName: (name: string) => ({
          listGroups: async () => {
            const n = (counts.get(name) ?? 0) + 1;
            counts.set(name, n);
            if (opts.failFirstShardKey === name && n === 1) {
              throw new Error("listGroups stub boom");
            }
            return opts.groups;
          },
        }),
      },
      GRANT_GROUP: {
        getByName: () => ({
          pendingSettlementIntents: async () => [],
          listTenantIds: async () => [] as string[],
          // no listStreamStartedReservationIds (typeof guard tolerates)
        }),
      },
      TENANT_QUOTA: { getByName: () => ({}) },
    };
    if (opts.throwOnFirstVersionRead) {
      let reads = 0;
      Object.defineProperty(env, "ACTIVE_DELIVERY_VERSION", {
        enumerable: true,
        get() {
          reads++;
          if (reads === 1) throw new Error("drain-phase version stub boom");
          return "2";
        },
      });
    }
    return { env: env as unknown as GatewayEnv, counts };
  }

  it("RETAINED_DELIVERY_VERSIONS equals [1, 2] (excludes unused 3)", () => {
    expect([...RETAINED_DELIVERY_VERSIONS]).toEqual([1, 2]);
  });

  it("scheduled invokes listGroups at most once per (version, shard) — empty shards", async () => {
    const { env, counts } = makeEnv({ groups: [] });
    await runScheduled(env);
    expect(counts.size).toBeGreaterThan(0);
    for (const [key, n] of counts) {
      expect(n, `${key} listGroups calls`).toBeLessThanOrEqual(1);
      expect(n, `${key} listGroups calls`).toBe(1);
    }
    // v2 (32 shards) + v1 (1 shard); v3 must not be swept.
    expect(counts.has("v3:s0")).toBe(false);
    expect(counts.size).toBe(33);
  });

  it("scheduled invokes listGroups at most once per (version, shard) — populated shards [0]", async () => {
    const { env, counts } = makeEnv({ groups: [0] });
    await runScheduled(env);
    expect(counts.size).toBeGreaterThan(0);
    for (const [key, n] of counts) {
      expect(n, `${key} listGroups calls`).toBe(1);
    }
    expect(counts.has("v3:s0")).toBe(false);
    expect(counts.size).toBe(33);
  });

  it("failed shard is NOT cached: reclaim retries listGroups independently for that shard", async () => {
    const failKey = "v2:s0";
    const { env, counts } = makeEnv({ groups: [], failFirstShardKey: failKey });
    await runScheduled(env);
    // First call (drain) rejects -> not cached -> reclaim calls again (succeeds).
    expect(counts.get(failKey)).toBe(2);
    for (const [key, n] of counts) {
      if (key !== failKey) expect(n, `${key} listGroups calls`).toBe(1);
    }
  });

  it("drain throws before loop (throwing ACTIVE_DELIVERY_VERSION getter): reclaim still calls listGroups", async () => {
    const { env, counts } = makeEnv({ groups: [], throwOnFirstVersionRead: true });
    await runScheduled(env);
    expect(counts.size).toBe(33);
    for (const [key, n] of counts) {
      expect(n, `${key} listGroups calls`).toBe(1);
    }
  });
});
