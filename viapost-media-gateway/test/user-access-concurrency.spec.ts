// Slice 99 — UserAccessDO token-bucket CHARACTERIZATION pins (DO-level).
// Complements user-access.spec.ts (basic burst/refill/restart/isolation, HTTP
// patterns) and public-dashboard.spec.ts slice60 (HTTP-level consumed-token
// interval assertions) with model-exact pins on the bucket math itself.
// Every test is labeled characterization: expectations are the DO's actual
// semantics derived from src/durable-objects/user-access.ts (audit in the
// slice99 report), NOT aspirational behavior. The DO methods take an
// explicit `now` (ms) — only doAlarm() uses Date.now(), and it touches
// leases only — so every pin below runs on a controlled logical clock at
// BASE with zero wall-clock dependence and no interval tolerances.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import {
  DEFAULT_USER_ACCESS,
  type UserAccessConfig,
} from "../src/durable-objects/user-access";

const BASE = 1_700_000_000_000;
// Binary-exact-friendly numbers: rate 2/s => 250ms = 0.5 token exactly.
const CFG: UserAccessConfig = {
  sessionTokenBurst: 5,
  sessionRefillPerSecond: 2,
  maxConcurrentStreams: 2,
  streamLeaseTtlMs: 30_000,
  maxStreamDurationMs: 600_000,
};

async function stub(name: string) {
  return env.USER_ACCESS.getByName(name) as unknown as {
    consumeSessionToken(now: number, c: UserAccessConfig): Promise<string>;
    getState(now: number, c: UserAccessConfig): Promise<{ tokens: number; activeStreams: number }>;
  };
}

async function tokensAt(s: Awaited<ReturnType<typeof stub>>, now: number, cfg: UserAccessConfig = CFG): Promise<number> {
  return (await s.getState(now, cfg)).tokens;
}

async function drain(s: Awaited<ReturnType<typeof stub>>, n: number, now: number, cfg: UserAccessConfig = CFG): Promise<void> {
  for (let i = 0; i < n; i++) expect(await s.consumeSessionToken(now, cfg)).toBe("ALLOW");
}

describe("Slice99 UserAccessDO token bucket — characterization pins", () => {
  it("defaults pin — burst 20, refill 5/s (constants feeding userAccessConfigFromPolicy)", async () => {
    expect(DEFAULT_USER_ACCESS.sessionTokenBurst).toBe(20);
    expect(DEFAULT_USER_ACCESS.sessionRefillPerSecond).toBe(5);
    // Fresh bucket starts full at burst, and getState alone consumes nothing.
    const s = await stub("slice99-defaults:access");
    expect(await tokensAt(s, BASE, DEFAULT_USER_ACCESS)).toBe(20);
    expect(await tokensAt(s, BASE, DEFAULT_USER_ACCESS)).toBe(20);
  });

  it("(a) burst — exactly capacity consumes succeed at fixed now, next is RATE_LIMITED, tokens step 4..0", async () => {
    const s = await stub("slice99-burst:access");
    for (let i = 0; i < CFG.sessionTokenBurst; i++) {
      expect(await s.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
      expect(await tokensAt(s, BASE)).toBe(CFG.sessionTokenBurst - 1 - i);
    }
    expect(await s.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
    expect(await tokensAt(s, BASE)).toBe(0);
  });

  it("(b) refill — tokens == min(burst, prev + rate*elapsed) exactly, incl. fractional and cap saturation", async () => {
    const s = await stub("slice99-refill:access");
    await drain(s, 5, BASE);
    // rate 2/s: +250ms => exactly 0.5 (fractional tokens are REAL, not floored)
    expect(await tokensAt(s, BASE + 250)).toBe(0.5);
    expect(await tokensAt(s, BASE + 500)).toBe(1);
    expect(await tokensAt(s, BASE + 1_500)).toBe(3);
    expect(await tokensAt(s, BASE + 2_500)).toBe(5); // reaches burst exactly
    // Saturation: unbounded elapsed never credits past burst (no over-credit).
    expect(await tokensAt(s, BASE + 3_600_000)).toBe(5);
  });

  it("(b) refill from partial drain — cap applied after refill, not before", async () => {
    const s = await stub("slice99-refill-partial:access");
    await drain(s, 2, BASE); // 3 left at BASE
    expect(await tokensAt(s, BASE + 250)).toBe(3.5); // 3 + 2*0.25
    expect(await tokensAt(s, BASE + 10_000)).toBe(5); // 3 + 20 capped at burst 5
  });

  it("(b/d) threshold + denied-consume fractional persistence — 0.5-token deny persists, accumulates to exactly 1.0 ALLOW", async () => {
    const s = await stub("slice99-threshold:access");
    await drain(s, 5, BASE);
    // avail 0.5 < 1 => deny, and the refilled 0.5 is PERSISTED (updated_at advances)
    expect(await s.consumeSessionToken(BASE + 250, CFG)).toBe("RATE_LIMITED");
    expect(await tokensAt(s, BASE + 250)).toBe(0.5);
    // No further time passes: still 0.5, deny does not deduct the fraction.
    expect(await s.consumeSessionToken(BASE + 250, CFG)).toBe("RATE_LIMITED");
    expect(await tokensAt(s, BASE + 250)).toBe(0.5);
    // +250ms more => avail exactly 1.0 => boundary is >= 1 ALLOW, leaving 0.
    expect(await s.consumeSessionToken(BASE + 500, CFG)).toBe("ALLOW");
    expect(await tokensAt(s, BASE + 500)).toBe(0);
  });

  it("(d) failed consume never goes negative and never partially deducts", async () => {
    const s = await stub("slice99-nonededuct:access");
    await drain(s, 5, BASE);
    for (let i = 0; i < 3; i++) {
      expect(await s.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
      expect(await tokensAt(s, BASE)).toBe(0);
    }
    // Fractional balance below the 1.0 threshold is untouched by denies.
    expect(await s.consumeSessionToken(BASE + 250, CFG)).toBe("RATE_LIMITED");
    expect(await tokensAt(s, BASE + 250)).toBe(0.5);
    expect(await tokensAt(s, BASE + 250)).toBeGreaterThanOrEqual(0);
  });

  it("(c) concurrent consumes at boundary — Promise.all x12 at same now admits exactly burst (5), rest RATE_LIMITED", async () => {
    const s = await stub("slice99-concurrent:access");
    const results = await Promise.all(
      Array.from({ length: 12 }, () => s.consumeSessionToken(BASE, CFG)),
    );
    expect(results.filter((r) => r === "ALLOW")).toHaveLength(5);
    expect(results.filter((r) => r === "RATE_LIMITED")).toHaveLength(7);
    expect(await tokensAt(s, BASE)).toBe(0);
  });

  it("(c) concurrent consumes after partial drain — exactly the remaining balance admitted", async () => {
    const s = await stub("slice99-concurrent-partial:access");
    await drain(s, 3, BASE); // 2 left
    const results = await Promise.all(
      Array.from({ length: 8 }, () => s.consumeSessionToken(BASE, CFG)),
    );
    expect(results.filter((r) => r === "ALLOW")).toHaveLength(2);
    expect(results.filter((r) => r === "RATE_LIMITED")).toHaveLength(6);
    expect(await tokensAt(s, BASE)).toBe(0);
  });

  it("(e) cross-user isolation — draining user A leaves user B's bucket full and independent", async () => {
    const a = await stub("slice99-isol-a:access");
    const b = await stub("slice99-isol-b:access");
    await drain(a, 5, BASE);
    expect(await a.consumeSessionToken(BASE, CFG)).toBe("RATE_LIMITED");
    expect(await tokensAt(b, BASE)).toBe(5); // B untouched by A's drain
    expect(await b.consumeSessionToken(BASE, CFG)).toBe("ALLOW");
    expect(await tokensAt(b, BASE)).toBe(4);
    expect(await tokensAt(a, BASE)).toBe(0); // B's consume does not credit A
    // Refill is per-user too: at +500ms A has 1, B has min(5, 4+1)=5.
    expect(await tokensAt(a, BASE + 500)).toBe(1);
    expect(await tokensAt(b, BASE + 500)).toBe(5);
  });

  it("persistence — fractional persisted balance survives stub re-acquisition (read-through SQL, no in-memory cache)", async () => {
    const s1 = await stub("slice99-persist:access");
    await drain(s1, 5, BASE);
    // Deny at +250ms persists the refilled 0.5 + watermark into SQLite.
    expect(await s1.consumeSessionToken(BASE + 250, CFG)).toBe("RATE_LIMITED");
    const s2 = await stub("slice99-persist:access"); // same DO name, fresh stub
    expect(await tokensAt(s2, BASE + 250)).toBe(0.5);
    expect(await s2.consumeSessionToken(BASE + 500, CFG)).toBe("ALLOW"); // 0.5 + 0.5 = 1.0
    expect(await tokensAt(s2, BASE + 500)).toBe(0);
  });

  it("getState is a pure read — refills are computed, not persisted (later earlier-now read recomputes lower)", async () => {
    const s = await stub("slice99-getstate-pure:access");
    await drain(s, 5, BASE);
    expect(await tokensAt(s, BASE + 10_000)).toBe(5); // computed at cap...
    expect(await tokensAt(s, BASE + 1_000)).toBe(2); // ...but watermark still BASE: recomputes 0+2*1
    // A consuming call at +1000ms is what advances the watermark.
    expect(await s.consumeSessionToken(BASE + 1_000, CFG)).toBe("ALLOW");
    expect(await tokensAt(s, BASE + 1_000)).toBe(1);
  });

  it("backwards clock on read — elapsed clamped at 0, no negative refill", async () => {
    const s = await stub("slice99-backwards:access");
    await drain(s, 5, BASE);
    expect(await tokensAt(s, BASE - 60_000)).toBe(0); // clamp: max(0, now-updated_at)
    expect(await tokensAt(s, BASE)).toBe(0);
    expect(await tokensAt(s, BASE + 500)).toBe(1); // forward again refills normally
  });

  it("zero refill rate — bucket never recovers regardless of elapsed", async () => {
    const cfg0: UserAccessConfig = { ...CFG, sessionRefillPerSecond: 0 };
    const s = await stub("slice99-zerorate:access");
    await drain(s, 5, BASE, cfg0);
    expect(await s.consumeSessionToken(BASE + 3_600_000, cfg0)).toBe("RATE_LIMITED");
    expect(await tokensAt(s, BASE + 3_600_000, cfg0)).toBe(0);
  });
});
