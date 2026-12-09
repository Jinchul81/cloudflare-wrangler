// Slice 294 — T1 RED pins for the loopback allowance (Slice 293 plan §4,
// architect ruling: option (a) ADOPTED — env-gated `MEDIA_ALLOW_LOOPBACK_DEV`,
// exact "1" only, default-off; GREEN is Slice 295, this file is RED-first).
//
// Subject gates (current src, unchanged by this slice):
//   - host allowlist: src/index.ts:472 `404 NOT_FOUND` if host not in
//     `allowedHostnames(env)` (src/config.ts:94-98)
//   - scheme: src/index.ts:473 `400 INVALID_PROTOCOL` unless `https:`
//   - only then token verify: src/index.ts:487-490
//
// SPIKE RUNG USED: RUNG A (preferred) — per-request env variation via direct
// worker invocation works in this vitest pool. Proven at Slice 294 spike time
// (temporary spec, deleted after the run; log /tmp/opencode/slice294-spike-
// verbose.log) by a discriminating probe on CURRENT code with an EXISTING env
// var: `worker.fetch(req, {...env, MEDIA_ALLOWED_HOSTNAMES:
// "media.viapost.net,127.0.0.1"}, createExecutionContext())` for
// `http://127.0.0.1/x/f.txt` returned `400 INVALID_PROTOCOL` (host gate passed
// on the overridden env, scheme gate fired), whereas the same request with
// default env returned `404 NOT_FOUND`. The override is therefore honoured by
// the handler's `env` argument. Spike also confirmed in this runtime:
// `new URL("http://[::1]/x/f.txt").hostname === "[::1]"` (brackets included).
// Pins 5-12 below therefore run for real via
// `worker.fetch(req, {...env, MEDIA_ALLOW_LOOPBACK_DEV: <value>}, ctx)`.
//
// Pins 1-4 (flag absent) run via `SELF`: the flag is absent from both
// `wrangler.jsonc` vars (:15-24) and the vitest bindings
// (`vitest.config.mts:29-54`), so SELF is the default-off production shape.
//
// Token discriminator: every HTTP pin uses the bogus token `x` in
// `/x/f.txt`. A request that passes BOTH gates stops at verify
// (index.ts:487-490) with `404 INVALID_GRANT` — a code distinct from both
// gate codes (`NOT_FOUND` / `INVALID_PROTOCOL`) — so each pin discriminates
// "past gate" without DO/Reader machinery. (`x` is far too short for the
// token blob, so verify rejects it as malformed, not as a signature
// mismatch; see src/crypto/grant-token.ts:88,99 and index.ts:490.)
//
// RED expectation at Slice 294 (src has NO helper/flag yet — GREEN is
// Slice 295): pins 1-4 PASS (characterization of current behaviour);
// pins 5-8 FAIL on assertion (gate still blocks: `404 NOT_FOUND` where
// `404 INVALID_GRANT` is expected); pin 9-12 are negative/strictness pins
// whose expectations coincide with current absent-feature behaviour, so
// they PASS at RED and exist to fail an over-broad GREEN; pin 13a FAILS
// (helper `allowLoopbackDev` not yet exported — asserted via dynamic
// import so the file still loads, pins 1-12 still run, and `tsc` stays
// clean); pin 13b (allowedHostnames purity) PASSES at RED.
//
// Naming contract for GREEN (Slice 293 §2.2-2.3 pseudocode): src/config.ts
// exports `allowLoopbackDev(env)` returning `env.MEDIA_ALLOW_LOOPBACK_DEV
// === "1"`, and loopback admission is a separate predicate from
// `allowedHostnames(env)` (which must stay pure/unchanged — pin 13b).
import { describe, it, expect } from "vitest";
import { env, SELF, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import { allowedHostnames, type GatewayEnv } from "../src/config";

/** Assert BOTH the HTTP status and the JSON error code (plan §4). */
async function expectError(res: Response, status: number, code: string): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { success: boolean; error: string };
  expect(body).toEqual({ success: false, error: code });
}

/** Direct worker.fetch with a per-request env override (RUNG A harness). */
async function fetchDirect(url: string, flagValue: string): Promise<Response> {
  const envArg = {
    ...env,
    MEDIA_ALLOW_LOOPBACK_DEV: flagValue,
  } as unknown as GatewayEnv;
  return worker.fetch(new Request(url), envArg, createExecutionContext());
}

describe("Slice 293 loopback allowance — flag absent (via SELF, pins 1-4)", () => {
  it("pin 1: absent, http://127.0.0.1:8791/x/f.txt -> 404 NOT_FOUND (off: loopback host blocked)", async () => {
    const res = await SELF.fetch(new Request("http://127.0.0.1:8791/x/f.txt"));
    await expectError(res, 404, "NOT_FOUND");
  });

  it("pin 2: absent, http://media.viapost.net/x/f.txt -> 400 INVALID_PROTOCOL (off: http blocked for allowlisted host)", async () => {
    const res = await SELF.fetch(new Request("http://media.viapost.net/x/f.txt"));
    await expectError(res, 400, "INVALID_PROTOCOL");
  });

  it("pin 3: absent, https://127.0.0.1/x/f.txt -> 404 NOT_FOUND (off: loopback blocked even over https)", async () => {
    const res = await SELF.fetch(new Request("https://127.0.0.1/x/f.txt"));
    await expectError(res, 404, "NOT_FOUND");
  });

  it("pin 4: absent, https://media.viapost.net/x/f.txt -> 404 INVALID_GRANT (off: normal path reaches token verify)", async () => {
    const res = await SELF.fetch(new Request("https://media.viapost.net/x/f.txt"));
    await expectError(res, 404, "INVALID_GRANT");
  });
});

describe('Slice 293 loopback allowance — MEDIA_ALLOW_LOOPBACK_DEV="1" (direct fetch, pins 5-11)', () => {
  it("pin 5: =\"1\", http://127.0.0.1/x/f.txt -> 404 INVALID_GRANT (on: past both gates to verify)", async () => {
    const res = await fetchDirect("http://127.0.0.1/x/f.txt", "1");
    await expectError(res, 404, "INVALID_GRANT");
  });

  it("pin 6: =\"1\", http://localhost/x/f.txt -> 404 INVALID_GRANT (on: localhost admitted)", async () => {
    const res = await fetchDirect("http://localhost/x/f.txt", "1");
    await expectError(res, 404, "INVALID_GRANT");
  });

  it("pin 7: =\"1\", http://[::1]/x/f.txt -> 404 INVALID_GRANT (on: [::1] bracket normalization)", async () => {
    const res = await fetchDirect("http://[::1]/x/f.txt", "1");
    await expectError(res, 404, "INVALID_GRANT");
  });

  it("pin 8: =\"1\", https://127.0.0.1/x/f.txt -> 404 INVALID_GRANT (on: https loopback also admitted)", async () => {
    const res = await fetchDirect("https://127.0.0.1/x/f.txt", "1");
    await expectError(res, 404, "INVALID_GRANT");
  });

  it("pin 9: =\"1\", http://media.viapost.net/x/f.txt -> 400 INVALID_PROTOCOL (on: non-loopback http still blocked)", async () => {
    const res = await fetchDirect("http://media.viapost.net/x/f.txt", "1");
    await expectError(res, 400, "INVALID_PROTOCOL");
  });

  it("pin 10: =\"1\", http://evil.example/x/f.txt -> 404 NOT_FOUND (on: non-allowlisted still blocked)", async () => {
    const res = await fetchDirect("http://evil.example/x/f.txt", "1");
    await expectError(res, 404, "NOT_FOUND");
  });

  it("pin 11: =\"1\", http://127.0.0.2/x/f.txt -> 404 NOT_FOUND (on: exact set only, not 127/8)", async () => {
    const res = await fetchDirect("http://127.0.0.2/x/f.txt", "1");
    await expectError(res, 404, "NOT_FOUND");
  });
});

describe("Slice 293 loopback allowance — exact-\"1\" only (pin 12)", () => {
  for (const value of ["true", "0", "", " 1", "1 ", "yes"]) {
    it(`pin 12: =${JSON.stringify(value)}, http://127.0.0.1/x/f.txt -> 404 NOT_FOUND (exact-"1" only; no trim/truthy)`, async () => {
      const res = await fetchDirect("http://127.0.0.1/x/f.txt", value);
      await expectError(res, 404, "NOT_FOUND");
    });
  }
});

describe("Slice 293 loopback allowance — config helper purity (pin 13)", () => {
  it("pin 13a: allowLoopbackDev helper: {} -> false, {\"1\"} -> true, {\"1 \"} -> false", async () => {
    // Dynamic import: at RED the helper does not exist yet; a static named
    // import would break file load (and tsc) and mask pins 1-12.
    const mod = (await import("../src/config")) as unknown as Record<string, unknown>;
    const allowLoopbackDev = mod.allowLoopbackDev;
    expect(
      typeof allowLoopbackDev,
      "src/config.ts must export allowLoopbackDev(env) (Slice 293 §2.2)",
    ).toBe("function");
    const fn = allowLoopbackDev as (e: GatewayEnv) => boolean;
    expect(fn({} as unknown as GatewayEnv)).toBe(false);
    expect(fn({ MEDIA_ALLOW_LOOPBACK_DEV: "1" } as unknown as GatewayEnv)).toBe(true);
    expect(fn({ MEDIA_ALLOW_LOOPBACK_DEV: "1 " } as unknown as GatewayEnv)).toBe(false);
  });

  it("pin 13b: allowedHostnames() unchanged with flag on (no loopback in set)", () => {
    const withAllowed = allowedHostnames({
      MEDIA_ALLOWED_HOSTNAMES: "media.viapost.net",
      MEDIA_ALLOW_LOOPBACK_DEV: "1",
    } as unknown as GatewayEnv);
    expect(withAllowed.size).toBe(1);
    expect(withAllowed.has("media.viapost.net")).toBe(true);
    expect(withAllowed.has("127.0.0.1")).toBe(false);
    expect(withAllowed.has("localhost")).toBe(false);
    expect(withAllowed.has("::1")).toBe(false);
    expect(withAllowed.has("[::1]")).toBe(false);

    // Default branch (no MEDIA_ALLOWED_HOSTNAMES): publicHostname fallback
    // is likewise unaffected by the flag.
    const withDefault = allowedHostnames({
      MEDIA_ALLOW_LOOPBACK_DEV: "1",
    } as unknown as GatewayEnv);
    expect([...withDefault]).toEqual(["media.viapost.net"]);
  });
});
