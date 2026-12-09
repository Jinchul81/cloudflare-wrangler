// Slice 34 — P0-19-R05/T05 debug Grant renewal/update log consumer.
//
// Audit (Slice 34): no pre-existing verbose Grant-update log site
// exists to gate. The grant issuance/update path's structured logs
// (media.grant.issued / .conflict / .auth_failed in src/index.ts) are
// minimal allowlisted operational events already sanitized by the
// slice-31 logger — they carry no token, signed URL, R2 key, full
// fingerprint, expiry or generation detail, so they are not the
// "verbose detail" R05 gates and stay always-on.
//
// This module therefore adds the ONE debug event R05/T05 describes:
// emitted only when the caller has derived
// DEBUG_GRANT_RENEWAL_LOG=true via debugGrantRenewalLogFromEnv
// (settings-catalog.ts; invalid/missing values throw ConfigError
// there and never reach this helper). Fields are restricted to the
// slice-31 allowlisted MediaLogEvent pseudonymous fields, so the
// payload survives the sanitizer verbatim and can never carry token/
// fingerprint-full/key/IP material by construction.
import { logEvent, type MediaLogEvent } from "./logger";

export const GRANT_DEBUG_RENEWAL_EVENT = "media.grant.debug_renewal";

/**
 * Emit the single gated debug event iff `enabled` is true.
 * Returns whether the event was emitted. The event name is forced
 * here (after the spread) so a caller cannot rename the contract.
 */
export function emitGrantRenewalDebugLog(
  enabled: boolean,
  event: Omit<MediaLogEvent, "event">,
): boolean {
  if (!enabled) return false;
  // Slice 171 (defense-in-depth): coerce empty tenantRef/providerId
  // to undefined here so a future caller passing "" cannot leak
  // `tenantRef: ""` / `providerId: ""` into Workers Logs. Behavior-
  // identical for the current caller, which already normalizes.
  logEvent("info", {
    ...event,
    tenantRef: event.tenantRef || undefined,
    providerId: event.providerId || undefined,
    event: GRANT_DEBUG_RENEWAL_EVENT,
  });
  return true;
}
