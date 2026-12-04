#!/usr/bin/env bash
# Generate a complete Viapost Media Worker download URL.
#
# The script signs the exact raw R2 Object Key using:
#   lowercase_hex(HMAC-SHA256(UTF8(secret), UTF8(`${key}.${exp}`)))
#
# Requirements:
#   - Bash
#   - Node.js 18+ (uses only built-in node:crypto)
#
# The secret is requested with terminal echo disabled and is never written to
# a file by this script. The resulting signed URL is a bearer credential:
# anyone who obtains it can use it until it expires or reaches its request cap.
#
#npx wrangler r2 bucket info viapost-media \
#  --jurisdiction us \
#  --json
#
#npx wrangler r2 bucket info viapost-media \
#  --jurisdiction default \
#  --json
#
## Production secret 등록은 반드시 backend의 .env에 정의된 것을 사용할 것 
#npx wrangler secret put MEDIA_SIGN_SECRET \
#  --config ./wrangler.production.jsonc
#
#npx wrangler secret list \
#  --config ./wrangler.production.jsonc
#
#openssl rand -hex 32  
#
#./generate-viapost-media-url.sh
#
#staging
#- URL: https://viapost-media-staging.jinchul.workers.dev
#- bucket: viapost-media-test
#production
#- URL: https://media.viapost.net
#- bucket: viapost-media (US)


set -euo pipefail

printf '\nViapost Media URL generator\n'
printf '%s\n' '--------------------------'

read -r -p 'Worker base URL (e.g. https://viapost-media-staging.<account>.workers.dev): ' WORKER_BASE_URL
read -r -p 'R2 Object Key (raw key, e.g. worker-smoke-tests/sample.mp4): ' R2_OBJECT_KEY
read -r -p 'URL TTL in seconds [3600, maximum 7200]: ' TTL_SECONDS
TTL_SECONDS=${TTL_SECONDS:-3600}

if [[ ! "$TTL_SECONDS" =~ ^[0-9]+$ ]]; then
  echo 'Error: TTL must be a positive integer.' >&2
  exit 1
fi

if (( TTL_SECONDS < 1 || TTL_SECONDS > 7200 )); then
  echo 'Error: TTL must be between 1 and 7200 seconds.' >&2
  exit 1
fi

read -r -s -p 'MEDIA_SIGN_SECRET (input hidden): ' MEDIA_SIGN_SECRET
echo

if [[ -z "$MEDIA_SIGN_SECRET" ]]; then
  echo 'Error: MEDIA_SIGN_SECRET cannot be empty.' >&2
  exit 1
fi

echo $MEDIA_SIGN_SECRET

export WORKER_BASE_URL R2_OBJECT_KEY TTL_SECONDS MEDIA_SIGN_SECRET

node --input-type=module <<'NODE'
import { createHmac } from 'node:crypto';
import { TextEncoder } from 'node:util';

const baseInput = process.env.WORKER_BASE_URL ?? '';
const key = process.env.R2_OBJECT_KEY ?? '';
const ttlText = process.env.TTL_SECONDS ?? '';
const secret = process.env.MEDIA_SIGN_SECRET ?? '';
const encoder = new TextEncoder();
const allowedExtensions = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp',
  'mp4', 'mpeg', 'mpg', 'mov', 'avi', 'webm', 'm4v',
  'mp3', 'm4a', 'aac', 'ogg', 'wav',
  'pdf',
]);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

// Validate the Worker origin. A local Wrangler URL may use HTTP, but public
// staging/production endpoints must use HTTPS. Paths/query/hash are rejected
// so the R2 key always begins immediately after the Worker origin.
let base;
try {
  base = new URL(baseInput);
} catch {
  fail('Worker base URL is not a valid URL.');
}

const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLocal)) {
  fail('Use HTTPS for Cloudflare, or HTTP only for localhost Wrangler testing.');
}
if (base.username || base.password || base.search || base.hash) {
  fail('Worker base URL must not contain credentials, query parameters, or a fragment.');
}
if (base.pathname !== '/' && base.pathname !== '') {
  fail('Worker base URL must contain only the origin (no path prefix).');
}

// The Worker decodes URL.pathname exactly once and signs that decoded key.
// Therefore the user must enter the raw R2 Object Key, not a percent-encoded URL path.
if (!key) fail('R2 Object Key cannot be empty.');
if (key.startsWith('/')) fail('Do not start the R2 Object Key with /.');
if (/[\u0000-\u001f\u007f\\]/.test(key)) {
  fail('R2 Object Key contains a control character or backslash not accepted by the Worker.');
}
if (encoder.encode(key).byteLength > 1024) {
  fail('R2 Object Key exceeds the Worker limit of 1024 UTF-8 bytes.');
}
if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
  fail('R2 Object Key must not contain . or .. path segments.');
}

const filename = key.slice(key.lastIndexOf('/') + 1);
const dot = filename.lastIndexOf('.');
if (dot <= 0 || dot === filename.length - 1) {
  fail('R2 Object Key must have a supported file extension.');
}
const extension = filename.slice(dot + 1).toLowerCase();
if (!allowedExtensions.has(extension)) {
  fail(`File extension .${extension} is not allowed by the current Worker.`);
}

if (!/^[0-9]+$/.test(ttlText)) fail('TTL must be a positive integer.');
const ttl = Number(ttlText);
if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 7200) {
  fail('TTL must be between 1 and 7200 seconds.');
}
if (!secret) fail('MEDIA_SIGN_SECRET cannot be empty.');

// exp is Unix time in whole seconds. Keep it as a decimal string because the
// exact textual representation is part of the HMAC message.
const exp = String(Math.floor(Date.now() / 1000) + ttl);
const message = `${key}.${exp}`;
const sig = createHmac('sha256', Buffer.from(secret, 'utf8'))
  .update(message, 'utf8')
  .digest('hex');

// Encode each path segment separately so slash separators remain separators.
// This also safely encodes spaces, %, ?, #, and Unicode. The Worker decodes the
// complete pathname once, restoring the original raw key before HMAC checking.
const encodedPath = key.split('/').map((segment) => encodeURIComponent(segment)).join('/');
const fullUrl = `${base.origin}/${encodedPath}?exp=${exp}&sig=${sig}`;

console.log('\nGenerated signed media URL:\n');
console.log(fullUrl);
console.log('\nDetails:');
console.log(`  Object Key : ${key}`);
console.log(`  Expiry     : ${exp} (Unix seconds)`);
console.log(`  TTL        : ${ttl} seconds`);
console.log(`  Extension  : ${extension}`);
console.log('\nSecurity: treat this URL like a temporary password. Do not commit it,');
console.log('paste it into public tickets, or include it in shared logs.');
NODE

# Clear the shell variable after the Node process has completed.
unset MEDIA_SIGN_SECRET
