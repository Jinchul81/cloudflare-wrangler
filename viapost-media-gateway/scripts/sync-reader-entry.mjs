// Sync the auxiliary Reader entry used by Gateway integration tests.
// The actual source of truth is viapost-media-reader/src/index.ts (TypeScript).
// This script transposes it to plain JS using the TypeScript compiler (the
// gateway's own `typescript` devDependency), so the auxiliary worker script
// stays byte-faithful to the deployed Reader implementation.
//
// Because auxiliary-worker scriptPath cannot contain ".." and workerd does not
// transpile TypeScript, the JS copy is the only thing the vitest pool can load.

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const gatewayRoot = resolve(here, "..");
const readerSrcPath = resolve(gatewayRoot, "../viapost-media-reader/src/index.ts");
const outPath = resolve(gatewayRoot, "test/reader-entry.js");

const src = readFileSync(readerSrcPath, "utf8");
const hash = createHash("sha256").update(src).digest("hex");

const result = ts.transpileModule(src, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  },
  reportDiagnostics: true,
});
const diagnostics = result.diagnostics ?? [];
if (diagnostics.length > 0) {
  for (const d of diagnostics) {
    console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  }
  throw new Error("TypeScript transpile of Reader failed");
}

const header = [
  "// AUTO-GENERATED from viapost-media-reader/src/index.ts — DO NOT EDIT DIRECTLY.",
  "// Run `npm run sync-reader-entry` to regenerate. Source sha256:",
  `//   ${hash}`,
  "// Workerd parses this file as plain JS (no TS transpilation in aux workers).",
  "",
].join("\n");

writeFileSync(outPath, header + result.outputText, "utf8");
console.log(`synced ${outPath} (source sha256 ${hash.slice(0, 12)}…)`);
