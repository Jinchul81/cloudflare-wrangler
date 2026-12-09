// Slice 67 — settings-catalog missing/malformed negative-matrix gap pins
// (HTTP layer).
//
// AUDIT SUMMARY (full 21-var table in slice67-catalog-negative-report.md):
//   - Parser layer (`test/settings-catalog.spec.ts`): missing AND
//     malformed are already pinned per-var for ALL 21 names (positive-
//     integer loop at :153-208 covers missing/empty/decimal/exponent/
//     non-numeric/whitespace/overflow per var; decimal-MB block
//     :211-295; enum/token/boolean block :322-413; sole-optional
//     WORKERS_CACHE_MAX_OBJECT_SIZE_MB unset->null :298-303 and
//     present-invalid :305-319). Nothing to add at that layer.
//   - Helper layer (`test/settings-wiring.spec.ts`): missing pinned
//     only for STREAM_LEASE_TTL_SECONDS (:87), DASHBOARD_GRANT_TTL_SECONDS
//     (:96) and MAX_DASHBOARD_STREAMS_PER_USER (:138, +zero :147).
//     `test/debug-grant-log.spec.ts` pins DEBUG_GRANT_RENEWAL_LOG
//     missing/malformed (:73-99) and full-parse coupling via
//     OPS_LOG_RETENTION_DAYS missing at the pure helper (:101-107),
//     plus the OFF happy path over SELF (:214-233).
//   - HTTP layer (src/index.ts -> admissionInputsFromEnv /
//     debugGrantRenewalLogFromEnv -> 503 CONFIG_ERROR, Reader never
//     called): ZERO pins existed for any var on either path. That is
//     the gap this file closes.
//
// Pins here (runtime env mutation with capture-restore on the
// cloudflare:test `env` record — same object the SELF worker reads;
// propagation proven in Slice 43, see revocation-event.spec.ts:39-43):
//   1. Missing: EVERY required var deleted one at a time -> signed
//      delivery GET returns 503 CONFIG_ERROR, exactly one
//      media.config.error (errorCode "missing", errorMessage names the
//      setting), Reader fetch counter stays zero.
//   2. Malformed: sampled per TYPE class (positive_integer, decimal_mb,
//      enum, boolean, opaque_token; incl. empty, non-numeric sentinel,
//      exponent/decimal forms, whitespace padding, out_of_range zero/
//      negative, policy_rejected enabling value, cross-setting lease
//      pair) -> same 503 surface, Reader counter zero, and the raw
//      sentinel value appears in neither the HTTP body nor any log
//      payload.
//   3. Sole-optional WORKERS_CACHE_MAX_OBJECT_SIZE_MB: unset ->
//      delivery SUCCEEDS (catalog null = no gate; defined fallback,
//      Slice 11/20 semantics), Reader reached; present-malformed
//      (incl. empty string, which is NOT unset) -> 503 above.
//   4. Grant-path coupling: an unrelated required var missing ->
//      signed grant POST 503 CONFIG_ERROR before issuance (full-parse
//      coupling, Slice 34), zero debug events, and the same request
//      succeeds on re-sign after restore (no idempotency claim taken).
//   5. Valid control: untouched fixtures -> delivery 200 via delegating
//      Reader counter (anti-vacuity for the stub).
//
// Fixture values come from vitest.config.mts bindings (synthetic test
// values, not production quotas). No src changes expected: a failure
// here is a proven defect to fix minimally in settings-catalog.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { SETTINGS_CATALOG } from "../src/config/settings-catalog";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/slice67.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-slice67";

// Independent oracle (catalog order). settings-catalog.spec.ts T01 pins
// SETTINGS_CATALOG itself to the spec table; this list only drives the
// per-var missing matrix and is cross-checked against the catalog below.
const ALL_CATALOG_NAMES = [
  "DASHBOARD_GRANT_TTL_SECONDS",
  "DASHBOARD_GRANT_RENEW_BEFORE_SECONDS",
  "PROVIDER_GRANT_TTL_SECONDS",
  "PROVIDER_GRANT_RENEW_BEFORE_SECONDS",
  "BROWSER_CACHE_TTL_SECONDS",
  "READER_CACHE_TTL_SECONDS",
  "WORKERS_CACHE_MAX_OBJECT_SIZE_MB",
  "USER_DAILY_TRANSFER_LIMIT_MB",
  "MAX_DASHBOARD_STREAMS_PER_USER",
  "MAX_DASHBOARD_STREAMS_PER_MEDIA",
  "MAX_STREAM_DURATION_SECONDS",
  "STREAM_LEASE_TTL_SECONDS",
  "SETTLED_STREAM_ID_RETENTION_SECONDS",
  "USAGE_SYNC_BATCH_DELAY_SECONDS",
  "DAILY_USAGE_RETENTION_DAYS",
  "MEDIA_DELIVERY_MODE",
  "READER_CACHE_SCHEMA_VERSION",
  "USAGE_SYNC_AUTO_RETRY",
  "OPS_LOG_RETENTION_DAYS",
  "SECURITY_LOG_RETENTION_DAYS",
  "DEBUG_GRANT_RENEWAL_LOG",
] as const;

const OPTIONAL_NAME = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";
const REQUIRED_VARS: string[] = ALL_CATALOG_NAMES.filter((n) => n !== OPTIONAL_NAME);

// --- runtime env mutation, capture-restore (Slice 43 idiom) ----------------
const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_CATALOG_ENV: Record<string, unknown> = {};
for (const name of ALL_CATALOG_NAMES) ORIGINAL_CATALOG_ENV[name] = envRecord[name];

function restoreCatalogEnv(): void {
  for (const name of ALL_CATALOG_NAMES) {
    const original = ORIGINAL_CATALOG_ENV[name];
    if (original === undefined) delete envRecord[name];
    else envRecord[name] = original;
  }
}

// --- Reader stub counter (event-catalog.spec.ts MEDIA_READER idiom) -----
type ReaderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const readerBinding = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
let savedReaderFetch: unknown;
let readerInstalled = false;
let readerCalls = 0;

function installReaderCounter(delegate: boolean): void {
  const originalFetch = readerBinding.fetch as ReaderFetch;
  savedReaderFetch = originalFetch;
  readerCalls = 0;
  readerInstalled = true;
  (readerBinding as unknown as Record<string, unknown>).fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    readerCalls += 1;
    if (delegate) return originalFetch.call(readerBinding, input, init);
    return new Response("reader must not be called", { status: 502 });
  };
}

function restoreReader(): void {
  if (!readerInstalled) return;
  (readerBinding as unknown as Record<string, unknown>).fetch = savedReaderFetch;
  readerInstalled = false;
}

afterEach(() => {
  restoreCatalogEnv();
  restoreReader();
  vi.restoreAllMocks();
});

// --- console capture (event-catalog / revocation-event idiom) ----------
type Payload = Record<string, unknown>;
function captureAll(): { payloads: Payload[]; stop: () => void } {
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

// --- signed grant issuance (event-catalog.spec.ts idiom) ---------------
async function sign(path: string, method: string, idem: string, rawBody: string): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BACKEND_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem },
    body: rawBody,
  });
}

function grantBody(uuid: string): string {
  return JSON.stringify({
    idempotencyKey: uuid,
    uuid,
    mediaFileId: "media-slice67",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice67",
    generation: 1,
    tenantId: TENANT,
    platformPolicyRevision: 1,
    tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 },
  });
}

async function issueUrl(uuid: string): Promise<string> {
  const res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody(uuid)));
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

async function putOriginal(): Promise<void> {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

function expectNoRawEcho(bodyText: string, payloads: Payload[], sentinel: string | undefined): void {
  if (sentinel === undefined) return;
  expect(bodyText).not.toContain(sentinel);
  expect(JSON.stringify(payloads)).not.toContain(sentinel);
}

/** Issue a grant under valid fixtures, mutate env, deliver, assert the
 *  503 CONFIG_ERROR admission surface with Reader never called. */
async function expectDeliveryConfigError(opts: {
  mutate: () => void;
  setting: string;
  code: string;
  sentinel?: string;
}): Promise<void> {
  const url = await issueUrl(crypto.randomUUID());
  installReaderCounter(false);
  const cap = captureAll();
  let res: Response;
  let bodyText: string;
  try {
    opts.mutate();
    res = await SELF.fetch(url);
    bodyText = await res.text();
  } finally {
    cap.stop();
    restoreCatalogEnv();
    restoreReader();
  }
  expect(res.status).toBe(503);
  expect(JSON.parse(bodyText)).toEqual({ success: false, error: "CONFIG_ERROR" });
  expect(readerCalls).toBe(0);
  const events = byEvent(cap.payloads, "media.config.error");
  expect(events).toHaveLength(1);
  expect(events[0].outcome).toBe("CONFIG_ERROR");
  expect(events[0].status).toBe(503);
  expect(events[0].errorCode).toBe(opts.code);
  expect(String(events[0].errorMessage)).toContain(opts.setting);
  expectNoRawEcho(bodyText, cap.payloads, opts.sentinel);
}

describe("Slice 67 catalog matrix completeness (harness invariant)", () => {
  it("matrix oracle == SETTINGS_CATALOG: 20 required + sole-optional WORKERS_CACHE_MAX_OBJECT_SIZE_MB", () => {
    expect(SETTINGS_CATALOG.map((e) => e.name)).toEqual([...ALL_CATALOG_NAMES]);
    expect(SETTINGS_CATALOG.filter((e) => e.required).map((e) => e.name)).toEqual(REQUIRED_VARS);
    expect(SETTINGS_CATALOG.filter((e) => !e.required).map((e) => e.name)).toEqual([OPTIONAL_NAME]);
  });
});

describe("Slice 67 missing required var -> delivery 503 CONFIG_ERROR, Reader not called (per-var exhaustive)", () => {
  for (const name of REQUIRED_VARS) {
    it(`missing ${name} -> 503 CONFIG_ERROR (missing), Reader fetch counter zero`, async () => {
      await expectDeliveryConfigError({
        mutate: () => {
          delete envRecord[name];
        },
        setting: name,
        code: "missing",
      });
    });
  }
});

// Sampled per TYPE class (parser-layer per-var exhaustiveness already
// exists in settings-catalog.spec.ts; this is the HTTP admission layer).
const MALFORMED_SAMPLES: Array<{
  label: string;
  setting: string;
  value: string;
  code: string;
  sentinel?: string;
}> = [
  // positive_integer representative: empty / non-numeric / exponent /
  // decimal / whitespace-padded (catalog-strict, no trimming).
  { label: "positive_integer empty string", setting: "DASHBOARD_GRANT_TTL_SECONDS", value: "", code: "malformed" },
  { label: "positive_integer non-numeric sentinel", setting: "DASHBOARD_GRANT_TTL_SECONDS", value: "SENT67NOTNUMERIC", code: "malformed", sentinel: "SENT67NOTNUMERIC" },
  { label: "positive_integer exponent form", setting: "DASHBOARD_GRANT_TTL_SECONDS", value: "1e3", code: "malformed" },
  { label: "positive_integer decimal form", setting: "DASHBOARD_GRANT_TTL_SECONDS", value: "1.5", code: "malformed" },
  { label: "positive_integer whitespace-padded", setting: "DASHBOARD_GRANT_TTL_SECONDS", value: " 1100", code: "malformed" },
  // positive_integer semantic rejects at the HTTP layer.
  { label: "positive_integer zero (out_of_range, never unlimited)", setting: "MAX_DASHBOARD_STREAMS_PER_USER", value: "0", code: "out_of_range" },
  { label: "cross-setting lease < max+300", setting: "STREAM_LEASE_TTL_SECONDS", value: "899", code: "cross_setting_violation" },
  // decimal_mb representative: empty / non-numeric / exponent /
  // whitespace-padded / negative.
  { label: "decimal_mb empty string", setting: "USER_DAILY_TRANSFER_LIMIT_MB", value: "", code: "malformed" },
  { label: "decimal_mb non-numeric sentinel", setting: "USER_DAILY_TRANSFER_LIMIT_MB", value: "SENT67MB", code: "malformed", sentinel: "SENT67MB" },
  { label: "decimal_mb exponent form", setting: "USER_DAILY_TRANSFER_LIMIT_MB", value: "1e2", code: "malformed" },
  { label: "decimal_mb whitespace-padded", setting: "USER_DAILY_TRANSFER_LIMIT_MB", value: " 6.25", code: "malformed" },
  { label: "decimal_mb negative (out_of_range)", setting: "USER_DAILY_TRANSFER_LIMIT_MB", value: "-1", code: "out_of_range" },
  // enum: empty / wrong case / whitespace-padded.
  { label: "enum empty string", setting: "MEDIA_DELIVERY_MODE", value: "", code: "malformed" },
  { label: "enum lowercase", setting: "MEDIA_DELIVERY_MODE", value: "cache_first", code: "malformed", sentinel: "cache_first" },
  { label: "enum whitespace-padded", setting: "MEDIA_DELIVERY_MODE", value: " CACHE_FIRST", code: "malformed" },
  // boolean: malformed forms + the policy invariant.
  { label: "boolean non-boolean sentinel", setting: "DEBUG_GRANT_RENEWAL_LOG", value: "yesSENT67", code: "malformed", sentinel: "yesSENT67" },
  { label: "boolean empty string", setting: "DEBUG_GRANT_RENEWAL_LOG", value: "", code: "malformed" },
  { label: "boolean enabling USAGE_SYNC_AUTO_RETRY (policy_rejected)", setting: "USAGE_SYNC_AUTO_RETRY", value: "true", code: "policy_rejected" },
  { label: "boolean malformed USAGE_SYNC_AUTO_RETRY", setting: "USAGE_SYNC_AUTO_RETRY", value: "yesSENT67", code: "malformed", sentinel: "yesSENT67" },
  // opaque_token: empty / embedded whitespace.
  { label: "opaque_token empty string", setting: "READER_CACHE_SCHEMA_VERSION", value: "", code: "malformed" },
  { label: "opaque_token whitespace sentinel", setting: "READER_CACHE_SCHEMA_VERSION", value: "has spaceSENT67", code: "malformed", sentinel: "spaceSENT67" },
];

describe("Slice 67 malformed var (sampled per type class) -> delivery 503 CONFIG_ERROR, Reader not called, no raw echo", () => {
  for (const sample of MALFORMED_SAMPLES) {
    it(`${sample.label}: ${sample.setting}=${JSON.stringify(sample.value)} -> 503 (${sample.code})`, async () => {
      await expectDeliveryConfigError({
        mutate: () => {
          envRecord[sample.setting] = sample.value;
        },
        setting: sample.setting,
        code: sample.code,
        sentinel: sample.sentinel,
      });
    });
  }
});

describe("Slice 67 sole-optional WORKERS_CACHE_MAX_OBJECT_SIZE_MB (Slice 11/20 semantics)", () => {
  it("unset -> defined fallback (no gate): delivery succeeds 200 and Reader IS reached", async () => {
    await putOriginal();
    const url = await issueUrl(crypto.randomUUID());
    installReaderCounter(true);
    const cap = captureAll();
    let res: Response;
    try {
      delete envRecord.WORKERS_CACHE_MAX_OBJECT_SIZE_MB;
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      restoreCatalogEnv();
      restoreReader();
    }
    expect(res.status).toBe(200);
    expect(readerCalls).toBeGreaterThanOrEqual(1);
    expect(byEvent(cap.payloads, "media.config.error")).toHaveLength(0);
  });

  it("present-but-empty -> 503 CONFIG_ERROR (empty is malformed, NOT unset), Reader not called", async () => {
    await expectDeliveryConfigError({
      mutate: () => {
        envRecord.WORKERS_CACHE_MAX_OBJECT_SIZE_MB = "";
      },
      setting: "WORKERS_CACHE_MAX_OBJECT_SIZE_MB",
      code: "malformed",
    });
  });

  it("present-malformed sentinel -> 503 CONFIG_ERROR, Reader not called, raw sentinel not echoed", async () => {
    await expectDeliveryConfigError({
      mutate: () => {
        envRecord.WORKERS_CACHE_MAX_OBJECT_SIZE_MB = "SENT67WORKERS";
      },
      setting: "WORKERS_CACHE_MAX_OBJECT_SIZE_MB",
      code: "malformed",
      sentinel: "SENT67WORKERS",
    });
  });
});

describe("Slice 67 valid control (anti-vacuity for the Reader counter)", () => {
  it("untouched fixtures -> delivery 200, Reader reached, no media.config.error", async () => {
    await putOriginal();
    const url = await issueUrl(crypto.randomUUID());
    installReaderCounter(true);
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
      restoreReader();
    }
    expect(res.status).toBe(200);
    expect(readerCalls).toBeGreaterThanOrEqual(1);
    expect(byEvent(cap.payloads, "media.config.error")).toHaveLength(0);
  });
});

describe("Slice 67 grant-path full-parse coupling (Slice 34, HTTP layer)", () => {
  it("missing unrelated OPS_LOG_RETENTION_DAYS -> signed grant POST 503 CONFIG_ERROR, zero debug events; re-sign after restore succeeds (no idempotency claim consumed)", async () => {
    const uuid = crypto.randomUUID();
    const body = grantBody(uuid);
    installReaderCounter(false);
    const cap = captureAll();
    let res: Response;
    let bodyText: string;
    try {
      delete envRecord.OPS_LOG_RETENTION_DAYS;
      res = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, body));
      bodyText = await res.text();
    } finally {
      cap.stop();
      restoreCatalogEnv();
      restoreReader();
    }
    expect(res.status).toBe(503);
    // Slice 308 (Slice 292 T2): internal grant errors are enveloped
    // §2.2/§2.3 (503 -> retryable true).
    const parsed = JSON.parse(bodyText) as {
      error: { code: string; message: string; requestId: string; retryable: boolean };
    };
    expect(Object.keys(parsed)).toEqual(["error"]);
    expect(Object.keys(parsed.error).sort()).toEqual(["code", "message", "requestId", "retryable"]);
    expect(parsed.error.code).toBe("CONFIG_ERROR");
    expect(parsed.error.message).toBe("The gateway is not configured correctly.");
    expect(parsed.error.retryable).toBe(true);
    expect(parsed.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(readerCalls).toBe(0);
    const events = byEvent(cap.payloads, "media.config.error");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("CONFIG_ERROR");
    expect(events[0].errorCode).toBe("missing");
    expect(String(events[0].errorMessage)).toContain("OPS_LOG_RETENTION_DAYS");
    expect(byEvent(cap.payloads, "media.grant.debug_renewal")).toHaveLength(0);

    // Anti-vacuity + no-claim-consumed: the same uuid/body re-signed
    // after restore issues successfully (idempotency key was not taken
    // by the 503 above).
    const retry = await SELF.fetch(await sign("/_internal/v1/grants/ensure", "POST", uuid, body));
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as { success?: boolean; url?: string };
    expect(retryBody.success).toBe(true);
    expect(retryBody.url).toContain("media.viapost.net");
  });
});
