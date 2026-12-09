/**
 * Shared core for local tests and the automation script.
 *
 * Both `test/local-test.mjs` and `scripts/automate.mjs` import from here so
 * signing, mock R2 / Durable Object behaviour, the worker loader, and the
 * expected-result assertions stay identical everywhere.
 *
 * SAFETY: this module only touches in-memory mocks and localhost.
 * It never accesses any Cloudflare account, R2 bucket, or other service.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_SECRET = "local-test-secret";
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WORKER_PATH = resolve(ROOT, "viapost-media-worker.js");

// ---------------------------------------------------------------------------
// Signing (must match the backend contract in viapost-media-worker.js)
//   signature = lowercase_hex(HMAC_SHA256(secret, `${key}.${exp}`))
// ---------------------------------------------------------------------------
export function sign(secret, key, exp) {
  return createHmac("sha256", secret).update(`${key}.${exp}`).digest("hex");
}

export function signedUrl(base, key, exp, sig) {
  return `${base}/${encodeURI(key)}?exp=${exp}&sig=${sig}`;
}

export function futureExp(secondsFromNow = 3600) {
  return Math.floor(Date.now() / 1000) + secondsFromNow;
}

export function pastExp(secondsAgo = 10) {
  return Math.floor(Date.now() / 1000) - secondsAgo;
}

// ---------------------------------------------------------------------------
// Worker loader: strip the Cloudflare-only import, inject a base class.
// ---------------------------------------------------------------------------
let workerModulePromise = null;

export function loadWorker() {
  if (!workerModulePromise) {
    workerModulePromise = Promise.resolve().then(() => {
      let source = readFileSync(WORKER_PATH, "utf8");
      source = source.replace(
        /import\s*\{\s*DurableObject\s*\}\s*from\s*["']cloudflare:workers["'];?/,
        "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      );
      source = source.replace(/export\s+default/, "const defaultExport =");
      source = source.replace("export class", "class");
      source += "\n;return { default: defaultExport, MediaRequestCounter };";
      // eslint-disable-next-line no-new-func
      return new Function(source)();
    });
  }
  return workerModulePromise;
}

// ---------------------------------------------------------------------------
// In-memory Durable Object storage emulation (SQLite-shaped API subset used
// by MediaRequestCounter: sql.exec(...).toArray(), transactionSync,
// setAlarm / deleteAlarm / deleteAll).
// ---------------------------------------------------------------------------
class FakeSql {
  constructor() {
    this.rows = [];
  }

  exec(sql, ...params) {
    const text = String(sql).replace(/\s+/g, " ").trim();
    const upper = text.toUpperCase();
    const rows = this.rows;
    let result = [];

    if (upper.startsWith("CREATE TABLE")) {
      result = [];
    } else if (upper.startsWith("SELECT")) {
      result = rows.map((r) => ({ ...r }));
    } else if (upper.startsWith("INSERT")) {
      const [count, exp] = params;
      rows.length = 0;
      rows.push({ id: 1, request_count: count, expires_at: exp });
    } else if (upper.startsWith("UPDATE")) {
      if (rows[0]) rows[0].request_count = params[0];
    } else if (upper.startsWith("DELETE")) {
      rows.length = 0;
    } else {
      throw new Error(`FakeSql: unsupported SQL: ${text}`);
    }
    return { toArray: () => result.map((r) => ({ ...r })) };
  }
}

class FakeStorage {
  constructor() {
    this.sql = new FakeSql();
    this.alarmAt = null;
    this.deleteAllCalls = 0;
    this.deleteAlarmCalls = 0;
    this.setAlarmCalls = 0;
  }

  async setAlarm(when) {
    this.setAlarmCalls += 1;
    this.alarmAt = when;
  }

  async deleteAlarm() {
    this.deleteAlarmCalls += 1;
    this.alarmAt = null;
  }

  async deleteAll() {
    this.deleteAllCalls += 1;
    this.sql.rows.length = 0;
    this.alarmAt = null;
  }

  transactionSync(fn) {
    return fn();
  }
}

// ---------------------------------------------------------------------------
// Mock R2 bucket (private bucket semantics; single-range GET like the real
// R2 Workers API, unsatisfiable range throws an Error ending in "(10039)").
// ---------------------------------------------------------------------------
class MockR2Object {
  constructor(entry, range) {
    const { body, contentType } = entry;
    this.range = range ?? undefined;
    // Like the real R2 Workers API, `size` is always the full object size;
    // only the body is truncated for a ranged GET.
    this.size = body.length;
    this.raw = range
      ? body.subarray(range.offset, range.offset + range.length)
      : body;
    this.body = new Response(this.raw).body;
    this.httpEtag = entry.etag ?? '"mock-etag"';
    this.uploaded = entry.uploaded ?? new Date("2026-01-01T00:00:00.000Z");
    this._contentType = contentType;
    this._metadata = entry.metadata ?? {};
  }

  writeHttpMetadata(headers) {
    if (this._contentType) headers.set("Content-Type", this._contentType);
    for (const [k, v] of Object.entries(this._metadata)) headers.set(k, v);
  }
}

function parseR2Range(rangeHeader, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match || (!match[1] && !match[2])) {
    throw new Error("Invalid range (10039)");
  }
  let offset;
  let length;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) throw new Error("Invalid range (10039)");
    offset = Math.max(0, size - suffix);
    length = size - offset;
  } else {
    const start = Number(match[1]);
    const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
    if (start >= size || end < start) throw new Error("Invalid range (10039)");
    offset = start;
    length = end - start + 1;
  }
  return { offset, length };
}

class MockR2Bucket {
  constructor(objects = {}) {
    this.objects = new Map();
    for (const [key, value] of Object.entries(objects)) {
      const { body: rawBody, ...rest } =
        value && typeof value === "object" && !Buffer.isBuffer(value)
          ? value
          : { body: value };
      const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? "");
      this.objects.set(key, { body, ...rest });
    }
  }

  put(key, body, contentType = "application/octet-stream") {
    this.objects.set(key, { body: Buffer.from(body), contentType });
  }

  async head(key) {
    const entry = this.objects.get(key);
    if (!entry) return null;
    return new MockR2Object(entry);
  }

  async get(key, options) {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const rangeHeader = options?.range instanceof Headers ? options.range.get("Range") : null;
    if (rangeHeader) {
      const range = parseR2Range(rangeHeader, entry.body.length);
      return new MockR2Object(entry, range);
    }
    return new MockR2Object(entry);
  }
}

// ---------------------------------------------------------------------------
// Mock env factory: fresh bucket + fresh Durable Object instances per call,
// so tests are isolated. Captures console.log/error into `logs`.
// ---------------------------------------------------------------------------
export async function createMockEnv(options = {}) {
  const {
    secret = TEST_SECRET,
    maxRequests = "5",
    objects = { "test/video.mp4": { body: "0123456789", contentType: "video/mp4" } },
    envOverrides = {},
  } = options;

  const worker = await loadWorker();
  const logs = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => logs.push(args);
  console.error = (...args) => logs.push(args);

  const bucket = new MockR2Bucket(objects);
  const instances = new Map();

  const namespace = {
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!instances.has(id)) {
        const ctx = { storage: new FakeStorage() };
        const instance = new worker.MediaRequestCounter(ctx, {});
        instances.set(id, { instance, ctx });
      }
      const { instance } = instances.get(id);
      return {
        async fetch(url, init) {
          return instance.fetch(new Request(url, init));
        },
      };
    },
  };

  const env = {
    BUCKET: bucket,
    REQUEST_COUNTERS: namespace,
    MEDIA_SIGN_SECRET: secret,
    MAX_REQUESTS: maxRequests,
    ...envOverrides,
  };

  let restore = () => {};
  if (options.captureLogs !== false) {
    restore = () => {
      console.log = origLog;
      console.error = origError;
    };
  }

  return { env, bucket, instances, logs, restore, worker };
}

// Build a Request + call worker.fetch. Returns { response, restore }.
export async function callWorker(worker, env, url, init = {}) {
  const request = new Request(url, init);
  const response = await worker.default.fetch(request, env);
  return response;
}

// ---------------------------------------------------------------------------
// Assertion helpers (expected-result pattern matching)
// ---------------------------------------------------------------------------
export function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export async function assertResponse(response, expected, label = "response") {
  const { status, headers = {}, body, bodyPattern, noBody } = expected;
  if (status !== undefined) assertEqual(response.status, status, `${label} status`);
  for (const [name, value] of Object.entries(headers)) {
    assertEqual(response.headers.get(name), value, `${label} header ${name}`);
  }
  const text = response.body ? await response.text() : "";
  if (noBody) assertEqual(text, "", `${label} body (must be empty)`);
  if (body !== undefined) assertEqual(text, body, `${label} body`);
  if (bodyPattern !== undefined) {
    assert(bodyPattern.test(text), `${label} body ${JSON.stringify(text)} does not match ${bodyPattern}`);
  }
  return text;
}

export function assertLogSafe(logs, forbidden) {
  const serialized = JSON.stringify(logs);
  for (const token of forbidden) {
    assert(!serialized.includes(token), `log must not contain ${JSON.stringify(token)}`);
  }
}

// ---------------------------------------------------------------------------
// Minimal test runner: reports expected vs actual per test.
// ---------------------------------------------------------------------------
export function createRunner(name) {
  const results = [];
  const tests = [];
  return {
    test(testName, fn) {
      tests.push({ name: testName, fn });
    },
    async run() {
      for (const { name: testName, fn } of tests) {
        try {
          await fn();
          results.push({ name: testName, passed: true });
          console.log(`PASS  ${testName}`);
        } catch (error) {
          results.push({ name: testName, passed: false, error: error.message });
          console.log(`FAIL  ${testName}\n      ${error.message}`);
        }
      }
      const passed = results.filter((r) => r.passed).length;
      console.log(`\n${name}: ${passed}/${results.length} passed, ${results.length - passed} failed`);
      return { passed, failed: results.length - passed, total: results.length, results };
    },
  };
}

// ---------------------------------------------------------------------------
// Large-scale helpers
// Large-scale helper functions shared between the local test suite
// (test/scenarios.mjs) and scripts/large-scale-test.mjs.
// ---------------------------------------------------------------------------

/** Extract all `viapost_media_request` structured log events from captured logs. */
export function extractRequestEvents(logs) {
  // Accepts either the raw captured `logs` 2D array (mock runner) or a flat
  // array of objects (e.g. from `parseLogStream`).
  const flat = logs.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
  return flat.filter((e) => e && typeof e === "object" && e.event === "viapost_media_request");
}

/**
 * Parse a raw wrangler dev output stream into Worker log events.
 * wrangler prints console.log(object) as Node's util.inspect
 * multi-line `key: value` text, NOT JSON. Convert each block into an
 * object before returning. Returns an array of event objects, in order.
 */
export function parseWranglerOutput(text) {
  const raw = String(text ?? "").replace(/\[[0-9;]*m/g, "");
  const events = [];
  const lines = raw.split(/\r?\n/);
  let inBlock = false;
  let current = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "{") {
      inBlock = true;
      current = {};
      continue;
    }
    if (inBlock && trimmed === "}") {
      if (current && current.event === "viapost_media_request") events.push(current);
      inBlock = false;
      current = null;
      continue;
    }
    if (!inBlock) continue;
    const m = /^(\w+):\s*(.*)$/.exec(trimmed);
    if (m) {
      const [, key, rawValue] = m;
      const value = rawValue.replace(/,$/, "");
      if (/^-?\d+$/.test(value)) current[key] = Number(value);
      else if (value === "true") current[key] = true;
      else if (value === "false") current[key] = false;
      else if (value === "null") current[key] = null;
      else if (/^'.*'$/.test(value) || /^".*"$/.test(value)) current[key] = value.slice(1, -1);
      else current[key] = value;
    }
  }
  return events;
}

/** Most recent request_count from captured logs, or null when no event exists. */
export function lastRequestCount(logs) {
  const events = extractRequestEvents(logs);
  if (events.length === 0) return null;
  return events[events.length - 1].request_count ?? null;
}

/**
 * Read the current count straight from the mock Durable Object storage.
 * Returns null when no counter instance exists yet (zero requests made).
 */
export function mockCounterCount(instances) {
  const first = [...instances.values()][0];
  if (!first) return null;
  return first.ctx.storage.sql.rows[0]?.request_count ?? null;
}

/**
 * Consume the body stream fully, returning its bytes and byte count.
 * Throws on error, mirroring a client that fails to complete a download.
 */
export async function readAllBytes(response) {
  if (!response.body) return { bytes: new Uint8Array(0), byteCount: 0 };
  const chunks = [];
  let byteCount = 0;
  for await (const chunk of response.body) {
    const arr = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    chunks.push(arr);
    byteCount += arr.byteLength;
  }
  const bytes = new Uint8Array(byteCount);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes, byteCount };
}

/**
 * Parse Worker log JSON objects written via wrangler dev stdout/stderr.
 * Tokenise JSONL-ish output: each line that parses as an object is kept.
 * Returns an array of { text, data } where data is the parsed object.
 */
export function parseLogStream(text) {
  const results = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const data = JSON.parse(trimmed);
      if (data && typeof data === "object") results.push({ text: trimmed, data });
    } catch {
      // Not a JSON object line (wrangler banner etc.)
    }
  }
  return results;
}

/** From wrangler dev output text, return ordered request_count values. */
export function requestCountsFromWranglerOutput(text) {
  // wrangler prints Worker console.log(object) as Node util.inspect
  // multi-line text, not JSON. Extract events with the inspector parser.
  const events = parseWranglerOutput(text);
  return events.map((e) => e.request_count);
}

/** From wrangler dev output text, return full parsed log events. */
export function logEventsFromWranglerOutput(text) {
  return parseWranglerOutput(text);
}
