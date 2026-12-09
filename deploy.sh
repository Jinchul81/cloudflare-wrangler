#!/usr/bin/env bash
set -euo pipefail

ROOT="$HOME/workspace/cloudflare-wrangler"

echo "=== Deploy Reader ==="
cd "$ROOT/viapost-media-reader"

npx wrangler deploy --dry-run --config wrangler.jsonc
npx wrangler deploy --config wrangler.jsonc

echo "=== Deploy Gateway ==="
cd "$ROOT/viapost-media-gateway"

npx wrangler deploy --dry-run --config wrangler.jsonc
npx wrangler deploy --config wrangler.jsonc

echo "=== Deployment completed ==="
