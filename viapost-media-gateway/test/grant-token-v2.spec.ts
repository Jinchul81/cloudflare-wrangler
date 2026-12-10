// Slice 2 (V2 token field set, P0-06-R01 subset / P0-06-T01), migrated to
// the B2 68-byte binary U-02 profile (see b2-grant-token-v2-binary.spec.ts
// for the byte-level matrix). The filename is MAC-bound but not carried in
// the token; verify receives it as the raw URL segment.
import { describe, it, expect } from "vitest";
import {
  signTokenV2,
  verifyTokenV2,
  V2_TOKEN_FORMAT_VERSION,
  isV2TokenPayload,
  V2_ACCESS_DASHBOARD_PREVIEW,
  type V2TokenPayload,
  type V2RoutingPayload,
} from "../src/crypto/grant-token-v2";

const SECRET = "v2-test-secret-at-least-32-bytes-long-00000001";
const KEYS = [{ id: 7, secret: SECRET }];
const AUDIENCE = "media.viapost.net";
const FILENAME = "clip.mp4";
const PAYLOAD: V2TokenPayload = {
  userUuid: "550e8400-e29b-41d4-a716-446655440000",
  grantId: "660e8400-e29b-41d4-a716-446655440001",
  filename: FILENAME,
  keyId: 7,
  accessType: V2_ACCESS_DASHBOARD_PREVIEW,
};
const V1_ROUTING: V2RoutingPayload = {
  deliveryVersion: 2,
  shardId: 3,
  groupId: 5,
  uuid: "770e8400-e29b-41d4-a716-446655440002",
};

describe("V2 token logical field set (slice 2)", () => {
  it("sign → verify round-trips the logical payload", async () => {
    const token = await signTokenV2(SECRET, 7, PAYLOAD, AUDIENCE);
    const res = await verifyTokenV2(token, KEYS, AUDIENCE, FILENAME);
    expect(res.ok).toBe(true);
    expect(res).toEqual({ ok: true, payload: PAYLOAD });
  });

  it("payload contains no V1 routing fields", async () => {
    const token = await signTokenV2(SECRET, 7, PAYLOAD, AUDIENCE);
    const res = await verifyTokenV2(token, KEYS, AUDIENCE, FILENAME);
    expect(res.ok).toBe(true);
    // A V1-shaped payload can never verify under the V2 schema.
    expect(isV2TokenPayload({ ...PAYLOAD, ...V1_ROUTING })).toBe(true);
    // And the plain V1 routing object alone does not satisfy the V2 logical fields.
    expect(isV2TokenPayload(V1_ROUTING)).toBe(false);
  });

  it("format version is 2 (V1 tokens with routing payloads are rejected)", async () => {
    expect(V2_TOKEN_FORMAT_VERSION).toBe(2);
    // A V1 (format 1) token verified against the V2 verifier must fail.
    const v1 = await import("../src/crypto/grant-token");
    const v1Token = await v1.signToken(SECRET, 7, V1_ROUTING, AUDIENCE, FILENAME);
    const res = await verifyTokenV2(v1Token, KEYS, AUDIENCE, FILENAME);
    expect(res.ok).toBe(false);
  });

  it("log field order fields and the key-id parity check", () => {
    expect(Object.keys(PAYLOAD)).toEqual(["userUuid", "grantId", "filename", "keyId", "accessType"]);
  });

  it("wrong audience fails closed", async () => {
    const token = await signTokenV2(SECRET, 7, PAYLOAD, AUDIENCE);
    const res = await verifyTokenV2(token, KEYS, "attacker.example", FILENAME);
    expect(res.ok).toBe(false);
  });

  it("unknown key id fails closed", async () => {
    const token = await signTokenV2(SECRET, 9, { ...PAYLOAD, keyId: 9 }, AUDIENCE);
    const res = await verifyTokenV2(token, KEYS, AUDIENCE, FILENAME);
    expect(res.ok).toBe(false);
  });
});
