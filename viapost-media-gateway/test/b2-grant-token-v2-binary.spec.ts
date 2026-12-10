// B2: 68-byte binary U-02 grant-token profile.
// Spec: docs/superpowers/specs/2026-12-10-media-renewal-contract-design.md
// Layout: version(1)@0 | kid uint16be(2)@1 | accessType(1)@3 | userUuid(16)@4
//         | grantUuid(16)@20 | HMAC-SHA256 tag(32)@36  => 68 bytes / 91 chars.
// MAC input: LP(ASCII domain) || header36 || LP(audienceASCII) || LP(filenameUTF8)
//            LP(x) = uint16be(byteLen) || x. Filename is NOT in the token; it is
//            bound via the MAC and supplied to verify as the raw URL segment.
import { describe, it, expect } from "vitest";
import {
  signTokenV2,
  verifyTokenV2,
  decodeGrantTokenV2,
  encodeCanonicalFilenameSegment,
  decodeCanonicalFilenameSegment,
  isValidV2Filename,
  isCanonicalV2Audience,
  parseCanonicalKid,
  V2_TOKEN_FORMAT_VERSION,
  V2_TOKEN_BYTE_LENGTH,
  V2_TOKEN_TEXT_LENGTH,
  V2_HEADER_BYTE_LENGTH,
  V2_ACCESS_DASHBOARD_PREVIEW,
  V2_ACCESS_PROVIDER_FETCH,
  type V2TokenPayload,
} from "../src/crypto/grant-token-v2";
import { base64UrlDecode, base64UrlEncode } from "../src/crypto/base64url";
import { hmacBytes } from "../src/crypto/hash";

const SECRET = "b2-test-secret-at-least-32-bytes-long-0000000001";
const AUDIENCE = "media.viapost.net";
const USER = "550e8400-e29b-41d4-a716-446655440000";
const GRANT = "660e8400-e29b-41d4-a716-446655440001";
const KID = 258; // >255: exercises uint16be

function payload(partial: Partial<V2TokenPayload> = {}): V2TokenPayload {
  return {
    userUuid: USER,
    grantId: GRANT,
    filename: "clip.mp4",
    keyId: KID,
    accessType: V2_ACCESS_DASHBOARD_PREVIEW,
    ...partial,
  };
}
const KEYS = [{ id: KID, secret: SECRET }];

/** Independent spec-side MAC (does not call production framing helpers). */
async function specMac(secret: string, header36: Uint8Array, audience: string, filenameUtf8: Uint8Array) {
  const lp = (b: Uint8Array) => {
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xff;
    out[1] = b.length & 0xff;
    out.set(b, 2);
    return out;
  };
  const enc = new TextEncoder();
  const parts = [lp(enc.encode("viapost-media-grant-token-v2")), header36, lp(enc.encode(audience)), lp(filenameUtf8)];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const input = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { input.set(p, off); off += p.length; }
  return hmacBytes(secret, input);
}

function headerHex(userHex: string, grantHex: string, kid = KID, access = 1, version = 2) {
  const kidHex = kid.toString(16).padStart(4, "0");
  return [version.toString(16).padStart(2, "0"), kidHex, access.toString(16).padStart(2, "0"), userHex, grantHex].join("");
}
const USER_HEX = "550e8400e29b41d4a716446655440000";
const GRANT_HEX = "660e8400e29b41d4a716446655440001";

async function craftToken(headerHexStr: string, audience = AUDIENCE, filename = "clip.mp4") {
  const header = new Uint8Array(headerHexStr.length / 2);
  for (let i = 0; i < header.length; i++) header[i] = parseInt(headerHexStr.slice(i * 2, i * 2 + 2), 16);
  const tag = await specMac(SECRET, header, audience, new TextEncoder().encode(filename));
  const blob = new Uint8Array(68);
  blob.set(header, 0);
  blob.set(tag, 36);
  return base64UrlEncode(blob);
}

describe("B2 binary layout", () => {
  it("constants pin 68 bytes / 36 header / 91 chars / version 2", () => {
    expect(V2_TOKEN_FORMAT_VERSION).toBe(2);
    expect(V2_TOKEN_BYTE_LENGTH).toBe(68);
    expect(V2_HEADER_BYTE_LENGTH).toBe(36);
    expect(V2_TOKEN_TEXT_LENGTH).toBe(91);
  });

  it("exact field offsets: version@0 kidBE@1 access@3 user@4 grant@20 tag@36", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    expect(token.length).toBe(91);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/); // unpadded base64url
    const b = base64UrlDecode(token);
    expect(b.length).toBe(68);
    expect(b[0]).toBe(0x02);
    expect(b[1]).toBe(0x01); // 258 = 0x0102 big-endian
    expect(b[2]).toBe(0x02);
    expect(b[3]).toBe(V2_ACCESS_DASHBOARD_PREVIEW);
  });

  it("UUID bytes are network order at offsets 4 and 20", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    const b = base64UrlDecode(token);
    const hex = (s: Uint8Array) => Array.from(s).map((x) => x.toString(16).padStart(2, "0")).join("");
    expect(hex(b.slice(4, 20))).toBe(USER_HEX);
    expect(hex(b.slice(20, 36))).toBe(GRANT_HEX);
    // tag is the last 32 bytes
    expect(b.slice(36).length).toBe(32);
  });

  it("known-answer: tag equals independently computed spec MAC over header36", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    const b = base64UrlDecode(token);
    const expectedTag = await specMac(SECRET, b.slice(0, 36), AUDIENCE, new TextEncoder().encode("clip.mp4"));
    expect(Array.from(b.slice(36))).toEqual(Array.from(expectedTag));
    // And a fully crafted header yields the identical token (deterministic).
    expect(await craftToken(headerHex(USER_HEX, GRANT_HEX))).toBe(token);
    // Hard-coded known-answer vector, cross-checked against an independent
    // Node crypto computation of the same spec framing (kid=258, dashboard,
    // audience media.viapost.net, filename clip.mp4).
    expect(token).toBe("AgECAVUOhADim0HUpxZEZlVEAABmDoQA4ptB1KcWRGZVRAABAner7eyGjmcv_QMjt5VDvKl7b8Mob4ic9995Owy_eTI");
  });

  it("decodeGrantTokenV2 parses header without auth", async () => {
    const token = await signTokenV2(SECRET, KID, payload({ accessType: V2_ACCESS_PROVIDER_FETCH }), AUDIENCE);
    expect(decodeGrantTokenV2(token)).toEqual({
      formatVersion: 2, keyId: KID, accessType: V2_ACCESS_PROVIDER_FETCH, userUuid: USER, grantId: GRANT,
    });
    expect(decodeGrantTokenV2("not-a-token!!")).toBeNull();
    expect(decodeGrantTokenV2(token + "=")).toBeNull();
  });
});

describe("B2 round-trip + audience/access binding", () => {
  it("round-trips both access types with exact canonical filename", async () => {
    for (const accessType of [V2_ACCESS_DASHBOARD_PREVIEW, V2_ACCESS_PROVIDER_FETCH] as const) {
      const p = payload({ accessType });
      const token = await signTokenV2(SECRET, KID, p, AUDIENCE);
      const locked = await verifyTokenV2(token, KEYS, AUDIENCE, encodeCanonicalFilenameSegment(p.filename), accessType);
      expect(locked).toEqual({ ok: true, payload: p });
    }
  });

  it("multibyte filename round-trips via canonical segment", async () => {
    const p = payload({ filename: "héllo 방송.mp4" });
    const segment = encodeCanonicalFilenameSegment(p.filename);
    expect(segment).toBe("h%C3%A9llo%20%EB%B0%A9%EC%86%A1.mp4");
    const token = await signTokenV2(SECRET, KID, p, AUDIENCE);
    expect(await verifyTokenV2(token, KEYS, AUDIENCE, segment)).toEqual({ ok: true, payload: p });
  });

  it("wrong audience rejected; uppercase/port/trailing-dot audience invalid at sign", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    expect((await verifyTokenV2(token, KEYS, "other.viapost.net", "clip.mp4")).ok).toBe(false);
    expect((await verifyTokenV2(token, KEYS, "MEDIA.VIAPOST.NET", "clip.mp4")).ok).toBe(false);
    await expect(signTokenV2(SECRET, KID, payload(), "https://media.viapost.net:443/")).rejects.toThrow();
    await expect(signTokenV2(SECRET, KID, payload(), "media.viapost.net.")).rejects.toThrow();
  });

  it("audience validator: lowercase hostname only", () => {
    expect(isCanonicalV2Audience("media.viapost.net")).toBe(true);
    expect(isCanonicalV2Audience("a-b.example-1.com")).toBe(true);
    for (const bad of ["", "MEDIA.net", "-bad.net", "bad-.net", "a..b", "a_b.net", "a.net:443", "a.net.", "https://a.net", "a.net/path", "é.net"])
      expect(isCanonicalV2Audience(bad), bad).toBe(false);
  });

  it("wrong expected access type rejected even with valid MAC", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    const res = await verifyTokenV2(token, KEYS, AUDIENCE, "clip.mp4", V2_ACCESS_PROVIDER_FETCH);
    expect(res).toEqual({ ok: false, reason: "ACCESS_TYPE_MISMATCH" });
  });

  it("valid-MAC access-mismatch crafting cannot pass expected-access check", async () => {
    // Token genuinely minted as Provider Fetch; dashboard-expecting caller rejects.
    const token = await craftToken(headerHex(USER_HEX, GRANT_HEX, KID, V2_ACCESS_PROVIDER_FETCH));
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "clip.mp4", V2_ACCESS_PROVIDER_FETCH)).ok).toBe(true);
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "clip.mp4", V2_ACCESS_DASHBOARD_PREVIEW)).ok).toBe(false);
  });
});

describe("B2 rejection matrix", () => {
  it("any single tampered byte rejected (version/kid/access/uuid/tag sweeps)", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    const orig = base64UrlDecode(token);
    for (const off of [0, 1, 2, 3, 4, 19, 20, 35, 36, 67]) {
      const mutated = new Uint8Array(orig);
      mutated[off] ^= 0xff;
      const res = await verifyTokenV2(base64UrlEncode(mutated), KEYS, AUDIENCE, "clip.mp4");
      expect(res.ok, `offset ${off}`).toBe(false);
    }
  });

  it("wrong length / padding / trailing-bit / alphabet defects rejected", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    expect((await verifyTokenV2(token.slice(0, -1), KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    expect((await verifyTokenV2(token + "A", KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    expect((await verifyTokenV2(token + "=", KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    expect((await verifyTokenV2(token.slice(0, 10) + "+" + token.slice(11), KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    // Alternate trailing bits in final char: flip low bits that carry no payload bits.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = alphabet.indexOf(token[token.length - 1]!);
    const alt = token.slice(0, -1) + alphabet[lastIdx ^ 1]!;
    if (alt !== token) expect((await verifyTokenV2(alt, KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    expect(base64UrlEncode(base64UrlDecode(token))).toBe(token); // control: canonical re-encode is identity
  });

  it("unknown/revoked (absent) kid and kid 0 rejected", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    expect(await verifyTokenV2(token, [{ id: 999, secret: SECRET }], AUDIENCE, "clip.mp4")).toEqual({ ok: false, reason: "UNKNOWN_SIGNING_KEY" });
    expect(await verifyTokenV2(token, [], AUDIENCE, "clip.mp4")).toEqual({ ok: false, reason: "UNKNOWN_SIGNING_KEY" });
    const zeroKid = await craftToken(headerHex(USER_HEX, GRANT_HEX, 0, 1));
    expect((await verifyTokenV2(zeroKid, [{ id: 0, secret: SECRET }], AUDIENCE, "clip.mp4")).ok).toBe(false);
    await expect(signTokenV2(SECRET, 0, payload({ keyId: 0 }), AUDIENCE)).rejects.toThrow();
    await expect(signTokenV2(SECRET, 65536, payload({ keyId: 65536 }), AUDIENCE)).rejects.toThrow();
  });

  it("unknown version and unknown access type rejected (even with valid MAC)", async () => {
    const v3 = await craftToken(headerHex(USER_HEX, GRANT_HEX, KID, 1, 3));
    expect(await verifyTokenV2(v3, KEYS, AUDIENCE, "clip.mp4")).toEqual({ ok: false, reason: "UNSUPPORTED_FORMAT_VERSION" });
    const badAccess = await craftToken(headerHex(USER_HEX, GRANT_HEX, KID, 9));
    expect(await verifyTokenV2(badAccess, KEYS, AUDIENCE, "clip.mp4")).toEqual({ ok: false, reason: "UNSUPPORTED_ACCESS_TYPE" });
  });

  it("nil UUIDs rejected at verify even with valid MAC; non-v4 UUIDs accepted", async () => {
    const nilUser = await craftToken(headerHex("00000000000000000000000000000000", GRANT_HEX));
    expect((await verifyTokenV2(nilUser, KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    const nilGrant = await craftToken(headerHex(USER_HEX, "00000000000000000000000000000000"));
    expect((await verifyTokenV2(nilGrant, KEYS, AUDIENCE, "clip.mp4")).ok).toBe(false);
    // Non-v4 (version nibble 1, variant 0) must verify: generation version not enforced.
    const nonV4 = await signTokenV2(SECRET, KID, payload({ userUuid: "550e8400-e29b-11d4-0716-446655440000" }), AUDIENCE);
    expect((await verifyTokenV2(nonV4, KEYS, AUDIENCE, "clip.mp4")).ok).toBe(true);
  });

  it("non-canonical UUID text / nil rejected at sign; kid 65535 accepted", async () => {
    await expect(signTokenV2(SECRET, KID, payload({ userUuid: USER.toUpperCase() }), AUDIENCE)).rejects.toThrow();
    await expect(signTokenV2(SECRET, KID, payload({ grantId: "00000000-0000-0000-0000-000000000000" }), AUDIENCE)).rejects.toThrow();
    await expect(signTokenV2(SECRET, KID, payload({ grantId: "660e8400e29b41d4a716446655440001" }), AUDIENCE)).rejects.toThrow();
    const t = await signTokenV2(SECRET, 65535, payload({ keyId: 65535 }), AUDIENCE);
    expect((await verifyTokenV2(t, [{ id: 65535, secret: SECRET }], AUDIENCE, "clip.mp4")).ok).toBe(true);
  });

  it("canonical kid text parser rejects 0, 001, 65536, non-decimal", () => {
    expect(parseCanonicalKid("1")).toBe(1);
    expect(parseCanonicalKid("65535")).toBe(65535);
    expect(parseCanonicalKid("258")).toBe(258);
    for (const bad of ["0", "001", "01", "65536", "", " 1", "1 ", "+1", "0x10", "1.0"]) expect(parseCanonicalKid(bad), bad).toBeNull();
  });
});

describe("B2 canonical filename/segment rules", () => {
  it("segment encode leaves only unreserved literal, uppercase-hex encodes rest", () => {
    expect(encodeCanonicalFilenameSegment("AZaz09-._~")).toBe("AZaz09-._~");
    expect(encodeCanonicalFilenameSegment("a b%c.mp4")).toBe("a%20b%25c.mp4");
    expect(decodeCanonicalFilenameSegment("a%20b%25c.mp4")).toBe("a b%c.mp4");
  });

  it("decode requires canonical re-encode equality (lowercase hex, raw specials rejected)", () => {
    expect(decodeCanonicalFilenameSegment("a%2fb.mp4")).toBeNull(); // lowercase hex (also decodes to slash)
    expect(decodeCanonicalFilenameSegment("a%2Fb.mp4")).toBeNull(); // decodes to slash -> invalid filename
    expect(decodeCanonicalFilenameSegment("a b.mp4")).toBeNull(); // raw space must be %20
    expect(decodeCanonicalFilenameSegment("a+b.mp4")).toBeNull(); // '+' must be %2B in canonical segment
    expect(decodeCanonicalFilenameSegment("a%2Bb.mp4")).toBe("a+b.mp4");
  });

  it("%252F is valid only for issued literal %2F filename", async () => {
    expect(decodeCanonicalFilenameSegment("%252F")).toBe("%2F");
    const p = payload({ filename: "%2F" });
    const token = await signTokenV2(SECRET, KID, p, AUDIENCE);
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "%252F")).ok).toBe(true);
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "%2F")).ok).toBe(false); // decodes to slash
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "%2f")).ok).toBe(false);
  });

  it("wrong filename (valid segment, different name) rejected by MAC", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "other.mp4")).ok).toBe(false);
    expect((await verifyTokenV2(token, KEYS, AUDIENCE, "CLIP.mp4")).ok).toBe(false); // no case folding
  });

  it("encoded dot segments rejected", async () => {
    const token = await signTokenV2(SECRET, KID, payload(), AUDIENCE);
    for (const seg of [".", "..", "%2E", "%2E%2E", "%2e%2e"]) {
      expect((await verifyTokenV2(token, KEYS, AUDIENCE, seg)).ok, seg).toBe(false);
      expect(decodeCanonicalFilenameSegment(seg), seg).toBeNull();
    }
  });

  it("filename validity: length 1..255 bytes, no controls/slash/backslash/surrogates", () => {
    expect(isValidV2Filename("a".repeat(255))).toBe(true);
    expect(isValidV2Filename("a".repeat(256))).toBe(false);
    expect(isValidV2Filename("é".repeat(127))).toBe(true); // 254 bytes
    expect(isValidV2Filename("é".repeat(128))).toBe(false); // 256 bytes
    expect(isValidV2Filename("")).toBe(false);
    expect(isValidV2Filename("a/b")).toBe(false);
    expect(isValidV2Filename("a\\b")).toBe(false);
    expect(isValidV2Filename("a\u0000b")).toBe(false);
    expect(isValidV2Filename("a\u007Fb")).toBe(false);
    expect(isValidV2Filename("\uD800x")).toBe(false); // lone surrogate
    expect(isValidV2Filename("\uDC00")).toBe(false);
    expect(isValidV2Filename(".")).toBe(false);
    expect(isValidV2Filename("..")).toBe(false);
    expect(isValidV2Filename("...")).toBe(true);
  });

  it("malformed UTF-8 in segment rejected", () => {
    expect(decodeCanonicalFilenameSegment("%FF.mp4")).toBeNull();
    expect(decodeCanonicalFilenameSegment("%C3%28.mp4")).toBeNull();
  });
});
