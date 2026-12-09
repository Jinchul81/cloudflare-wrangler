// Slice 310 scratch proof probe (throwaway, staging only, NOT production code).
// Exercises S1(i)/S1(ii)/S2/S3/S4 platform semantics from Slice 247 section 4.4.
// Design choice: every /_proof/* endpoint returns its JSON observation directly
// (no aggregated /_proof/report endpoint).
// Landing detector for s1i/s3: polling caches.default.match(victimUrl) every
// 100ms up to 30s. The /proof-media/<id> serving handler is CACHE_FIRST-shaped:
// it reads caches.default first, and on MISS serves the R2 seed slow-dripped
// WITHOUT any manual cache put (so an implicit fill, if the platform makes one,
// is distinguishable from an explicit put).
// Pre-registered S1 margin (architect ruling, Slice 310): 2000ms, verdict
// annotation only; raw lags are always reported.
// Internal victim fetches go through the SELF service binding, NOT global
// fetch() to the workers.dev URL: a worker fetching its own workers.dev URL
// via global fetch does not invoke its own handler (platform loopback block;
// observed in Slice 310 deploy smoke, SMOKE-NOT-EVIDENCE). The SELF binding
// invokes this Worker's serving handler directly; it bypasses edge-cache
// traversal, so s1i implicit-fill observations from internal reps must be
// cross-checked with externally driven victim fetches in Tasks 2-4.
// Slice 316 fixes: per-rep errors are recorded as JSON (never bare 500s);
// s1ii gained ?mode=putonly (put without SELF fetch, de-confounding put
// provenance); victim completion flags live in a shared store (R2 objects
// under proof/flags/, written by serveVictim, read by handleS2 and the
// /_proof/flags endpoint) instead of a per-isolate Map; cache-match hits
// use != null semantics (match resolves undefined on miss).

const SEED_KEY = "proof/seed.bin";
const S1_MARGIN_MS = 2000;

interface VictimFlag {
  streamEnded: boolean;
  streamEndAt: number | null;
  cancelledAt: number | null;
}

interface Rep {
  rep: number;
  [key: string]: unknown;
}

let invocationCount = 0;

// Shared victim-flag store (Slice 316): R2 objects under proof/flags/ in the
// already-bound MEDIA_BUCKET. The bucket is account-global and shared by
// every isolate/colo of this Worker, unlike the previous per-isolate Map.
// serveVictim writes the flag on MISS-serve, stream end, and cancel;
// handleS2 and /_proof/flags read it back. This store is authoritative.
const FLAG_PREFIX = "proof/flags/";

function flagKey(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${FLAG_PREFIX}${safe}.json`;
}

async function writeFlag(env: Env, id: string, flag: VictimFlag): Promise<string | null> {
  try {
    await env.MEDIA_BUCKET.put(flagKey(id), JSON.stringify(flag), {
      httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
    });
    return null;
  } catch (err) {
    return String(err);
  }
}

async function readFlag(
  env: Env,
  id: string,
): Promise<{ found: boolean; flag: VictimFlag | null; error: string | null }> {
  try {
    const obj = await env.MEDIA_BUCKET.get(flagKey(id));
    if (!obj) return { found: false, flag: null, error: null };
    const parsed = JSON.parse(await obj.text()) as Partial<VictimFlag>;
    return {
      found: true,
      flag: {
        streamEnded: parsed.streamEnded === true,
        streamEndAt: typeof parsed.streamEndAt === "number" ? parsed.streamEndAt : null,
        cancelledAt: typeof parsed.cancelledAt === "number" ? parsed.cancelledAt : null,
      },
      error: null,
    };
  } catch (err) {
    return { found: false, flag: null, error: String(err) };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function intParam(url: URL, name: string, def: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pollLanding(
  keyUrl: string,
  timeoutMs = 30000,
  intervalMs = 100,
): Promise<{ landedAt: number | null; detectorError: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let hit: Response | undefined;
    try {
      hit = await caches.default.match(new Request(keyUrl));
    } catch (err) {
      return { landedAt: null, detectorError: String(err) };
    }
    if (hit) return { landedAt: Date.now(), detectorError: null };
    if (Date.now() >= deadline) return { landedAt: null, detectorError: null };
    await delay(intervalMs);
  }
}

interface ConsumeResult {
  bytes: number;
  sha: string;
  streamEndAt: number | null;
  abortAt: number | null;
  error: string | null;
}

async function consumeBody(resp: Response, abortAtMs?: number): Promise<ConsumeResult> {
  if (!resp.body)
    return { bytes: 0, sha: await sha256Hex(new Uint8Array(0)), streamEndAt: Date.now(), abortAt: null, error: null };
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let abortAt: number | null = null;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (abortAtMs !== undefined) {
    timer = setTimeout(() => {
      abortAt = Date.now();
      aborted = true;
      void reader.cancel().catch(() => undefined);
    }, abortAtMs);
  }
  let streamEndAt: number | null = null;
  let error: string | null = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (!aborted) streamEndAt = Date.now();
        break;
      }
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } catch (err) {
    // Slice 316: a read()/abort rejection is a rep-scoped observation, not a
    // handler failure. Partial bytes/sha below still describe what was read;
    // streamEndAt stays null when aborted/errored.
    error = String(err);
    streamEndAt = null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return { bytes: total, sha: await sha256Hex(all), streamEndAt, abortAt, error };
}

// Serving path for cacheable victim URLs: CACHE_FIRST-shaped (manual cache read
// first; on miss, slow-dripped R2 seed with NO manual put).
async function serveVictim(request: Request, env: Env, url: URL, id: string): Promise<Response> {
  const cached = await caches.default.match(request);
  if (cached) {
    const resp = new Response(cached.body, cached);
    resp.headers.set("X-Proof-Cache", "HIT-manual");
    resp.headers.set("X-Proof-Victim", id);
    return resp;
  }
  const flag: VictimFlag = { streamEnded: false, streamEndAt: null, cancelledAt: null };
  await writeFlag(env, id, flag);
  const obj = await env.MEDIA_BUCKET.get(SEED_KEY);
  if (!obj || !obj.body) {
    return jsonResponse({ error: "seed object missing", key: SEED_KEY }, 404);
  }
  const dripMs = intParam(url, "dripMs", 25, 0, 5000);
  const chunkBytes = intParam(url, "chunk", 16384, 1024, 262144);
  const sourceReader = obj.body.getReader();
  const pieces: Uint8Array[] = [];
  let sourceDone = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await delay(dripMs);
      while (pieces.length === 0 && !sourceDone) {
        const { done, value } = await sourceReader.read();
        if (done) {
          sourceDone = true;
          break;
        }
        if (value) {
          for (let o = 0; o < value.byteLength; o += chunkBytes) {
            pieces.push(value.subarray(o, Math.min(value.byteLength, o + chunkBytes)));
          }
        }
      }
      const next = pieces.shift();
      if (next) {
        controller.enqueue(next);
      } else {
        flag.streamEnded = true;
        flag.streamEndAt = Date.now();
        await writeFlag(env, id, flag);
        controller.close();
      }
    },
    async cancel() {
      flag.cancelledAt = Date.now();
      await writeFlag(env, id, flag);
      await sourceReader.cancel().catch(() => undefined);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=3600",
      "Content-Length": String(obj.size),
      "X-Proof-Cache": "MISS",
      "X-Proof-Victim": id,
    },
  });
}

async function victimFetch(env: Env, origin: string, id: string, dripMs: number, chunkBytes: number): Promise<Response> {
  return env.SELF.fetch(`${origin}/proof-media/${id}?dripMs=${dripMs}&chunk=${chunkBytes}`);
}

async function handleS1i(request: Request, env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const origin = url.origin;
  const n = intParam(url, "n", 1, 1, 10);
  const dripMs = intParam(url, "dripMs", 25, 0, 5000);
  const chunkBytes = intParam(url, "chunk", 16384, 1024, 262144);
  const abortParam = url.searchParams.get("abortAtMs");
  const abortAtMs = abortParam === null ? undefined : intParam(url, "abortAtMs", 100, 0, 10000);
  const runId = `${startedAt.toString(36)}-${invocationCount}`;
  const reps: Rep[] = [];
  for (let rep = 1; rep <= n; rep++) {
    const id = `s1i-${runId}-${rep}`;
    const victimUrl = `${origin}/proof-media/${id}?dripMs=${dripMs}&chunk=${chunkBytes}`;
    const repStartedAt = Date.now();
    let cfCacheStatus: string | null = null;
    let cacheHeader: string | null = null;
    let cons: ConsumeResult | null = null;
    let landedAt: number | null = null;
    let detectorError: string | null = null;
    let error: string | null = null;
    try {
      const resp = await victimFetch(env, origin, id, dripMs, chunkBytes);
      cfCacheStatus = resp.headers.get("cf-cache-status");
      cacheHeader = resp.headers.get("X-Proof-Cache");
      cons = await consumeBody(resp, abortAtMs);
      if (cons.error !== null) error = cons.error;
      const landed = await pollLanding(victimUrl);
      landedAt = landed.landedAt;
      detectorError = landed.detectorError;
    } catch (err) {
      error = String(err);
    }
    const streamEndAt = cons ? cons.streamEndAt : null;
    const abortAt = cons ? cons.abortAt : null;
    reps.push({
      rep,
      id,
      startedAt: repStartedAt,
      streamEndAt,
      abortAt,
      landedAt,
      lagStreamEndMs: landedAt !== null && streamEndAt !== null ? landedAt - streamEndAt : null,
      lagAbortMs: landedAt !== null && abortAt !== null ? landedAt - abortAt : null,
      hit: landedAt !== null,
      detector: "caches.default.match",
      detectorError,
      error,
      bodySha: cons ? cons.sha : null,
      bytes: cons ? cons.bytes : 0,
      cfCacheStatus,
      cacheHeader,
      victimUrl,
    });
  }
  return jsonResponse({ cell: "s1i", marginMs: S1_MARGIN_MS, reps, startedAt, finishedAt: Date.now() });
}

async function handleS1ii(request: Request, env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const origin = url.origin;
  const n = intParam(url, "n", 1, 1, 10);
  const obj = await env.MEDIA_BUCKET.get(SEED_KEY);
  if (!obj) return jsonResponse({ cell: "s1ii", error: "seed object missing", reps: [], startedAt, finishedAt: Date.now() }, 404);
  const seedBuf = await obj.arrayBuffer();
  const expectedSha = await sha256Hex(new Uint8Array(seedBuf));
  const putOnly = url.searchParams.get("mode") === "putonly";
  const runId = `${startedAt.toString(36)}-${invocationCount}`;
  const reps: Rep[] = [];
  for (let rep = 1; rep <= n; rep++) {
    const id = `s1ii-${runId}-${rep}`;
    const keyUrl = `${origin}/proof-media/${id}`;
    let putAt: number | null = null;
    let putResolvedAt: number | null = null;
    let fetchAt: number | null = null;
    let hit: boolean | null = null;
    let bodySha: string | null = null;
    let bytes: number | null = null;
    let cacheHeader: string | null = null;
    let cfCacheStatus: string | null = null;
    let error: string | null = null;
    try {
      putAt = Date.now();
      const putResp = new Response(seedBuf.slice(0), {
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "public, max-age=3600",
          "X-Proof-S1ii": "put",
          "X-Proof-Victim": id,
        },
      });
      await caches.default.put(keyUrl, putResp);
      putResolvedAt = Date.now();
      if (putOnly) {
        // Slice 316: put-only mode performs NO SELF fetch, so the first
        // external fetch of victimUrl cannot be attributed to a handler
        // SELF-fetch fill. hit/cacheHeader/cf stay null until external fetch.
        bodySha = expectedSha;
        bytes = seedBuf.byteLength;
      } else {
        fetchAt = Date.now();
        const resp = await env.SELF.fetch(keyUrl);
        const body = await resp.arrayBuffer();
        bodySha = await sha256Hex(new Uint8Array(body));
        bytes = body.byteLength;
        cacheHeader = resp.headers.get("X-Proof-Cache");
        cfCacheStatus = resp.headers.get("cf-cache-status");
        hit = cacheHeader === "HIT-manual" || cfCacheStatus === "HIT";
      }
    } catch (err) {
      error = String(err);
    }
    reps.push({
      rep,
      id,
      mode: putOnly ? "putonly" : "default",
      putAt,
      putResolvedAt,
      fetchAt,
      hit,
      bodySha,
      expectedSha,
      shaMatch: bodySha !== null ? bodySha === expectedSha : null,
      bytes,
      cacheHeader,
      cfCacheStatus,
      error,
      victimUrl: keyUrl,
    });
  }
  return jsonResponse({
    cell: "s1ii",
    mode: putOnly ? "putonly" : "default",
    marginMs: S1_MARGIN_MS,
    reps,
    startedAt,
    finishedAt: Date.now(),
  });
}

async function handleS2(env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const origin = url.origin;
  const n = intParam(url, "n", 1, 1, 10);
  const dripMs = intParam(url, "dripMs", 25, 0, 5000);
  const chunkBytes = intParam(url, "chunk", 16384, 1024, 262144);
  const settleMs = intParam(url, "settleMs", 2000, 0, 15000);
  const runId = `${startedAt.toString(36)}-${invocationCount}`;
  const reps: Rep[] = [];
  for (let rep = 1; rep <= n; rep++) {
    const id = `s2-${runId}-${rep}`;
    const victimUrl = `${origin}/proof-media/${id}?dripMs=${dripMs}&chunk=${chunkBytes}`;
    let cfCacheStatus: string | null = null;
    let cacheHeader: string | null = null;
    let discardedAt: number | null = null;
    let hit: boolean | null = null;
    let detectorError: string | null = null;
    let flagFound = false;
    let flagError: string | null = null;
    let flag: VictimFlag | null = null;
    let error: string | null = null;
    try {
      const resp = await victimFetch(env, origin, id, dripMs, chunkBytes);
      cfCacheStatus = resp.headers.get("cf-cache-status");
      cacheHeader = resp.headers.get("X-Proof-Cache");
      discardedAt = Date.now();
      // True discard: body is deliberately never read and never explicitly
      // cancelled beyond dropping the reference (Gateway preflight shape).
      void resp;
      await delay(settleMs);
      try {
        const landed = await caches.default.match(new Request(victimUrl));
        hit = landed != null;
      } catch (err) {
        detectorError = String(err);
      }
      const flagResult = await readFlag(env, id);
      flagFound = flagResult.found;
      flag = flagResult.flag;
      flagError = flagResult.error;
    } catch (err) {
      error = String(err);
    }
    reps.push({
      rep,
      id,
      discardedAt,
      settleMs,
      settledAt: Date.now(),
      hit,
      detector: "caches.default.match",
      detectorError,
      flagFound,
      flagError,
      error,
      sourceStreamEnded: flag ? flag.streamEnded : null,
      sourceStreamEndAt: flag ? flag.streamEndAt : null,
      sourceCancelledAt: flag ? flag.cancelledAt : null,
      cfCacheStatus,
      cacheHeader,
      victimUrl,
    });
  }
  return jsonResponse({ cell: "s2", reps, startedAt, finishedAt: Date.now() });
}

async function handleS3(env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const origin = url.origin;
  const n = intParam(url, "n", 1, 1, 10);
  const dripMs = intParam(url, "dripMs", 25, 0, 5000);
  const chunkBytes = intParam(url, "chunk", 16384, 1024, 262144);
  const abortAtMs = intParam(url, "abortAtMs", 100, 0, 10000);
  const runId = `${startedAt.toString(36)}-${invocationCount}`;
  const reps: Rep[] = [];
  for (let rep = 1; rep <= n; rep++) {
    const id = `s3-${runId}-${rep}`;
    const victimUrl = `${origin}/proof-media/${id}?dripMs=${dripMs}&chunk=${chunkBytes}`;
    const repStartedAt = Date.now();
    let cfCacheStatus: string | null = null;
    let cacheHeader: string | null = null;
    let cons: ConsumeResult | null = null;
    let landedAt: number | null = null;
    let detectorError: string | null = null;
    let error: string | null = null;
    try {
      const resp = await victimFetch(env, origin, id, dripMs, chunkBytes);
      cfCacheStatus = resp.headers.get("cf-cache-status");
      cacheHeader = resp.headers.get("X-Proof-Cache");
      cons = await consumeBody(resp, abortAtMs);
      if (cons.error !== null) error = cons.error;
      const landed = await pollLanding(victimUrl);
      landedAt = landed.landedAt;
      detectorError = landed.detectorError;
    } catch (err) {
      error = String(err);
    }
    const streamEndAt = cons ? cons.streamEndAt : null;
    const abortAt = cons ? cons.abortAt : null;
    reps.push({
      rep,
      id,
      startedAt: repStartedAt,
      abortAtMs,
      streamEndAt,
      abortAt,
      landedAt,
      lagStreamEndMs: landedAt !== null && streamEndAt !== null ? landedAt - streamEndAt : null,
      lagAbortMs: landedAt !== null && abortAt !== null ? landedAt - abortAt : null,
      hit: landedAt !== null,
      detector: "caches.default.match",
      detectorError,
      error,
      bodySha: cons ? cons.sha : null,
      bytes: cons ? cons.bytes : 0,
      cfCacheStatus,
      cacheHeader,
      victimUrl,
    });
  }
  return jsonResponse({ cell: "s3", marginMs: S1_MARGIN_MS, reps, startedAt, finishedAt: Date.now() });
}

async function handleFlags(env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const id = url.searchParams.get("id") ?? "";
  if (!id) {
    return jsonResponse({
      cell: "flags",
      id,
      found: false,
      flag: null,
      error: "missing id query param",
      reps: [],
      startedAt,
      finishedAt: Date.now(),
    });
  }
  const result = await readFlag(env, id);
  return jsonResponse({
    cell: "flags",
    id,
    found: result.found,
    flag: result.flag,
    error: result.error,
    reps: [],
    startedAt,
    finishedAt: Date.now(),
  });
}

async function handlePrime(env: Env, url: URL): Promise<Response> {
  const startedAt = Date.now();
  const origin = url.origin;
  const dripMs = intParam(url, "dripMs", 10, 0, 5000);
  const chunkBytes = intParam(url, "chunk", 16384, 1024, 262144);
  const id = url.searchParams.get("rep") ?? `prime-${startedAt.toString(36)}-${invocationCount}`;
  const victimUrl = `${origin}/proof-media/${id}?dripMs=${dripMs}&chunk=${chunkBytes}`;
  let hitBefore: boolean | null = null;
  let detectorError: string | null = null;
  try {
    hitBefore = (await caches.default.match(new Request(victimUrl))) != null;
  } catch (err) {
    detectorError = String(err);
  }
  let cacheHeader: string | null = null;
  let cfCacheStatus: string | null = null;
  let cons: ConsumeResult | null = null;
  let error: string | null = null;
  try {
    const resp = await victimFetch(env, origin, id, dripMs, chunkBytes);
    cacheHeader = resp.headers.get("X-Proof-Cache");
    cfCacheStatus = resp.headers.get("cf-cache-status");
    cons = await consumeBody(resp);
    if (cons.error !== null) error = cons.error;
  } catch (err) {
    error = String(err);
  }
  return jsonResponse({
    cell: "prime",
    reps: [
      {
        rep: 1,
        id,
        hitBefore,
        detectorError,
        error,
        streamEndAt: cons ? cons.streamEndAt : null,
        bodySha: cons ? cons.sha : null,
        bytes: cons ? cons.bytes : 0,
        cacheHeader,
        cfCacheStatus,
        victimUrl,
      },
    ],
    startedAt,
    finishedAt: Date.now(),
  });
}

async function safely(fn: () => Promise<Response>, cell: string, status = 200): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    return jsonResponse(
      { cell, error: String(err), reps: [], startedAt: Date.now(), finishedAt: Date.now() },
      status,
    );
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    invocationCount++;
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/proof-media/")) {
      const id = decodeURIComponent(path.slice("/proof-media/".length));
      return safely(() => serveVictim(request, env, url, id), "victim", 502);
    }
    if (path === "/_proof/s1i") return safely(() => handleS1i(request, env, url), "s1i");
    if (path === "/_proof/s1ii") return safely(() => handleS1ii(request, env, url), "s1ii");
    if (path === "/_proof/s2") return safely(() => handleS2(env, url), "s2");
    if (path === "/_proof/s3") return safely(() => handleS3(env, url), "s3");
    if (path === "/_proof/flags") return safely(() => handleFlags(env, url), "flags");
    if (path === "/_proof/s4") {
      const now = Date.now();
      return jsonResponse({
        cell: "s4",
        count: invocationCount,
        invocationCount,
        reps: [
          {
            rep: 1,
            count: invocationCount,
            note: "runner flow: GET /_proof/prime, GET /_proof/counter, bypass fetch of victimUrl directly, GET /_proof/counter again; delta proves Worker traversal",
          },
        ],
        startedAt: now,
        finishedAt: Date.now(),
      });
    }
    if (path === "/_proof/counter") {
      return jsonResponse({
        cell: "counter",
        count: invocationCount,
        invocationCount,
        reps: [],
        startedAt: Date.now(),
        finishedAt: Date.now(),
      });
    }
    if (path === "/_proof/prime") return safely(() => handlePrime(env, url), "prime");
    if (path === "/") {
      return jsonResponse({
        cell: "root",
        endpoints: ["/_proof/s1i", "/_proof/s1ii", "/_proof/s2", "/_proof/s3", "/_proof/s4", "/_proof/counter", "/_proof/prime", "/_proof/flags", "/proof-media/<id>"],
        invocationCount,
        reps: [],
        startedAt: Date.now(),
        finishedAt: Date.now(),
      });
    }
    return jsonResponse({ cell: "unknown", error: "not found", path, reps: [], startedAt: Date.now(), finishedAt: Date.now() }, 404);
  },
} satisfies ExportedHandler<Env>;
