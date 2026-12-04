#!/usr/bin/env node
/**
 * Automation script: runs the shared test scenarios against the real worker
 * code (mocked R2 + Durable Objects), validates wrangler.jsonc, runs
 * `wrangler deploy --dry-run` (local validation only, no upload), and prints
 * a summary. The same scenarios back test/local-test.mjs.
 *
 * SAFETY (hard rule, also documented in README.md):
 *   - Default mode is fully local: in-memory mocks + localhost only.
 *   - It NEVER accesses any Cloudflare account, R2 bucket, Durable Object,
 *     or other service outside localhost. No `wrangler` command here makes
 *     network calls to Cloudflare (only --dry-run validation, never deploy).
 *   - The remote/localhost wrangler-dev check is opt-in (CLOUD_TEST=1) and
 *     still only targets 127.0.0.1 with a local .dev.vars secret.
 *
 * Usage:
 *   node scripts/automate.mjs              # local mock tests + config checks
 *   node scripts/automate.mjs --verbose    # also print each scenario name
 *   CLOUD_TEST=1 node scripts/automate.mjs # additionally test wrangler dev on 127.0.0.1
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHmac } from "node:crypto";
import { SCENARIOS } from "../test/scenarios.mjs";
import { ROOT, TEST_SECRET } from "../lib/shared.mjs";

const verbose = process.argv.includes("--verbose");
const cloudTest = process.env.CLOUD_TEST === "1";

function log(message) {
  console.log(message);
}

function section(title) {
  log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// 1) Config validation (offline JSON parse + binding cross-check)
// ---------------------------------------------------------------------------
function validateWranglerConfig() {
  section("wrangler.jsonc validation");
  const path = resolve(ROOT, "wrangler.jsonc");
  if (!existsSync(path)) {
    log("FAIL  wrangler.jsonc not found");
    return false;
  }

  let config;
  try {
    // Strip // comments (JSONC) for a plain JSON.parse.
    const raw = readFileSync(path, "utf8");
    const withoutComments = raw.replace(/^\s*\/\/.*$/gm, "");
    config = JSON.parse(withoutComments);
  } catch (error) {
    log(`FAIL  wrangler.jsonc is not valid JSONC: ${error.message}`);
    return false;
  }

  const checks = [];
  const check = (label, condition) => {
    checks.push({ label, ok: Boolean(condition) });
    log(`${condition ? "PASS" : "FAIL"}  ${label}`);
  };

  check("name present", typeof config.name === "string" && config.name.length > 0);
  check("main points at viapost-media-worker.js", config.main === "./viapost-media-worker.js");
  check("compatibility_date present", typeof config.compatibility_date === "string");
  check("R2 binding BUCKET -> viapost-media-test",
    config.r2_buckets?.[0]?.binding === "BUCKET" &&
    config.r2_buckets?.[0]?.bucket_name === "viapost-media-test");
  check("DO binding REQUEST_COUNTERS -> MediaRequestCounter",
    config.durable_objects?.bindings?.[0]?.name === "REQUEST_COUNTERS" &&
    config.durable_objects?.bindings?.[0]?.class_name === "MediaRequestCounter");
  check("exports.MediaRequestCounter is SQLite DO",
    config.exports?.MediaRequestCounter?.type === "durable-object" &&
    config.exports?.MediaRequestCounter?.storage === "sqlite");
  check("no top-level MediaRequestCounter key", config.MediaRequestCounter === undefined);
  check("not mixing exports and migrations",
    !(config.exports && Array.isArray(config.migrations)));
  check("MAX_REQUESTS configured", config.vars?.MAX_REQUESTS !== undefined);
  check("observability enabled with invocation_logs off",
    config.observability?.enabled === true &&
    config.observability?.logs?.invocation_logs === false);

  const ok = checks.every((c) => c.ok);
  log(`wrangler.jsonc: ${checks.filter((c) => c.ok).length}/${checks.length} checks passed`);
  return ok;
}

// ---------------------------------------------------------------------------
// 2) Wrangler dry-run (local validation only; never deploys/uploads)
// ---------------------------------------------------------------------------
function wranglerDryRun() {
  section("wrangler deploy --dry-run (local validation only, no upload)");
  const result = spawnSync("npx", ["wrangler", "deploy", "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status === 0) {
    log("PASS  wrangler deploy --dry-run succeeded");
    return true;
  }
  log("FAIL  wrangler deploy --dry-run failed (exit code shown below)");
  log(output.split("\n").slice(-25).join("\n"));
  log("Note: this step needs no account access, but it does need Wrangler to");
  log("parse the config; a failure here Usually means a config problem.");
  return false;
}

// ---------------------------------------------------------------------------
// 3) Shared scenarios (identical list as the local test runner)
// ---------------------------------------------------------------------------
async function runScenarios() {
  section("shared test scenarios (mocked R2 + Durable Objects)");
  let passed = 0;
  const failures = [];
  for (const scenario of SCENARIOS) {
    try {
      await scenario.run();
      passed += 1;
      if (verbose) log(`PASS  ${scenario.name}`);
    } catch (error) {
      failures.push({ name: scenario.name, error: error.message });
      log(`FAIL  ${scenario.name}\n      ${error.message}`);
    }
  }
  log(`Scenarios: ${passed}/${SCENARIOS.length} passed, ${failures.length} failed`);
  return failures.length === 0;
}

// ---------------------------------------------------------------------------
// 4) Opt-in wrangler dev check against 127.0.0.1 (never a remote account)
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function runLocalDevCheck() {
  section("wrangler dev (LOCALHOST ONLY, opt-in via CLOUD_TEST=1)");
  const secret = TEST_SECRET;
  const child = spawn("npx", ["wrangler", "dev", "--local", "--port", "8787"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });

  const base = "http://127.0.0.1:8787";
  const key = "test/video.mp4";
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = createHmac("sha256", secret).update(`${key}.${exp}`).digest("hex");
  const url = `${base}/${key}?exp=${exp}&sig=${sig}`;

  try {
    // Wait for the local dev server to accept connections (max ~30s);
    // a 404/403 here still proves the server responded (bucket may be empty).
    let up = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        await fetch(`${base}/${key}?exp=${exp}&sig=bad`);
        up = true;
        break;
      } catch {
        await sleep(500);
      }
    }
    if (!up) {
      log("FAIL  wrangler dev did not start on 127.0.0.1:8787");
      log(output.split("\n").slice(-20).join("\n"));
      return false;
    }
    // Invalid signature must be rejected with 403 by the real runtime.
    const res = await fetch(`${base}/${key}?exp=${exp}&sig=${"0".repeat(64)}`);
    if (res.status !== 403) {
      log(`FAIL  local dev expected 403 for bad signature, got ${res.status}`);
      return false;
    }
    log("PASS  wrangler dev on 127.0.0.1 answered and rejected bad signature (403)");
    return true;
  } finally {
    child.kill("SIGTERM");
    await sleep(500);
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  log("Viapost media worker - automation");
  log("Safety: local mocks + localhost only. No Cloudflare account, R2 bucket,");
  log("or other service outside 127.0.0.1 is ever accessed.\n");

  const results = [];
  results.push(["scenarios", await runScenarios()]);
  results.push(["wrangler.jsonc", validateWranglerConfig()]);
  results.push(["dry-run", wranglerDryRun()]);
  if (cloudTest) results.push(["local dev", await runLocalDevCheck()]);

  const failed = results.filter(([, ok]) => !ok);
  section("summary");
  for (const [name, ok] of results) log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  log(failed.length === 0 ? "\nAll checks passed." : `\n${failed.length} check(s) failed.`);
  process.exit(failed.length === 0 ? 0 : 1);
}

await main();
