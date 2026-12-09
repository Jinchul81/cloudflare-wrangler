// Slice 249 — D-REVOKE Option A T5 (Slice 227 plan): revocation config
// values finalized, DEFAULT branch (env helpers, no settings catalog).
//
// Direct unit pins for the three env helpers in src/config.ts:
//   revocationPollBytes(env) -> REVOCATION_POLL_BYTES, default 1048576
//   revocationPollMs(env)    -> REVOCATION_POLL_MS,    default 1000
//   revocationGraceMs(env)   -> REVOCATION_GRACE_MS,   default 5000
// Values are Decision #1 of the Slice 227 plan (T5, lines 374-407):
// POLL_BYTES=1 MiB (1048576), POLL_MS=1000, GRACE_MS=5000, home = env-backed
// helpers via readPositiveInt — NOT the settings catalog (no revocation
// keys exist in src/config/settings-catalog.ts; verified by grep).
//
// Posture pinned here (readPositiveInt, config.ts:137-142):
//   - undefined or "" env value -> fallback default (no throw)
//   - valid positive safe integer string -> that integer
//   - 0, negative, non-integer, or non-numeric -> throws
//     `Invalid positive integer config: <value>` loudly (no silent fallback)
//
// HTTP consequence (documented, not pinned here, per plan T5 Step 1):
// a thrown error during predicate construction in src/index.ts propagates
// to the existing handleFetch catch — accepted fail-loud. Consumption is
// already per-request at predicate construction (index.ts:945 grace,
// :981-982 poll bytes/ms); this slice does not restructure it.
import { describe, it, expect } from "vitest";
import {
  readPositiveInt,
  revocationGraceMs,
  revocationPollBytes,
  revocationPollMs,
  type GatewayEnv,
} from "../src/config";

function envWith(partial: Record<string, string>): GatewayEnv {
  return partial as unknown as GatewayEnv;
}

describe("Slice 249 T5: revocation config defaults (Decision #1)", () => {
  it("revocationPollBytes defaults to exactly 1048576 (1 MiB)", () => {
    expect(revocationPollBytes(envWith({}))).toBe(1048576);
  });

  it("revocationPollMs defaults to exactly 1000", () => {
    expect(revocationPollMs(envWith({}))).toBe(1000);
  });

  it("revocationGraceMs defaults to exactly 5000", () => {
    expect(revocationGraceMs(envWith({}))).toBe(5000);
  });

  it("the default triple is exactly {1048576, 1000, 5000}", () => {
    const env = envWith({});
    expect({
      pollBytes: revocationPollBytes(env),
      pollMs: revocationPollMs(env),
      graceMs: revocationGraceMs(env),
    }).toEqual({ pollBytes: 1048576, pollMs: 1000, graceMs: 5000 });
  });
});

describe("Slice 249 T5: env override honored per helper", () => {
  it("revocationPollBytes honors REVOCATION_POLL_BYTES override", () => {
    expect(revocationPollBytes(envWith({ REVOCATION_POLL_BYTES: "2097152" }))).toBe(2097152);
  });

  it("revocationPollMs honors REVOCATION_POLL_MS override", () => {
    expect(revocationPollMs(envWith({ REVOCATION_POLL_MS: "250" }))).toBe(250);
  });

  it("revocationGraceMs honors REVOCATION_GRACE_MS override", () => {
    expect(revocationGraceMs(envWith({ REVOCATION_GRACE_MS: "7500" }))).toBe(7500);
  });

  it("overriding one var leaves the other two at their defaults", () => {
    const env = envWith({ REVOCATION_POLL_MS: "250" });
    expect(revocationPollBytes(env)).toBe(1048576);
    expect(revocationPollMs(env)).toBe(250);
    expect(revocationGraceMs(env)).toBe(5000);
  });

  it("smallest positive value 1 is accepted (boundary)", () => {
    expect(revocationPollMs(envWith({ REVOCATION_POLL_MS: "1" }))).toBe(1);
    expect(revocationGraceMs(envWith({ REVOCATION_GRACE_MS: "1" }))).toBe(1);
    expect(revocationPollBytes(envWith({ REVOCATION_POLL_BYTES: "1" }))).toBe(1);
  });
});

describe("Slice 249 T5: empty-string env falls back to default", () => {
  it("revocationPollBytes falls back on empty string", () => {
    expect(revocationPollBytes(envWith({ REVOCATION_POLL_BYTES: "" }))).toBe(1048576);
  });

  it("revocationPollMs falls back on empty string", () => {
    expect(revocationPollMs(envWith({ REVOCATION_POLL_MS: "" }))).toBe(1000);
  });

  it("revocationGraceMs falls back on empty string", () => {
    expect(revocationGraceMs(envWith({ REVOCATION_GRACE_MS: "" }))).toBe(5000);
  });
});

describe("Slice 249 T5: invalid values throw loudly via readPositiveInt posture", () => {
  const invalidValues = ["0", "-1", "1.5", "abc"] as const;

  for (const bad of invalidValues) {
    it(`revocationPollBytes throws on ${JSON.stringify(bad)}`, () => {
      expect(() => revocationPollBytes(envWith({ REVOCATION_POLL_BYTES: bad }))).toThrow(
        `Invalid positive integer config: ${bad}`,
      );
    });

    it(`revocationPollMs throws on ${JSON.stringify(bad)}`, () => {
      expect(() => revocationPollMs(envWith({ REVOCATION_POLL_MS: bad }))).toThrow(
        `Invalid positive integer config: ${bad}`,
      );
    });

    it(`revocationGraceMs throws on ${JSON.stringify(bad)}`, () => {
      expect(() => revocationGraceMs(envWith({ REVOCATION_GRACE_MS: bad }))).toThrow(
        `Invalid positive integer config: ${bad}`,
      );
    });
  }
});

describe("Slice 249 T5: underlying readPositiveInt contract", () => {
  it("returns fallback for undefined and empty string", () => {
    expect(readPositiveInt(undefined, 42)).toBe(42);
    expect(readPositiveInt("", 42)).toBe(42);
  });

  it("returns the parsed positive integer for a valid string", () => {
    expect(readPositiveInt("7", 42)).toBe(7);
  });

  it("throws on 0, negative, non-integer, and non-numeric strings", () => {
    for (const bad of ["0", "-3", "2.5", "xyz"] as const) {
      expect(() => readPositiveInt(bad, 42)).toThrow(`Invalid positive integer config: ${bad}`);
    }
  });
});
