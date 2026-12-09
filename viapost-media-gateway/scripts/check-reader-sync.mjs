// Verifies test/reader-entry.js is exactly what `npm run sync-reader-entry`
// would produce from the current viapost-media-reader/src/index.ts.
// Exits 1 on drift — suitable for CI / pre-commit.

import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const gatewayRoot = resolve(here, "..");
const outPath = resolve(gatewayRoot, "test/reader-entry.js");

const before = readFileSync(outPath, "utf8");
execSync("node scripts/sync-reader-entry.mjs", { cwd: gatewayRoot, stdio: "inherit" });
const after = readFileSync(outPath, "utf8");

if (before !== after) {
  console.error(
    "\n[check-reader-sync] test/reader-entry.js is out of sync with viapost-media-reader/src/index.ts\n" +
      "Run `npm run sync-reader-entry` from viapost-media-gateway/ and commit the result.\n",
  );
  process.exit(1);
}
console.log("[check-reader-sync] reader entry is in sync.");
