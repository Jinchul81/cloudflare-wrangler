import { describe, it, expect } from "vitest";
import { backendKeyring, signingKeyring } from "../src/crypto/keyring";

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
});
