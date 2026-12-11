// CI guard (package.json `check-invariants`): V2 invariants — the six
// V1/dead DOs are gone (no live bindings/exports/classes in src), no cron
// `scheduled(` handler, no retained-version/grant-lookup remnants, no
// Gateway R2 binding or non-empty crons, admission (admitGrant) before any
// Reader fetch on the GET path, and the secret-leak/observability guards.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const readerRoot = resolve(root, "..", "viapost-media-reader");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");
const readReader = (rel) => readFileSync(resolve(readerRoot, rel), "utf8");

const fail = (msg) => {
  console.error(`[check-invariants] ${msg}`);
  process.exitCode = 1;
};

const DELETED_CLASSES = ["IdempotencyIndexDO", "ShardAllocatorDO", "GrantGroupDO", "TenantQuotaDO", "UserAccessDO", "RevocationStoreDO"];
const DELETED_BINDINGS = ["IDEMPOTENCY_INDEX", "SHARD_ALLOCATOR", "GRANT_GROUP", "TENANT_QUOTA", "USER_ACCESS", "REVOCATION_STORE"];

// --- V1 DO teardown -----------------------------------------------------
for (const f of ["idempotency-index", "shard-allocator", "grant-group", "tenant-quota", "user-access", "revocation-store"]) {
  if (existsSync(resolve(root, `src/durable-objects/${f}.ts`))) fail(`deleted DO file must not exist: src/durable-objects/${f}.ts`);
}
const indexSrc = read("src/index.ts");
for (const c of DELETED_CLASSES) {
  if (new RegExp(`export\\s*\\{\\s*${c}\\s*\\}`).test(indexSrc)) fail(`index.ts must not export deleted class ${c}`);
}
for (const rel of ["src/index.ts", "src/config.ts", "src/crypto/keyring.ts", "src/validate.ts"]) {
  const src = read(rel);
  if (/scheduled\s*\(/.test(src)) fail(`${rel} must not contain a scheduled( handler`);
  if (src.includes("RETAINED_DELIVERY_VERSIONS")) fail(`${rel} must not reference RETAINED_DELIVERY_VERSIONS`);
  if (src.includes("GRANT_LOOKUP_KEYRING")) fail(`${rel} must not reference GRANT_LOOKUP_KEYRING`);
  if (src.includes("SHARD_COUNT_BY_VERSION")) fail(`${rel} must not reference SHARD_COUNT_BY_VERSION`);
  for (const b of DELETED_BINDINGS) {
    if (new RegExp(`\\b${b}\\b`).test(src)) fail(`${rel} must not reference deleted binding ${b}`);
  }
}
// Only OwnerMediaDO + MediaDeletionDO exported from entrypoint.
if (!/export \{ OwnerMediaDO \}/.test(indexSrc.split("export default")[1] ?? "")) {
  // exports live at file bottom after default fetch handler
  if (!indexSrc.includes('export { OwnerMediaDO } from "./durable-objects/owner-media"')) fail("index.ts must export OwnerMediaDO");
}
if (!indexSrc.includes('export { MediaDeletionDO } from "./durable-objects/media-deletion"')) fail("index.ts must export MediaDeletionDO");

// --- Wrangler config ----------------------------------------------------
const wrangler = JSON.parse(read("wrangler.jsonc"));
for (const scope of [wrangler, wrangler.env?.staging]) {
  if (!scope) continue;
  if (scope.r2_buckets && scope.r2_buckets.length > 0) fail("gateway wrangler.jsonc must not declare r2_buckets (MEDIA_BUCKET)");
  const crons = scope.triggers?.crons ?? [];
  if (crons.length > 0) fail("gateway wrangler.jsonc must not declare non-empty crons");
  for (const b of scope.durable_objects?.bindings ?? []) {
    if (DELETED_CLASSES.includes(b.class_name)) fail(`gateway wrangler.jsonc binding ${b.name} must not use deleted class ${b.class_name}`);
  }
}
for (const c of DELETED_CLASSES) {
  const exp = wrangler.exports?.[c];
  if (exp && !(exp.type === "durable-object" && exp.state === "deleted")) fail(`deleted class ${c} must be a state:deleted tombstone in exports`);
}
for (const c of ["OwnerMediaDO", "MediaDeletionDO"]) {
  if (wrangler.exports?.[c]?.type !== "durable-object" || wrangler.exports?.[c]?.state === "deleted") fail(`exports.${c} must be live`);
}

// --- Admission before Reader fetch (GET path) ---------------------------
const getIdx = indexSrc.indexOf("stub.admitGrant(");
const readerIdx = indexSrc.indexOf("proxyToReader(env, request, objectKey");
if (getIdx === -1) fail("index.ts GET path must call admitGrant");
else if (readerIdx === -1) fail("index.ts GET path must fetch via proxyToReader");
else if (getIdx > readerIdx) fail("admitGrant must precede Reader fetch on the GET path");

// --- Observability / secret-leak guards (preserved) ---------------------
const loggerSrc = read("src/observability/logger.ts");
if (!loggerSrc.includes("FORBIDDEN_LOG_FIELDS")) fail("gateway logger must declare FORBIDDEN_LOG_FIELDS");
for (const forbidden of ["hmacSecret", "grantToken", "clientIp", "r2ObjectKey"]) {
  if (!loggerSrc.includes(forbidden)) fail(`gateway logger FORBIDDEN_LOG_FIELDS missing ${forbidden}`);
}
const spansSrc = read("src/observability/spans.ts");
for (const name of [
  "media.grant.authenticate",
  "media.access.consume_session",
  "media.access.acquire_lease",
  "media.quota.grant.reserve",
  "media.reader.fetch",
  "media.stream.forward",
  "media.settlement.grant",
  "media.settlement.tenant",
  "media.settlement.recovery",
  "media.dispatcher.drain",
]) {
  if (!spansSrc.includes(name)) fail(`SPAN_NAMES missing ${name}`);
}

// Reader invariants
const readerLogger = readReader("src/observability/logger.ts");
if (!readerLogger.includes("FORBIDDEN_LOG_FIELDS")) fail("reader logger must declare FORBIDDEN_LOG_FIELDS");
for (const forbidden of ["r2ObjectKey", "grantFingerprint", "clientIp"]) {
  if (!readerLogger.includes(forbidden)) fail(`reader logger FORBIDDEN_LOG_FIELDS missing ${forbidden}`);
}
const readerIndex = readReader("src/index.ts");
if (!readerIndex.includes("media.reader.completed")) fail("reader must log media.reader.completed");
if (!readerIndex.includes("tracing.enterSpan")) fail("reader must use tracing.enterSpan");

if (!process.exitCode) console.log("[check-invariants] V2 teardown + admission-before-reader + observability invariants hold.");
