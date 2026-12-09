# viapost-media-worker

Private R2 media download endpoint for Viapost. The Worker validates an
HMAC-signed, short-lived URL, enforces a per-URL request budget with a
SQLite Durable Object, and streams the object (or one byte range) from a
private R2 bucket.

## Security boundary - READ FIRST

**These scripts only ever touch in-memory mocks and localhost
(`127.0.0.1`). They never access any Cloudflare account, R2 bucket,
Durable Object, or any other service.**

- `test/local-test.mjs` and `scripts/automate.mjs` run fully local,
  in-memory mock scenarios. No network access to Cloudflare.
- The only opt-in network target is `wrangler dev` on `127.0.0.1`
  (`CLOUD_TEST=1 node scripts/automate.mjs`), using a local
  `.dev.vars` secret and local (simulated) R2 / Durable Objects.
- `wrangler deploy --dry-run` only validates configuration locally; it
  never uploads, deploys, or modifies anything remotely.
- **Never** point these test scripts at the production bucket
  (`userinfo`) or production bindings. Test with `viapost-media-test`
  (see `wrangler.jsonc`).
- Never commit `.dev.vars` (it holds the local test signing secret).
  Keep the production `MEDIA_SIGN_SECRET` in the Worker secret store,
  never in this repository.

## Project layout

```text
viapost-media-worker.js   Worker entry point (fetch handler + Durable Object)
wrangler.jsonc            Wrangler config (staging bindings, test bucket)
lib/shared.mjs            Shared core: signing, mocks (R2/DO), loader,
                          expected-result assertions, test runner
test/scenarios.mjs        Shared test scenarios (single source of truth)
test/local-test.mjs       Local test runner (syntax check + scenarios)
scripts/automate.mjs      Automation: scenarios + config validation +
                          wrangler dry-run (+ opt-in localhost dev check)
.dev.vars.example         Example local secret file (copy to .dev.vars)
```

## How the two scripts share code

`lib/shared.mjs` and `test/scenarios.mjs` are the single source of truth:

- HMAC signing (`sign`) follows the backend contract
  `HMAC_SHA256(secret, "${key}.${exp}")` in lowercase hex.
- Mock R2 (`MockR2Bucket`) emulates single-range GET, HEAD, and the real
  R2 unsatisfiable-range error (`Error` ending in `(10039)`).
- Mock Durable Objects storage emulates the SQLite-shaped API used by
  `MediaRequestCounter` (`sql.exec(...).toArray()`, `transactionSync`,
  `setAlarm` / `deleteAlarm` / `deleteAll`), including alarm cleanup.
- Every scenario asserts expected results (status, headers, body, log
  patterns) with `assertResponse`. Both runners run the same list, so
  test expectations cannot drift between them.

## Run

```bash
# Local tests (Node 20+ required; no credentials needed)
node test/local-test.mjs

# Automation: scenarios + wrangler.jsonc validation + wrangler dry-run
node scripts/automate.mjs

# Optionally print every scenario result
node scripts/automate.mjs --verbose

# Opt-in: also exercise `wrangler dev` on 127.0.0.1 (localhost only)
CLOUD_TEST=1 node scripts/automate.mjs
```

For the `wrangler dev` check, create `.dev.vars` from the example first:

```bash
cp .dev.vars.example .dev.vars
npx wrangler dev --local
```

## Backend HMAC contract

```text
signature = lowercase_hex(HMAC_SHA256(UTF8(MEDIA_SIGN_SECRET),
                                      UTF8(`${key}.${exp}`)))
```

- `key` is the exact decoded R2 object key (no Unicode normalization).
- `exp` is Unix seconds; URLs with TTL over 2 hours are rejected (403),
  expired URLs return 410.
- Only `exp` and `sig` query parameters are allowed; anything else is 403.
- Only GET / HEAD are accepted (405 otherwise, with `Allow: GET, HEAD`).

## Request budget semantics

- `MAX_REQUESTS` is per signed URL (per Durable Object instance keyed by
  `media-url-v1:${signature}`), not per file or per user.
- GET, HEAD, Range GET, and retries all consume one slot.
- Malformed Range requests are rejected (400) before consuming a slot;
  authenticated requests that later return 404 / 416 / 5xx still consume one.
- A new `exp` (new signature) starts a fresh counter.
- At expiry, the Durable Object alarm clears the alarm and releases all
  storage with `deleteAll()`.

### Known runtime difference: unsatisfiable Range

Unit tests (mocked R2) expect a well-formed but unsatisfiable Range to
return 416 with `Content-Range: bytes */<size>`. The real R2 Workers API
signals this with an `Error` ending in `(10039)`, which the Worker
converts to 416. However, in the **local** `wrangler dev` simulation, a
ranged GET that starts beyond EOF instead returns the full object, so
the Worker responds 200. This was verified directly against
`wrangler dev --local` (127.0.0.1, local R2 simulation): `bytes=100-200`
on a 10-byte object returned 200 with the full body.

So the local simulation does NOT reproduce the real-R2 10039 behaviour.
Do not treat a local 200 here as a code bug, and verify the 416 path in
a real (non-local) staging deployment before production. The mock test
still covers the intended 416 logic.

## Test coverage (shared scenarios)

Full GET, HEAD, partial GET, suffix/open-ended Range, invalid/multi Range
(400, no slot consumed), unsatisfiable Range (416), If-Range fallback,
HEAD-ignores-Range, bad signature, expiry (410), TTL > 2h, missing
signature, duplicate/unknown query parameters, uppercase hex, disabled
extension, missing object (404 consumes a slot), request limit (429 with
`Retry-After`), mixed-method counter sharing, concurrent limit safety,
separate counters per signed URL, invalid/missing configuration (503),
method rejection (405), R2 metadata cannot override the private cache
policy, security headers, structured log privacy (no secret/signature/
raw key in logs), log outcome fields, Durable Object alarm storage
cleanup, path traversal rejection, and percent-encoded keys.

## Deployment notes

- `wrangler.jsonc` in this repository is the **staging** config
  (worker `viapost-media-staging`, bucket `viapost-media-test`,
  `MAX_REQUESTS=5`). Production uses a separate worker, bucket
  (`userinfo`), Durable Object namespace, secret, and `MAX_REQUESTS=1000`.
- Durable Objects use the declarative `exports` form (SQLite). Do not
  mix `exports` and `migrations` in one config.
- R2 must stay private: no public `r2.dev` URL, no public custom domain.
  The public hostname routes to this Worker, not to the bucket.
