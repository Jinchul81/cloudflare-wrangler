// Slice 82 — Gateway event-catalog completeness audit + membership
// invariant (test-only; src is READ-ONLY for this slice).
//
// Two layers:
//
// 1. MEMBERSHIP INVARIANT (fs-free in the miniflare pool): the canonical
//    EXPECTED_GATEWAY_EVENTS set below must equal the set of event names
//    actually emitted in src/. New logEvent/logError emit sites fail
//    here until they are cataloged — that is the point. Method: Vite
//    transform-time `import.meta.glob("../src/**/*.ts", {query:"?raw"})`
//    reads the host files in Node and embeds their text; the assertions
//    then run inside workerd on plain strings. (Verified by probe this
//    slice: `node:fs` exists in-pool via nodejs-compat but host reads
//    fail — "no such file or directory, readAll '/bundle/src/index.ts'"
//    — so direct fs reads are NOT available in the cloudflare pool;
//    transform-time glob-raw is the working equivalent of an fs scan.)
//    Exclusions, by explicit rule:
//      - src/observability/logger.ts — the sink itself (logEvent/logError
//        definitions + console.*(payload) lines); never a call site.
//      - `media.reader.cache_result` was a RAW console.log bypass alias
//        (reader-service.ts); since Slice 87 it is a normal logEvent emit
//        extracted via the logEvent rule (still cataloged below).
//      - `media.grant.debug_renewal` is emitted through the forced
//        constant GRANT_DEBUG_RENEWAL_EVENT (grant-debug-log.ts); string
//        constants `const X = "media.…"` are resolved generically.
//    The same extraction runs over the sibling Reader src
//    (../../viapost-media-reader/src) with its own two-name catalog.
//
// 2. GAP PINS for names that were UNPINNED at the Slice 50 audit and are
//    SELF-reachable through existing harnesses (Slice 35 sign/issue and
//    Slice 59 capture patterns): grant.issued, grant.conflict,
//    policy.synced, delivery.session_rate_limited, delivery.not_modified,
//    delivery.completed (HEAD path), dispatcher.completed (scheduled).
//    Each pin is exactly-one + a selectivity assertion (the event does
//    NOT fire on the neighbouring path). Names pinned by Slices
//    35/43/44/55/58/59/62/70 are NOT re-pinned here (see the Slice 82
//    report inventory).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { drainPendingIntents } from "../src/services/byte-quota-service";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";

// `import.meta.glob` needs a type without pulling vite/client into the
// project's tsconfig (out of this slice's one-file surface). The call
// sites below must stay literal `import.meta.glob(…)` — Vite statically
// replaces only that exact form (probe-verified this slice).
declare global {
  interface ImportMeta {
    glob(
      pattern: string,
      options?: { query?: string; import?: string; eager?: boolean },
    ): Record<string, unknown>;
  }
}

// ---------------------------------------------------------------------
// Canonical catalogs (the membership-invariant expectation)
// ---------------------------------------------------------------------

/** Every event name emitted by Gateway src today (25 logger names;
 *  cache_result joined the logger catalog at Slice 87 via logEvent).
 *  Snapshot: Slice 82, 2026-12-08T22:54+01:00 — includes Slice 70's
 *  index.ts additions (byte_settlement_failed, heartbeat_failed). */
const EXPECTED_GATEWAY_EVENTS: ReadonlySet<string> = new Set([
  "media.dispatcher.completed",
  "media.dispatcher.phase_failed",
  "media.gateway.unhandled_error",
  "media.grant.auth_failed",
  "media.config.error",
  "media.grant.conflict",
  "media.grant.issued",
  "media.grant.debug_renewal",
  "media.policy.synced",
  "media.grant.revoked_attempted",
  "media.delivery.session_rate_limited",
  "media.delivery.not_modified",
  "media.delivery.stream_capacity_exceeded",
  "media.admission.rejected",
  "media.reader.unavailable",
  "media.reader.contract_violation",
  "media.quota.denied",
  "media.settlement.byte_settlement_failed",
  "media.stream.heartbeat_failed",
  "media.delivery.completed",
  "media.security.revoked_key_attempted",
  "media.settlement.uncertain",
  "media.settlement.dispatcher_failed",
  "media.reader.proxy_5xx",
  "media.delivery.byte_limit_exceeded",
  // stream-wrap.ts pump abort emit (Slice 239 / Slice 227 T3).
  "media.delivery.revoked_interrupted",
  // reader-service.ts logEvent emit (Slice 87; was raw-console bypass).
  "media.reader.cache_result",
  // Slice 267: handleDeletionPost respond() emits one literal per
  // DeletionOp (begin | drain | finalize) — formerly the unresolvable
  // `media.deletion.${op}` template (UNRESOLVED:no-event-token).
  "media.deletion.begin",
  "media.deletion.drain",
  "media.deletion.finalize",
]);

/** Reader's own catalog (sibling repo src). Slice 62 pins both. */
const EXPECTED_READER_EVENTS: ReadonlySet<string> = new Set([
  "media.reader.completed",
  "media.reader.unhandled_error",
]);

// Transform-time raw src texts (see header for method + probe evidence).
const gatewaySrcFiles = import.meta.glob("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as unknown as Record<string, string>;
const readerSrcFiles = import.meta.glob("../../viapost-media-reader/src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as unknown as Record<string, string>;

/** Sink file excluded by explicit rule (definitions, not emit sites). */
const LOGGER_SINK_SUFFIX = "src/observability/logger.ts";

interface EmitSite {
  file: string;
  line: number;
  via: "logEvent" | "logError" | "console-object";
  event: string;
}

function normalizePath(key: string): string {
  // Glob keys are importer-relative ("../src/index.ts"); report them
  // workspace-relative ("src/index.ts") for readable failures.
  return key.replace(/^\.\.\//, "");
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/** Generic string-constant resolution: `const NAME = "media.…"` anywhere
 *  in the same src tree (covers GRANT_DEBUG_RENEWAL_EVENT). */
function collectEventConstants(files: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  const re = /(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*["'](media\.[\w.]+)["']/g;
  for (const text of Object.values(files)) {
    for (const m of text.matchAll(re)) map.set(m[1], m[2]);
  }
  return map;
}

/**
 * Extract every emit site from raw src texts:
 *  - each `logEvent(` / `logError(` call → the first `event:` token in
 *    the following window (literal, or identifier resolved via the
 *    constant map; an unresolved identifier yields `UNRESOLVED:<name>`,
 *    which fails the subset assertion loudly);
 *  - each `console.log|warn|error({ … event: "…" }` object → bypass alias.
 * The logger sink file is skipped by explicit rule.
 */
function extractGatewayEmitSites(files: Record<string, string>): EmitSite[] {
  const constants = collectEventConstants(files);
  const sites: EmitSite[] = [];
  for (const [rawKey, text] of Object.entries(files)) {
    const file = normalizePath(rawKey);
    if (file.endsWith(LOGGER_SINK_SUFFIX)) continue;
    const callRe = /\b(logEvent|logError)\(/g;
    for (const m of text.matchAll(callRe)) {
      const via = m[1] as EmitSite["via"];
      const window = text.slice(m.index, m.index + 800);
      const ev = /event:\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))/.exec(window);
      if (!ev) {
        sites.push({ file, line: lineAt(text, m.index), via, event: "UNRESOLVED:no-event-token" });
        continue;
      }
      const literal = ev[1] ?? ev[2];
      const ident = ev[3];
      const event = literal ?? constants.get(ident ?? "") ?? `UNRESOLVED:${ident ?? "?"}`;
      sites.push({ file, line: lineAt(text, m.index), via, event });
    }
    const consoleRe = /console\.(?:log|warn|error)\(\s*\{[^}]*?event:\s*["']([^"']+)["']/gs;
    for (const m of text.matchAll(consoleRe)) {
      sites.push({ file, line: lineAt(text, m.index), via: "console-object", event: m[1] });
    }
  }
  return sites;
}

/** Reader emit literals: every `event: "media.…"` in Reader src. */
function extractReaderEventNames(files: Record<string, string>): string[] {
  const names: string[] = [];
  const re = /event:\s*["'](media\.[\w.]+)["']/g;
  for (const text of Object.values(files)) {
    for (const m of text.matchAll(re)) names.push(m[1]);
  }
  return names;
}

// ---------------------------------------------------------------------
// Membership invariant
// ---------------------------------------------------------------------

describe("Slice 82 membership invariant — Gateway catalog == src emits", () => {
  const sites = extractGatewayEmitSites(gatewaySrcFiles);
  const emitted = new Set(sites.map((s) => s.event));

  it("anti-vacuity: glob found the real src tree (index.ts + services present)", () => {
    const files = Object.keys(gatewaySrcFiles).map(normalizePath);
    expect(files).toContain("src/index.ts");
    expect(files).toContain("src/services/reader-service.ts");
    expect(files.length).toBeGreaterThan(10);
    // 33 logger emit sites / 30 distinct event names today (previous
    // duplicates media.config.error, media.dispatcher.phase_failed,
    // media.settlement.dispatcher_failed emit from 2 sites each;
    // cache_result via logEvent since Slice 87; the 3 media.deletion.*
    // names emit from 3 sites since Slice 267) + 0 console bypasses.
    expect(sites.length).toBeGreaterThanOrEqual(26);
  });

  it("(a) every cataloged name is emitted somewhere in Gateway src", () => {
    const missing = [...EXPECTED_GATEWAY_EVENTS].filter((n) => !emitted.has(n));
    expect(missing, `cataloged but never emitted: ${missing.join(", ")}`).toEqual([]);
  });

  it("(b) every logEvent/logError/console-object literal in Gateway src is cataloged", () => {
    const uncatalogned = sites.filter((s) => !EXPECTED_GATEWAY_EVENTS.has(s.event));
    expect(
      uncatalogned.map((s) => `${s.event} @ ${s.file}:${s.line} (${s.via})`),
      "new emit site(s) found — catalog them in EXPECTED_GATEWAY_EVENTS (and pin or disposition them)",
    ).toEqual([]);
  });

  it("cache_result: extracted via the logEvent rule at reader-service (Slice 87 migration; still cataloged)", () => {
    const alias = sites.filter((s) => s.event === "media.reader.cache_result");
    expect(alias).toHaveLength(1);
    expect(alias[0].via).toBe("logEvent");
    expect(alias[0].file).toBe("src/services/reader-service.ts");
  });

  it("Reader mini-catalog: exactly {completed, unhandled_error} emitted in Reader src (Slice 62 pins both)", () => {
    const names = new Set(extractReaderEventNames(readerSrcFiles));
    expect(Object.keys(readerSrcFiles).length).toBeGreaterThan(0);
    expect([...names].sort()).toEqual([...EXPECTED_READER_EVENTS].sort());
  });
});

// ---------------------------------------------------------------------
// Slice 35 harness (verbatim pattern: sign / grantBody / issueUrl)
// ---------------------------------------------------------------------

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";
const ORIGINAL_KEY = "user/t/m1.mp4";
const ORIGINAL_BODY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const TENANT = "tenant-s82";

type Payload = Record<string, unknown>;
type Call = { method: "log" | "warn" | "error"; args: unknown[] };

function captureAll(): { calls: Call[]; payloads: Payload[]; stop: () => void } {
  const calls: Call[] = [];
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { calls, payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

function expectClean(payload: Payload, extraMarkers: string[] = []): void {
  const serialized = JSON.stringify(payload);
  for (const marker of [BACKEND_SECRET, SIGNING_SECRET, LOOKUP_SECRET, ORIGINAL_KEY, ...extraMarkers]) {
    expect(serialized).not.toContain(marker);
  }
}

async function sign(path: string, method: string, idem: string, rawBody: string, secret = BACKEND_SECRET): Promise<Request> {
  const ts = String(Math.floor(Date.now() / 1000));
  const sha = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const hex = Array.from(new Uint8Array(sha)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const canonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", KEY_ID, ts, method, path, idem, hex].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  const sigHex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const headers: Record<string, string> = {
    "X-Viapost-Key-Id": KEY_ID, "X-Viapost-Timestamp": ts, "X-Viapost-Signature": sigHex, "Idempotency-Key": idem,
  };
  // U-03 T9: the route-scoped drain GET omits Content-Type and body.
  if (method !== "GET") headers["Content-Type"] = "application/json";
  return new Request(`https://media.viapost.net${path}`, {
    method,
    headers,
    body: method === "GET" ? undefined : rawBody,
  });
}

function grantBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    mediaFileId: "media-s82", r2ObjectKey: ORIGINAL_KEY, deliveryFileName: "video.mp4",
    fileSizeBytes: "104857600", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s82",
    generation: 1, tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
    effectivePolicy: { providerGrantTtlSeconds: 7200 }, ...overrides,
  });
}

async function issueUrl(uuid: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, ...overrides }));
  const res = await SELF.fetch(req);
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

async function putOriginal() {
  const bucket = (env as unknown as { MEDIA_BUCKET: R2Bucket }).MEDIA_BUCKET;
  await bucket.put(ORIGINAL_KEY, ORIGINAL_BODY, { httpMetadata: { contentType: "video/mp4" } });
}

// ---------------------------------------------------------------------
// Gap pins (UNPINNED at Slice 50 + SELF-reachable via the harnesses above)
// ---------------------------------------------------------------------

describe("Slice 82 gap pins — media.grant.issued", () => {
  it("successful issuance -> exactly one media.grant.issued (GRANT_ISSUED, 200)", async () => {
    const uuid = "e8200000-e29b-41d4-a716-446655440801";
    const cap = captureAll();
    let res: Response;
    try {
      const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid }));
      res = await SELF.fetch(req);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.grant.issued");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("GRANT_ISSUED");
    expect(events[0].status).toBe(200);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].deliveryVersion).toBe(2);
    expectClean(events[0]);
    expect(byEvent(cap.payloads, "media.grant.conflict")).toHaveLength(0);
  });

  it("selectivity: bad-signature issuance -> zero media.grant.issued", async () => {
    const uuid = "e8200000-e29b-41d4-a716-446655440802";
    const cap = captureAll();
    let res: Response;
    try {
      const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid }), "wrong-secret-wrong-secret-wrong-00000");
      res = await SELF.fetch(req);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(401);
    expect(byEvent(cap.payloads, "media.grant.issued")).toHaveLength(0);
    // Anti-vacuity: the rejection really was processed (Slice 35 pin).
    expect(byEvent(cap.payloads, "media.grant.auth_failed")).toHaveLength(1);
  });
});

describe("Slice 82 gap pins — media.grant.conflict", () => {
  it("same UUID, different object key -> 409 + exactly one media.grant.conflict; identical re-issue -> zero", async () => {
    const uuid = "e8200000-e29b-41d4-a716-446655440803";
    await issueUrl(uuid); // first issuance (uncaptured)
    // Identical re-issue: idempotent 200, no conflict event.
    const capOk = captureAll();
    let okRes: Response;
    try {
      const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid }));
      okRes = await SELF.fetch(req);
      await okRes.arrayBuffer().catch(() => undefined);
    } finally {
      capOk.stop();
    }
    expect(okRes.status).toBe(200);
    expect(byEvent(capOk.payloads, "media.grant.conflict")).toHaveLength(0);
    // Conflicting re-issue (different fingerprint): 409 + exactly one.
    const cap = captureAll();
    let res: Response;
    try {
      const req = await sign("/_internal/v1/grants/ensure", "POST", uuid, grantBody({ uuid, idempotencyKey: uuid, r2ObjectKey: "user/t/other-s82.mp4" }));
      res = await SELF.fetch(req);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(409);
    const events = byEvent(cap.payloads, "media.grant.conflict");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("IDEMPOTENCY_KEY_MISMATCH");
    expect(events[0].status).toBe(409);
    expectClean(events[0]);
  });
});

describe("Slice 82 gap pins — media.policy.synced", () => {
  it("valid policy PUT -> exactly one media.policy.synced (200, tenantRef, decision); invalid body -> zero", async () => {
    const tenant = "tenant-s82-policy";
    const path = `/_internal/v1/tenants/${tenant}/media-policy`;
    const body = JSON.stringify({
      platformPolicyRevision: 1, tenantPolicyVersion: 1,
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    const cap = captureAll();
    let res: Response;
    try {
      const req = await sign(path, "PUT", "e8200000-e29b-41d4-a716-446655440804", body);
      res = await SELF.fetch(req);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.policy.synced");
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe(200);
    expect(events[0].tenantRef).toBe(tenant);
    expect(events[0].outcome).toBe("APPLY");
    expectClean(events[0]);
    // Selectivity: invalid policy (no effectivePolicy) -> 400, zero synced.
    const capBad = captureAll();
    let badRes: Response;
    try {
      const req = await sign(path, "PUT", "e8200000-e29b-41d4-a716-446655440805", JSON.stringify({ platformPolicyRevision: 2, tenantPolicyVersion: 2 }));
      badRes = await SELF.fetch(req);
      await badRes.arrayBuffer().catch(() => undefined);
    } finally {
      capBad.stop();
    }
    expect(badRes.status).toBe(400);
    expect(byEvent(capBad.payloads, "media.policy.synced")).toHaveLength(0);
  });
});

describe("Slice 82 gap pins — media.delivery.session_rate_limited", () => {
  it("dashboard burst 0 -> 429 + exactly one media.delivery.session_rate_limited; normal burst -> zero", async () => {
    await putOriginal();
    const limitedUrl = await issueUrl("e8200000-e29b-41d4-a716-446655440806", {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s82-limited",
      effectivePolicy: { providerGrantTtlSeconds: 7200, sessionBurstCapacity: 0, sessionRefillPerSecond: 0 },
    });
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(limitedUrl);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(429);
    const events = byEvent(cap.payloads, "media.delivery.session_rate_limited");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("SESSION_RATE_LIMITED");
    expect(events[0].status).toBe(429);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [limitedUrl]);
    // Selectivity: normal-burst dashboard delivery succeeds, zero events.
    const okUrl = await issueUrl("e8200000-e29b-41d4-a716-446655440807", {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s82-normal",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    const capOk = captureAll();
    let okRes: Response;
    try {
      okRes = await SELF.fetch(okUrl);
      await okRes.arrayBuffer().catch(() => undefined);
    } finally {
      capOk.stop();
    }
    expect(okRes.status).toBe(200);
    expect(byEvent(capOk.payloads, "media.delivery.session_rate_limited")).toHaveLength(0);
  });
});

describe("Slice 82 gap pins — media.delivery.not_modified", () => {
  it("dashboard conditional GET with matching ETag -> 304 + exactly one media.delivery.not_modified; unconditional GET -> zero", async () => {
    await putOriginal();
    const url = await issueUrl("e8200000-e29b-41d4-a716-446655440808", {
      accessMode: "DASHBOARD_PREVIEW", authenticatedUserId: "user-s82-nm",
      effectivePolicy: { providerGrantTtlSeconds: 7200 },
    });
    // Unconditional GET (selectivity phase): 200, zero not_modified.
    const capFirst = captureAll();
    let first: Response;
    try {
      first = await SELF.fetch(url);
      await first.arrayBuffer().catch(() => undefined);
    } finally {
      capFirst.stop();
    }
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(byEvent(capFirst.payloads, "media.delivery.not_modified")).toHaveLength(0);
    // Conditional GET with the captured ETag: dashboard preflight 304.
    const cap = captureAll();
    let res: Response;
    try {
      res = await SELF.fetch(url, { headers: { "If-None-Match": etag! } });
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(304);
    const events = byEvent(cap.payloads, "media.delivery.not_modified");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("NOT_MODIFIED");
    expect(events[0].status).toBe(304);
    expect(events[0].accessMode).toBe("DASHBOARD_PREVIEW");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expectClean(events[0], [url]);
  });
});

describe("Slice 82 gap pins — media.delivery.completed", () => {
  it("HEAD delivery -> exactly one media.delivery.completed (DELIVERY_COMPLETED); streaming GET -> zero (wrapped return)", async () => {
    await putOriginal();
    const url = await issueUrl("e8200000-e29b-41d4-a716-446655440809", { accessMode: "PROVIDER_FETCH" });
    const cap = captureAll();
    let headRes: Response;
    try {
      headRes = await SELF.fetch(url, { method: "HEAD" });
      await headRes.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(headRes.status).toBe(200);
    const events = byEvent(cap.payloads, "media.delivery.completed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("DELIVERY_COMPLETED");
    expect(events[0].status).toBe(200);
    expect(events[0].accessMode).toBe("PROVIDER_FETCH");
    expect(events[0].tenantRef).toBe(TENANT);
    expect(events[0].requestId).toBe(events[0].deliveryId);
    expect(typeof events[0].durationMs).toBe("number");
    expectClean(events[0], [url]);
    // Selectivity: GET streams through wrapStream and returns early —
    // the delivery.completed tail is unreachable on that path.
    const capGet = captureAll();
    let getRes: Response;
    try {
      getRes = await SELF.fetch(url);
      const body = await getRes.arrayBuffer().catch(() => undefined);
      expect(getRes.status).toBe(200);
      expect(new Uint8Array(body!)).toEqual(ORIGINAL_BODY);
    } finally {
      capGet.stop();
    }
    expect(byEvent(capGet.payloads, "media.delivery.completed")).toHaveLength(0);
  });
});

describe("Slice 82 gap pins — media.dispatcher.completed", () => {
  it("scheduled() drain -> exactly one media.dispatcher.completed (DISPATCHER_COMPLETED); direct drainPendingIntents -> zero", async () => {
    const stubEnv = dispatcherStubEnv();
    const cap = captureAll();
    try {
      await (worker as unknown as {
        scheduled: (c: unknown, e: GatewayEnv, ctx: unknown) => Promise<void>;
      }).scheduled({}, stubEnv, {});
    } finally {
      cap.stop();
    }
    const events = byEvent(cap.payloads, "media.dispatcher.completed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("DISPATCHER_COMPLETED");
    expect(typeof events[0].durationMs).toBe("number");
    expectClean(events[0]);
    // Selectivity: the bare dispatcher service emits no completed event;
    // only the scheduled() wrapper logs it (counts ride span attrs).
    const capDirect = captureAll();
    let drained: { delivered: number; failed: number };
    try {
      drained = await drainPendingIntents(stubEnv);
    } finally {
      capDirect.stop();
    }
    expect(drained).toEqual({ delivered: 0, failed: 0 });
    expect(byEvent(capDirect.payloads, "media.dispatcher.completed")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// Slice 267 gap pins — media.deletion.{begin,drain,finalize}
// (handleDeletionPost respond() emits; fields per emit site:
// event/status/outcome/durationMs + errorCode only on >=400, all
// allowlisted — no media/deletion ids in the payload.)
// ---------------------------------------------------------------------

const DELETION_ID_S267 = "11111111-1111-4111-8111-111111111111";

async function callDeletionS267(
  op: "begin" | "drain" | "finalize",
  mediaId: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  // T8: finalize ids ride signed URL segments; body carries only `extra`.
  const path =
    op === "begin"
      ? "/_internal/v1/deletions/begin"
      : op === "drain"
        ? `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(DELETION_ID_S267)}/drain-status`
        : `/_internal/v1/deletions/${encodeURIComponent(mediaId)}/${encodeURIComponent(DELETION_ID_S267)}/finalize`;
  // U-03 T9: drain is an empty-body GET; other ops keep their POST body.
  const rawBody = op === "drain" ? "" : JSON.stringify(op === "finalize" ? { ...extra } : { mediaId, deletionId: DELETION_ID_S267, ...extra });
  return SELF.fetch(await sign(path, op === "drain" ? "GET" : "POST", `${mediaId}:${DELETION_ID_S267}:${op}`, rawBody));
}

describe("Slice 267 gap pins — media.deletion.begin", () => {
  it("Begin happy -> exactly one media.deletion.begin (BEGIN_ACK, 200, no errorCode); drain/finalize emit zero", async () => {
    const media = "s267-begin-media";
    const cap = captureAll();
    let res: Response;
    try {
      res = await callDeletionS267("begin", media);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.deletion.begin");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("BEGIN_ACK");
    expect(events[0].status).toBe(200);
    expect(events[0].errorCode).toBeUndefined();
    expect(typeof events[0].durationMs).toBe("number");
    expectClean(events[0], [media, DELETION_ID_S267]);
    expect(byEvent(cap.payloads, "media.deletion.drain")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.deletion.finalize")).toHaveLength(0);
  });
});

describe("Slice 267 gap pins — media.deletion.drain", () => {
  it("unknown-media drain -> exactly one media.deletion.drain (NOT_FOUND, 404, errorCode NOT_FOUND); begun drain -> DRAIN_COMPLETED 200", async () => {
    // Error cell first (separate unknown media): errorCode rides >=400.
    const unknown = "s267-drain-unknown";
    const capErr = captureAll();
    let errRes: Response;
    try {
      errRes = await callDeletionS267("drain", unknown);
      await errRes.arrayBuffer().catch(() => undefined);
    } finally {
      capErr.stop();
    }
    expect(errRes.status).toBe(404);
    const errEvents = byEvent(capErr.payloads, "media.deletion.drain");
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0].outcome).toBe("NOT_FOUND");
    expect(errEvents[0].status).toBe(404);
    expect(errEvents[0].errorCode).toBe("NOT_FOUND");
    expect(typeof errEvents[0].durationMs).toBe("number");
    expectClean(errEvents[0], [unknown, DELETION_ID_S267]);
    expect(byEvent(capErr.payloads, "media.deletion.begin")).toHaveLength(0);
    expect(byEvent(capErr.payloads, "media.deletion.finalize")).toHaveLength(0);
    // Happy cell: uncaptured Begin, then captured drain (trivial latch).
    const media = "s267-drain-media";
    const begun = await callDeletionS267("begin", media);
    expect(begun.status).toBe(200);
    await begun.arrayBuffer().catch(() => undefined);
    const cap = captureAll();
    let res: Response;
    try {
      res = await callDeletionS267("drain", media);
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.deletion.drain");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("DRAIN_COMPLETED");
    expect(events[0].status).toBe(200);
    expect(events[0].errorCode).toBeUndefined();
    expect(typeof events[0].durationMs).toBe("number");
    expectClean(events[0], [media, DELETION_ID_S267]);
    expect(byEvent(cap.payloads, "media.deletion.begin")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.deletion.finalize")).toHaveLength(0);
  });
});

describe("Slice 267 gap pins — media.deletion.finalize", () => {
  it("drained Finalize -> exactly one media.deletion.finalize (FINALIZED, 200, no errorCode); begin/drain emit zero", async () => {
    const media = "s267-finalize-media";
    const begun = await callDeletionS267("begin", media);
    expect(begun.status).toBe(200);
    await begun.arrayBuffer().catch(() => undefined);
    const drained = await callDeletionS267("drain", media);
    expect(drained.status).toBe(200);
    await drained.arrayBuffer().catch(() => undefined);
    const cap = captureAll();
    let res: Response;
    try {
      res = await callDeletionS267("finalize", media, {
        deleteAttestation: { deletedAt: new Date(Date.now() - 60_000).toISOString() },
      });
      await res.arrayBuffer().catch(() => undefined);
    } finally {
      cap.stop();
    }
    expect(res.status).toBe(200);
    const events = byEvent(cap.payloads, "media.deletion.finalize");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("FINALIZED");
    expect(events[0].status).toBe(200);
    expect(events[0].errorCode).toBeUndefined();
    expect(typeof events[0].durationMs).toBe("number");
    expectClean(events[0], [media, DELETION_ID_S267]);
    expect(byEvent(cap.payloads, "media.deletion.begin")).toHaveLength(0);
    expect(byEvent(cap.payloads, "media.deletion.drain")).toHaveLength(0);
  });
});

/** Slice 35 drain stub-env: only v2:s0 lists the test group (empty). */
function dispatcherStubEnv(): GatewayEnv {
  return {
    ACTIVE_DELIVERY_VERSION: "2",
    SHARD_ALLOCATOR: {
      getByName: (name: string) => ({
        listGroups: async () => (name === "v2:s0" ? [880035] : []),
      }),
    },
    GRANT_GROUP: {
      getByName: () => ({
        pendingSettlementIntents: async () => [],
        markTenantSettled: async () => ({ decision: "MARKED" }),
      }),
    },
    TENANT_QUOTA: {
      getByName: () => ({
        settleTenantBytes: async () => ({ decision: "SETTLED" }),
      }),
    },
  } as unknown as GatewayEnv;
}
