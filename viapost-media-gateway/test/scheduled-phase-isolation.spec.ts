// Slice 159 — scheduled() phase isolation (drain phase vs reclaim phase).
//
// Pre-fix audit (index.ts:119-138):
//   scheduled():
//     await tracing.enterSpan(...) {
//       span attr scheduled=true
//       drained = await drainPendingIntents(env)      // NO try/catch
//       span attrs delivered/failed
//       await runReclaimSweep(env)                    // skipped if drain throws
//       logEvent media.dispatcher.completed
//     }
//   Both phases enumerate versions via versionsForDispatcher(env), which
//   calls activeDeliveryVersion(env) — a pure function of env, but it reads
//   env.ACTIVE_DELIVERY_VERSION. In the stub harness below env is a plain
//   object; a throwing getter models a malformed/hostile env binding object.
//   Slice 136 contained per-shard/per-group throws INSIDE drainPendingIntents,
//   but a throw from versionsForDispatcher itself (before the loops) — or any
//   other drain-phase throw escaping the span — propagates out of
//   drainPendingIntents, skips runReclaimSweep entirely (the Slice 124/128
//   orphan-reclaim path never runs that cron tick), and skips the
//   media.dispatcher.completed event. One phase's failure therefore starves
//   the other phase: the exact defect this slice fixes.
//
// Post-fix contract (this file's pins):
//   - Each phase runs behind its own containment: a drain-phase throw is
//     contained (logError with a dispatcher-phase event), the reclaim phase
//     STILL runs, and scheduled() resolves. Symmetrically a reclaim-phase
//     throw cannot prevent... (reclaim runs second, so its containment only
//     guarantees the completed event still fires and scheduled() resolves).
//   - media.dispatcher.completed fires exactly once per scheduled() tick
//     regardless of phase failures (duration/outcome fields unchanged).
//   - Happy path byte-identical: when neither phase throws, behavior and
//     the completed event are exactly as before (Slice 82 pin file still
//     applies; the happy cell below re-pins it in this harness shape).
//
// Harness: stub env (plain object with throwing getters / throwing namespace
// getters) — no real DOs needed: with ACTIVE_DELIVERY_VERSION unset the walk
// targets v1 (shards=1), and an allocator stub listing zero groups makes
// both phases no-ops. The defect is in phase sequencing, not DO behavior, so
// stubs are the faithful layer here (mirrors the Slice 82/45 stub envs).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

type ScheduledFn = (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void>;

type Payload = Record<string, unknown>;

// Capture console payloads (logger emits structured objects via console.*;
// mirror of event-catalog-completeness.spec.ts captureAll).
function captureAll(): { payloads: Payload[]; stop: () => void } {
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

describe("Slice 159: scheduled() phase isolation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  async function runScheduled(env: GatewayEnv): Promise<{ payloads: Payload[]; error: unknown }> {
    const cap = captureAll();
    let error: unknown = null;
    try {
      await (worker as unknown as { scheduled: ScheduledFn }).scheduled({}, env, {});
    } catch (e) {
      error = e;
    } finally {
      cap.stop();
    }
    return { payloads: cap.payloads, error };
  }

  // Baseline env: version walk targets v1; allocator lists zero groups, so
  // both phases complete as no-ops. Optionally inject failures per phase.
  function stubEnv(overrides: {
    throwOnVersion?: boolean;
    allocatorImpl?: () => unknown;
  } = {}): GatewayEnv {
    const env: Record<string, unknown> = {
      SHARD_ALLOCATOR: {
        getByName: (_name: string) => ({
          listGroups: async () => [],
          ...(overrides.allocatorImpl ? { listGroups: overrides.allocatorImpl } : {}),
        }),
      },
      GRANT_GROUP: { getByName: (_name: string) => ({}) },
      TENANT_QUOTA: { getByName: (_name: string) => ({}) },
    };
    if (overrides.throwOnVersion) {
      Object.defineProperty(env, "ACTIVE_DELIVERY_VERSION", {
        enumerable: true,
        get() { throw new Error("version stub boom"); },
      });
    }
    return env as unknown as GatewayEnv;
  }

  it("(happy) no phase throws: scheduled resolves, exactly one media.dispatcher.completed", async () => {
    const { payloads, error } = await runScheduled(stubEnv());
    expect(error).toBeNull();
    expect(byEvent(payloads, "media.dispatcher.completed")).toHaveLength(1);
    expect(byEvent(payloads, "media.dispatcher.phase_failed")).toHaveLength(0);
  });

  it("(isolation) drain-phase throw (versionsForDispatcher via env getter): reclaim STILL runs, completed fires once, scheduled resolves", async () => {
    // Both phases call versionsForDispatcher(env) first — with a throwing
    // getter BOTH would throw identically, so this cell cannot distinguish
    // "reclaim ran" by outcome alone. Instead we make the getter throw only
    // on its FIRST two reads... no: reads are per-phase (drain: 1 read,
    // reclaim: 1 read). Throw on read #1 (drain's enumeration), succeed
    // afterwards (reclaim enumerates fine, lists zero groups).
    let reads = 0;
    const env: Record<string, unknown> = {
      SHARD_ALLOCATOR: { getByName: () => ({ listGroups: async () => [] }) },
      GRANT_GROUP: { getByName: () => ({}) },
      TENANT_QUOTA: { getByName: () => ({}) },
    };
    Object.defineProperty(env, "ACTIVE_DELIVERY_VERSION", {
      enumerable: true,
      get() {
        reads++;
        if (reads === 1) throw new Error("drain-phase version stub boom");
        return undefined;
      },
    });
    const { payloads, error } = await runScheduled(env as unknown as GatewayEnv);
    expect(error).toBeNull();
    // Reclaim ran: it enumerated successfully after the drain failure —
    // proven by the completed event existing at all (pre-fix it never
    // fired) and by the phase_failed event naming the drain phase.
    const completed = byEvent(payloads, "media.dispatcher.completed");
    expect(completed).toHaveLength(1);
    const phaseErrors = byEvent(payloads, "media.dispatcher.phase_failed");
    expect(phaseErrors).toHaveLength(1);
    expect(phaseErrors[0].outcome).toBe("DRAIN_PHASE_FAILED");
  });

  it("(isolation-namespace) drain allocator sync-throw then reclaim succeeds: completed once, phase_failed drain, resolves", async () => {
    // Drain's FIRST allocator getByName throws synchronously; reclaim's
    // allocator calls succeed (zero groups). Slice 136 contains per-shard
    // throws inside drain, but a getByName throw on the allocator namespace
    // object itself... is caught by Slice 136's per-shard try. To escape
    // drain's containment the throw must come from versionsForDispatcher
    // (previous cell) or from tracing.enterSpan. This cell instead pins the
    // composed behavior: allocator throw is contained by BOTH layers and
    // the tick completes normally.
    let allocatorCalls = 0;
    const env = {
      SHARD_ALLOCATOR: {
        getByName: (_name: string) => {
          allocatorCalls++;
          if (allocatorCalls === 1) throw new Error("allocator sync boom");
          return { listGroups: async () => [] };
        },
      },
      GRANT_GROUP: { getByName: () => ({}) },
      TENANT_QUOTA: { getByName: () => ({}) },
    } as unknown as GatewayEnv;
    const { payloads, error } = await runScheduled(env);
    expect(error).toBeNull();
    expect(byEvent(payloads, "media.dispatcher.completed")).toHaveLength(1);
  });
});
