# Mission: Implement Viapost Cloudflare Media Delivery Infrastructure

## 1. Objective

Implement the complete Production Cloudflare Worker system for Viapost. The Viapost code is under $HOME/workspace/viapost.

Workers:

1. viapost-media-gateway
2. viapost-media-reader

Gateway must implement:

- Backend authentication.
- Grant issuance.
- Signed URL generation.
- Version and Shard selection.
- Group allocation.
- Grant validation.
- Grant access policies.
- Session rate limiting.
- User concurrency control.
- Tenant daily quota.
- Stream accounting.
- Grant lifecycle.
- Durable Object persistence.

## Related Implementation

Backend implementation:
`viapost/docs/prompts/media/implement_media_delivery_backend.md`

Backend repository:
viapost

Shared contract (single source of truth):
`viapost/docs/contracts/media-delivery-v1.md`

```text
MEDIA_DELIVERY_CONTRACT_VERSION = 1
```

When the contract changes, update `viapost/docs/contracts/media-delivery-v1.md` first, then update both implementation prompts and code. If this prompt conflicts with the existing Viapost media storage, tenant, OAuth, or publishing implementation, inspect the repository and resolve the conflict; do not rewrite existing code just to fit this prompt.

Reader must implement:

- R2 access.
- Workers Cache.
- CACHE_FIRST.
- R2_ONLY.
- Range and If-Range handling.
- ETag and metadata.
- Stream delivery.

This is a Production implementation task.

Inspect the existing Worker repository, Wrangler version, Cloudflare account configuration, TypeScript settings, and deployment conventions before making changes.

## 2. Worker Structure

Create or adapt this structure:

This is under $HOME/workspace:
cloudflare-wrangler/
|
+-- viapost-media-gateway/
|   |
|   +-- src/
|   |   +-- index.ts
|   |   +-- config.ts
|   |   |
|   |   +-- crypto/
|   |   |   +-- grant-token.ts
|   |   |   +-- backend-hmac.ts
|   |   |   +-- fingerprint.ts
|   |   |
|   |   +-- services/
|   |   |   +-- grant-service.ts
|   |   |   +-- policy-service.ts
|   |   |   +-- stream-service.ts
|   |   |   +-- reader-service.ts
|   |   |
|   |   +-- durable-objects/
|   |   |   +-- shard-allocator.ts
|   |   |   +-- grant-group.ts
|   |   |   +-- user-access.ts
|   |   |   +-- tenant-quota.ts
|   |   |
|   |   +-- storage/
|   |   |   +-- migrations.ts
|   |   |
|   |   +-- types/
|   |
|   +-- wrangler.jsonc
|
+-- viapost-media-reader/
    |
    +-- src/index.ts
    +-- wrangler.jsonc

Use the current stable Cloudflare Workers APIs and Wrangler.

Use TypeScript strict mode.

Do not use deprecated APIs.

## 3. Durable Objects

Implement four SQLite-backed Durable Object classes:

1. ShardAllocatorDO
2. GrantGroupDO
3. UserAccessDO
4. TenantQuotaDO

Each DO instance owns its own independent SQLite database.

Do not attempt to share SQLite storage between DOs.

Use RPC between DOs.

Use `ctx.storage.sql.exec()` and appropriate transaction APIs.

Keep transactions synchronous and short.

Never await network operations inside `transactionSync()`.

Persist all state that must survive eviction and deployment.

Use `blockConcurrencyWhile()` or equivalent initialization protection where appropriate.

## 4. ShardAllocatorDO

One Allocator DO per:

(version_id, shard_id)

Example:

v2:s17

Responsibilities:

- Maintain in-memory Last Group Cache.
- Recover Last Group from SQLite after cold start.
- Query the highest eligible Group ID using ORDER BY group_id DESC LIMIT 1.
- Allocate sequential Group IDs starting from zero.
- Never reuse previously allocated Group IDs.
- Maintain persistent next_group_id/high-watermark.
- Reserve capacity.
- Enforce Max Grants per Group.
- Track committed_count and reserved_count.
- Implement idempotent Reservation.
- Commit or Abort reservations.
- Recover incomplete reservations after failures.

### Group capacity rules

Initial default:

MAX_GRANTS_PER_GROUP = 64

Each Group stores its creation-time maximum.

When the maximum increases:

- Existing Group keeps its original maximum.
- New Groups use the new maximum.

When the maximum decreases:

- Existing Group below the new maximum may continue until it reaches the new maximum.
- Existing Group already at or above the new maximum closes immediately.
- New Groups use the new maximum.

Effective capacity:

min(group.creationMaxGrants, currentConfiguredMax)

Group ID is scoped to Version + Shard.

Group 0 is the first Group for each Version/Shard pair.

Allocation and Reservation creation must be atomic within Allocator SQLite.

### Allocator RPC

Implement:

reserveGrant()
commitGrant()
abortGrant()
getReservation()
getDebugState()

### Cross-DO consistency

Use:

Reservation -> GrantGroupDO Creation -> Allocator Commit

If Group creation succeeds but the RPC response is lost, retry must return the existing Grant.

Never allocate a second Group or duplicate the Grant for the same Idempotency Key.

Keep unresolved reservations until reconciliation establishes their actual state.

Use Alarm-based recovery for abandoned PENDING reservations.

## 5. GrantGroupDO

One DO per:

(version_id, shard_id, group_id)

Example:

v2:s17:g3

It owns all Grants in that Group.

Maximum initial Grant count: 64.

Store the full in-memory Group as a Map keyed by Grant Fingerprint.

### Required Group State

- groupId
- versionId
- shardId
- creationMaxGrants
- status
- grantCount
- global counter: bigint
- snapshotCounter: bigint
- grants
- expiresAt
- schemaVersion

Each Grant must include:

- grantFingerprint
- requestFingerprint
- keyId
- accessMode
- r2ObjectKey
- deliveryFileName
- fileSizeBytes
- contentType
- etag
- expiresAt
- status
- blockReason
- methods
- unique IP fingerprints
- maxUniqueIps
- maxCumulativeBytes
- cumulativeBytes
- reservedBytes
- requestCount
- deliveryId
- generation
- policyVersion
- policy snapshot
- creation and update timestamps

Use MessagePack for binary serialization.

Represent large BigInt values as decimal strings within serialized data unless a deliberate MessagePack BigInt extension is implemented and tested.

### Required SQLite Schema

Use a Group Snapshot table:

CREATE TABLE group_snapshot (
    id INTEGER PRIMARY KEY,
    content BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    snapshot_counter TEXT NOT NULL,
    schema_version INTEGER NOT NULL
);

Create an index on expires_at.

The id represents the owning numeric Group ID.

Create a Journal table for mutations.

Every meaningful mutation must:

1. Update in-memory state.
2. Increment global bigint counter.
3. Persist an idempotent Journal event immediately.
4. If counter modulo configured SNAPSHOT_INTERVAL equals zero, create a complete MessagePack Snapshot.
5. Update snapshot_counter.
6. Compact Journal entries already included in the Snapshot.

Default:

SNAPSHOT_INTERVAL = 64

A Snapshot must also be forced when:

- A new Group is initialized.
- A Group closes.
- A Group is being permanently retired.
- A schema migration requires a new snapshot.

When the configured Snapshot Interval changes, use the new interval on subsequent mutations.

Do not lose any Journal data that has not been incorporated into a successfully persisted Snapshot.

### Recovery

On initialization:

1. Load latest Snapshot.
2. Decode MessagePack.
3. Load subsequent Journal events in sequence.
4. Replay events.
5. Reconstruct Maps.
6. Restore bigint counter.
7. Resume Alarm scheduling.

### Grant RPC

Implement:

createGrant()
resolveGrant()
revokeGrant()
extendGrant()
reserveGrantBytes()
settleGrantBytes()
releaseGrantReservation()
getDebugState()

Do not return r2ObjectKey for Grants that are not ACTIVE.

Existing CLOSED Groups must continue to serve valid existing Grants.

CLOSED means no new Grants, not no downloads.

## 6. Grant Status

Use:

ACTIVE
EXPIRED
EXHAUSTED
BLOCKED
REVOKED
COMPLETED
SUPERSEDED

Block reasons:

IP_LIMIT
BYTE_LIMIT
SUSPICIOUS_ACTIVITY
MANUAL_REVIEW

Dashboard, Provider, and Bearer must use the correct Access Mode.

A permanent block must not be automatically reversed.

Expired and revoked Grants must not be renewed automatically unless explicitly permitted by their policy.

## 7. Signed URL Token

Public Route:

GET /{signed_base64url}/{file_name}

HEAD /{signed_base64url}/{file_name}

Routing Payload:

version_id/shard_id/group_id/uuid

Version Mapping:

1 = 1 Shard
2 = 32 Shards
3 = 64 Shards
4 = 256 Shards
5 = 1024 Shards

Shard IDs begin at zero.

Gateway selects active Delivery Version from runtime policy.

Backend does not select Version or Shard.

Shard algorithm:

1. Validate canonical UUIDv4.
2. Parse UUID into 16 bytes.
3. Calculate SHA-256.
4. Read first 8 bytes as unsigned Big Endian.
5. Calculate modulo Shard Count.

URL Token Binary Format:

FORMAT_VERSION: 1 byte
SIGNING_KEY_ID: 1 byte
ROUTING_PAYLOAD: variable bytes
HMAC_SHA256: 32 bytes

HMAC Input:

domain separator
format version
key ID
routing payload
normalized UTF-8 filename

Use HMAC-SHA256.

Use constant-time Signature comparison.

Use Base64URL without padding.

Implement Key ID based Signing Key Rotation.

Keep previous signing keys available until all corresponding Grants have expired and their retention period has passed.

The URL payload is not encrypted.

Never interpret the filename as an R2 Object Key.

Validate filename length, encoding, path separators, Unicode normalization, and control characters.

## 8. Grant Fingerprint and IP Fingerprint

Do not store raw UUID as the primary Grant lookup value.

Calculate:

HMAC-SHA256(
  GRANT_LOOKUP_KEY,
  "viapost-grant-index-v1" || UUID
)

Use a separate Secret Keyring.

Store Fingerprint as BLOB.

For IP addresses:

1. Read CF-Connecting-IP from the original external request.
2. Never trust arbitrary X-Forwarded-For.
3. Normalize IPv4.
4. Normalize IPv6 using configurable prefix length.
5. Default IPv6 normalization to /64.
6. Calculate HMAC Fingerprint using CLIENT_IP_FINGERPRINT_KEYRING.
7. Store only Fingerprint, not raw IP.

Support key rotation without losing the ability to identify previously registered IPs.

The original external client IP must be captured at Gateway entry and passed internally as a derived fingerprint.

Do not attempt to infer external client IP from Reader Service Binding requests.

## 9. Access Modes

### DASHBOARD_PREVIEW

- Require authenticated Media Session.
- Verify User ID.
- Verify Tenant membership.
- Verify resource permission.
- Reuse active Grants.
- Do not apply the Bearer 5-IP limit.
- Do not apply file-size-times-10 Grant limit.
- Use configurable Session Rate.
- Use configurable User Concurrency.
- Apply optional Tenant Daily Quota.
- Support Browser ETag revalidation.

### PROVIDER_FETCH

- No Browser Cookie required.
- Associate with Publishing Delivery.
- Permit provider retries using the same Grant.
- Apply configurable Provider Transfer Budget.
- Track Delivery Job usage across generations.
- IP limits are disabled by default.
- Generation limits are configurable.

### BEARER_DIRECT

Initial configurable defaults:

- Max unique IPs: 5.
- IPv6 Prefix: 64.
- Cumulative bytes: file size × 10.
- Block permanently when IP limit is exceeded.
- Block permanently when byte limit is exceeded.
- No automatic renewal.

All these values must be runtime-configurable.

## 10. Dashboard Session

Implement:

POST /_session/exchange

Backend issues short-lived single-use Media Session Tickets.

Gateway verifies:

- Signature.
- Audience.
- Expiration.
- JTI.
- User ID.
- Tenant ID.
- Session ID.

Prevent Ticket replay using persisted JTI state.

After validation, issue a Secure, HttpOnly, host-only Media Session Cookie.

Never trust Cookie alone.

Every request must verify:

- Session validity.
- User identity.
- Tenant membership.
- Grant ownership.
- Media authorization.

Apply proper CORS with exact allowed origins.

Never use wildcard CORS with credentials.

Implement frontend-compatible behavior for img and fetch requests using credentials.

## 11. UserAccessDO

One DO per User ID.

SQLite manages:

- Session Token Buckets.
- Active Stream Leases.
- Request Idempotency.
- Session revocation metadata.
- Operational state.

All limits are configurable.

Initial defaults:

SESSION_REFILL_PER_SECOND = 10
SESSION_BURST_CAPACITY = 120
MAX_CONCURRENT_STREAMS_PER_USER = 16
STREAM_LEASE_TTL_SECONDS = 900
STREAM_HEARTBEAT_SECONDS = 60

These are defaults, not hardcoded policies.

Session Rate and User Concurrency are different controls.

Count:

- GET: one request.
- Range GET: one request.
- HEAD: one request.
- 304: one request.
- OPTIONS: excluded.
- Invalid HMAC: excluded from authenticated Session counters.

Concurrent Stream Slots apply only to actual body-bearing downloads.

HEAD and 304 do not consume Concurrent Stream Slots.

Lease lifecycle:

Acquire -> Active -> Heartbeat -> Release

Also support timeout recovery through Alarm.

A failed request must release acquired resources idempotently.

## 12. TenantQuotaDO

One DO per Tenant.

Manage:

- Current Effective Policy.
- Policy Version.
- Daily Usage.
- Byte Reservations.
- Settlement.
- Optional Quota Lease Allocation.

DO key: `tenant:{tenantId}:quota`.

Initial allocation mode:

DIRECT

Optional later mode:

LEASE

Daily timezone is configurable.

Initial default: UTC.

Daily quota may be unlimited.

Use decimal strings for large byte counts.

Tenant Daily Quota applies to Dashboard traffic.

Provider delivery budgets must be tracked separately from Dashboard Tenant quota.

Dashboard usage includes:

- HTTP GET 200.
- HTTP GET 206.

Exclude:

- HEAD.
- 304.
- Failed responses.

A Cloudflare Cache HIT still counts toward Dashboard Client transfer usage.

### Reservation Formula

Used + Reserved + Requested <= DailyLimit

Perform the check and reservation atomically inside TenantQuotaDO SQLite.

Use requestId and reservationId for idempotency.

Never allow concurrent reservations to overrun the Tenant limit.

### Quota Lease Support

Support:

DIRECT
LEASE

Implement DIRECT first.

Design data structures so LEASE can be enabled later without breaking existing reservations.

Lease defaults must be configurable.

## 13. Grant Byte Accounting

For Bearer Grant:

Maximum Cumulative Bytes:

fileSizeBytes × configured multiplier

Reserve requested bytes before Reader access.

For a Range request, calculate the requested byte range.

For a full GET, reserve the full file size.

After stream completion, settle actual bytes.

Do not allow concurrent reservations to collectively exceed the Grant budget.

When the limit is exceeded:

- Mark Grant BLOCKED.
- Set block reason BYTE_LIMIT.
- Persist immediately.
- Return 429.
- Do not call Reader.

Existing blocked Grants must be rejected before IP and byte calculations.

### IP Limit

For Bearer:

- Count distinct normalized IP fingerprints.
- Maximum default: 5.
- GET and HEAD count as access.
- Repeated requests from an existing IP do not increase the count.
- A new IP exceeding the limit permanently changes Grant status to BLOCKED.
- Subsequent requests return 429.

For Dashboard and Provider, use their respective policies instead.

## 14. Stream Reservation and Settlement

Generate one requestId at Gateway entry for each actual external HTTP request.

Propagate the same requestId across all related DO operations.

Acquisition order:

1. Grant verification.
2. User Session Rate.
3. User Concurrent Lease if body-bearing.
4. Tenant Byte Reservation if applicable.
5. Grant Byte Reservation if applicable.
6. Reader call.

Only call Reader after all required reservations succeed.

On failure, execute compensation in reverse order.

All compensation operations must be idempotent.

### Stream Measurement

Wrap ReadableStream to count bytes actually pulled and enqueued by Gateway.

Use streaming; never buffer entire media files in memory.

At completion:

- Settle Grant Budget.
- Settle Tenant Quota.
- Release User Lease.

On uncertain Worker termination:

- Keep reservation until recovery.
- After configured timeout, conservatively settle the full outstanding reservation.
- Record status UNCERTAIN.
- Release stale User Lease.

Do not claim measured bytes are guaranteed client-received bytes.

Implement metrics to distinguish confirmed and uncertain transfer amounts.

## 15. Reader Worker

Reader Worker:

Name: viapost-media-reader

R2 Binding:

MEDIA_BUCKET

Gateway Service Binding:

MEDIA_READER

Reader must not have a public Custom Domain or public workers.dev endpoint.

Use Worker-to-Worker Service Binding.

Gateway:

Cache disabled.

Reader:

Cache enabled.

Gateway must complete all authorization and Grant checks before calling Reader.

Reader must not accept direct untrusted requests.

### CACHE_FIRST

- Use Workers Cache.
- Return full immutable object response with explicit Cache-Control.
- Do not implement Range slicing in Reader.
- Let Workers Cache handle Range.
- Keep cache key based on immutable R2 Object Key.
- Do not include Grant ID, Session ID, User ID, or raw Authorization data in the cache URL.

### R2_ONLY

- Gateway calls Reader with cache: "no-store".
- Reader accesses R2 directly.
- Reader implements single Range support.
- Reader implements If-Range.
- Reader uses strong ETag comparison.
- If If-Range mismatches, ignore Range and return full 200.
- Return 416 for invalid unsatisfiable ranges.

### Immutable Object Keys

Object references must identify immutable R2 objects.

Never use URL filename to locate the object.

File replacement must use a new R2 Object Key.

### Browser ETag

Gateway handles browser revalidation only after authorization.

If If-None-Match matches the current immutable object ETag:

- Return 304.
- Do not invoke Reader.
- Do not consume Tenant bytes.
- Do consume Session Request Rate.

Browser preview responses should use:

Cache-Control: private, no-cache

Include ETag.

Reader responses use separately configurable CDN Cache-Control headers.

## 16. Policy System

All policy values must be configurable.

Use:

Platform Default
Tenant Media Policy
Optional User Override

Resolve Effective Policy in Backend and synchronize it to Gateway.

Policy fields include:

- Active Delivery Version.
- Maximum Grants per Group.
- Snapshot Interval.
- GC Interval Hours.
- Grant TTL.
- Dashboard Session TTL.
- Session Rate.
- Session Burst.
- User Concurrency.
- Tenant Concurrency.
- Tenant Daily Quota.
- Quota Timezone.
- Quota Allocation Mode.
- Browser Cache Mode.
- Bearer IP Limit.
- IPv6 Prefix.
- Bearer Byte Multiplier.
- Provider Byte Budget.
- Provider Generation Limit.
- Stream Lease TTL.
- Heartbeat.
- Maximum Stream Duration.
- Debug Logging.

Configuration must be validated.

Do not hardcode policy numbers inside application logic.

Store policy version and apply newer versions only.

Same version and same content must be idempotent.

Same version and different content must return a conflict.

## 17. Shard and Group Configuration

Version mapping is fixed.

Group ID:

- Numeric.
- Starts at zero.
- Sequential per Version + Shard.
- Never reused.

Max Grants Per Group:

Initial default: 64.

New Group uses current configured maximum.

Existing Group retains creation-time maximum.

If the global maximum decreases below the existing Group count, close that Group immediately.

If the existing Group remains below the new maximum, it can continue until the new maximum.

If the global maximum increases, existing Groups retain their original maximum.

## 18. Snapshot / Journal

Global Group Counter:

bigint

Increment for every meaningful Group state mutation.

Default:

SNAPSHOT_INTERVAL = 64

Every mutation:

1. Update memory.
2. Increment Counter.
3. Write Journal event immediately.
4. If counter % configured Snapshot Interval == 0, write complete MessagePack Snapshot.

Force Snapshot on initial Group creation and Group closure.

A Snapshot must be persisted before deleting the Journal events it includes.

Support runtime Snapshot Interval changes.

Debug JSON:

DEBUG_GROUP_STATE

Default false.

Development may emit complete sanitized Group state.

Production must redact:

- UUID.
- Full Grant Fingerprint.
- R2 Object Key.
- Signed URL.
- IP.
- Session Cookie.
- Secret.
- User personal data.

## 19. Garbage Collection

Use Durable Object Alarms.

Do not use setInterval for persistent GC scheduling.

GC interval is configurable in hours.

Initial default:

GC_INTERVAL_HOURS = 24

Grant Group GC:

- Remove expired Grant data.
- Remove expired IP fingerprints.
- Remove expired Journal events.
- Preserve necessary Snapshot data.
- Retire Group only when all Grants and retention periods have expired.

Allocator GC:

- Remove old completed reservations.
- Preserve sequential Group ID High Watermark.
- Never reuse Group ID.

UserAccessDO GC:

- Remove expired Session Buckets.
- Release expired Leases after checking Reservation status.

TenantQuotaDO GC:

- Remove expired Reservation records.
- Retain daily aggregates according to configurable retention.

Alarm operations must be idempotent.

## 20. Internal APIs

Implement:

POST /_internal/v1/grants

GET /_internal/v1/deliveries/{deliveryId}/grants/active

PUT /_internal/v1/tenants/{tenantId}/media-policy

POST /_internal/v1/grants/{grantId}/revoke

POST /_internal/v1/grants/{grantId}/extend

POST /_session/exchange

Public:

GET /{token}/{filename}

HEAD /{token}/{filename}

GET /healthz

Provider pull scope:

 TikTok Photo and TikTok Video PULL_FROM_URL only. YouTube remains FILE_UPLOAD_STREAM in Backend and must not receive a Provider Grant.

Every internal API must use Backend HMAC authentication.

GET and HEAD media requests must use Grant Token authentication and the applicable Access Mode.

Hostname and audience:

environment `MEDIA_ALLOWED_HOSTNAMES` / `MEDIA_PUBLIC_HOSTNAME` must be enforced. Non-allowed hostnames return `404`, non-`https:` returns `400`, and HMAC input includes `audience = MEDIA_PUBLIC_HOSTNAME`.

Legacy URL contract:

 Legacy `{key}?exp=..&sig=..` validation must not be retained. On gateway switch, existing signed URLs issued by `R2Service.presignGetPublic`/`buildSignedPublicUrl` stop being validated. Do not reuse `MEDIA_SIGN_SECRET` in the new signing keyrings.

## 21. Configuration and Secrets

Operational settings must be configurable through validated runtime configuration and policy snapshots.

Secrets must be separate:

BACKEND_HMAC_KEYRING
GRANT_URL_SIGNING_KEYRING
GRANT_LOOKUP_KEYRING
CLIENT_IP_FINGERPRINT_KEYRING
MEDIA_SESSION_TICKET_KEYRING

Do not store Secrets in Wrangler plaintext vars.

Use Wrangler Secrets.

Implement Key ID rotation.

Keep old keys until affected Grants and Fingerprints no longer require them.

Support separate Development, Staging, and Production configurations.

## 22. Error Handling

Use consistent JSON error responses.

Examples:

INVALID_SIGNATURE
GRANT_NOT_FOUND
GRANT_EXPIRED
GRANT_REVOKED
GRANT_IP_LIMIT_EXCEEDED
GRANT_BYTE_LIMIT_EXCEEDED
SESSION_INVALID
SESSION_RATE_LIMITED
USER_CONCURRENT_STREAM_LIMIT
TENANT_DAILY_QUOTA_EXCEEDED
READER_UNAVAILABLE
INTERNAL_ERROR

Use:

401 for missing or invalid Session.
403 for permission failures.
404 for invalid or unknown Grant.
410 for expired or revoked Grant.
429 for applicable limits.
502 or 503 for upstream/Reader failures.

Add Retry-After where meaningful.

Never cache access-denied responses.

## 23. Observability

Implement structured metrics:

media_requests_total
media_bytes_served_total
media_cache_hits_total
media_cache_misses_total
media_grant_blocked_total
media_rate_limited_total
media_concurrency_rejected_total
tenant_quota_exceeded_total
quota_reserved_bytes
quota_settlement_failures_total
uncertain_reservations_total
do_request_latency_ms
do_storage_bytes

Do not log sensitive identifiers or signed URLs.

## 24. Tests

Implement unit and integration tests.

Required:

- Token serialization and parsing.
- HMAC validation.
- Key Rotation.
- Filename canonicalization.
- UUID validation.
- Shard mapping for all five Versions.
- Sequential Group allocation.
- Group capacity changes.
- Concurrent Reservations.
- Same Idempotency Key retry.
- Conflicting Request Fingerprint.
- Journal recovery.
- Snapshot recovery.
- Snapshot Interval changes.
- Group GC.
- Bearer IP limit.
- IPv6 /64 normalization.
- Bearer Byte Budget.
- Concurrent Byte Reservations.
- Session Token Bucket.
- User Concurrent Lease.
- Tenant Daily Quota.
- Policy versioning.
- Outbox retry behavior.
- Grant Generation lifecycle.
- Cache-first delivery.
- R2-only delivery.
- Range.
- If-Range.
- ETag / 304.
- Reader failure compensation.
- Stream cancellation.
- Alarm recovery.
- DO restart and deployment recovery.

Include simultaneous requests and injected failures.

## 25. Deployment Requirements

Produce:

- Both Worker projects.
- Wrangler configurations.
- Durable Object migrations.
- Secret setup instructions.
- R2 Bucket Binding instructions.
- Service Binding instructions.
- Custom Domain instructions.
- Environment configuration.
- Staging deployment steps.
- Production deployment steps.
- Rollback instructions.

Gateway:

viapost-media-gateway

Reader:

viapost-media-reader

Public Domain:

media.viapost.net

Reader must not have a public hostname.

R2 Bucket must remain private.

## 26. Implementation Constraints

- Inspect the current repository first.
- Implement working code, not pseudocode.
- Use TypeScript strict mode.
- Use current Cloudflare APIs.
- Preserve existing functionality.
- Do not invent undocumented Cloudflare bindings.
- Do not assume DO SQLite is shared.
- Do not use Redis.
- Do not store durable state only in Worker memory.
- Do not perform asynchronous work inside synchronous SQLite transactions.
- Do not call Reader before all required policy checks pass.
- Do not trust client-provided User, Tenant, IP, R2 Object Key, or Access Mode.
- Do not allow direct public access to Reader.
- Do not silently relax security limits when a DO is unavailable.
- Use Fail-Closed for authorization and quota failures.

## 27. Final Deliverables

At completion provide:

1. Complete Worker source code.
2. All Durable Object classes.
3. SQLite schemas and migrations.
4. Wrangler configuration.
5. R2 and Service Binding configuration.
6. Secret setup instructions.
7. API request/response documentation.
8. Test results.
9. Performance and concurrency test results.
10. Deployment and rollback instructions.
11. Known limitations.
12. Any remaining work required before Production.

Do not describe the implementation as Production-ready until all critical security, concurrency, idempotency, and recovery tests pass.

## Related Implementation

Backend implementation:
`viapost/docs/prompts/media/implement_media_delivery_backend.md`

Backend repository:
viapost

Shared contract:
`viapost/docs/contracts/media-delivery-v1.md`

```text
MEDIA_DELIVERY_CONTRACT_VERSION = 1
```

When the contract changes, update `viapost/docs/contracts/media-delivery-v1.md` first, then update both implementation prompts and code.
