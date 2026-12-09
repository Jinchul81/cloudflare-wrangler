// Scratch invariant check for the Slice 310 proof probe (NOT a proof cell).
// Asserts wrangler.jsonc constraints + endpoint inventory in src/index.ts.
import { readFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";

const root = new URL("..", import.meta.url).pathname;
const jsoncPath = `${root}wrangler.jsonc`;
const srcPath = `${root}src/index.ts`;

assert.ok(existsSync(jsoncPath), `missing ${jsoncPath}`);
assert.ok(existsSync(srcPath), `missing ${srcPath}`);

const jsonc = readFileSync(jsoncPath, "utf8");
assert.match(jsonc, /"name"\s*:\s*"viapost-media-reader-dev"/, "worker name");
assert.match(jsonc, /"workers_dev"\s*:\s*true/, "workers_dev true");
assert.match(jsonc, /"binding"\s*:\s*"MEDIA_BUCKET"/, "MEDIA_BUCKET binding");
assert.match(jsonc, /"bucket_name"\s*:\s*"viapost-media-dev"/, "dev bucket only");
assert.doesNotMatch(jsonc, /"bucket_name"\s*:\s*"viapost-media"/, "prod bucket forbidden");
assert.doesNotMatch(jsonc, /"bucket_name"\s*:\s*"viapost-media-test"/, "test bucket forbidden");
assert.doesNotMatch(jsonc, /"(routes|custom_domain|pattern|zone_name)"/, "no routes/custom_domain");
assert.doesNotMatch(jsonc, /"workers_dev"\s*:\s*false/, "workers_dev must not be false");
assert.match(jsonc, /"binding"\s*:\s*"SELF"/, "SELF service binding (loopback fetch is platform-blocked)");
assert.match(jsonc, /"service"\s*:\s*"viapost-media-reader-dev"/, "SELF binding targets own worker only");

const src = readFileSync(srcPath, "utf8");
for (const ep of [
  "/_proof/s1i",
  "/_proof/s1ii",
  "/_proof/s2",
  "/_proof/s3",
  "/_proof/s4",
  "/_proof/counter",
  "/_proof/prime",
  "/_proof/flags",
  "putonly",
  "proof/flags/",
  "/proof-media/",
  "proof/seed.bin",
  "streamEndAt",
  "landedAt",
  "lagStreamEndMs",
  "public, max-age=3600",
  "caches.default",
  "env.SELF.fetch",
]) {
  assert.ok(src.includes(ep), `src missing token: ${ep}`);
}
assert.ok(!src.includes('bucket_name'), "src must not name buckets (binding only)");
console.log("check-probe: ALL INVARIANTS PASS");
