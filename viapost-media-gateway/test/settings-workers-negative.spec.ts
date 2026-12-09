// Slice 75 — WORKERS_CACHE_MAX_OBJECT_SIZE_MB sole-optional threshold:
// per-var negative pins at the pure-parser layer + the two HTTP-layer
// classes Slice 67 did not pin for this var (exponent, whitespace).
//
// WHY THIS FILE EXISTS (Slice 67 residual, slice67-catalog-negative-report.md
// "Residual per-var parser nit"): the exponent/whitespace malformed classes
// for WORKERS_CACHE_MAX_OBJECT_SIZE_MB specifically were unpinned at the
// pure-parser layer (the shared parseDecimalMbToBytes path was pinned via
// USER_DAILY_TRANSFER_LIMIT_MB in settings-catalog.spec.ts), and at the HTTP
// layer Slice 67 pinned only empty + non-numeric sentinel for WORKERS.
//
// ALREADY PINNED ELSEWHERE — deliberately NOT duplicated here:
//   - Pure parser (test/settings-catalog.spec.ts):
//       unset -> null (:298-303); present-invalid "abc"/""/"-1"/
//       "0.0000001" -> malformed/out_of_range (:305-313); overflow
//       "9007199254.740992" -> overflow (:314-318); "0" -> finite 0
//       bytes, not null (:235-245); "5.5" -> 5_500_000 (T01 mapping,
//       :122). USER_DAILY_TRANSFER_LIMIT_MB (== required decimal_mb
//       sibling) pins the shared-path classes in full (:211-295).
//   - HTTP admission (test/settings-catalog-negative.spec.ts, Slice 67):
//       unset -> 200 + Reader reached; present-empty -> 503; present
//       sentinel "SENT67WORKERS" -> 503 with no raw echo.
//   - Reader layer: resolveCacheThreshold 3-state semantics (unset ->
//       NO_GATE, invalid -> fail-closed, valid -> gate) pinned in the
//       Reader suite (Slice 20). Out of scope here.
//
// PINNED HERE (per-var, WORKERS_CACHE_MAX_OBJECT_SIZE_MB only):
//   Pure parser (parseSettingsCatalog direct calls, typed code asserted
//   per class — setting name + ConfigError.code + message naming):
//     unset (absent key AND present-undefined) -> exact null shape;
//     whitespace-only, leading/trailing whitespace -> malformed
//     (catalog no-trim decision: strict canonical regex, Slice 17);
//     exponent forms -> malformed; ".5"/"5." dot forms -> malformed;
//     negative incl. "-0" -> out_of_range; zero variants "0.0"/
//     "0.000000" -> finite 0 (never null); canonical decimals valid
//     ("1.5" -> 1_500_000 — see note below); >6dp trailing-zero
//     acceptance valid; >6dp non-exact -> malformed; overflow ->
//     overflow with the MAX_SAFE boundary value itself valid;
//     "+5"/"0x10" -> malformed.
//   HTTP admission (Slice 67 capture-restore env idiom): exponent
//   "1e3", leading-whitespace " 5.5", and whitespace-only "   " ->
//   signed delivery GET = 503 CONFIG_ERROR (errorCode "malformed"),
//   Reader fetch counter zero. (Whitespace-only at HTTP is the
//   Slice 20 semantics change — whitespace is invalid, NOT unset —
//   pinned end-to-end for this var.)
//
// NOTE on the brief's "decimal 1.5 -> invalid" cell: WORKERS is a
// decimal_mb setting (catalog kind + module header conversion rule;
// T01 pins "5.5" -> 5_500_000; Slice 20 Reader parity accepts "5.5").
// A canonical decimal with <=6dp is therefore VALID for this var; the
// invalid-decimal class for decimal_mb is the finer-than-6dp
// non-exact fraction (pinned here as "1.0000001"/"5.1234567" plus the
// pre-existing "0.0000001"). "1.5" is pinned VALID -> 1_500_000 below;
// rejecting it would contradict the catalog contract and break T01.
//
// Fixture values are the existing synthetic test values from
// settings-catalog.spec.ts / vitest.config.mts (R04: not production
// quotas, not defaults). No src changes expected: a failure here is a
// proven defect to fix minimally in src/config/settings-catalog.ts
// (the only src file this slice may touch); src/index.ts is owned by
// parallel slices and is never edited here.
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import {
  ConfigError,
  parseSettingsCatalog,
  type ConfigErrorCode,
} from "../src/config/settings-catalog";

const WORKERS = "WORKERS_CACHE_MAX_OBJECT_SIZE_MB";

// Fully-valid synthetic environment, copied from
// settings-catalog.spec.ts validEnv() (distinct value per setting so a
// swapped mapping fails; lease exactly max+300). parseSettingsCatalog
// parses the FULL catalog, so every cell needs this base.
function validEnv(): Record<string, string> {
  return {
    DASHBOARD_GRANT_TTL_SECONDS: "1100",
    DASHBOARD_GRANT_RENEW_BEFORE_SECONDS: "100",
    PROVIDER_GRANT_TTL_SECONDS: "1200",
    PROVIDER_GRANT_RENEW_BEFORE_SECONDS: "200",
    BROWSER_CACHE_TTL_SECONDS: "300",
    READER_CACHE_TTL_SECONDS: "400",
    WORKERS_CACHE_MAX_OBJECT_SIZE_MB: "5.5",
    USER_DAILY_TRANSFER_LIMIT_MB: "6.25",
    MAX_DASHBOARD_STREAMS_PER_USER: "71",
    MAX_DASHBOARD_STREAMS_PER_MEDIA: "72",
    MAX_STREAM_DURATION_SECONDS: "610",
    STREAM_LEASE_TTL_SECONDS: "910",
    SETTLED_STREAM_ID_RETENTION_SECONDS: "620",
    USAGE_SYNC_BATCH_DELAY_SECONDS: "630",
    DAILY_USAGE_RETENTION_DAYS: "640",
    MEDIA_DELIVERY_MODE: "CACHE_FIRST",
    READER_CACHE_SCHEMA_VERSION: "v-test-1",
    USAGE_SYNC_AUTO_RETRY: "false",
    OPS_LOG_RETENTION_DAYS: "650",
    SECURITY_LOG_RETENTION_DAYS: "660",
    DEBUG_GRANT_RENEWAL_LOG: "true",
  };
}

function expectWorkersError(
  envRecord: Record<string, string | undefined>,
  code: ConfigErrorCode,
): ConfigError {
  let caught: unknown;
  try {
    parseSettingsCatalog(envRecord);
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected ConfigError(${code}) for ${WORKERS}`).toBeInstanceOf(ConfigError);
  const err = caught as ConfigError;
  expect(err.setting).toBe(WORKERS);
  expect(err.code).toBe(code);
  expect(err.message).toContain(WORKERS);
  return err;
}

function workersValue(raw: string): Record<string, string | undefined> {
  return { ...validEnv(), [WORKERS]: raw };
}

// ---------------------------------------------------------------------
// Pure parser: sole-optional unset shape (exact fallback result)
// ---------------------------------------------------------------------
describe("Slice 75 WORKERS pure parser: unset -> exact null shape (sole-optional fallback)", () => {
  it("absent key -> workersCacheMaxObjectSizeBytes null, rest of catalog parsed normally (no substitution)", () => {
    const envRecord = validEnv();
    delete envRecord[WORKERS];
    const parsed = parseSettingsCatalog(envRecord);
    // The defined fallback is explicit null (no gate) — never 0, never a
    // default number, never another setting's value (Slice 11/20).
    expect(parsed.workersCacheMaxObjectSizeBytes).toBeNull();
    expect(parsed.dashboardGrantTtlSeconds).toBe(1100);
    expect(parsed.userDailyTransferLimitBytes).toBe(6_250_000);
    expect(parsed.mediaDeliveryMode).toBe("CACHE_FIRST");
  });

  it("present-but-undefined value -> null (undefined is the ONLY unset case)", () => {
    const envRecord: Record<string, string | undefined> = {
      ...validEnv(),
      [WORKERS]: undefined,
    };
    expect(parseSettingsCatalog(envRecord).workersCacheMaxObjectSizeBytes).toBeNull();
  });
});

// ---------------------------------------------------------------------
// Pure parser: malformed classes (catalog no-trim, no leniency)
// ---------------------------------------------------------------------
describe("Slice 75 WORKERS pure parser: whitespace classes -> malformed (no trimming)", () => {
  it("whitespace-only -> malformed (NOT unset; Slice 20 semantics)", () => {
    for (const bad of [" ", "   ", "\t"]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });

  it("leading/trailing whitespace around a valid decimal -> malformed", () => {
    for (const bad of [" 5.5", "5.5 ", " 5", "5 ", "\t5.5", "5.5\t", " 1.5 "]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });
});

describe("Slice 75 WORKERS pure parser: exponent / sign / hex forms -> malformed", () => {
  it("exponent forms -> malformed (1e3 class, unpinned per-var before Slice 67)", () => {
    for (const bad of ["1e3", "1E3", "1e-3", "5.5e2"]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });

  it("leading '+' and hex forms -> malformed", () => {
    for (const bad of ["+5", "+5.5", "0x10"]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });
});

describe("Slice 75 WORKERS pure parser: dot forms -> malformed (digits required both sides)", () => {
  it('".5" / "5." / "." -> malformed', () => {
    for (const bad of [".5", "5.", "."]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });

  it('"-."-style negative dot form is malformed, not out_of_range (regex runs before negativity check)', () => {
    expectWorkersError(workersValue("-.5"), "malformed");
  });
});

// ---------------------------------------------------------------------
// Pure parser: semantic classes (out_of_range / finite zero)
// ---------------------------------------------------------------------
describe("Slice 75 WORKERS pure parser: negative -> out_of_range (incl. -0)", () => {
  it("negative decimals -> out_of_range, typed per value", () => {
    // "-1" itself is already pinned per-var (settings-catalog.spec.ts
    // :306-313); these are the additional per-var negative cells.
    for (const bad of ["-0.5", "-1.5", "-0"]) {
      expectWorkersError(workersValue(bad), "out_of_range");
    }
  });
});

describe("Slice 75 WORKERS pure parser: zero -> finite 0 bytes, never null/unlimited", () => {
  it('"0.0" and "0.000000" -> 0 (number), distinct from unset null ("0" pinned in settings-catalog.spec.ts:239-244)', () => {
    for (const raw of ["0.0", "0.000000"]) {
      const parsed = parseSettingsCatalog(workersValue(raw));
      expect(parsed.workersCacheMaxObjectSizeBytes, raw).toBe(0);
      expect(parsed.workersCacheMaxObjectSizeBytes).not.toBeNull();
      expect(typeof parsed.workersCacheMaxObjectSizeBytes).toBe("number");
    }
  });
});

// ---------------------------------------------------------------------
// Pure parser: valid decimal_mb acceptance (per-var completion)
// ---------------------------------------------------------------------
describe("Slice 75 WORKERS pure parser: canonical decimal_mb values valid (exact BigInt conversion)", () => {
  it('"1.5" -> 1_500_000 bytes (decimal_mb accepts canonical decimals; see header note)', () => {
    const parsed = parseSettingsCatalog(workersValue("1.5"));
    expect(parsed.workersCacheMaxObjectSizeBytes).toBe(1_500_000);
  });

  it("smallest positive quantum and leading zeros -> exact bytes", () => {
    expect(parseSettingsCatalog(workersValue("0.000001")).workersCacheMaxObjectSizeBytes).toBe(1);
    expect(parseSettingsCatalog(workersValue("007.5")).workersCacheMaxObjectSizeBytes).toBe(7_500_000);
  });

  it(">6dp fraction with all-zero extra digits -> valid, exact (trailing-zero acceptance)", () => {
    const cases: Array<[string, number]> = [
      ["1.5000000", 1_500_000],
      ["2.0000000000", 2_000_000],
      ["0.5000000", 500_000],
    ];
    for (const [raw, bytes] of cases) {
      expect(
        parseSettingsCatalog(workersValue(raw)).workersCacheMaxObjectSizeBytes,
        raw,
      ).toBe(bytes);
    }
  });

  it(">6dp fraction with a non-zero extra digit -> malformed (not exact in bytes)", () => {
    // "0.0000001" is already pinned per-var (settings-catalog.spec.ts
    // :306); these extend the class to nonzero integer parts.
    for (const bad of ["1.0000001", "5.1234567"]) {
      expectWorkersError(workersValue(bad), "malformed");
    }
  });
});

// ---------------------------------------------------------------------
// Pure parser: overflow fail-closed + MAX_SAFE boundary acceptance
// ---------------------------------------------------------------------
describe("Slice 75 WORKERS pure parser: overflow -> overflow (fail-closed, never wraps)", () => {
  it("byte conversion past MAX_SAFE_INTEGER via a large integer part -> overflow", () => {
    // The fractional-boundary overflow cell ("9007199254.740992") is
    // already pinned per-var (settings-catalog.spec.ts:314-318).
    expectWorkersError(workersValue("9999999999999"), "overflow");
  });

  it("boundary value whose bytes == MAX_SAFE_INTEGER exactly -> valid (per-var)", () => {
    const parsed = parseSettingsCatalog(workersValue("9007199254.740991"));
    expect(parsed.workersCacheMaxObjectSizeBytes).toBe(Number.MAX_SAFE_INTEGER);
  });
});

// ---------------------------------------------------------------------
// HTTP admission layer (Slice 67 capture-restore env idiom).
// Only the classes Slice 67 left unpinned for WORKERS: exponent and
// whitespace. Empty/sentinel/unset are pinned in
// settings-catalog-negative.spec.ts and are not duplicated here.
// ---------------------------------------------------------------------
const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/slice75.mp4";

// --- runtime env mutation, capture-restore (Slice 43/67 idiom) -------
const envRecord = env as unknown as Record<string, unknown>;
const ORIGINAL_WORKERS_VALUE = envRecord[WORKERS];

function restoreWorkersEnv(): void {
  if (ORIGINAL_WORKERS_VALUE === undefined) delete envRecord[WORKERS];
  else envRecord[WORKERS] = ORIGINAL_WORKERS_VALUE;
}

// --- Reader stub counter (non-delegating: 503 must precede Reader) ---
type ReaderFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const readerBinding = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
let savedReaderFetch: unknown;
let readerInstalled = false;
let readerCalls = 0;

function installReaderCounter(): void {
  savedReaderFetch = readerBinding.fetch;
  readerCalls = 0;
  readerInstalled = true;
  (readerBinding as unknown as Record<string, unknown>).fetch = async (): Promise<Response> => {
    readerCalls += 1;
    return new Response("reader must not be called", { status: 502 });
  };
}

function restoreReader(): void {
  if (!readerInstalled) return;
  (readerBinding as unknown as Record<string, unknown>).fetch = savedReaderFetch;
  readerInstalled = false;
}

afterEach(() => {
  restoreWorkersEnv();
  restoreReader();
  vi.restoreAllMocks();
});

// --- console capture ---------------------------------------------------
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

// --- signed grant issuance (event-catalog / Slice 67 idiom) ----------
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
    mediaFileId: "media-slice75",
    r2ObjectKey: ORIGINAL_KEY,
    deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice75",
    generation: 1,
    tenantId: "tenant-slice75",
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

/** Issue a grant under valid fixtures, install the WORKERS value,
 *  deliver, and assert the 503 CONFIG_ERROR admission surface with
 *  the Reader never called (Slice 67 harness, narrowed to one var). */
async function expectWorkersDelivery503(raw: string): Promise<void> {
  const url = await issueUrl(crypto.randomUUID());
  installReaderCounter();
  const cap = captureAll();
  let res: Response;
  let bodyText: string;
  try {
    envRecord[WORKERS] = raw;
    res = await SELF.fetch(url);
    bodyText = await res.text();
  } finally {
    cap.stop();
    restoreWorkersEnv();
    restoreReader();
  }
  expect(res.status).toBe(503);
  expect(JSON.parse(bodyText)).toEqual({ success: false, error: "CONFIG_ERROR" });
  expect(readerCalls).toBe(0);
  const events = byEvent(cap.payloads, "media.config.error");
  expect(events).toHaveLength(1);
  expect(events[0].outcome).toBe("CONFIG_ERROR");
  expect(events[0].status).toBe(503);
  expect(events[0].errorCode).toBe("malformed");
  expect(String(events[0].errorMessage)).toContain(WORKERS);
}

describe("Slice 75 WORKERS HTTP admission: exponent/whitespace classes -> 503 CONFIG_ERROR, Reader not called", () => {
  it('exponent "1e3" -> 503 CONFIG_ERROR (malformed), Reader counter zero', async () => {
    await expectWorkersDelivery503("1e3");
  });

  it('leading-whitespace " 5.5" -> 503 CONFIG_ERROR (malformed, no trimming), Reader counter zero', async () => {
    await expectWorkersDelivery503(" 5.5");
  });

  it('whitespace-only "   " -> 503 CONFIG_ERROR (malformed, NOT unset/no-gate), Reader counter zero', async () => {
    await expectWorkersDelivery503("   ");
  });
});
