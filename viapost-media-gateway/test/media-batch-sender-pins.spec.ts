// Slice 329 — T11 PREP: GW batch-sender RED pins + T10-receiver compatibility
// contract (GW side). TESTS ONLY: zero src edits in this slice.
//
// T11 = Gateway batch sender (GW -> BE `PUT /_internal/v1/usage/snapshots:batch`)
// per Slice 292 §5-T11 (`slice292-u04-wire-reconciliation-plan.md:243-246`):
//   "Files GW: NEW `src/services/usage-batch-service.ts` (capture input ->
//    signed PUT per ruling -> parse `{results}` -> ack mapping),
//    `src/durable-objects/owner-media.ts:307-347` consumption only (convert
//    `submittedRevision` string->number for `ackSubmissions`; ack **only**
//    `APPLIED`/`ALREADY_CURRENT` matched to captured pairs), `src/index.ts`
//    scheduled/alarm seam **only as a DO-method-level hook** (no cron
//    enablement). NEW `test/usage-batch-sender.spec.ts`."
// Exit there: 200 results -> ack exact pairs; omitted/fenced -> no ack;
// missing -> no ack; 503 -> no ack and **no retry scheduled from the attempt**
// (§3.3/§5); malformed 200 -> protocol error, no ack. Sender consumes a
// captured `(userId, items)` input; enumeration/scheduling is OUT (P0-18).
//
// Slice 324 §6 T11 row (`slice324-u03-b1b7-ruling-inputs.md:230`): T11 must
// sign against the RULED canonical (B1,B2,B4,B5,B6-blk,B7 as embodied in
// T10's ruled canonical; sender is its mirror; no independent B-rulings).
// NO B-ruling exists yet, so this file encodes ALL variants; each canonical
// cell varies ONE dimension from a baseline composition and is labeled.
//
// WISHED-FOR SENDER API (this file defines it; the T11 flip slice sketches
// from here — recorded assumption, see slice329 report):
//   module `../src/services/usage-batch-service` exporting
//   `sendUsageSnapshotBatch(input, deps)` where
//     input = { userId, items: [{usageDate, deliveredBytes, reservedBytes,
//              uncertainBytes, revision}] }  (decimal STRINGS, §3.1 DTO)
//     deps  = { fetchFn: (req: Request) => Promise<Response>,  // stubbed BE
//               // transport here; production = fetch to the BE base URL
//               // (reader-service binding-fetch idiom, Request-shaped)
//               baseUrl, keyId, secret, environment, timestampSeconds }
//   T10/T11 Task 2 (design 2026-12-09): the placeholder idempotencyKey
//   override is REPLACED by deterministic derivation
//   `usage-batch:{userId}:{sha256hex(rawBody)}`; the canonical is the
//   RULED U-03 8-line form (domain `viapost-media-gateway-request-v1`,
//   audience `viapost-media:{environment}:gw-to-be:v1` derived locally),
//   hex signature over exact raw bytes. Slice 329 variant cells are
//   retained below ONLY as negative controls (their signatures must NOT
//   be what the sender emits).
//   returns a discriminated outcome, NEVER throws for receiver/transport
//   failures, and NEVER loops/retries from the attempt (§3.3 no-retry
//   posture — resubmission happens on the next mutation-driven sync):
//     { kind: "results",        results, acks: [{date, revision:number}] }
//     { kind: "rejected",       status, code, retryable, acks: [] }  // 4xx env
//     { kind: "failed",         status|null, code|null, retryable, acks: [] }
//     { kind: "protocol-error", status, acks: [] }                   // bad 200
//   `acks` contains ONLY APPLIED/ALREADY_CURRENT results matched to captured
//   (usageDate, submittedRevision) pairs, `submittedRevision` converted
//   string->number for `ackSubmissions` (owner-media.ts:322). Envelope
//   `message` is never trusted/copied (Slice 69 no-raw-body discipline).
//
// STUBBED BE RECEIVER: an in-test fake fetch endpoint capturing
// method/url/headers/raw body bytes verbatim, programmable to return any
// status/body or throw. No real BE, no network, no ports.
//
// CANONICAL BASELINE for variant cells = Slice 327 fixture vector
// `domain-gw2be` composition [B5]: 7-line
//   [domain, keyId, timestamp, method, normalizedPath, idempotencyKey,
//    sha256hex(rawBody)]
// with domain/idem literals preserved locally from the archived Slice 327
// fixture (vector `domain-gw2be`, sha256 0d182e08…; see constants below —
// the U-03 shared fixture retired that vector) and path per Slice 292.
// Fixture rawBody is
// NOT a batch DTO ({usageDate,submittedRevision} probe) — sender cells
// recompute over the CAPTURED sender body instead; only the composition
// (domain literal, line order, idem retention) is taken from the vector.
// Variant cells:
//   [B5]     baseline itself (per-direction reverse domain, hex).
//   [B2]     baseline + audience line 2 (8-line, B1-retain). Audience literal
//            "TEST-AUDIENCE-gw-to-be-prod" is a TEST PLACEHOLDER-NOT-RULED
//            (Slice 324 B2 gives format, no literal; regenerate at ruling).
//   [B4]     baseline composition, signature = base64url-no-pad of the MAC.
//   [B1]     idem line DROPPED (6-line; header disposition is the sender's
//            to pin at ruling — this cell recomputes without the line).
//   [B6-blk] raw-bytes basis: body hash over CAPTURED RAW BYTES equals the
//            canonical last line; for sender-produced valid-UTF-8 JSON the
//            roundtrip hash coincides (INFO boundary — the discriminating
//            invalid-UTF-8 cell belongs to the T10/T12 verifier KAT set).
//
// Live loci pinned against (re-verified Slice 329, read-only):
//   - GW dispatcher index.ts:201-235: settle-drain/grants-ensure/deletions
//     begin|drain-status|finalize + policy PUT only; unknown _internal ->
//     enveloped 404 NOT_FOUND (:235). NO snapshots:batch route (either
//     direction) — CONTROL-2 pins the inbound mirror.
//   - authenticate() index.ts:1302-1361 (POST/PUT gate :1310, CT :1311,
//     64KiB :1314, 4 headers :1320, pathname :1354) — the BE->GW verifier;
//     the reverse sender has no mirror today (Slice 324 §0).
//   - backend-hmac.ts:25-48 live verifyBackendSignature (7-line, hex,
//     toLowerCase compare :47); :4-23 DEAD divergent canonicalRequest
//     (6-line .slice(0,6), zero src callers) — CONTROL-3 pins the hazard.
//   - owner-media.ts:307-347 capturePendingSubmissions/ackSubmissions
//     (single-lastDay capture today) — CONTROL-4 pins the DO pair the
//     sender will consume (idiom copied from owner-media-usage-sync.spec.ts).
//   - http.ts:91-103 internal envelope + :87-89 retryable derivation
//     (true only 429/500/503) — receiver envelopes in stub responses use
//     this catalogue shape; sender must surface code/retryable structurally.
//
// All TARGET cells are RED today for ONE honest reason: the sender module
// does not exist (loadSender() -> null, asserted with a clear message).
// CONTROL cells are GREEN today and prove the harness (stub receiver,
// fixture load, DO pair, dead-helper characterization, dispatcher 404).
import { describe, it, expect } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "../src/index";
import type { GatewayEnv } from "../src/config";
import { verifyBackendSignature } from "../src/crypto/backend-hmac";
import fixture from "./fixtures/u03-canonical-vectors.json";

// Sender module presence via glob (same idiom as event-catalog-completeness
// .spec.ts): a missing module is simply absent from the map, so TARGET cells
// fail on a clean assertion instead of a transform/collection error.
const serviceModules = import.meta.glob("../src/services/*.ts");
const SENDER_KEY = "../src/services/usage-batch-service.ts";

// --- Slice 327 fixture (READ-ONLY; cite sha 0d182e083b64d3ff11c9a87b101f254b5ef834c5800aa249721011f917372997)
const FIXTURE_SECRET = fixture.metadata.testSecret;
const FIXTURE_KEY_ID = (fixture.vectors[0].inputs as { keyId: string }).keyId;
// F1 (U-03 Task 2 follow-up): the retired Slice 327 `domain-gw2be` vector
// no longer exists in the shared U-03 fixture, so its two literals used by
// this file are preserved verbatim here from the archived fixture
// /tmp/opencode/slice327-u03-canonical-vectors.json (sha256
// 0d182e083b64d3ff11c9a87b101f254b5ef834c5800aa249721011f917372997),
// inputs.domain / inputs.idempotencyKey of vector `domain-gw2be`.
const GW2BE_DOMAIN = "TEST-ONLY-viapost-media-gateway-usage-batch-v1"; // PLACEHOLDER-NOT-RULED (archived domainLiteralStatus)
const GW2BE_IDEM = "usage-batch-slice327-test-001"; // placeholder (archived Slice 327 vector)
const BATCH_PATH = "/_internal/v1/usage/snapshots:batch"; // Slice 292 §3.1 / §1-P2
const AUDIENCE_PLACEHOLDER = "TEST-AUDIENCE-gw-to-be-prod"; // PLACEHOLDER-NOT-RULED, Slice324 B2 format only

const USER_ID = "32932932-9329-4329-8329-329329329329";
const ITEMS = [
  { usageDate: "2026-12-08", deliveredBytes: "1000", reservedBytes: "200", uncertainBytes: "0", revision: "7" },
  { usageDate: "2026-12-09", deliveredBytes: "3000", reservedBytes: "0", uncertainBytes: "50", revision: "3" },
];
const BATCH_INPUT = { userId: USER_ID, items: ITEMS };
const FRESH_TS = String(Math.floor(Date.now() / 1000));

// ---------- wished-for sender types ----------
type BatchItem = (typeof ITEMS)[number];
interface SenderInput { userId: string; items: BatchItem[] }
interface SenderDeps {
  fetchFn: (req: Request) => Promise<Response>;
  baseUrl: string;
  keyId: string;
  secret: string;
  environment: string;
  timestampSeconds: string;
}
type SenderOutcome =
  | { kind: "results"; results: unknown[]; acks: { date: string; revision: number }[] }
  | { kind: "rejected"; status: number; code: string | null; retryable: boolean; acks: [] }
  | { kind: "failed"; status: number | null; code: string | null; retryable: boolean; acks: [] }
  | { kind: "protocol-error"; status: number; acks: [] };
type SendFn = (input: SenderInput, deps: SenderDeps) => Promise<SenderOutcome>;

async function loadSender(): Promise<SendFn | null> {
  const loader = serviceModules[SENDER_KEY] as (() => Promise<Record<string, unknown>>) | undefined;
  if (!loader) return null;
  const mod = await loader();
  const fn = mod.sendUsageSnapshotBatch;
  return typeof fn === "function" ? (fn as SendFn) : null;
}

function requireSender(fn: SendFn | null): SendFn {
  expect(fn, "sender module ../src/services/usage-batch-service.ts must exist (T11 flip slice)").not.toBeNull();
  return fn as SendFn;
}

// ---------- stubbed BE receiver (fake fetch endpoint) ----------
interface CapturedRequest {
  method: string;
  url: string;
  pathname: string;
  headers: Record<string, string>;
  rawBody: string;
  rawBytes: Uint8Array;
}
type StubPlan =
  | { type: "respond"; status: number; body: unknown }
  | { type: "respondText"; status: number; text: string }
  | { type: "rejectText"; status: number }
  | { type: "throw"; error: Error };

function stubReceiver(plan: StubPlan) {
  const captured: CapturedRequest[] = [];
  const fetchFn = async (req: Request): Promise<Response> => {
    const rawBytes = new Uint8Array(await req.clone().arrayBuffer());
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const url = new URL(req.url);
    captured.push({
      method: req.method,
      url: req.url,
      pathname: url.pathname,
      headers,
      rawBody: new TextDecoder().decode(rawBytes),
      rawBytes,
    });
    if (plan.type === "throw") throw plan.error;
    if (plan.type === "rejectText") {
      return {
        status: plan.status,
        text: async () => { throw new Error("CANARY-FIX1 raw text() rejection"); },
      } as unknown as Response;
    }
    if (plan.type === "respondText") {
      return new Response(plan.text, { status: plan.status, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(plan.body), { status: plan.status, headers: { "Content-Type": "application/json" } });
  };
  return { captured, fetchFn };
}

function envelope(status: number, code: string, retryable: boolean, message = "stub receiver message CANARY-329-DO-NOT-SURFACE") {
  return { error: { code, message, requestId: "32932932-9329-4329-8329-329329329329", retryable } };
}

function happyResultsBody() {
  return {
    status: 200,
    results: [
      { usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" },
      { usageDate: "2026-12-09", submittedRevision: "3", outcome: "ALREADY_CURRENT" },
    ],
  };
}

const STUB_ENVIRONMENT = "local";
async function invokeSender(plan: StubPlan, input: SenderInput = BATCH_INPUT, environment: string = STUB_ENVIRONMENT) {
  const send = requireSender(await loadSender());
  const stub = stubReceiver(plan);
  const outcome = await send(input, {
    fetchFn: stub.fetchFn,
    baseUrl: "https://backend.internal",
    keyId: FIXTURE_KEY_ID,
    secret: FIXTURE_SECRET,
    environment,
    timestampSeconds: FRESH_TS,
  });
  return { outcome, captured: stub.captured };
}

// ---------- canonical recompute helpers (over CAPTURED bytes) ----------
async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacBytes(secret: string, canonical: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return new Uint8Array(sig);
}
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

interface CanonicalOpts {
  domain: string;
  audience?: string;
  includeIdemLine: boolean;
}
async function recomputeSignature(cap: CapturedRequest, opts: CanonicalOpts): Promise<{ hex: string; b64url: string; bodyHashHex: string }> {
  const bodyHashHex = await sha256HexBytes(cap.rawBytes);
  const lines = [opts.domain];
  if (opts.audience) lines.push(opts.audience);
  lines.push(
    cap.headers["x-viapost-key-id"],
    cap.headers["x-viapost-timestamp"],
    cap.method,
    cap.pathname,
  );
  if (opts.includeIdemLine) lines.push(cap.headers["idempotency-key"]);
  lines.push(bodyHashHex);
  const mac = await hmacBytes(FIXTURE_SECRET, lines.join("\n"));
  return { hex: toHex(mac), b64url: toB64Url(mac), bodyHashHex };
}

// ---------- CONTROL cells (GREEN today) ----------
describe("Slice 329 CONTROL: honest absence + live surface characterization", () => {
  it("[CONTROL] sender module exists (src/services/usage-batch-service, T10/T11 Task 2)", () => {
    expect(Object.keys(serviceModules)).toContain(SENDER_KEY);
  });

  it("[CONTROL] GW dispatcher has no snapshots:batch route: signed PUT /_internal/v1/usage/snapshots:batch -> enveloped 404 NOT_FOUND", async () => {
    const e = { ...(env as unknown as Record<string, unknown>) };
    e.BACKEND_HMAC_KEYRING = JSON.stringify({ [FIXTURE_KEY_ID]: FIXTURE_SECRET });
    const req = new Request(`https://media.viapost.net${BATCH_PATH}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Viapost-Key-Id": FIXTURE_KEY_ID,
        "X-Viapost-Timestamp": FRESH_TS,
        "X-Viapost-Signature": "0".repeat(64),
        "Idempotency-Key": GW2BE_IDEM,
      },
      body: JSON.stringify(BATCH_INPUT),
    });
    const res = await worker.fetch(req, e as unknown as GatewayEnv, createExecutionContext());
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string; requestId: string; retryable: boolean } };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.message).toBe("The requested resource was not found.");
    expect(body.error.retryable).toBe(false);
    expect(body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("[CONTROL] former dead divergent canonicalRequest shape is 6-line and NOT the live canonical: live 8-line signature verifies, dead-helper-shaped signature does not (U-03 Task 2 removed the helper; shape inlined here)", async () => {
    const rawBody = JSON.stringify(BATCH_INPUT);
    const dead = ["viapost-media-gateway-request-v1", FIXTURE_KEY_ID, FRESH_TS, "PUT", BATCH_PATH, GW2BE_IDEM].join("\n");
    const deadLines = dead.split("\n");
    expect(deadLines).toHaveLength(6);
    expect(deadLines[5]).toBe(GW2BE_IDEM);
    const bodyHash = await sha256HexBytes(new TextEncoder().encode(rawBody));
    expect(dead).not.toContain(bodyHash);

    const trueLiveCanonical = ["viapost-media-gateway-request-v1", "viapost-media:local:be-to-gw:v1", FIXTURE_KEY_ID, FRESH_TS, "PUT", BATCH_PATH, GW2BE_IDEM, bodyHash].join("\n");
    const liveSig = toHex(await hmacBytes(FIXTURE_SECRET, trueLiveCanonical));
    const base = {
      secret: FIXTURE_SECRET,
      audience: "viapost-media:local:be-to-gw:v1",
      keyId: FIXTURE_KEY_ID,
      timestamp: FRESH_TS,
      method: "PUT",
      normalizedPath: BATCH_PATH,
      idempotencyKey: GW2BE_IDEM,
      rawBodyBytes: new TextEncoder().encode(rawBody),
    };
    expect(await verifyBackendSignature({ ...base, signature: liveSig })).toBe(true);
    const deadSig = toHex(await hmacBytes(FIXTURE_SECRET, dead));
    expect(await verifyBackendSignature({ ...base, signature: deadSig })).toBe(false);
  });

  it("[CONTROL] OwnerMediaDO capture/ack pair the sender consumes: admit -> capture exact pair -> unseen ack advances nothing (owner-media.ts:307-347)", async () => {
    type DOStub = {
      admit(args: Record<string, unknown>): Promise<{ usageRevision?: number }>;
      capturePendingSubmissions(): Promise<
        { date: string; revision: number; deliveredBytes: number; reservedBytes: number; uncertainBytes: number }[]
      >;
      ackSubmissions(acks: { date: string; revision: number }[]): Promise<{ acked: number; watermark: number }>;
      syncWatermark(): Promise<number>;
    };
    const o = (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(
      "user:slice329-owner:owner",
    ) as unknown as DOStub;
    const admitted = await o.admit({
      grantId: "grant-329", streamId: "s329-1", expectedBytes: 10, fileSizeBytes: 10000,
      grantStatus: "ACTIVE", includeQuotaInTx: true, utcDate: "2026-12-08",
      forceRollback: false, dailyLimitBytes: 100000, accessType: "PROVIDER_FETCH",
      mediaId: "media-329", maxDashboardStreamsPerUser: 0, maxDashboardStreamsPerMedia: 0,
    });
    expect(admitted.usageRevision).toBe(1);
    // Exact full capture (Task 3 counters included): any counter drift fails here.
    expect(await o.capturePendingSubmissions()).toEqual([
      { date: "2026-12-08", revision: 1, deliveredBytes: 0, reservedBytes: 10, uncertainBytes: 0 },
    ]);
    expect(await o.ackSubmissions([{ date: "2026-12-08", revision: 99 }])).toEqual({ acked: 0, watermark: 0 });
    expect(await o.syncWatermark()).toBe(0);
  });
});

// ---------- TARGET happy + ack mapping ----------
describe("Slice 329 TARGET: sender happy path + ack mapping (RED today: no sender)", () => {
  it("[TARGET] happy: PUT snapshots:batch, CT json, body = batch DTO verbatim, 200 results -> acks exact matched pairs (string->number), exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    expect(captured).toHaveLength(1);
    const cap = captured[0];
    expect(cap.method).toBe("PUT");
    expect(cap.pathname).toBe(BATCH_PATH);
    expect(cap.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(cap.rawBody)).toEqual(BATCH_INPUT);
    expect(outcome.kind).toBe("results");
    if (outcome.kind !== "results") return;
    expect(outcome.acks).toEqual([
      { date: "2026-12-08", revision: 7 },
      { date: "2026-12-09", revision: 3 },
    ]);
  });

  it("[TARGET] fenced/omitted item: 200 results missing item 2 -> ack ONLY item 1 (no outcome asserts storage)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: { status: 200, results: [{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" }] },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("results");
    if (outcome.kind !== "results") return;
    expect(outcome.acks).toEqual([{ date: "2026-12-08", revision: 7 }]);
  });

  it("[TARGET] invalid outcome value in 200 results -> protocol-error, no acks (only APPLIED/ALREADY_CURRENT may ack)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: { status: 200, results: [{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "FENCED" }] },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] unmatched result: 200 result for an uncaptured (date,revision) -> no ack for it", async () => {
    const { outcome } = await invokeSender({
      type: "respond", status: 200,
      body: {
        status: 200,
        results: [
          { usageDate: "2026-12-08", submittedRevision: "99", outcome: "APPLIED" },
          { usageDate: "2026-12-07", submittedRevision: "1", outcome: "APPLIED" },
        ],
      },
    });
    expect(outcome.kind).toBe("results");
    if (outcome.kind !== "results") return;
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] 200 body missing root status -> protocol-error, no acks (contract requires numeric status 200)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: { results: [{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" }] },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] 200 body with string root status \"200\" -> protocol-error, no acks (numeric 200 required exactly)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: { status: "200", results: [{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" }] },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] 200 body with root status 201 -> protocol-error, no acks (only numeric 200 accepted)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: { status: 201, results: [{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" }] },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] duplicate valid result entries for same pair -> single ACK (first entry wins)", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: {
        status: 200,
        results: [
          { usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" },
          { usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" },
        ],
      },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("results");
    if (outcome.kind !== "results") return;
    expect(outcome.acks).toEqual([{ date: "2026-12-08", revision: 7 }]);
  });

  it("[TARGET] conflicting duplicate entries for same pair -> first wins, single ACK, no new error kind", async () => {
    const { outcome, captured } = await invokeSender({
      type: "respond", status: 200,
      body: {
        status: 200,
        results: [
          { usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" },
          { usageDate: "2026-12-08", submittedRevision: "7", outcome: "ALREADY_CURRENT" },
        ],
      },
    });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("results");
    if (outcome.kind !== "results") return;
    expect(outcome.results).toEqual([{ usageDate: "2026-12-08", submittedRevision: "7", outcome: "APPLIED" }]);
    expect(outcome.acks).toEqual([{ date: "2026-12-08", revision: 7 }]);
  });
});

// ---------- TARGET error mapping matrix ----------
describe("Slice 329 TARGET: receiver error mapping (no-retry-on-accept-unknown posture)", () => {
  it("[TARGET] 503 BATCH_APPLY_FAILED enveloped -> failed recorded (code/retryable surfaced, message never copied), acks [], exactly 1 attempt (NO retry from attempt despite retryable=true)", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 503, body: envelope(503, "BATCH_APPLY_FAILED", true) });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.status).toBe(503);
    expect(outcome.code).toBe("BATCH_APPLY_FAILED");
    expect(outcome.retryable).toBe(true);
    expect(outcome.acks).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("CANARY-329");
  });

  it("[TARGET] 422 BATCH_SEMANTIC_INVALID enveloped -> rejected recorded, acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 422, body: envelope(422, "BATCH_SEMANTIC_INVALID", false) });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.status).toBe(422);
    expect(outcome.code).toBe("BATCH_SEMANTIC_INVALID");
    expect(outcome.retryable).toBe(false);
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] 413 REQUEST_BODY_TOO_LARGE enveloped -> rejected recorded, acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 413, body: envelope(413, "REQUEST_BODY_TOO_LARGE", false) });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.code).toBe("REQUEST_BODY_TOO_LARGE");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] 401 INVALID_SIGNATURE enveloped -> rejected recorded (auth config failure surface), acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 401, body: envelope(401, "INVALID_SIGNATURE", false) });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("rejected");
    if (outcome.kind !== "rejected") return;
    expect(outcome.status).toBe(401);
    expect(outcome.code).toBe("INVALID_SIGNATURE");
    expect(outcome.acks).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("CANARY-329");
  });

  it("[TARGET] transport throw (fake fetch rejects) -> failed recorded, acks [], exactly 1 attempt (accept-unknown: no watermark advance, no retry from attempt)", async () => {
    const { outcome, captured } = await invokeSender({ type: "throw", error: new TypeError("fetch failed (stub)") });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.status).toBeNull();
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] timeout throw (AbortError-named rejection) -> failed recorded, acks [], exactly 1 attempt", async () => {
    const err = new Error("The operation was aborted (stub timeout)");
    err.name = "AbortError";
    const { outcome, captured } = await invokeSender({ type: "throw", error: err });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] response.text() rejects -> failed with response status retained, code null, retryable true, acks [], raw error never surfaced, exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "rejectText", status: 503 });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.status).toBe(503);
    expect(outcome.code).toBeNull();
    expect(outcome.retryable).toBe(true);
    expect(outcome.acks).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("CANARY-FIX1");
  });

  it("[TARGET] unserializable input (circular items) -> failed preflight, status/code null, retryable false, zero fetch attempts, never throws", async () => {
    const send = requireSender(await loadSender());
    const stub = stubReceiver({ type: "respond", status: 200, body: happyResultsBody() });
    const circularItem: Record<string, unknown> = { ...ITEMS[0] };
    circularItem.self = circularItem;
    const outcome = await send(
      { userId: USER_ID, items: [circularItem] } as unknown as SenderInput,
      {
        fetchFn: stub.fetchFn,
        baseUrl: "https://backend.internal",
        keyId: FIXTURE_KEY_ID,
        secret: FIXTURE_SECRET,
        environment: STUB_ENVIRONMENT,
        timestampSeconds: FRESH_TS,
      },
    );
    expect(stub.captured).toHaveLength(0);
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.status).toBeNull();
    expect(outcome.code).toBeNull();
    expect(outcome.retryable).toBe(false);
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] malformed 200 {success:false} (never a batch ack shape) -> protocol-error, acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 200, body: { success: false, error: "NOT_FOUND" } });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] malformed 200 results-not-array -> protocol-error, acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 200, body: { status: 200, results: "nope" } });
    expect(captured).toHaveLength(1);
    expect(outcome.kind).toBe("protocol-error");
    expect(outcome.acks).toEqual([]);
  });

  it("[TARGET] non-envelope 400 text body -> recorded (protocol-error or rejected generic), raw body never surfaced, acks [], exactly 1 attempt", async () => {
    const { outcome, captured } = await invokeSender({ type: "respondText", status: 400, text: "CANARY-329 raw non-envelope body" });
    expect(captured).toHaveLength(1);
    expect(["protocol-error", "rejected"]).toContain(outcome.kind);
    expect(outcome.acks).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("CANARY-329");
  });
});

// ---------- TARGET canonical signing (ruled U-03 8-line) + negative controls ----------
const RULED_DOMAIN = "viapost-media-gateway-request-v1";
const ruledAudience = (environment: string) => `viapost-media:${environment}:gw-to-be:v1`;

describe("T10/T11 Task 2 TARGET: ruled 8-line canonical + derived idempotency key (recompute over captured bytes)", () => {
  it("[ruled] 8-line canonical (ruled domain, local gw-to-be audience, retained derived idem), hex over captured raw body", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    expect(captured).toHaveLength(1);
    const cap = captured[0];
    expect(cap.headers["x-viapost-key-id"]).toBe(FIXTURE_KEY_ID);
    expect(cap.headers["x-viapost-timestamp"]).toBe(FRESH_TS);
    const { hex } = await recomputeSignature(cap, { domain: RULED_DOMAIN, audience: ruledAudience("local"), includeIdemLine: true });
    expect(cap.headers["x-viapost-signature"]).toBe(hex);
  });

  it("[derived-idem] same bytes -> same key: Idempotency-Key = usage-batch:{userId}:{sha256hex(rawBody)}, stable across invocations", async () => {
    const first = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const second = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    expect(first.captured).toHaveLength(1);
    expect(second.captured).toHaveLength(1);
    const cap = first.captured[0];
    expect(second.captured[0].headers["idempotency-key"]).toBe(cap.headers["idempotency-key"]);
    expect(second.captured[0].rawBody).toBe(cap.rawBody);
    const bodyHash = await sha256HexBytes(cap.rawBytes);
    expect(cap.headers["idempotency-key"]).toBe(`usage-batch:${USER_ID}:${bodyHash}`);
    // The placeholder override literal must never appear as the derived key.
    expect(cap.headers["idempotency-key"]).not.toBe(GW2BE_IDEM);
  });

  it("[env-injection] staging environment derives staging audience (signature differs from local, verifies under staging)", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() }, BATCH_INPUT, "staging");
    expect(captured).toHaveLength(1);
    const cap = captured[0];
    const staging = await recomputeSignature(cap, { domain: RULED_DOMAIN, audience: ruledAudience("staging"), includeIdemLine: true });
    const local = await recomputeSignature(cap, { domain: RULED_DOMAIN, audience: ruledAudience("local"), includeIdemLine: true });
    expect(cap.headers["x-viapost-signature"]).toBe(staging.hex);
    expect(cap.headers["x-viapost-signature"]).not.toBe(local.hex);
  });

  it("[fail-closed-env] unknown environment -> failed, no fetch attempt, no acks", async () => {
    const { outcome, captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() }, BATCH_INPUT, "dev");
    expect(captured).toHaveLength(0);
    expect(outcome.kind).toBe("failed");
    expect(outcome.acks).toEqual([]);
    expect(JSON.stringify(outcome)).not.toContain("CANARY-329");
  });

  it("[neg:B5-7line] rejected canonical variant (archived domain-gw2be literal, 7-line) signature is NOT emitted", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const { hex } = await recomputeSignature(captured[0], { domain: GW2BE_DOMAIN, includeIdemLine: true });
    expect(captured[0].headers["x-viapost-signature"]).not.toBe(hex);
  });

  it("[neg:B2-placeholder] rejected canonical variant (placeholder audience literal) signature is NOT emitted", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const { hex } = await recomputeSignature(captured[0], { domain: GW2BE_DOMAIN, audience: AUDIENCE_PLACEHOLDER, includeIdemLine: true });
    expect(captured[0].headers["x-viapost-signature"]).not.toBe(hex);
  });

  it("[neg:B4-b64url] rejected base64url-no-pad encoding of the ruled signature is NOT emitted (hex only)", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const { b64url } = await recomputeSignature(captured[0], { domain: RULED_DOMAIN, audience: ruledAudience("local"), includeIdemLine: true });
    expect(captured[0].headers["x-viapost-signature"]).not.toBe(b64url);
    expect(captured[0].headers["x-viapost-signature"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("[neg:B1-6line] rejected 6-line canonical (idem line dropped) signature is NOT emitted", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const { hex } = await recomputeSignature(captured[0], { domain: RULED_DOMAIN, audience: ruledAudience("local"), includeIdemLine: false });
    expect(captured[0].headers["x-viapost-signature"]).not.toBe(hex);
  });

  it("[neg:cross-direction] be-to-gw audience signature is NOT emitted", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    const { hex } = await recomputeSignature(captured[0], { domain: RULED_DOMAIN, audience: "viapost-media:local:be-to-gw:v1", includeIdemLine: true });
    expect(captured[0].headers["x-viapost-signature"]).not.toBe(hex);
  });

  it("[B6-blk] raw-bytes basis: canonical body-hash line = sha256(captured RAW BYTES); valid-UTF-8 JSON roundtrip coincides (INFO boundary)", async () => {
    const { captured } = await invokeSender({ type: "respond", status: 200, body: happyResultsBody() });
    expect(captured).toHaveLength(1);
    const cap = captured[0];
    const { hex, bodyHashHex } = await recomputeSignature(cap, { domain: RULED_DOMAIN, audience: ruledAudience("local"), includeIdemLine: true });
    expect(cap.headers["x-viapost-signature"]).toBe(hex);
    // Sender-produced bodies are valid UTF-8 JSON: raw-bytes hash == text roundtrip hash.
    const roundtrip = await sha256HexBytes(new TextEncoder().encode(new TextDecoder().decode(cap.rawBytes)));
    expect(roundtrip).toBe(bodyHashHex);
  });
});
