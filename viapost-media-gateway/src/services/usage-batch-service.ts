// T11 usage-batch sender (GW -> BE `PUT /_internal/v1/usage/snapshots:batch`).
//
// One attempt only: this module never loops or retries from an attempt;
// resubmission is the caller's next sync. It never throws for
// receiver/transport/config failures — every failure is a discriminated
// outcome with `acks: []`, and receiver text (`message`/raw body) is never
// surfaced. Only `APPLIED`/`ALREADY_CURRENT` results matched to an exact
// captured (usageDate, revision) pair produce an ack, with the revision
// converted string -> number for `ackSubmissions`.
//
// Signing is the ruled U-03 8-line canonical (see crypto/backend-hmac.ts):
//   [domain, audience, keyId, timestamp, method, normalizedPath,
//    idempotencyKey, sha256hex(rawBody)]
// with domain `viapost-media-gateway-request-v1` and the audience derived
// locally as `viapost-media:{environment}:gw-to-be:v1`. The signature is
// lowercase hex HMAC-SHA256 over the exact raw body bytes. The
// idempotency key is deterministically derived from those same bytes:
//   `usage-batch:{userId}:{sha256hex(rawBody)}`
// (the receiver requires and signs the header; its revision fence, not
// this key, is authoritative).
import { deriveAudience } from "../crypto/backend-hmac";
import { assertSecret, hmacHex, sha256Hex } from "../crypto/hash";
import { internalRetryable } from "../http";

export interface UsageSnapshotBatchItemInput {
  usageDate: string;
  deliveredBytes: string;
  reservedBytes: string;
  uncertainBytes: string;
  revision: string;
}

export interface UsageSnapshotBatchInput {
  userId: string;
  items: UsageSnapshotBatchItemInput[];
}

export interface UsageSnapshotBatchDeps {
  fetchFn: (req: Request) => Promise<Response>;
  baseUrl: string;
  keyId: string;
  secret: string;
  environment: string;
  timestampSeconds: string;
}

export interface UsageBatchAck {
  date: string;
  revision: number;
}

export interface UsageBatchResultItem {
  usageDate: string;
  submittedRevision: string;
  outcome: "APPLIED" | "ALREADY_CURRENT";
}

export type UsageSnapshotBatchOutcome =
  | { kind: "results"; results: UsageBatchResultItem[]; acks: UsageBatchAck[] }
  | { kind: "rejected"; status: number; code: string | null; retryable: boolean; acks: [] }
  | { kind: "failed"; status: number | null; code: string | null; retryable: boolean; acks: [] }
  | { kind: "protocol-error"; status: number; acks: [] };

const BATCH_PATH = "/_internal/v1/usage/snapshots:batch";
const SIGNING_DOMAIN = "viapost-media-gateway-request-v1";
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Structural validation of a 200 `{status:200, results}` body; null = protocol error. */
function parseResults(body: unknown): UsageBatchResultItem[] | null {
  const root = asRecord(body);
  if (!root || root.status !== 200 || !Array.isArray(root.results)) return null;
  const results: UsageBatchResultItem[] = [];
  const seenPairs = new Set<string>();
  for (const entry of root.results) {
    const item = asRecord(entry);
    if (!item) return null;
    const { usageDate, submittedRevision, outcome } = item;
    if (typeof usageDate !== "string" || usageDate.length === 0) return null;
    if (typeof submittedRevision !== "string" || !DECIMAL_RE.test(submittedRevision)) return null;
    if (outcome !== "APPLIED" && outcome !== "ALREADY_CURRENT") return null;
    const pairKey = `${usageDate}\n${submittedRevision}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    results.push({ usageDate, submittedRevision, outcome });
  }
  return results;
}

/** Extract code/retryable from an internal error envelope; message is never copied. */
function parseEnvelope(body: unknown, status: number): { code: string | null; retryable: boolean } {
  const root = asRecord(body);
  const error = root ? asRecord(root.error) : null;
  const code = error && typeof error.code === "string" && error.code.length > 0 ? error.code : null;
  const retryable =
    error && typeof error.retryable === "boolean" ? error.retryable : internalRetryable(status);
  return { code, retryable };
}

export async function sendUsageSnapshotBatch(
  input: UsageSnapshotBatchInput,
  deps: UsageSnapshotBatchDeps,
): Promise<UsageSnapshotBatchOutcome> {
  let request: Request;
  try {
    // Serialization is part of the guarded preflight: unserializable input
    // fails closed here, before any fetch attempt.
    const rawBody = JSON.stringify({ userId: input.userId, items: input.items });
    const rawBytes = new TextEncoder().encode(rawBody);
    assertSecret(deps.secret, "MEDIA_USAGE_BATCH_HMAC_KEYRING");
    const audience = deriveAudience(deps.environment, "gw-to-be");
    const bodyHash = await sha256Hex(rawBytes);
    const idempotencyKey = `usage-batch:${input.userId}:${bodyHash}`;
    const canonical = [
      SIGNING_DOMAIN,
      audience,
      deps.keyId,
      deps.timestampSeconds,
      "PUT",
      BATCH_PATH,
      idempotencyKey,
      bodyHash,
    ].join("\n");
    const signature = await hmacHex(deps.secret, canonical);
    const url = `${deps.baseUrl.replace(/\/+$/, "")}${BATCH_PATH}`;
    request = new Request(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Viapost-Key-Id": deps.keyId,
        "X-Viapost-Timestamp": deps.timestampSeconds,
        "X-Viapost-Signature": signature,
        "Idempotency-Key": idempotencyKey,
      },
      body: rawBytes,
    });
  } catch {
    // Fail closed on invalid environment/keyring before any attempt.
    return { kind: "failed", status: null, code: null, retryable: false, acks: [] };
  }

  let response: Response;
  try {
    response = await deps.fetchFn(request);
  } catch {
    // Transport failure / timeout: accept-unknown — no ack, no retry here.
    return { kind: "failed", status: null, code: null, retryable: true, acks: [] };
  }

  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch {
    // Body-read failure: keep the response status, surface no raw error text.
    return { kind: "failed", status: response.status, code: null, retryable: true, acks: [] };
  }

  if (response.status === 200) {
    const results = parseResults(parseJson(bodyText));
    if (results === null) {
      return { kind: "protocol-error", status: response.status, acks: [] };
    }
    const capturedPairs = new Set(input.items.map((item) => `${item.usageDate}\n${item.revision}`));
    const acks: UsageBatchAck[] = [];
    for (const result of results) {
      if (capturedPairs.has(`${result.usageDate}\n${result.submittedRevision}`)) {
        acks.push({ date: result.usageDate, revision: Number(result.submittedRevision) });
      }
    }
    return { kind: "results", results, acks };
  }

  const { code, retryable } = parseEnvelope(parseJson(bodyText), response.status);
  if (response.status >= 500) {
    return { kind: "failed", status: response.status, code, retryable, acks: [] };
  }
  return { kind: "rejected", status: response.status, code, retryable, acks: [] };
}
