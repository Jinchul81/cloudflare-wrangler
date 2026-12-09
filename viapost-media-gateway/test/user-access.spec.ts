import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import {
  checkDashboardAccess,
  refundLease,
  isDashboardMode,
  consumeDashboardSession,
  acquireDashboardLease,
  userAccessConfigFromPolicy,
} from "../src/services/user-access-service";
import { DEFAULT_USER_ACCESS, MAX_CONCURRENT_STREAMS_DASHBOARD, type UserAccessConfig } from "../src/durable-objects/user-access";

const BASE = 1_700_000_000_000;
const CFG: UserAccessConfig = {
  sessionTokenBurst: 3,
  sessionRefillPerSecond: 1,
  maxConcurrentStreams: 2,
  streamLeaseTtlMs: 30_000,
  maxStreamDurationMs: 10_000,
};

async function stub(name: string) {
  return env.USER_ACCESS.getByName(name) as unknown as {
    consumeSessionToken(now: number, c: UserAccessConfig): Promise<string>;
    acquireLease(id: string, now: number, c: UserAccessConfig, fp?: string): Promise<{ status: string; lease: { expiresAt: number; maxDurationAt: number; releasedAt: number | null; fingerprint?: string } | null }>;
    heartbeat(id: string, now: number, c: UserAccessConfig): Promise<{ expiresAt: number } | null>;
    releaseLease(id: string, now: number): Promise<boolean>;
    reclaimExpired(): Promise<void>;
    getState(now: number, c: UserAccessConfig): Promise<{ tokens: number; activeStreams: number }>;
  };
}

describe("UserAccessDO", () => {
  it("Token Bucket Burst — burst limit allowed, next request rate-limited", async () => {
    const s = await stub("user:burst:access");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
  });

  it("Token Refill — tokens recover with elapsed time", async () => {
    const s = await stub("user:refill:access");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
    expect(await s.consumeSessionToken(BASE + 1_000, CFG)).toBe("ALLOW"); // 1 token refilled
    expect(await s.consumeSessionToken(BASE + 1_000, CFG)).toBe("RATE_LIMITED");
  });

  it("DO restart — token state persists (re-instantiate, same DO name)", async () => {
    const s1 = await stub("user:restart:access");
    await s1.consumeSessionToken(BASE, CFG);
    await s1.consumeSessionToken(BASE, CFG);
    const s2 = await stub("user:restart:access");
    const state = await s2.getState(BASE, CFG);
    expect(state.tokens).toBe(1); // 3 - 2 = 1
    expect(await s2.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await s2.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
  });

  it("Concurrent Acquire — max stream count not exceeded", async () => {
    const s = await stub("user:concurrent:access");
    expect((await s.acquireLease("c1", BASE, CFG)).status).toBe("ACQUIRED");
    expect((await s.acquireLease("c2", BASE, CFG)).status).toBe("ACQUIRED");
    expect((await s.acquireLease("c3", BASE, CFG)).status).toBe("FULL");
  });

  it("Lease duplicate Acquire — no duplicate lease", async () => {
    const s = await stub("user:dupacquire:access");
    const first = await s.acquireLease("dup", BASE, CFG);
    expect(first.status).toBe("ACQUIRED");
    const second = await s.acquireLease("dup", BASE, CFG);
    expect(second.status).toBe("EXISTS");
    expect(second.lease).toEqual(first.lease);
    const state = await s.getState(BASE, CFG);
    expect(state.activeStreams).toBe(1);
  });

  it("Lease fingerprint binding — same leaseId + different fingerprint → CONFLICT", async () => {
    const s = await stub("user:fingerprint:access");
    expect((await s.acquireLease("fp", BASE, CFG, "fp-1")).status).toBe("ACQUIRED");
    expect((await s.acquireLease("fp", BASE, CFG, "fp-1")).status).toBe("EXISTS");
    expect((await s.acquireLease("fp", BASE, CFG, "fp-2")).status).toBe("CONFLICT");
  });

  it("Heartbeat — extends expiry clamped to maxDurationAt", async () => {
    const s = await stub("user:heartbeat:access");
    const a = await s.acquireLease("hb", BASE, CFG);
    expect(a.status).toBe("ACQUIRED");
    const hb = await s.heartbeat("hb", BASE + 5_000, CFG);
    expect(hb).not.toBeNull();
    // TTL(30s) would extend to BASE+35_000, but maxDurationAt is BASE+10_000 → clamped to max
    expect(hb!.expiresAt).toBe(BASE + 10_000);
  });

  it("Maximum Duration — heartbeat refused at/after maxDurationAt", async () => {
    const s = await stub("user:maxdur:access");
    const a = await s.acquireLease("max", BASE, CFG);
    expect(a.status).toBe("ACQUIRED");
    const hb = await s.heartbeat("max", BASE + 9_000, CFG);
    expect(hb).not.toBeNull();
    expect(hb!.expiresAt).toBe(BASE + 10_000);
    // at/after max duration → heartbeat refused
    expect(await s.heartbeat("max", BASE + 10_000, CFG)).toBeNull();
  });

  it("Heartbeat refuses an already-expired lease (alarm not yet run)", async () => {
    const s = await stub("user:hb-expired:access");
    const a = await s.acquireLease("gone", BASE, CFG);
    expect(a.status).toBe("ACQUIRED");
    // Lease expires at BASE+30_000. After that, heartbeat must NOT resurrect it.
    expect(await s.heartbeat("gone", BASE + CFG.streamLeaseTtlMs + 1, CFG)).toBeNull();
  });

  it("Acquire with expired or released leaseId returns EXPIRED / RELEASED, never re-activates", async () => {
    const s = await stub("user:expired-id:access");
    const a = await s.acquireLease("reused", BASE, CFG);
    expect(a.status).toBe("ACQUIRED");
    expect((await s.acquireLease("reused", BASE + CFG.streamLeaseTtlMs + 1, CFG)).status).toBe("EXPIRED");

    const s2 = await stub("user:released-id:access");
    expect((await s2.acquireLease("gone2", BASE, CFG)).status).toBe("ACQUIRED");
    expect(await s2.releaseLease("gone2", BASE + 1)).toBe(true);
    expect((await s2.acquireLease("gone2", BASE + 2, CFG)).status).toBe("RELEASED");
  });

  it("Expired Lease — alarm reclaims expired leases (crash recovery)", async () => {
    const s = await stub("user:expire:access");
    const a = await s.acquireLease("exp", BASE, CFG);
    expect(a.status).toBe("ACQUIRED");
    const before = await s.getState(BASE, CFG);
    expect(before.activeStreams).toBe(1);
    await s.reclaimExpired();
    // alarm only deletes released rows; expiry is enforced on next read (activeCount
    // filters expires_at > now, so an expired lease is invisible immediately)
    const after = await s.getState(BASE + CFG.streamLeaseTtlMs + 1, CFG);
    expect(after.activeStreams).toBe(0);
  });

  it("Duplicate Release — idempotent no-op", async () => {
    const s = await stub("user:release:access");
    await s.acquireLease("rel", BASE, CFG);
    expect(await s.releaseLease("rel", BASE + 1)).toBe(true);
    expect(await s.releaseLease("rel", BASE + 2)).toBe(false);
    expect(await s.releaseLease("nonexistent", BASE + 2)).toBe(false);
  });

  it("User isolation — different users have separate buckets and leases", async () => {
    const a = await stub("user:isol-a:access");
    const b = await stub("user:isol-b:access");
    await a.consumeSessionToken(BASE, CFG);
    await a.consumeSessionToken(BASE, CFG);
    await a.consumeSessionToken(BASE, CFG);
    expect(await a.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
    expect(await b.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    await a.acquireLease("iso", BASE, CFG);
    const bState = await b.getState(BASE, CFG);
    expect(bState.activeStreams).toBe(0);
  });

  it("Access Mode — Dashboard uses session+lease, Provider/Bearer never touch UserAccess", async () => {
    expect(isDashboardMode("DASHBOARD_PREVIEW")).toBe(true);
    expect(isDashboardMode("PROVIDER_FETCH")).toBe(false);
    expect(isDashboardMode("BEARER_DIRECT")).toBe(false);
    // Dashboard session check goes through UserAccessDO
    const ok = await checkDashboardAccess(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "mode-test", CFG, {});
    expect(ok.allowed).toBe(true);
    // Provider path must never enter checkDashboardAccess — asserted by caller contract.
  });

  it("304 pattern — session token consumed once, no lease, no double-consume on second token call", async () => {
    // Simulates: Grant auth → consumeDashboardSession → HEAD preflight 304 → stop.
    // Only ONE token call must occur for the whole request.
    const s = await stub("user:304:access");
    const tokensBefore = (await s.getState(BASE, CFG)).tokens;
    const decision = await consumeDashboardSession(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "304", CFG);
    expect(decision).toBe("ALLOW");
    // The caller must NOT call acquireDashboardLease for a 304.
    const state = await s.getState(BASE, CFG);
    expect(state.tokens).toBe(tokensBefore - 1);
    expect(state.activeStreams).toBe(0);
  });

  it("200 pattern (non-conditional GET) — consume token, then acquire lease", async () => {
    const s = await stub("user:200:access");
    const tokensBefore = (await s.getState(BASE, CFG)).tokens;
    const decision = await consumeDashboardSession(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "200", CFG);
    expect(decision).toBe("ALLOW");
    const lease = await acquireDashboardLease(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "200", CFG, {
      requestFingerprint: "fp-200",
    });
    expect(lease.status).toBe("ACQUIRED");
    const state = await s.getState(BASE, CFG);
    expect(state.tokens).toBe(tokensBefore - 1);
    expect(state.activeStreams).toBe(1);
  });

  it("HEAD pattern — lease never taken (Session 1 / Lease 0)", async () => {
    const s = await stub("user:head:access");
    const tokensBefore = (await s.getState(BASE, CFG)).tokens;
    expect(await consumeDashboardSession(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "head", CFG)).toBe("ALLOW");
    const state = await s.getState(BASE, CFG);
    expect(state.tokens).toBe(tokensBefore - 1);
    expect(state.activeStreams).toBe(0);
  });

  it("Atomic authorize — FULL consumes token (by policy), refusal is fail-closed", async () => {
    // Fill the stream cap for this user (acquire at now so leases are live).
    const s = await stub("user:comp:access");
    const now = Date.now();
    await s.acquireLease("p1", now, CFG);
    await s.acquireLease("p2", now, CFG);
    const before = await s.getState(now, CFG);
    const denied = await checkDashboardAccess(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "comp", CFG, {
      startStream: true,
      leaseId: "p3",
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("STREAM_FULL");
    // Policy: a full-stream request still consumed exactly one token (atomic, no refund tx).
    const after = await s.getState(now, CFG);
    expect(after.tokens).toBe(before.tokens - 1);
    // Refund of a lease that was never acquired is a safe no-op.
    expect(await refundLease(env as unknown as { USER_ACCESS: DurableObjectNamespace }, "comp", "p3")).toBe(false);
  });

  // ---- Access-mode policy separation (spec table, contract §7) ----
  // DASHBOARD_PREVIEW: session + lease + per-user cap, default 1000.
  // PROVIDER_FETCH: never touches UserAccessDO (quota/grant bytes only).
  it("Policy separation — DASHBOARD cap defaults to 1000, maps from policy snapshot", () => {
    expect(MAX_CONCURRENT_STREAMS_DASHBOARD).toBe(1000);
    expect(DEFAULT_USER_ACCESS.maxConcurrentStreams).toBe(1000);
    const fromSnapshot = userAccessConfigFromPolicy({
      maxConcurrentStreamsPerUser: 1000,
      sessionRefillPerSecond: 10,
      sessionBurstCapacity: 120,
    });
    expect(fromSnapshot.maxConcurrentStreams).toBe(1000);
    expect(fromSnapshot.sessionRefillPerSecond).toBe(10);
    expect(fromSnapshot.sessionTokenBurst).toBe(120);
    // Empty snapshot: defaults keep the same ceiling.
    expect(userAccessConfigFromPolicy(null).maxConcurrentStreams).toBe(1000);
  });

  it("Policy separation — PROVIDER_FETCH never enters Dashboard rate/lease paths", async () => {
    expect(isDashboardMode("DASHBOARD_PREVIEW")).toBe(true);
    expect(isDashboardMode("PROVIDER_FETCH")).toBe(false);
    expect(isDashboardMode("BEARER_DIRECT")).toBe(false);
    // isDashboardMode is the gate in index.ts handlePublic: Dashboard-only
    // block runs session/lease; Provider/Bearer skip it (contract §8).
  });

  // ---- Rule 5: FULL rejection carries NO cooldown ----
  // A FULL rejection must not leave a per-user block window: as soon as a
  // slot frees, the next request acquires immediately (no 30s gate).
  it("FULL rejection leaves no cooldown — next request after release acquires immediately", async () => {
    const s = await stub("user:full-no-cooldown:access");
    const now = Date.now();
    const tight: UserAccessConfig = { ...CFG, maxConcurrentStreams: 2 };
    await s.acquireLease("full-1", now, tight);
    await s.acquireLease("full-2", now, tight);
    expect((await s.acquireLease("full-3", now, tight)).status).toBe("FULL");
    // No time passes, no cooldown table to clear — just free one slot:
    expect(await s.releaseLease("full-1", now)).toBe(true);
    const retry = await s.acquireLease("full-3", now, tight);
    expect(retry.status).toBe("ACQUIRED");
  });

  // ---- Rule 4: normal completion frees the slot immediately ----
  it("Release frees capacity immediately (rule 4: no post-completion hold)", async () => {
    const s = await stub("user:release-immediate:access");
    const now = Date.now();
    const tight: UserAccessConfig = { ...CFG, maxConcurrentStreams: 1 };
    expect((await s.acquireLease("solo", now, tight)).status).toBe("ACQUIRED");
    expect((await s.acquireLease("second", now, tight)).status).toBe("FULL");
    expect(await s.releaseLease("solo", now)).toBe(true);
    expect((await s.acquireLease("second", now, tight)).status).toBe("ACQUIRED");
  });

  // ---- Rule 6: session token bucket and stream lease are independent ----
  it("Session bucket and stream cap are independent (rule 6)", async () => {
    const s = await stub("user:independent:access");
    const now = Date.now();
    const roomy: UserAccessConfig = {
      sessionTokenBurst: 1,
      sessionRefillPerSecond: 0,
      maxConcurrentStreams: 10,
      streamLeaseTtlMs: 30_000,
      maxStreamDurationMs: 10 * 60 * 1000,
    };
    expect(await s.consumeSessionToken(now, roomy)).toBe("ALLOW");
    // Token bucket is now empty, but stream capacity is untouched:
    const state = await s.getState(now, roomy);
    expect(state.tokens).toBe(0);
    expect(state.activeStreams).toBe(0);
    expect((await s.acquireLease("solo1", now, roomy)).status).toBe("ACQUIRED");
    expect(await s.consumeSessionToken(now, roomy)).toBe("RATE_LIMITED");
  });
});
