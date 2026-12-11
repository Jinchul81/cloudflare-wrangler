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
  // V2 (pure): only these 5 names are emitted in src today
  // (stream-wrap x3 sites, reader-service x2, grant-debug-log x1 = 6 sites).
  // Every dead V1-only name (media.dispatcher.*, media.grant.auth_failed/
  // issued/conflict, media.policy.synced, media.quota.denied,
  // media.admission.rejected, media.delivery.session_rate_limited/
  // not_modified/stream_capacity_exceeded/completed,
  // media.reader.unavailable/contract_violation,
  // media.settlement.*, media.stream.heartbeat_failed,
  // media.gateway.unhandled_error, media.config.error,
  // media.security.revoked_key_attempted, media.deletion.*) was pruned.
  "media.delivery.revoked_interrupted",
  "media.delivery.byte_limit_exceeded",
  "media.reader.proxy_5xx",
  "media.reader.cache_result",
  "media.grant.debug_renewal",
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
    expect(sites.length).toBeGreaterThanOrEqual(6);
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

function expectClean(payload: Payload | Payload[], extraMarkers: string[] = []): void {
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
    fileSizeBytes: "32", contentType: "video/mp4", etag: null,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    accessMode: "PROVIDER_FETCH", methods: ["GET", "HEAD"], deliveryId: "delivery-s82",
    generation: 1, ownerUserId: "00000000-0000-4000-8000-000000000001", tenantId: TENANT, platformPolicyRevision: 1, tenantPolicyVersion: 1,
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
// V2 gap pins for surviving events (cache_result / proxy_5xx).
// Dead V1 pins (grant.issued/conflict, policy.synced,
// delivery.session_rate_limited/not_modified/completed, deletion.*)
// were removed: those events no longer exist in src.
// ---------------------------------------------------------------------

describe("V2 gap pins — media.reader.cache_result / proxy_5xx", () => {
  it("successful GET -> cache_result 200, zero proxy_5xx; missing object -> cache_result 404, zero proxy_5xx", async () => {
    await putOriginal();
    const url = await issueUrl("e8200000-e29b-41d4-a716-446655440801", { ownerUserId: "00000000-0000-4000-8000-000000000201" });
    const cap = captureAll();
    let res: Response;
    try { res = await SELF.fetch(url); await res.arrayBuffer().catch(() => undefined); } finally { cap.stop(); }
    expect(res.status).toBe(200);
    expect(byEvent(cap.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 200)).toBe(true);
    expect(byEvent(cap.payloads, "media.reader.proxy_5xx")).toHaveLength(0);
    expectClean(cap.payloads, [url]);

    const missing = await issueUrl("e8200000-e29b-41d4-a716-446655440802", { r2ObjectKey: "user/t/never-put-s82.mp4", ownerUserId: "00000000-0000-4000-8000-000000000202" });
    const cap404 = captureAll();
    let res404: Response;
    try { res404 = await SELF.fetch(missing); await res404.arrayBuffer().catch(() => undefined); } finally { cap404.stop(); }
    expect(res404.status).toBe(404);
    expect(byEvent(cap404.payloads, "media.reader.cache_result").some((p) => p.readerStatus === 404)).toBe(true);
    expect(byEvent(cap404.payloads, "media.reader.proxy_5xx")).toHaveLength(0);
  });

  it("Reader 502 -> exactly one media.reader.proxy_5xx + HTTP 503", async () => {
    await putOriginal();
    const url = await issueUrl("e8200000-e29b-41d4-a716-446655440803", { ownerUserId: "00000000-0000-4000-8000-000000000203" });
    const reader = (env as unknown as { MEDIA_READER: { fetch: unknown } }).MEDIA_READER;
    const originalFetch = reader.fetch;
    (reader as Record<string, unknown>).fetch = async () => new Response("down", { status: 502 });
    const cap = captureAll();
    let res: Response;
    try { res = await SELF.fetch(url); await res.arrayBuffer().catch(() => undefined); } finally {
      cap.stop();
      (reader as Record<string, unknown>).fetch = originalFetch;
    }
    expect(res.status).toBe(503);
    const events = byEvent(cap.payloads, "media.reader.proxy_5xx");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("READER_PROXY_5XX");
    expect(events[0].status).toBe(502);
    expectClean(cap.payloads, [url]);
  });
});
