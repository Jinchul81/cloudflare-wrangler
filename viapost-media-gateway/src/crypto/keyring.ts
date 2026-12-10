// Keyring parsing: JSON map of keyId → secret, or a single active key (id 1).
// Rotation: keep old signing keys in the ring until their grants expire.
// Emergency revocation (P0-06-R03): one consistent convention across all
// three direction keyrings — a companion env var per direction listing
// revoked key ids, comma-separated:
//   BACKEND_HMAC_REVOKED_KEY_IDS       (string ids, X-Viapost-Key-Id)
//   GRANT_URL_SIGNING_REVOKED_KEY_IDS  (numeric ids 1..65535)
//   GRANT_LOOKUP_REVOKED_KEY_IDS       (string ids)
// Revoked ids are excluded here, at the keyring layer, so downstream
// fail-closed paths are reused unchanged (UNKNOWN_SIGNING_KEY on grant
// verify, lookup miss / not-configured, backend secret-not-found ->
// INVALID_KEY_ID). A revoked key can therefore never be selected for
// signing either: grant issuance picks signingKeyring(env)[0] and lookup
// writes pick lookupActive(env) (first entry), both post-filter.

export interface KeyringEntry {
  id: string;
  secret: string;
}

function parseKeyring(raw: string | undefined, singleId: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, string>;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v.length > 0) map.set(k, v);
      }
      return map;
    } catch {
      // fall through to single-secret handling
    }
  }
  map.set(singleId ?? "1", raw);
  return map;
}

function parseRevokedKeyIds(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * F-06: signing-direction KID lists (`GRANT_URL_SIGNING_REVOKED_KEY_IDS` /
 * `GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS`) are compared against
 * `String(numericId)` in signingKeyring(), so a non-canonical entry such as
 * "01" must match KID 1. ASCII-digit entries are canonicalized via
 * `String(Number(entry))`; non-numeric entries pass through unchanged
 * (they simply never match a numeric signing id). Backend/lookup string-id
 * lists intentionally keep parseRevokedKeyIds semantics untouched.
 */
function parseCanonicalSigningKeyIds(raw: string | undefined): Set<string> {
  return new Set(
    [...parseRevokedKeyIds(raw)].map((s) => (/^\d+$/.test(s) ? String(Number(s)) : s)),
  );
}

/** Backend HMAC keyring keyed by X-Viapost-Key-Id. */
export function backendKeyring(env: {
  BACKEND_HMAC_KEYRING?: string;
  BACKEND_KEY_ID?: string;
  BACKEND_HMAC_SECRET?: string;
  BACKEND_HMAC_REVOKED_KEY_IDS?: string;
}): Map<string, string> {
  const map = parseKeyring(env.BACKEND_HMAC_KEYRING, env.BACKEND_KEY_ID);
  if (map.size === 0 && env.BACKEND_HMAC_SECRET && env.BACKEND_KEY_ID) {
    map.set(env.BACKEND_KEY_ID, env.BACKEND_HMAC_SECRET);
  }
  for (const id of parseRevokedKeyIds(env.BACKEND_HMAC_REVOKED_KEY_IDS)) map.delete(id);
  return map;
}

/**
 * Slice 43 (P0-19-R01 GAP from Slice 35): operator-only revoked-key
 * recognition for the BACKEND direction.
 *
 * `backendKeyring()` excludes revoked ids silently, so at the
 * `authenticate()` unknown-key branch a revoked id and a merely-unknown id
 * are the same `backendKeyring(env).get(keyId) === undefined`. This helper
 * re-derives the distinction for OPERATORS ONLY: it parses
 * BACKEND_HMAC_REVOKED_KEY_IDS with the exact same `parseRevokedKeyIds`
 * semantics `backendKeyring()` uses to exclude (trim per segment, empty
 * segments dropped) — no forked parsing. The incoming `keyId` is matched
 * exactly (never trimmed), mirroring `Map.get(keyId)` semantics.
 *
 * The HTTP response must NOT reflect this distinction: callers keep
 * receiving the byte-identical 401 INVALID_KEY_ID whether the id was
 * revoked or never existed (no revocation oracle). The distinction is
 * surfaced only as a structured log event at the emit site in
 * `authenticate()` (index.ts), which logs no keyId value.
 *
 * Scope: Backend direction only — it is the emergency-revocation cause
 * for internal signed endpoints (Slice 35 GAP row). The grant-token
 * directions (GRANT_URL_SIGNING_REVOKED_KEY_IDS /
 * GRANT_LOOKUP_REVOKED_KEY_IDS) are intentionally out of scope: their
 * 401 causes at the verify surface are multiple and indistinguishable
 * (UNKNOWN_SIGNING_KEY vs signature vs expiry), and grant presentation is
 * unauthenticated bearer traffic, so a trustworthy revocation-attempt
 * signal there needs its own design. That GAP remains open (documented
 * in the Slice 43 report).
 */
export function isBackendKeyRevoked(
  env: { BACKEND_HMAC_REVOKED_KEY_IDS?: string },
  keyId: string,
): boolean {
  return parseRevokedKeyIds(env.BACKEND_HMAC_REVOKED_KEY_IDS).has(keyId);
}

export interface SigningKey {
  id: number;
  secret: string;
  /** N2-A: retained for verification/reuse of already-issued grants only;
   *  never selected for fresh signing. From
   *  GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS (comma-separated, same parsing
   *  as the revoked list). */
  verifyOnly?: boolean;
}

/**
 * Grant URL signing keyring. GRANT_URL_SIGNING_KEYRING may be a JSON map
 * { "<keyId>": "<secret>" } or a single secret (active id from
 * GRANT_SIGNING_KEY_ID, default 1). Legacy GRANT_SIGNING_SECRET also works.
 */
export function signingKeyring(env: {
  GRANT_URL_SIGNING_KEYRING?: string;
  GRANT_SIGNING_KEY_ID?: string;
  GRANT_SIGNING_SECRET?: string;
  GRANT_URL_SIGNING_REVOKED_KEY_IDS?: string;
  GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS?: string;
}): SigningKey[] {
  const idFromEnv = env.GRANT_SIGNING_KEY_ID ? Number(env.GRANT_SIGNING_KEY_ID) : 1;
  // B8: KID bound widened to uint16 (1..65535; 0 reserved/rejected) so V2
  // binary tokens can use kids > 255. V1 tokens carry a uint8 KID byte and
  // signToken enforces its own bound there.
  const activeId = Number.isInteger(idFromEnv) && idFromEnv >= 1 && idFromEnv <= 65535 ? idFromEnv : 1;
  const raw = env.GRANT_URL_SIGNING_KEYRING ?? env.GRANT_SIGNING_SECRET;
  const revoked = parseCanonicalSigningKeyIds(env.GRANT_URL_SIGNING_REVOKED_KEY_IDS);
  const verifyOnly = parseCanonicalSigningKeyIds(env.GRANT_URL_SIGNING_VERIFY_ONLY_KEY_IDS);
  const map = parseKeyring(raw, String(activeId));
  const keys: SigningKey[] = [];
  for (const [k, secret] of map) {
    const id = Number(k);
    if (Number.isInteger(id) && id >= 1 && id <= 65535 && !revoked.has(String(id))) {
      keys.push({ id, secret, verifyOnly: verifyOnly.has(String(id)) });
    }
  }
  // B12: no fallback resurrection — when every configured key is revoked
  // (or invalid), the ring stays empty so fresh issuance fails closed
  // instead of minting under a fabricated activeId with the raw keyring
  // string as its secret. Single-secret form is already handled by the
  // loop above via parseKeyring(activeId).
  return keys;
}

/** N2-A: the only key fresh issuance may sign with — the first retained key
 *  that is not VERIFY_ONLY. Undefined when every retained key is verify-only
 *  (renewal of already-issued grants never needs this). */
export function pickFreshSigningKey(env: Parameters<typeof signingKeyring>[0]): SigningKey | undefined {
  return signingKeyring(env).find((k) => !k.verifyOnly);
}

/**
 * Grant lookup keyring — all three keyrings follow the same rotation model:
 * every secret is `JSON {"<keyId>": "<secret>"}` keyring OR a single secret
 * value; rotation adds the new key, keeps old keys until the grants they
 * produced expire, then removes them.
 *
 * Lookup rotation read/write contract (contract §5):
 *   - WRITE (new fingerprint): exactly ONE active secret, `lookupActive()`
 *     (first entry). Never generate duplicate indexes under multiple keys.
 *   - READ (find existing fingerprint): try every retained secret,
 *     `lookupKeys()`. Existing grants are never re-created or re-indexed.
 *   - Key removal: only when fingerprints produced by that key no longer
 *     need to be resolved.
 */
export function lookupKeys(env: {
  GRANT_LOOKUP_KEYRING?: string;
  GRANT_LOOKUP_KEY_ID?: string;
  GRANT_LOOKUP_KEY?: string;
  GRANT_LOOKUP_REVOKED_KEY_IDS?: string;
}): { id: string; secret: string }[] {
  const raw = env.GRANT_LOOKUP_KEYRING ?? env.GRANT_LOOKUP_KEY;
  if (!raw) throw new Error("GRANT_LOOKUP_KEYRING / GRANT_LOOKUP_KEY is not configured");
  const map = parseKeyring(raw, env.GRANT_LOOKUP_KEY_ID ?? "1");
  for (const id of parseRevokedKeyIds(env.GRANT_LOOKUP_REVOKED_KEY_IDS)) map.delete(id);
  if (map.size === 0) throw new Error("GRANT_LOOKUP_KEYRING / GRANT_LOOKUP_KEY is not configured");
  return [...map.entries()].map(([id, secret]) => ({ id, secret }));
}

/** Active write secret — exactly one, used for new fingerprint generation. */
export function lookupActive(env: {
  GRANT_LOOKUP_KEYRING?: string;
  GRANT_LOOKUP_KEY_ID?: string;
  GRANT_LOOKUP_KEY?: string;
  GRANT_LOOKUP_REVOKED_KEY_IDS?: string;
}): { id: string; secret: string } {
  return lookupKeys(env)[0];
}

/** @deprecated Use `lookupActive`; kept for backward compatibility. */
export function lookupKey(env: {
  GRANT_LOOKUP_KEYRING?: string;
  GRANT_LOOKUP_KEY_ID?: string;
  GRANT_LOOKUP_KEY?: string;
  GRANT_LOOKUP_REVOKED_KEY_IDS?: string;
}): string {
  return lookupActive(env).secret;
}

/** Try each lookup key until the grant fingerprint matches (rotation window). */
export async function findFingerprint(
  env: { GRANT_LOOKUP_KEYRING?: string; GRANT_LOOKUP_KEY_ID?: string; GRANT_LOOKUP_KEY?: string; GRANT_LOOKUP_REVOKED_KEY_IDS?: string },
  uuid: string,
  grantFingerprint: string,
): Promise<boolean> {
  const { grantLookupFingerprint } = await import("./fingerprint");
  const keys = lookupKeys(env);
  for (const { secret } of keys) {
    if ((await grantLookupFingerprint(secret, uuid)) === grantFingerprint) return true;
  }
  return false;
}
