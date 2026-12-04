#!/usr/bin/env node
/**
 * Local test runner.
 * Uses the shared scenarios from test/scenarios.mjs (also used by
 * scripts/automate.mjs). In-memory mocks only: no Cloudflare account, R2
 * bucket, or any other service is accessed.
 *
 * Usage: node test/local-test.mjs
 */
import { spawnSync } from "node:child_process";
import { SCENARIOS } from "./scenarios.mjs";

// 1) JavaScript syntax check (equivalent to `node --check`).
const syntax = spawnSync(process.execPath, ["--check", "viapost-media-worker.js"], {
  encoding: "utf8",
});
if (syntax.status !== 0) {
  console.log(`JavaScript syntax check: FAILED\n${syntax.stderr}`);
  process.exit(1);
}
console.log("JavaScript syntax check: passed\n");

// 2) Shared scenarios with expected-result assertions.
const results = [];
for (const scenario of SCENARIOS) {
  try {
    await scenario.run();
    results.push({ name: scenario.name, passed: true });
    console.log(`PASS  ${scenario.name}`);
  } catch (error) {
    results.push({ name: scenario.name, passed: false, error: error.message });
    console.log(`FAIL  ${scenario.name}\n      ${error.message}`);
  }
}

const passed = results.filter((r) => r.passed).length;
console.log(`\nMock test results: ${passed}/${results.length} passed, ${results.length - passed} failed`);
process.exit(passed === results.length ? 0 : 1);
