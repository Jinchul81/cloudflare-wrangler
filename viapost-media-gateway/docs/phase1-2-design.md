# Gateway Phase 1+2 Design — Grant Issuance & DO Persistence/Recovery

Contract: `docs/contracts/media-delivery-v1.md` (MEDIA_DELIVERY_CONTRACT_VERSION = 1).

## Scope (this phase)
- Grant issuance API (HMAC, fingerprint, idempotency, 400/409/401)
- Version-independent Idempotency Index DO, ShardAllocatorDO, GrantGroupDO,
  TenantQuotaDO (policy slice) with SQLite persistence + Alarm recovery
- Policy sync `PUT /_internal/v1/tenants/{tenantId}/media-policy` with revision rule
- Public delivery `GET|HEAD /{token}/{filename}` that resolves the grant from
  GrantGroupDO and proxies to Reader (R2 wiring already exists in Reader)
- Secret keyring unification (BACKEND_HMAC_KEYRING / GRANT_URL_SIGNING_KEYRING /
  GRANT_LOOKUP_KEYRING — JSON map keyId → secret, rotation keeps old keys until expiry)
- WafBridge responsibility definition: Gateway entrypoint request-context adapter only
  (contract §7.1); Reader requires verified Grant context headers, otherwise 403

Out of scope (later phases):
- **UserAccessDO (required before Phase 4 Public Delivery)**: user session token bucket,
  concurrent stream limit, active stream lease, stream heartbeat + expiry cleanup, and
  per-user concurrent request race handling. Phase 1·2 omit it by design — the four current
  DOs (IdempotencyIndex / ShardAllocator / GrantGroup / TenantQuota) cover grant issuance
  and policy only. Final architecture is five DOs; UserAccessDO must be added before public
  delivery is enabled, not as a replacement for any existing DO.
- R2/derivative signing beyond Reader proxy
- Byte quota enforcement, GC beyond allocator/index alarm reconciliation.

## Completion criteria (user-approved) → design mapping
1. **Same UUID retry → same Grant/URL**: signed token is a pure function of
   (formatVersion, signingKeyId, `version/shard/group/uuid`, filename, audience).
   Once allocated, routing never changes; retry regenerates the identical token.
2. **Worker crash mid-request recoverable**: every cross-DO step leaves a durable
   PENDING record *before* the next step (index claim → allocator reservation →
   group create → allocator commit → index complete). Retry reconciles PENDING
   state instead of allocating anew. Allocator Alarm reconciles abandoned
   PENDING reservations using the stored grant payload.
3. **Idempotency preserved across Active Delivery Version change**: the
   Idempotency Index is keyed only by the grant lookup fingerprint derived
   from the UUID — it stores the *original* (version, shard, group). A retry
   after a version switch returns the original routing, not a new allocation.
4. **Same UUID + different fingerprint/object/policy → 409**:
   `requestFingerprint` = SHA-256 over the canonical request payload
   (object key, filename, size, content type, etag, access mode, methods,
   tenant, delivery+ generation, mediaFileId, policy tuple+hash+snapshot).
   `expiresAt` is excluded (recomputed per attempt by Backend). Index and
   allocator both compare fingerprints and return 409 on mismatch.
5. **Group IDs never reused**: `next_group_id` high-watermark is persisted
   *inside the same SQLite transaction* that creates a reservation, before any
   GroupDO exists. Abort/failure never decrements it; the next allocation uses
   the next integer. Group 0 is the first group per (version, shard).

## Allocation order (crash-safe)
```
Index.claim(PENDING)            -- single-winner, version-independent
  └─ Allocator.reserveGrant()   -- atomic: watermark++, PENDING reservation
       └─ GrantGroup.createGrant()  -- idempotent by grant fingerprint
            └─ Allocator.commitGrant()  -- reserved→committed
                 └─ Index.complete()  -- PENDING→COMPLETED (+ token)
```
If the response is lost at any point, the next retry with the same UUID finds
the PENDING/COMPLETED record and drives it to COMPLETED, returning the same URL.

## Sharding of the Idempotency Index
Deterministic: `sha256("viapost-grant-index-shard-v1" || uuid)[0] % 32`.
Version-independent (depends only on the UUID), single-winner per UUID, and
spread across DO instances so one DO is not a global serialization point.

## Grant lookup fingerprint
`HMAC-SHA256(GRANT_LOOKUP_KEY, "viapost-grant-index-v1" || uuid)` — raw UUID
is never a primary key (contract §7). The hex digest is the index key and the
allocator/group lookup key.

## Token (contract §3.1, binary — replaces the old JSON scaffold token)
`formatVersion(1B=1) || signingKeyId(1B) || routingPayload || HMAC-SHA256(32B)`,
Base64URL(no padding). HMAC input: domain separator + format version + key id +
routing payload + audience + normalized UTF-8 filename.
Routing payload: `{deliveryVersion}/{shardId}/{groupId}/{uuid}` (ASCII).
Version→shard count: v1=1, v2=32, v3=64, v4=256, v5=1024. Shard =
`SHA-256(uuid bytes)[0..8] BE % shardCount`.

## Policy revision rule (contract §6.2.1)
`decideRevision` mirrors `apps/backend` `media-delivery-policy.ts` and the
shared fixture `media-policy-revision-vectors.json`: higher tuple → APPLY,
equal tuple + equal hash → DUPLICATE_OK, equal + different hash → CONFLICT,
lower tuple → STALE. Canonical JSON: sorted keys, `sha256:` + lowercase hex.
Persisted in TenantQuotaDO SQLite; recoverable after restart.

## Deviations / notes
- GrantGroup snapshot encoding is JSON in a BLOB column with `schema_version`
  and `snapshot_counter` (not MessagePack — no msgpack dependency added this
  phase; snapshot/journal counters and compaction semantics match §18).
- Secrets are Wrangler Secrets, never plaintext vars: `BACKEND_HMAC_KEYRING`
  (JSON) or legacy `BACKEND_KEY_ID`+`BACKEND_HMAC_SECRET`;
  `GRANT_URL_SIGNING_KEYRING` (JSON) or `GRANT_SIGNING_SECRET`(+`GRANT_SIGNING_KEY_ID`);
  `GRANT_LOOKUP_KEY`. Key rotation keeps prior signing keys until grants expire.
