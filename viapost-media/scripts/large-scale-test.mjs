#!/usr/bin/env node
/**
 * Large-scale local end-to-end test for the Viapost media worker.
 *
 * Pipeline (all local, milliseconds to a few minutes depending on size):
 *   gen     - ffmpeg lavfi dummy video in 7 scales
 *   upload  - wrangler r2 object put --local (local simulation only)
 *   test    - wrangler dev (127.0.0.1) + Worker against the local R2 sim,
 *             measuring presigned-URL request_count from Worker logs.
 *
 * Request budget test matrix (env.MAX_REQUESTS is re-set per server):
 *   10MB: limit 4       500MB: limit 6
 *   2GB:  limit 8       4GB:   limit 20 (HEAD setup then 20 parts)
 *   Mode argument: gen / upload / test (default: gen+upload+test).
 *
 * This script operates on localhost ONLY and never touches a remote
 * account, bucket, or service. It uses the STAGING bucket name
 * `viapost-media-test` only in the local wrangler simulation.
 *
 * Request count verification:
 *   Each scenario verifies the expected counter from Worker logs
 *   (`viapost_media_request.request_count`), not the MockR2/DO stat.
 *   Counter values come from real wrangler dev output.
 *
 * Expected results per scenario (counter read from Worker logs):
 *   - 10MB-scale  single file: limit 4 -> 4 x 200 + 429 x 1
 *   - 500MB-scale single file: limit 6 -> partial download + retry also
 *     consumes slots; final log request_count must be 6
 *   - 2GB-scale   multi-part:   6 Range parts share one counter (limit 8)
 *   - 4GB-scale   multi-part:  20 Range parts (limit 20) -> 429 after
 */

import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ROOT,
  TEST_SECRET,
  logEventsFromWranglerOutput,
  requestCountsFromWranglerOutput,
} from "../lib/shared.mjs";

const mode = process.argv[2] ?? "all";
const PORT = String(process.env.LARGE_TEST_PORT ?? "8787");
const BASE = `http://127.0.0.1:${PORT}`;
const BUCKET = "viapost-media-test";
const FILES_DIR = process.env.LARGE_TEST_DIR ?? resolve(ROOT, ".large-test");
const KEY_PREFIX = "test/large-";

const MB = 1024 * 1024;

const FILES = [
  { name: "10mb.mp4",  sizeMB: 10,  seconds: 60 },
  { name: "50mb.mp4",  sizeMB: 50,  seconds: 120 },
  { name: "100mb.mp4", sizeMB: 100, seconds: 160 },
  { name: "500mb.mp4", sizeMB: 500, seconds: 400 },
  { name: "1gb.mp4",   sizeMB: 1024, seconds: 600 },
  { name: "2gb.mp4",   sizeMB: 2048, seconds: 700 },
  { name: "4gb.mp4",   sizeMB: 4096, seconds: 800 },
];

const RESULTS = [];
function report(caseName, ok, detail) {
  RESULTS.push({ caseName, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${caseName}${detail ? ` - ${detail}` : ""}`);
}

function signUrl(key, ttlSeconds = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac("sha256", TEST_SECRET).update(`${key}.${exp}`).digest("hex");
  return { url: `${BASE}/${key}?exp=${exp}&sig=${sig}`, exp, sig };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// gen: ffmpeg lavfi dummy video
// ---------------------------------------------------------------------------
const SOURCE_CACHE = resolve(FILES_DIR, ".srchd30.mp4");

function ensureSourceFile() {
  // A 720p source: the small 320x240 test pattern saturates around
  // ~14MB output even at high -b:v, while 720p at ~30 Mbps reaches the
  // GB scale accurately. 30 s of it is looped for longer files.
  if (existsSync(SOURCE_CACHE) && statSync(SOURCE_CACHE).size > 50 * MB) return SOURCE_CACHE;
  mkdirSync(FILES_DIR, { recursive: true });
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=30",
    "-vf", "fps=30,scale=1280:720",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-b:v", "30000k", "-maxrate", "30000k", "-bufsize", "30000k",
    "-an", "-movflags", "+faststart",
    "-t", "30", SOURCE_CACHE,
  ];
  const res = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 300_000 });
  if (res.status !== 0) {
    throw new Error(`ffmpeg source generation failed: ${(res.stderr ?? "").slice(-500)}`);
  }
  console.log(`source ready: .srchd30.mp4 (${(statSync(SOURCE_CACHE).size / MB).toFixed(1)}MB)`);
  return SOURCE_CACHE;
}

function ffmpegGenerate(fileDef) {
  mkdirSync(FILES_DIR, { recursive: true });
  const outPath = resolve(FILES_DIR, fileDef.name);
  if (existsSync(outPath)) {
    const current = statSync(outPath).size;
    // Exact bytes are not required, so existing files in the loose
    // 0.5x-2x "similar magnitude" band are kept as-is.
    if (current >= fileDef.sizeMB * 0.5 * MB && current <= fileDef.sizeMB * 2 * MB) {
      console.log(`skip ${fileDef.name} (${(current / MB).toFixed(1)}MB already exists)`);
      return outPath;
    }
    console.log(`regenerate ${fileDef.name} (existing ${(current / MB).toFixed(1)}MB out of 0.5x-2x band)`);
  }
  ensureSourceFile();
  const source = SOURCE_CACHE;
  // `-stream_loop` only works on file input (not lavfi), so loop the
  // cached 720p source file and re-encode at a fixed bitrate so the
  // output duration and size land on the requested scale.
  //
  // Exact byte size is not required: "similar scale" is enough for the
  // request-count tests. The duration is always exact via `-t`; size
  // lands in the same scale band even when x264 saturates at high
  // bitrates.
  const loops = Math.max(1, Math.ceil(fileDef.seconds / 30));
  const targetKbps = Math.max(64, Math.floor((fileDef.sizeMB * MB * 8) / fileDef.seconds / 1000));
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-stream_loop", String(loops),
    "-i", source,
    "-c:v", "libx264", "-preset", "ultrafast",
    "-b:v", `${targetKbps}k`,
    "-maxrate", `${targetKbps}k`,
    "-bufsize", `${targetKbps}k`,
    "-pix_fmt", "yuv420p", "-an",
    "-movflags", "+faststart",
    "-t", String(fileDef.seconds),
    outPath,
  ];
  console.log(`ffmpeg -> ${fileDef.name} (target ${fileDef.sizeMB}MB, ${fileDef.seconds}s, ${targetKbps}kbps)`);
  const res = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 10 * 60_000 });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed for ${fileDef.name}: ${(res.stderr ?? "").slice(-500)}`);
  }
  return outPath;
}

function probeVideo(path, fileDef) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration,size", "-show_entries", "stream=codec_name,width,height", "-of", "json", path],
    { encoding: "utf8" },
  );
  let info = {};
  try { info = JSON.parse(res.stdout ?? "{}"); } catch { /* ignore */ }
  const duration = Number(info.format?.duration ?? 0);
  const size = statSync(path).size;
  const mb = size / MB;
  // "Similar scale" is enough: the file must be a valid video of similar
  // magnitude (within 0.5x-2x of the target). Exactness is not enforced.
  const within = mb >= fileDef.sizeMB * 0.5 && mb <= fileDef.sizeMB * 2;
  console.log(
    `probe ${fileDef.name}: ${(size / MB).toFixed(1)}MB, ${duration.toFixed(1)}s, ` +
      `${info.streams?.[0]?.codec_name ?? "?"}, ${within ? "OK" : "WARN size band (±50%-200%)"}`,
  );
  return { name: fileDef.name, path, size, mb, duration, within };
}

// ---------------------------------------------------------------------------
// wrangler dev: configure .dev.vars, launch, then consume requests
// ---------------------------------------------------------------------------
function uploadFile(fileInfo) {
  const key = KEY_PREFIX + fileInfo.name;
  const res = spawnSync(
    "npx",
    ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, `--file=${fileInfo.path}`, "--content-type=video/mp4", "--local"],
    { encoding: "utf8", timeout: 10 * 60_000, maxBuffer: 10 * 1024 * 1024 },
  );
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
  if (res.status !== 0) {
    throw new Error(`wrangler upload failed for ${key}: ${out.slice(-800)}`);
  }
  console.log(`upload ${key} (${(fileInfo.size / MB).toFixed(1)}MB) ok`);
}

// ---------------------------------------------------------------------------
// wrangler dev server management
// ---------------------------------------------------------------------------
class DevServer {
  constructor(maxRequests) {
    this.maxRequests = maxRequests;
    this.child = null;
    this.output = "";
  }

  async start() {
    const devVarsPath = resolve(ROOT, ".dev.vars");
    // Always write the scenario's MAX_REQUESTS into .dev.vars before
    // starting, so each wrangler dev instance picks up the right limit.
    writeFileSync(devVarsPath, `MEDIA_SIGN_SECRET=${TEST_SECRET}\nMAX_REQUESTS=${this.maxRequests}\n`);
    // Kill any lingering wrangler/workerd from an interrupted run so the
    // port is free and the log capture belongs to this instance alone.
    spawnSync("pkill", ["-f", "wrangler dev"], { stdio: "ignore" });
    spawnSync("pkill", ["-f", "wrangler-dist"], { stdio: "ignore" });
    spawnSync("pkill", ["-f", "workerd serve"], { stdio: "ignore" });
    await sleep(700);
    // pkill the exact `workerd serve` listening on our port only.
    const listener = spawnSync("bash", ["-c", `ss -ltnp 2>/dev/null | grep ':${PORT} ' | grep -oP 'pid=\\\\K[0-9]+' | head -1`], { encoding: "utf8" }).stdout?.trim();
    if (listener && listener !== process.pid) {
      try { process.kill(Number(listener), "SIGKILL"); } catch { /* ignore */ }
      await sleep(700);
    }
    this.child = spawn("npx", ["wrangler", "dev", "--local", "--port", PORT], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (d) => { this.output += d; });
    this.child.stderr.on("data", (d) => { this.output += d; });

    const started = Date.now();
    for (;;) {
      try {
        await fetch(`${BASE}/`);
        console.log(`wrangler dev ready on :${PORT} (MAX_REQUESTS=${this.maxRequests})`);
        return;
      } catch {
        if (Date.now() - started > 60_000) {
          throw new Error("wrangler dev did not start in 60s");
        }
        await sleep(500);
      }
    }
  }

  logCounts() {
    return requestCountsFromWranglerOutput(this.output);
  }

  async stop() {
    if (!this.child) return;
    this.child.kill("SIGTERM");
    await sleep(800);
    try { this.child.kill("SIGKILL"); } catch { /* gone */ }
    spawnSync("pkill", ["-f", "workerd serve"], { stdio: "ignore" });
    this.child = null;
    await sleep(800);
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers (fetch to localhost, streaming reads)
// ---------------------------------------------------------------------------
async function downloadRange(parts) {
  // parts: array of {start,end} -> concatenated Buffer
  const chunks = [];
  for (const { start, end } of parts) {
    const { url } = signUrl(KEY_PREFIX + parts[0].file);
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error(`Range ${start}-${end} -> ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function fullDownload(url) {
  const res = await fetch(url);
  if (res.status !== 200) {
    return { status: res.status, bytes: 0, body: Buffer.alloc(0) };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: 200, bytes: buf.length, body: buf };
}

async function partialConsumeThenAbort(url, firstBytesToRead) {
  const res = await fetch(url);
  if (res.status !== 200) return { status: res.status, consumed: 0 };
  if (!res.body) return { status: 200, consumed: 0 };
  const reader = res.body.getReader();
  let consumed = 0;
  try {
    while (consumed < firstBytesToRead) {
      const { done, value } = await reader.read();
      if (done) break;
      consumed += value.length;
      if (consumed >= 1 * MB && firstBytesToRead >= 1 * MB) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { status: 200, consumed };
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
async function scenario10MbSingle() {
  const server = new DevServer(4);
  await server.start();
  try {
    const key = KEY_PREFIX + "10mb.mp4";
    const { url } = signUrl(key);
    for (let i = 1; i <= 4; i += 1) {
      const res = await fetch(url);
      if (res.status !== 200) throw new Error(`10MB #${i} got ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1 * MB) throw new Error(`10MB #${i} only ${buf.length} bytes`);
    }
    const denied = await fetch(url);
    if (denied.status !== 429) throw new Error(`10MB 5th got ${denied.status}, expected 429`);
    await denied.text();
    const counts = server.logCounts().filter((c) => c !== null);
    const last = counts[counts.length - 1];
    if (last !== 4) report("10MB single (limit 4)", false, `last log request_count=${last}, expected 4`);
    else report("10MB single (limit 4)", true, `4x200 + 429, final log count=${last}`);
  } finally { await server.stop(); }
}

async function scenario500MbInterrupted() {
  // Design intent: an interrupted (partially read, then aborted) download
  // still consumes a request slot; the retry is a *new* slot. Sequence:
  //   1. partial read + abort         -> consumes slot 1 (200)
  //   2. retry, full download         -> consumes slot 2 (200)
  //   3. extra interrupted download   -> consumes slot 3 (200)
  //   4. retry, full download         -> consumes slot 4 (200)
  //   5. full download                -> consumes slot 5 (200)
  //   6. range tail (1 KB)            -> consumes slot 6 (206)
  //   7. anything further             -> denied (429)
  const server = new DevServer(6);
  await server.start();
  try {
    const key = KEY_PREFIX + "500mb.mp4";
    const { url } = signUrl(key);

    // 1. partial read + abort.
    const p1 = await partialConsumeThenAbort(url, 5 * MB);
    if (p1.status !== 200) throw new Error(`500MB partial attempt ${p1.status}`);

    // 2. retry full.
    const d2 = await fullDownload(url);
    if (d2.status !== 200) throw new Error(`500MB retry ${d2.status}`);

    // 3. second interrupted download (small read, then abort, then
    //    the client automatically retries -> still its own slot).
    const p3 = await partialConsumeThenAbort(url, 512 * 1024);
    if (p3.status !== 200) throw new Error(`500MB second partial ${p3.status}`);

    // 4. retry full.
    const d4 = await fullDownload(url);
    if (d4.status !== 200) throw new Error(`500MB retry2 ${d4.status}`);

    // 5. full download.
    const d5 = await fullDownload(url);
    if (d5.status !== 200) throw new Error(`500MB attempt 5 ${d5.status}`);

    // 6. range tail (small range is enough; slot counting is what matters).
    const tail = await fetch(url, { headers: { Range: "bytes=0-1023" } });
    if (tail.status !== 206) throw new Error(`500MB range ${tail.status}`);
    await tail.arrayBuffer();

    // 7. denied.
    const denied = await fetch(url);
    if (denied.status !== 429) throw new Error(`500MB 7th ${denied.status}, expected 429`);
    await denied.text();

    const counts = server.logCounts().filter((c) => c !== null);
    const last = counts[counts.length - 1];
    if (last !== 6) report("500MB interrupted+retry (limit 6)", false, `last log request_count=${last}, expected 6`);
    else report("500MB interrupted+retry (limit 6)", true, `partial+retry consumed slots; final log count=${last}`);
  } finally { await server.stop(); }
}

async function scenario2GbMultipart() {
  // Slot accounting (see the Worker semantics): counters are per
  // *signed URL* (per signature). A HEAD done with a throwaway URL
  // (different exp) never touches the real counter, proving isolation.
  // Design: 6 Range parts + 1 extra Range + 1 full GET = 8 (limit);
  // the next one is denied (429).
  const server = new DevServer(8);
  await server.start();
  try {
    const key = KEY_PREFIX + "2gb.mp4";
    const head = await fetch(signUrl(key, 120).url, { method: "HEAD" });
    const total = Number(head.headers.get("content-length") ?? 0);
    if (!total) throw new Error("HEAD Content-Length missing");
    const { url } = signUrl(key, 3600);

    const partSize = Math.ceil(total / 6);
    let assembled = [];
    for (let i = 0; i < 6; i += 1) {
      const start = i * partSize;
      const end = Math.min(total - 1, start + partSize - 1);
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (res.status !== 206) throw new Error(`2GB part ${i} ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      assembled.push(buf);
    }
    const joined = Buffer.concat(assembled);
    if (joined.length !== total) throw new Error(`2GB reassembly ${joined.length} != ${total}`);

    // One extra Range request: 6 parts + 1 extra = 7 slots. One more
    // request is still allowed (slot 8 of 8), and only the 9th is denied.
    const extra = await fetch(url, { headers: { Range: "bytes=0-99" } });
    if (extra.status !== 206) throw new Error(`2GB extra ${extra.status}`);
    await extra.arrayBuffer();

    // Slot 8 of 8 is still allowed (full GET here; small range also OK,
    // but a full GET proves the object is still reachable at the limit).
    const last1 = await fetch(url);
    if (last1.status !== 200) throw new Error(`2GB last allowed ${last1.status}`);
    await last1.arrayBuffer();

    const denied = await fetch(url);
    if (denied.status !== 429) throw new Error(`2GB 9th ${denied.status}, expected 429`);
    await denied.text();

    const counts = server.logCounts().filter((c) => c !== null);
    const last = counts[counts.length - 1];
    if (last !== 8) report("2GB multi-part (limit 8)", false, `last log request_count=${last}, expected 8`);
    else report("2GB multi-part (limit 8)", true, `HEAD(throwaway url) + 6 parts + 1 extra + full GET -> final log count=${last}`);
  } finally { await server.stop(); }
}

async function scenario4GbMultipart() {
  const server = new DevServer(20);
  await server.start();
  try {
    const key = KEY_PREFIX + "4gb.mp4";
    // HEAD consumes a slot on the *same* signed URL by design, so it is
    // done on a throwaway URL (different exp) whose counter does not
    // interfere with the 20-part sequence below.
    const head = await fetch(signUrl(key, 120).url, { method: "HEAD" });
    const total = Number(head.headers.get("content-length") ?? 0);
    if (!total) throw new Error("HEAD Content-Length missing");
    const { url } = signUrl(key, 3600);

    const partSize = Math.ceil(total / 20);
    for (let i = 0; i < 20; i += 1) {
      const start = i * partSize;
      const end = Math.min(total - 1, start + partSize - 1);
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (res.status !== 206) throw new Error(`4GB part ${i} ${res.status}`);
      await res.arrayBuffer();
    }
    const denied = await fetch(url);
    if (denied.status !== 429) throw new Error(`4GB 21st ${denied.status}, expected 429`);
    await denied.text();

    const counts = server.logCounts().filter((c) => c !== null);
    const last = counts[counts.length - 1];
    if (last !== 20) report("4GB multi-part (limit 20)", false, `last log request_count=${last}, expected 20`);
    else report("4GB multi-part (limit 20)", true, `20 parts -> 429, final log count=${last}`);
  } finally { await server.stop(); }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  console.log("large-scale local test");
  console.log("safety: wrangler --local (127.0.0.1) only. No remote account/R2 access.");
  console.log(`files dir: ${FILES_DIR}\n`);

  const should = (step) => mode === "all" || mode === step;

  let fileInfos = [];
  if (should("gen")) {
    console.log("=== gen ===");
    const infos = FILES.map((f) => probeVideo(ffmpegGenerate(f), f));
    infos.forEach((i) => report(`gen ${i.name}`, i.within, `${i.mb.toFixed(1)}MB, ${i.duration.toFixed(1)}s`));
    fileInfos = infos.filter(Boolean);
  }

  if (should("upload")) {
    console.log("\n=== upload (wrangler r2 --local) ===");
    const infos = FILES.map((f) => {
      const path = resolve(FILES_DIR, f.name);
      if (!existsSync(path)) throw new Error(`missing ${path}`);
      return { name: f.name, path, size: statSync(path).size, mb: statSync(path).size / MB };
    });
    for (const info of infos) uploadFile(info);
    report("upload all scales", true, `${infos.length} files`);
  }

  if (should("test")) {
    console.log("\n=== test (wrangler dev localhost) ===");
    await scenario10MbSingle();
    await scenario500MbInterrupted();
    await scenario2GbMultipart();
    await scenario4GbMultipart();
  }

  const failed = RESULTS.filter((r) => !r.ok);
  console.log(`\n=== summary: ${RESULTS.length - failed.length}/${RESULTS.length} passed ===`);
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
