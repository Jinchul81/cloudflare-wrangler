// Slice 235 — D-REVOKE Option A T2 (Slice 227 plan): direct-DO pins for
// the singleton RevocationStoreDO (KID revocation store).
//
// Pins (Slice 227 T2 step 1):
//   - isKeyRevoked(7) is false initially
//   - revokeKey(7) -> isKeyRevoked(7) is true
//   - repeat revokeKey(7) is idempotent (still true, no throw)
//   - isKeyRevoked(8) is still false (selectivity at the store level)
//
// Driven via env.REVOCATION_STORE.getByName("global") cast through
// unknown (the singleton name is the DO's global-by-construction
// identity). Before T2 lands the binding, this file REDs by absence
// (namespace undefined / stub call throws) — recorded as RED-by-absence.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type RevocationStoreStub = {
  revokeKey(keyId: number): Promise<{ revoked: true }>;
  isKeyRevoked(keyId: number): Promise<boolean>;
};

function revocationStoreStub(): RevocationStoreStub {
  const namespace = (
    env as unknown as {
      REVOCATION_STORE?: { getByName(name: string): RevocationStoreStub };
    }
  ).REVOCATION_STORE;
  expect(namespace).toBeDefined();
  return namespace!.getByName("global");
}

describe("Slice 235 RevocationStoreDO direct pins (T2)", () => {
  it(
    "isKeyRevoked(7) false initially -> revokeKey(7) -> true; repeat idempotent; isKeyRevoked(8) still false",
    async () => {
      const stub = revocationStoreStub();
      expect(typeof stub.isKeyRevoked).toBe("function");
      expect(typeof stub.revokeKey).toBe("function");
      expect(await stub.isKeyRevoked(7)).toBe(false);
      expect(await stub.revokeKey(7)).toEqual({ revoked: true });
      expect(await stub.isKeyRevoked(7)).toBe(true);
      expect(await stub.revokeKey(7)).toEqual({ revoked: true });
      expect(await stub.isKeyRevoked(7)).toBe(true);
      expect(await stub.isKeyRevoked(8)).toBe(false);
    },
    60_000,
  );
});
