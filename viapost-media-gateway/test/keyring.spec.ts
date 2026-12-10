import { describe, it, expect } from "vitest";
import { backendKeyring, signingKeyring, lookupKeys } from "../src/crypto/keyring";
import { grantLookupFingerprint } from "../src/crypto/fingerprint";

describe("keyring rotation contract", () => {
  it("backend keyring parses JSON map and single-secret fallback", () => {
    expect(backendKeyring({ BACKEND_HMAC_KEYRING: JSON.stringify({ k1: "s1", k2: "s2" }) }).get("k2")).toBe("s2");
    expect(backendKeyring({ BACKEND_HMAC_SECRET: "only", BACKEND_KEY_ID: "prod" }).get("prod")).toBe("only");
  });

  it("signing keyring parses numeric keyIds and ignores invalid ones", () => {
    // B8: bound widened to uint16 — 300 is now valid; 0 and 65536 stay invalid.
    const keys = signingKeyring({ GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 3: "a", 300: "uint16", 0: "zero", 65536: "too-big", "x": "gone" }) });
    expect(keys.map((k) => k.id)).toEqual([3, 300]);
  });

  it("lookup keyring: multi-key returns every secret, single secret defaults to id 1", () => {
    const multi = lookupKeys({ GRANT_LOOKUP_KEYRING: JSON.stringify({ 1: "k1", 2: "k2" }) });
    expect(multi).toEqual([{ id: "1", secret: "k1" }, { id: "2", secret: "k2" }]);
    expect(lookupKeys({ GRANT_LOOKUP_KEY: "solo" })).toEqual([{ id: "1", secret: "solo" }]);
  });

  it("lookup across rotation: old and new secrets both reproduce their fingerprint", async () => {
    // A fingerprint created before rotation must still be findable with the new ring containing the old key.
    const oldSecret = "lookup-old-secret-at-least-32-bytes-long-0001";
    const newSecret = "lookup-new-secret-at-least-32-bytes-long-0002";
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const oldFp = await grantLookupFingerprint(oldSecret, uuid);
    const newFp = await grantLookupFingerprint(newSecret, uuid);
    expect(oldFp).not.toBe(newFp);

    // Reproduce: with ring {1: old, 2: new}, either fingerprint resolves via lookupKeys order-independently.
    const ring = lookupKeys({ GRANT_LOOKUP_KEYRING: JSON.stringify({ 2: newSecret, 1: oldSecret }) });
    expect(ring.map((k) => k.id)).toEqual(expect.arrayContaining(["1", "2"]));
    const matched: boolean[] = [];
    for (const { secret } of ring) {
      const fp = await grantLookupFingerprint(secret, uuid);
      matched.push(fp === oldFp || fp === newFp);
    }
    expect(matched.every(Boolean)).toBe(true);
  });

  it("empty keyring throws", () => {
    expect(() => lookupKeys({})).toThrow();
    expect(() => lookupKeys({ GRANT_LOOKUP_KEY: "" })).toThrow();
  });
});
