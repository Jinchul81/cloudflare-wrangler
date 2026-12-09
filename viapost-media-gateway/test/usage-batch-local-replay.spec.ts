// Usage-batch local artifact replay (Wrangler capture + consume). TEST-ONLY.
//
// Scope (2026-12-09 usage-batch-local-replay plan, Task 1): exchange
// synthetic artifacts between the separate Wrangler and Viapost test
// runtimes over HTTP-shaped bytes. This file imports the REAL sender
// (`sendUsageSnapshotBatch`) and an injected fetch only — no production
// source changes, no network, no deployed endpoints, no real keys.
//
// Artifact contract (caller-specified absolute dir under /tmp/opencode):
//   request.json  {method, pathname, headers, rawBodyBase64}
//                 headers limited to Content-Type + the four signing
//                 headers (X-Viapost-Key-Id, X-Viapost-Timestamp,
//                 X-Viapost-Signature, Idempotency-Key)
//   response.json {status, rawBodyText}   (written by the Viapost replay)
//
// Synthetic constants (fixed by the plan): user `batch-replay-user`, key
// id `batch-replay-key`, secret `batch-replay-test-only-0123456789abcdef`,
// environment `local` (audience viapost-media:local:gw-to-be:v1), one DTO
// item for 2026-12-08 with submitted revision 1, delivered 7, reserved 0,
// uncertain 0 (decimal strings), timestamp Math.floor(Date.now()/1000)
// taken at capture.
//
// Modes (opt-in only; unset => gated tests skip, pure contract tests run):
//   USAGE_BATCH_LOCAL_REPLAY_DIR   absolute dir under /tmp/opencode/
//   USAGE_BATCH_LOCAL_REPLAY_MODE  "capture" | "consume"
//
// Gated commands (run from viapost-media-gateway/). The cloudflare pool
// cannot touch host files (node:fs there is virtual — probed 2026-12-09),
// so the gated run uses a throwaway Node-environment vitest config placed
// in the caller's artifact dir (outside the repo, no repo config change):
//
//   export USAGE_BATCH_LOCAL_REPLAY_DIR=/tmp/opencode/usage-batch-replay-<unique>
//   printf '%s\n' 'export default { root: process.cwd(), test: { environment: "node", include: ["test/usage-batch-local-replay.spec.ts"] } };' \
//     > "$USAGE_BATCH_LOCAL_REPLAY_DIR/vitest.node.mts"
//   USAGE_BATCH_LOCAL_REPLAY_MODE=capture npx vitest run --config "$USAGE_BATCH_LOCAL_REPLAY_DIR/vitest.node.mts"
//   # Viapost replay writes response.json into the same dir (Task 2), then:
//   USAGE_BATCH_LOCAL_REPLAY_MODE=consume npx vitest run --config "$USAGE_BATCH_LOCAL_REPLAY_DIR/vitest.node.mts"
//
// Default suite: `npx vitest run test/usage-batch-local-replay.spec.ts`
// runs the pure contract tests and skips the gated capture/consume tests.
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { sendUsageSnapshotBatch } from "../src/services/usage-batch-service";

// ---------- fixed synthetic contract ----------
const SYNTHETIC_USER_ID = "batch-replay-user";
const SYNTHETIC_KEY_ID = "batch-replay-key";
const SYNTHETIC_SECRET = "batch-replay-test-only-0123456789abcdef";
const SYNTHETIC_ENVIRONMENT = "local";
const BATCH_PATH = "/_internal/v1/usage/snapshots:batch";
const EXPECTED_ITEM = {
  usageDate: "2026-12-08",
  deliveredBytes: "7",
  reservedBytes: "0",
  uncertainBytes: "0",
  revision: "1",
} as const;
const EXPECTED_INPUT = { userId: SYNTHETIC_USER_ID, items: [EXPECTED_ITEM] };
const ALLOWED_HEADER_NAMES = [
  "Content-Type",
  "Idempotency-Key",
  "X-Viapost-Key-Id",
  "X-Viapost-Signature",
  "X-Viapost-Timestamp",
] as const;
const ARTIFACT_PREFIX = "/tmp/opencode/";

// ---------- pure gate/validation helpers (always-on tests below) ----------
type ReplayMode = "capture" | "consume";

function readEnvVar(name: string): string | undefined {
  const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
  const fromProcess = proc?.env?.[name];
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess;
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const fromMeta = metaEnv?.[`VITE_${name}`];
  return fromMeta !== undefined && fromMeta !== "" ? fromMeta : undefined;
}

interface GateResolution {
  enabled: boolean;
  dir: string | undefined;
  mode: string | undefined;
}

/** Enabled iff either opt-in var is present; validity is asserted in-test so misconfiguration fails loudly instead of silently skipping. */
function resolveGate(env: Record<string, string | undefined>): GateResolution {
  const dir = env.USAGE_BATCH_LOCAL_REPLAY_DIR || undefined;
  const mode = env.USAGE_BATCH_LOCAL_REPLAY_MODE || undefined;
  return { enabled: dir !== undefined || mode !== undefined, dir, mode };
}

/** Absolute dir strictly under /tmp/opencode/, no traversal segments. */
function validateReplayDir(dir: string): string {
  expect(dir.startsWith("/"), `replay dir must be absolute: ${dir}`).toBe(true);
  expect(dir.startsWith(ARTIFACT_PREFIX), `replay dir must be under ${ARTIFACT_PREFIX}: ${dir}`).toBe(true);
  expect(dir.length).toBeGreaterThan(ARTIFACT_PREFIX.length);
  const segments = dir.split("/");
  expect(segments).not.toContain("..");
  expect(segments).not.toContain(".");
  expect(dir.endsWith("/")).toBe(false);
  return dir;
}

function validateMode(mode: string | undefined): ReplayMode {
  expect(mode === "capture" || mode === "consume", `USAGE_BATCH_LOCAL_REPLAY_MODE must be capture|consume, got: ${mode}`).toBe(true);
  return mode as ReplayMode;
}

function envFromCurrentRuntime(): Record<string, string | undefined> {
  return {
    USAGE_BATCH_LOCAL_REPLAY_DIR: readEnvVar("USAGE_BATCH_LOCAL_REPLAY_DIR"),
    USAGE_BATCH_LOCAL_REPLAY_MODE: readEnvVar("USAGE_BATCH_LOCAL_REPLAY_MODE"),
  };
}

/** Host fs is only real in the Node-environment gated run; in the cloudflare pool node:fs is virtual and artifacts would never reach the host. */
function assertHostRuntime(): void {
  const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
  expect(
    proc?.env?.USAGE_BATCH_LOCAL_REPLAY_DIR !== undefined,
    "gated replay must run under the documented Node-environment config (host fs); the cloudflare pool fs is virtual",
  ).toBe(true);
}

// ---------- byte helpers ----------
function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
function base64ToBytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface CapturedRequest {
  method: string;
  pathname: string;
  headers: Record<string, string>;
  rawBytes: Uint8Array;
}

/** Injected fetch endpoint: captures the sender's exact request bytes and replies with a canned APPLIED 200 (capture mode). */
function capturingFetch(captured: CapturedRequest[], reply: () => Response) {
  return async (req: Request): Promise<Response> => {
    const rawBytes = new Uint8Array(await req.clone().arrayBuffer());
    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      // Normalize to the artifact's canonical casing for the allowlist.
      const canonical = ALLOWED_HEADER_NAMES.find((n) => n.toLowerCase() === key) ?? key;
      headers[canonical] = value;
    });
    captured.push({ method: req.method, pathname: new URL(req.url).pathname, headers, rawBytes });
    return reply();
  };
}

function senderDeps(fetchFn: (req: Request) => Promise<Response>, timestampSeconds: string) {
  return {
    fetchFn,
    // Never contacted: fetchFn is injected and captures instead of sending.
    baseUrl: "http://127.0.0.1:9",
    keyId: SYNTHETIC_KEY_ID,
    secret: SYNTHETIC_SECRET,
    environment: SYNTHETIC_ENVIRONMENT,
    timestampSeconds,
  };
}

// ---------- always-on pure contract tests ----------
describe("usage-batch local replay: synthetic contract (always on)", () => {
  it("fixed synthetic constants match the plan artifact contract", () => {
    expect(SYNTHETIC_USER_ID).toBe("batch-replay-user");
    expect(SYNTHETIC_KEY_ID).toBe("batch-replay-key");
    expect(new TextEncoder().encode(SYNTHETIC_SECRET).byteLength).toBeGreaterThanOrEqual(32);
    expect(SYNTHETIC_ENVIRONMENT).toBe("local");
    expect(EXPECTED_ITEM).toEqual({
      usageDate: "2026-12-08",
      deliveredBytes: "7",
      reservedBytes: "0",
      uncertainBytes: "0",
      revision: "1",
    });
    expect(ALLOWED_HEADER_NAMES).toHaveLength(5);
  });

  it("gate resolution: disabled without vars, enabled when either var is present", () => {
    expect(resolveGate({}).enabled).toBe(false);
    expect(resolveGate({ USAGE_BATCH_LOCAL_REPLAY_DIR: "/tmp/opencode/x" }).enabled).toBe(true);
    expect(resolveGate({ USAGE_BATCH_LOCAL_REPLAY_MODE: "capture" }).enabled).toBe(true);
  });

  it("replay dir validation: absolute under /tmp/opencode/ only, no traversal", () => {
    expect(validateReplayDir("/tmp/opencode/usage-batch-replay-a")).toBe("/tmp/opencode/usage-batch-replay-a");
    expect(validateReplayDir("/tmp/opencode/a/b")).toBe("/tmp/opencode/a/b");
    for (const bad of ["relative/path", "/tmp/other/x", "/tmp/opencode", "/tmp/opencode/", "/tmp/opencode/../etc", "/tmp/opencode2/x", "/tmp/opencode/a/../b"]) {
      expect(() => validateReplayDir(bad), `must reject ${bad}`).toThrow();
    }
  });

  it("mode validation: capture|consume only", () => {
    expect(validateMode("capture")).toBe("capture");
    expect(validateMode("consume")).toBe("consume");
    expect(() => validateMode("replay")).toThrow();
    expect(() => validateMode(undefined)).toThrow();
  });
});

// ---------- gated capture / consume ----------
const gate = resolveGate(envFromCurrentRuntime());

describe.skipIf(!gate.enabled || gate.mode !== "capture")("usage-batch local replay: gated capture", () => {
  it("[capture] real sender emits exact bytes; request.json artifact written", async () => {
    assertHostRuntime();
    const dir = validateReplayDir(gate.dir ?? "");
    const mode = validateMode(gate.mode);
    expect(mode).toBe("capture");

    const timestampSeconds = String(Math.floor(Date.now() / 1000));
    const captured: CapturedRequest[] = [];
    const outcome = await sendUsageSnapshotBatch(
      EXPECTED_INPUT,
      senderDeps(
        capturingFetch(captured, () =>
          new Response(
            JSON.stringify({ status: 200, results: [{ usageDate: "2026-12-08", submittedRevision: "1", outcome: "APPLIED" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        ),
        timestampSeconds,
      ),
    );

    expect(captured).toHaveLength(1);
    const cap = captured[0];
    expect(cap.method).toBe("PUT");
    expect(cap.pathname).toBe(BATCH_PATH);
    expect(Object.keys(cap.headers).sort()).toEqual([...ALLOWED_HEADER_NAMES].sort());
    expect(cap.headers["Content-Type"]).toBe("application/json");
    expect(cap.headers["X-Viapost-Key-Id"]).toBe(SYNTHETIC_KEY_ID);
    expect(cap.headers["X-Viapost-Timestamp"]).toBe(timestampSeconds);
    expect(Math.abs(Math.floor(Date.now() / 1000) - Number(timestampSeconds))).toBeLessThanOrEqual(30);
    expect(cap.headers["X-Viapost-Signature"]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(new TextDecoder().decode(cap.rawBytes))).toEqual(EXPECTED_INPUT);
    expect(cap.headers["Idempotency-Key"]).toBe(
      `usage-batch:${SYNTHETIC_USER_ID}:${await sha256Hex(cap.rawBytes)}`,
    );
    // Canned APPLIED reply acks exactly the submitted pair.
    expect(outcome.kind).toBe("results");
    if (outcome.kind === "results") expect(outcome.acks).toEqual([{ date: "2026-12-08", revision: 1 }]);

    const artifact = {
      method: cap.method,
      pathname: cap.pathname,
      headers: cap.headers,
      rawBodyBase64: bytesToBase64(cap.rawBytes),
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/request.json`, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  });
});

describe.skipIf(!gate.enabled || gate.mode !== "consume")("usage-batch local replay: gated consume", () => {
  it("[consume] response.json bytes replayed through sender: one ACK, re-emitted body byte-identical", async () => {
    assertHostRuntime();
    const dir = validateReplayDir(gate.dir ?? "");
    const mode = validateMode(gate.mode);
    expect(mode).toBe("consume");

    const requestArtifact = JSON.parse(readFileSync(`${dir}/request.json`, "utf8")) as {
      method: string;
      pathname: string;
      headers: Record<string, string>;
      rawBodyBase64: string;
    };
    const responseArtifact = JSON.parse(readFileSync(`${dir}/response.json`, "utf8")) as {
      status: number;
      rawBodyText: string;
    };

    // Artifact contract, enforced before any replay.
    expect(requestArtifact.method).toBe("PUT");
    expect(requestArtifact.pathname).toBe(BATCH_PATH);
    expect(Object.keys(requestArtifact.headers).sort()).toEqual([...ALLOWED_HEADER_NAMES].sort());
    expect(requestArtifact.headers["Content-Type"]).toBe("application/json");
    expect(requestArtifact.headers["X-Viapost-Key-Id"]).toBe(SYNTHETIC_KEY_ID);
    expect(requestArtifact.headers["X-Viapost-Timestamp"]).toMatch(/^[0-9]+$/);
    const originalBytes = base64ToBytes(requestArtifact.rawBodyBase64);
    expect(bytesToBase64(originalBytes)).toBe(requestArtifact.rawBodyBase64);
    const dto = JSON.parse(new TextDecoder().decode(originalBytes)) as unknown;
    expect(dto).toEqual(EXPECTED_INPUT);
    expect(responseArtifact.status).toBe(200);
    expect(typeof responseArtifact.rawBodyText).toBe("string");

    const captured: CapturedRequest[] = [];
    const outcome = await sendUsageSnapshotBatch(
      EXPECTED_INPUT,
      senderDeps(
        capturingFetch(
          captured,
          () => new Response(responseArtifact.rawBodyText, { status: responseArtifact.status, headers: { "Content-Type": "application/json" } }),
        ),
        // Reuse the captured timestamp so re-emission is deterministic and byte-comparable.
        requestArtifact.headers["X-Viapost-Timestamp"],
      ),
    );

    expect(captured).toHaveLength(1);
    const reEmitted = captured[0];
    expect(reEmitted.method).toBe("PUT");
    expect(reEmitted.pathname).toBe(BATCH_PATH);
    // Re-emitted body bytes identical to the captured original bytes.
    expect(bytesToBase64(reEmitted.rawBytes)).toBe(requestArtifact.rawBodyBase64);
    expect(reEmitted.rawBytes).toEqual(originalBytes);
    // Same timestamp + secret + body => identical signing headers.
    expect(reEmitted.headers).toEqual(requestArtifact.headers);
    // Exactly one ACK for the submitted date/revision.
    expect(outcome.kind).toBe("results");
    if (outcome.kind === "results") {
      expect(outcome.acks).toEqual([{ date: "2026-12-08", revision: 1 }]);
      expect(outcome.results).toEqual([{ usageDate: "2026-12-08", submittedRevision: "1", outcome: "APPLIED" }]);
    }
  });
});
