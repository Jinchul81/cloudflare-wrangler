// CI guard (package.json `check-invariants`): fails if the production
// handler bypasses the single stream-started entrypoint, if Grant/Tenant
// mark order flips, or if the retained-version list is replaced by a
// numeric lookback window. Runs from the gateway root via node:fs.
//
// Observability slice (2026-12-07): also enforces that required custom-span
// names, structured logger modules, and forbidding secret leak fields stay
// present. Reader is checked from the gateway tree (../viapost-media-reader).
import { readFileSync } from "node:fs";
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

// --- Retained versions --------------------------------------------------
const cfgSrc = read("src/config.ts");
if (!cfgSrc.includes("RETAINED_DELIVERY_VERSIONS")) fail("config.ts must declare RETAINED_DELIVERY_VERSIONS (explicit list)");
if (/RETAINED_VERSION_LOOKBACK/.test(cfgSrc)) fail("RETAINED_VERSION_LOOKBACK window must not exist");

// --- Stream-started wiring ---------------------------------------------
const indexSrc = read("src/index.ts");
if (!indexSrc.includes("markStreamStartedBoth")) fail("index.ts must call markStreamStartedBoth");
if (/\.markStreamStarted\(/.test(indexSrc)) fail("index.ts must not call low-level Grant .markStreamStarted()");
if (/\.markTenantStreamStarted\(/.test(indexSrc)) fail("index.ts must not call low-level Tenant .markTenantStreamStarted()");

const svcSrc = read("src/services/byte-quota-service.ts");
const gIdx = svcSrc.indexOf("markStreamStarted(reservationId)");
const tIdx = svcSrc.indexOf("markTenantStreamStarted(reservationId)");
if (gIdx === -1 || tIdx === -1) fail("byte-quota-service must mark both legs");
else if (gIdx > tIdx) fail("byte-quota-service must mark Grant BEFORE Tenant (Grant is authority)");

const tenantSrc = read("src/durable-objects/tenant-quota.ts");
if (/GRANT_GROUP/.test(tenantSrc)) fail("TenantQuotaDO must not reference GRANT_GROUP");
if (tenantSrc.includes("pendingSettlementIntents")) fail("TenantQuotaDO must not read Grant settlement_intents");

// --- Observability ------------------------------------------------------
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
if (!indexSrc.includes("tracing.enterSpan")) fail("index.ts must use tracing.enterSpan");
if (!indexSrc.includes("media.delivery.completed")) fail("index.ts must log media.delivery.completed");
if (!indexSrc.includes('from "./observability/logger"') && !indexSrc.includes("from '../src/observability/logger'")) {
  // import path may be "./observability/logger"
  if (!indexSrc.includes("./observability/logger")) fail("index.ts must import structured logger");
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

const contract = read("../docs/contracts/media-delivery-v1.md");
if (!/retained|RETAINED/i.test(contract)) console.warn("[check-invariants] contract does not mention retained versions");

if (!process.exitCode) console.log("[check-invariants] stream-started + retained-version + observability invariants hold.");
