// V2 grant URL token — 68-byte binary U-02 profile.
// Spec: docs/superpowers/specs/2026-12-10-media-renewal-contract-design.md
// Layout (68 bytes, token text = 91-char unpadded canonical Base64URL):
//   [0]    format version 0x02
//   [1..3] KID, unsigned big-endian uint16 (0 reserved; textual form is
//          canonical decimal 1..65535, e.g. "001" is invalid)
//   [3]    access type: 0x01 Dashboard Preview, 0x02 Provider Fetch
//   [4..20]  owner UUID, network byte order (nil rejected; no version enforced)
//   [20..36] grant UUID, network byte order (nil rejected)
//   [36..68] full HMAC-SHA256 tag
// Filename is NOT carried in the token. MAC input (authenticated framing):
//   LP(ASCII "viapost-media-grant-token-v2") || header36 || LP(audience)
//     || LP(filenameUTF8),  LP(x) = uint16be(byteLength(x)) || x
// Audience is the single configured lowercase ASCII hostname (no scheme,
// port, or trailing dot). Verification takes the raw URL filename segment,
// decodes it once, and requires canonical re-encoding equality.
import { assertSecret, constantTimeEqual, bytesToHex, hmacBytes } from "./hash";
import { base64UrlEncode, base64UrlDecode } from "./base64url";

export const V2_TOKEN_FORMAT_VERSION = 2;
export const V2_TOKEN_DOMAIN_SEPARATOR = "viapost-media-grant-token-v2";
export const V2_HEADER_BYTE_LENGTH = 36;
export const V2_TAG_BYTE_LENGTH = 32;
export const V2_TOKEN_BYTE_LENGTH = 68;
export const V2_TOKEN_TEXT_LENGTH = 91;
export const V2_ACCESS_DASHBOARD_PREVIEW = 1;
export const V2_ACCESS_PROVIDER_FETCH = 2;

export type V2AccessType =
  | typeof V2_ACCESS_DASHBOARD_PREVIEW
  | typeof V2_ACCESS_PROVIDER_FETCH;

export interface V2TokenPayload {
  userUuid: string;
  grantId: string;
  filename: string;
  keyId: number;
  accessType: V2AccessType;
}

/** Legacy V1 routing shape; a V2 token never carries these fields. */
export interface V2RoutingPayload {
  deliveryVersion: number;
  shardId: number;
  groupId: number;
  uuid: string;
}

const enc = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function lp(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 0xffff) throw new Error("length-prefixed field too long");
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

// --- UUID text <-> bytes --------------------------------------------------
const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** Canonical lowercase hyphenated UUID text, non-nil. Version/variant not enforced. */
export function isCanonicalUuidText(value: unknown): value is string {
  return typeof value === "string" && LOWER_UUID_RE.test(value) && value !== NIL_UUID;
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isNilBytes(bytes: Uint8Array): boolean {
  return bytes.every((b) => b === 0);
}

// --- KID / audience --------------------------------------------------------
/** Canonical decimal KID text: 1..65535, no leading zeros/sign/space. */
export function parseCanonicalKid(text: string): number | null {
  if (typeof text !== "string" || !/^[1-9][0-9]*$/.test(text)) return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function isValidKid(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;
}

const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Single configured audience: lowercase ASCII hostname, no scheme/port/trailing dot. */
export function isCanonicalV2Audience(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 253) return false;
  if (/[^\x00-\x7f]/.test(value)) return false;
  return value.split(".").every((label) => LABEL_RE.test(label));
}

// --- Filename --------------------------------------------------------------
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Issued filename validity: UTF-8 byte length 1..255, no normalization or
 * case folding; reject controls, slash, backslash, dot segments, surrogates.
 */
export function isValidV2Filename(filename: unknown): filename is string {
  if (typeof filename !== "string" || filename.length === 0) return false;
  if (hasLoneSurrogate(filename)) return false;
  if (filename === "." || filename === "..") return false;
  for (const ch of filename) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x1f || cp === 0x7f || ch === "/" || ch === "\\") return false;
  }
  const len = enc.encode(filename).byteLength;
  return len >= 1 && len <= 255;
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/** Canonical single URL segment: only unreserved ASCII literal, all other
 *  UTF-8 bytes percent-encoded with uppercase hex. Throws on invalid filename. */
export function encodeCanonicalFilenameSegment(filename: string): string {
  if (!isValidV2Filename(filename)) throw new Error("invalid V2 filename");
  let out = "";
  for (const b of enc.encode(filename)) {
    const ch = String.fromCharCode(b);
    out += b < 0x80 && UNRESERVED.test(ch)
      ? ch
      : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** Decode a raw segment once; require valid filename and canonical
 *  re-encoding equality. Returns the filename, or null on any defect. */
export function decodeCanonicalFilenameSegment(segment: unknown): string | null {
  if (typeof segment !== "string" || segment.length === 0) return null;
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "%") {
      const hex = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      const code = ch.charCodeAt(0);
      if (code > 0x7f) return null; // non-ASCII must arrive percent-encoded
      bytes.push(code);
    }
  }
  let filename: string;
  try {
    filename = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
  if (!isValidV2Filename(filename)) return null;
  // Canonical re-encoding equality rejects lowercase hex, raw specials,
  // and unnecessary escapes (e.g. %41 for "A").
  return encodeCanonicalFilenameSegment(filename) === segment ? filename : null;
}

// --- MAC -------------------------------------------------------------------
function macInput(header36: Uint8Array, audience: string, filenameBytes: Uint8Array): Uint8Array {
  return concat([
    lp(enc.encode(V2_TOKEN_DOMAIN_SEPARATOR)),
    header36,
    lp(enc.encode(audience)),
    lp(filenameBytes),
  ]);
}

function buildHeader(p: V2TokenPayload): Uint8Array {
  const header = new Uint8Array(V2_HEADER_BYTE_LENGTH);
  header[0] = V2_TOKEN_FORMAT_VERSION;
  header[1] = (p.keyId >> 8) & 0xff;
  header[2] = p.keyId & 0xff;
  header[3] = p.accessType;
  header.set(uuidToBytes(p.userUuid), 4);
  header.set(uuidToBytes(p.grantId), 20);
  return header;
}

export function isV2TokenPayload(value: unknown): value is V2TokenPayload {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    isCanonicalUuidText(p.userUuid) &&
    isCanonicalUuidText(p.grantId) &&
    isValidV2Filename(p.filename) &&
    isValidKid(p.keyId) &&
    (p.accessType === V2_ACCESS_DASHBOARD_PREVIEW || p.accessType === V2_ACCESS_PROVIDER_FETCH)
  );
}

export async function signTokenV2(
  secret: string,
  keyId: number,
  payload: V2TokenPayload,
  audience: string,
): Promise<string> {
  assertSecret(secret, "GRANT_URL_SIGNING_KEYRING");
  if (!isValidKid(keyId)) throw new Error("invalid V2 key id");
  if (!isV2TokenPayload(payload)) throw new Error("invalid V2 token payload");
  if (payload.keyId !== keyId) throw new Error("V2 payload keyId does not match signing key id");
  if (!isCanonicalV2Audience(audience)) throw new Error("invalid V2 audience");
  // Validate the canonical segment round-trips (also pins encodable filename).
  encodeCanonicalFilenameSegment(payload.filename);
  const header = buildHeader(payload);
  const tag = await hmacBytes(secret, macInput(header, audience, enc.encode(payload.filename)));
  const blob = new Uint8Array(V2_TOKEN_BYTE_LENGTH);
  blob.set(header, 0);
  blob.set(tag, V2_HEADER_BYTE_LENGTH);
  return base64UrlEncode(blob);
}

export interface DecodedV2Header {
  formatVersion: number;
  keyId: number;
  accessType: number;
  userUuid: string;
  grantId: string;
}

/** Parse (without authenticating) the 68-byte header. Null on any format
 *  defect incl. non-canonical Base64URL. Never trust without verifyTokenV2. */
export function decodeGrantTokenV2(token: string): DecodedV2Header | null {
  const bytes = parseCanonicalTokenText(token);
  if (!bytes) return null;
  return {
    formatVersion: bytes[0]!,
    keyId: (bytes[1]! << 8) | bytes[2]!,
    accessType: bytes[3]!,
    userUuid: bytesToUuid(bytes.slice(4, 20)),
    grantId: bytesToUuid(bytes.slice(20, 36)),
  };
}

function parseCanonicalTokenText(token: unknown): Uint8Array | null {
  if (typeof token !== "string" || token.length !== V2_TOKEN_TEXT_LENGTH) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null; // unpadded Base64URL alphabet
  let bytes: Uint8Array;
  try {
    bytes = base64UrlDecode(token);
  } catch {
    return null;
  }
  if (bytes.length !== V2_TOKEN_BYTE_LENGTH) return null;
  // Re-encode equality rejects alternate trailing bits in the final char.
  return base64UrlEncode(bytes) === token ? bytes : null;
}

export type V2VerifyReason =
  | "MALFORMED_TOKEN"
  | "INVALID_AUDIENCE"
  | "INVALID_FILENAME"
  | "UNSUPPORTED_FORMAT_VERSION"
  | "UNSUPPORTED_ACCESS_TYPE"
  | "UNKNOWN_SIGNING_KEY"
  | "INVALID_SIGNATURE"
  | "MALFORMED_PAYLOAD"
  | "ACCESS_TYPE_MISMATCH";

export type V2VerifyResult =
  | { ok: true; payload: V2TokenPayload }
  | { ok: false; reason: V2VerifyReason };

export async function verifyTokenV2(
  token: string,
  keys: { id: number; secret: string }[],
  audience: string,
  filenameSegment: string,
  expectedAccessType?: V2AccessType,
): Promise<V2VerifyResult> {
  const bytes = parseCanonicalTokenText(token);
  if (!bytes) return { ok: false, reason: "MALFORMED_TOKEN" };
  if (!isCanonicalV2Audience(audience)) return { ok: false, reason: "INVALID_AUDIENCE" };
  const filename = decodeCanonicalFilenameSegment(filenameSegment);
  if (filename === null) return { ok: false, reason: "INVALID_FILENAME" };
  if (bytes[0] !== V2_TOKEN_FORMAT_VERSION) return { ok: false, reason: "UNSUPPORTED_FORMAT_VERSION" };
  const accessType = bytes[3]!;
  if (accessType !== V2_ACCESS_DASHBOARD_PREVIEW && accessType !== V2_ACCESS_PROVIDER_FETCH) {
    return { ok: false, reason: "UNSUPPORTED_ACCESS_TYPE" };
  }
  const keyId = (bytes[1]! << 8) | bytes[2]!;
  if (keyId === 0) return { ok: false, reason: "UNKNOWN_SIGNING_KEY" };
  const key = keys.find((k) => k.id === keyId);
  if (!key) return { ok: false, reason: "UNKNOWN_SIGNING_KEY" };
  assertSecret(key.secret, "GRANT_URL_SIGNING_KEYRING");
  const header = bytes.slice(0, V2_HEADER_BYTE_LENGTH);
  const expectedTag = await hmacBytes(key.secret, macInput(header, audience, enc.encode(filename)));
  const receivedHex = bytesToHex(bytes.slice(V2_HEADER_BYTE_LENGTH));
  if (!constantTimeEqual(receivedHex, bytesToHex(expectedTag))) {
    return { ok: false, reason: "INVALID_SIGNATURE" };
  }
  // Authenticated from here on.
  const userBytes = bytes.slice(4, 20);
  const grantBytes = bytes.slice(20, 36);
  if (isNilBytes(userBytes) || isNilBytes(grantBytes)) return { ok: false, reason: "MALFORMED_PAYLOAD" };
  if (expectedAccessType !== undefined && accessType !== expectedAccessType) {
    return { ok: false, reason: "ACCESS_TYPE_MISMATCH" };
  }
  return {
    ok: true,
    payload: {
      userUuid: bytesToUuid(userBytes),
      grantId: bytesToUuid(grantBytes),
      filename,
      keyId,
      accessType: accessType as V2AccessType,
    },
  };
}
