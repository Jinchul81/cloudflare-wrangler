/**
 * Shared test scenarios: ONE list used by both the local test runner and the
 * automation script. Every scenario asserts an expected result (status /
 * headers / body / log pattern) against the real worker code with mocked
 * R2 + Durable Objects, so the two scripts can never drift apart.
 *
 * SAFETY: in-memory mocks only. No Cloudflare account, R2 bucket, or other
 * service is ever accessed.
 */
import {
  assert,
  assertEqual,
  assertLogSafe,
  assertResponse,
  callWorker,
  createMockEnv,
  extractRequestEvents,
  futureExp,
  lastRequestCount,
  mockCounterCount,
  pastExp,
  readAllBytes,
  sign,
  signedUrl,
  TEST_SECRET,
} from "../lib/shared.mjs";

const BASE = "https://media.test";
const KEY = "test/video.mp4";

function urlFor(key, exp, sig, extra = "") {
  return signedUrl(BASE, key, exp, sig) + extra;
}

function validUrl(key = KEY, ttlSeconds = 3600) {
  const exp = futureExp(ttlSeconds);
  return { url: urlFor(key, exp, sign(TEST_SECRET, key, exp)), exp };
}

export const SCENARIOS = [
  {
    name: "full GET download",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url);
        await assertResponse(res, {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": "10",
            "Cache-Control": "private, no-store, max-age=0",
            "Accept-Ranges": "bytes",
          },
          body: "0123456789",
        });
      } finally { restore(); }
    },
  },
  {
    name: "HEAD request omits body but keeps Content-Length",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, { method: "HEAD" });
        await assertResponse(res, {
          status: 200,
          headers: { "Content-Length": "10", "Accept-Ranges": "bytes" },
          noBody: true,
        });
      } finally { restore(); }
    },
  },
  {
    name: "Range GET returns 206 with partial body",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=0-4" },
        });
        await assertResponse(res, {
          status: 206,
          headers: { "Content-Range": "bytes 0-4/10", "Content-Length": "5" },
          body: "01234",
        });
      } finally { restore(); }
    },
  },
  {
    name: "suffix Range returns the last bytes",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=-5" },
        });
        await assertResponse(res, {
          status: 206,
          headers: { "Content-Range": "bytes 5-9/10" },
          body: "56789",
        });
      } finally { restore(); }
    },
  },
  {
    name: "open-ended Range returns bytes to EOF",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=5-" },
        });
        await assertResponse(res, { status: 206, body: "56789" });
      } finally { restore(); }
    },
  },
  {
    name: "invalid Range returns 400 and does not consume a request",
    run: async () => {
      const { env, restore, worker, instances } = await createMockEnv({ maxRequests: "1" });
      try {
        const { url } = validUrl();
        const bad = await callWorker(worker, env, url, {
          headers: { Range: "bytes=5-2" },
        });
        await assertResponse(bad, { status: 400 });
        // The rejected request must not have created a counter.
        assertEqual(instances.size, 0, "counter instances after invalid range");
        // A subsequent valid request is still allowed.
        const ok = await callWorker(worker, env, url);
        await assertResponse(ok, { status: 200 });
      } finally { restore(); }
    },
  },
  {
    name: "multiple Range returns 400",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=0-2,5-7" },
        });
        await assertResponse(res, { status: 400 });
      } finally { restore(); }
    },
  },
  {
    name: "unsatisfiable Range returns 416 with Content-Range bytes */size",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=100-200" },
        });
        await assertResponse(res, {
          status: 416,
          headers: { "Content-Range": "bytes */10", "Accept-Ranges": "bytes" },
        });
      } finally { restore(); }
    },
  },
  {
    name: "If-Range present returns the full file",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          headers: { Range: "bytes=0-4", "If-Range": '"etag"' },
        });
        await assertResponse(res, { status: 200, body: "0123456789" });
      } finally { restore(); }
    },
  },
  {
    name: "HEAD ignores Range and returns metadata only",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, {
          method: "HEAD",
          headers: { Range: "bytes=0-4" },
        });
        await assertResponse(res, {
          status: 200,
          headers: { "Content-Length": "10" },
          noBody: true,
        });
      } finally { restore(); }
    },
  },
  {
    name: "invalid HMAC signature returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp();
        const res = await callWorker(worker, env, urlFor(KEY, exp, "0".repeat(64)));
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "expired URL returns 410",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = pastExp();
        const res = await callWorker(worker, env, urlFor(KEY, exp, sign(TEST_SECRET, KEY, exp)));
        await assertResponse(res, { status: 410 });
      } finally { restore(); }
    },
  },
  {
    name: "TTL longer than 2h returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp(3 * 3600);
        const res = await callWorker(worker, env, urlFor(KEY, exp, sign(TEST_SECRET, KEY, exp)));
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "missing sig returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp();
        const res = await callWorker(worker, env, `${BASE}/${KEY}?exp=${exp}`);
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "duplicate exp parameter returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp();
        const sig = sign(TEST_SECRET, KEY, exp);
        const res = await callWorker(worker, env, `${BASE}/${KEY}?exp=${exp}&exp=${exp}&sig=${sig}`);
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "unknown query parameter returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp();
        const sig = sign(TEST_SECRET, KEY, exp);
        const res = await callWorker(worker, env, `${BASE}/${KEY}?exp=${exp}&sig=${sig}&dl=1`);
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "uppercase signature hex returns 403",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const exp = futureExp();
        const sig = sign(TEST_SECRET, KEY, exp).toUpperCase();
        const res = await callWorker(worker, env, urlFor(KEY, exp, sig));
        await assertResponse(res, { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "disallowed extension returns 404 even with valid signature",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const key = "test/evil.exe";
        const exp = futureExp();
        const res = await callWorker(worker, env, urlFor(key, exp, sign(TEST_SECRET, key, exp)));
        await assertResponse(res, { status: 404 });
      } finally { restore(); }
    },
  },
  {
    name: "missing R2 object returns 404 (and consumes one request)",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({ maxRequests: "1" });
      try {
        const key = "test/missing.mp4";
        const exp = futureExp();
        const sig = sign(TEST_SECRET, key, exp);
        const url = urlFor(key, exp, sig);
        await assertResponse(await callWorker(worker, env, url), { status: 404 });
        // Second attempt hits the limit: proves the 404 consumed a slot.
        await assertResponse(await callWorker(worker, env, url), { status: 429 });
      } finally { restore(); }
    },
  },
  {
    name: "request limit: MAX_REQUESTS exceeded returns 429",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({ maxRequests: "3" });
      try {
        const { url } = validUrl();
        for (let i = 0; i < 3; i += 1) {
          await assertResponse(await callWorker(worker, env, url), { status: 200 });
        }
        const res = await callWorker(worker, env, url);
        await assertResponse(res, { status: 429 });
        assert(res.headers.get("Retry-After"), "429 should carry Retry-After");
      } finally { restore(); }
    },
  },
  {
    name: "GET HEAD and Range share one counter",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({ maxRequests: "3" });
      try {
        const { url } = validUrl();
        await assertResponse(await callWorker(worker, env, url), { status: 200 });
        await assertResponse(await callWorker(worker, env, url, { method: "HEAD" }), { status: 200 });
        await assertResponse(
          await callWorker(worker, env, url, { headers: { Range: "bytes=0-4" } }),
          { status: 206 },
        );
        await assertResponse(await callWorker(worker, env, url), { status: 429 });
      } finally { restore(); }
    },
  },
  {
    name: "concurrent requests never exceed the limit",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({ maxRequests: "5" });
      try {
        const { url } = validUrl();
        const responses = await Promise.all(
          Array.from({ length: 12 }, () => callWorker(worker, env, url)),
        );
        const allowed = responses.filter((r) => r.status === 200).length;
        const denied = responses.filter((r) => r.status === 429).length;
        assertEqual(allowed, 5, "allowed concurrent requests");
        assertEqual(denied, 7, "denied concurrent requests");
      } finally { restore(); }
    },
  },
  {
    name: "different signed URLs have separate counters",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({ maxRequests: "1" });
      try {
        const first = validUrl(KEY, 3600);
        const second = validUrl(KEY, 7200);
        await assertResponse(await callWorker(worker, env, first.url), { status: 200 });
        await assertResponse(await callWorker(worker, env, first.url), { status: 429 });
        await assertResponse(await callWorker(worker, env, second.url), { status: 200 });
      } finally { restore(); }
    },
  },
  {
    name: "invalid MAX_REQUESTS returns 503 without touching R2",
    run: async () => {
      const { env, restore, worker, instances } = await createMockEnv({
        envOverrides: { MAX_REQUESTS: "abc" },
      });
      try {
        const { url } = validUrl();
        await assertResponse(await callWorker(worker, env, url), { status: 503 });
        assertEqual(instances.size, 0, "counter instances with bad config");
      } finally { restore(); }
    },
  },
  {
    name: "missing BUCKET binding returns 503",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({
        envOverrides: { BUCKET: undefined },
      });
      try {
        const { url } = validUrl();
        await assertResponse(await callWorker(worker, env, url), { status: 503 });
      } finally { restore(); }
    },
  },
  {
    name: "missing MEDIA_SIGN_SECRET returns 503",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({
        envOverrides: { MEDIA_SIGN_SECRET: "" },
      });
      try {
        const { url } = validUrl();
        await assertResponse(await callWorker(worker, env, url), { status: 503 });
      } finally { restore(); }
    },
  },
  {
    name: "missing REQUEST_COUNTERS binding returns 503",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({
        envOverrides: { REQUEST_COUNTERS: undefined },
      });
      try {
        const { url } = validUrl();
        await assertResponse(await callWorker(worker, env, url), { status: 503 });
      } finally { restore(); }
    },
  },
  {
    name: "PUT is rejected with 405 and Allow header",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url, { method: "PUT" });
        await assertResponse(res, {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      } finally { restore(); }
    },
  },
  {
    name: "POST and DELETE are rejected with 405",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        for (const method of ["POST", "DELETE"]) {
          await assertResponse(await callWorker(worker, env, url, { method }), { status: 405 });
        }
      } finally { restore(); }
    },
  },
  {
    name: "R2 metadata cannot override the private cache policy",
    run: async () => {
      const { env, restore, worker } = await createMockEnv({
        objects: {
          "test/cached.mp4": {
            body: "hello",
            contentType: "video/mp4",
            metadata: { "Cache-Control": "public, max-age=99999" },
          },
        },
      });
      try {
        const key = "test/cached.mp4";
        const exp = futureExp();
        const res = await callWorker(worker, env, urlFor(key, exp, sign(TEST_SECRET, key, exp)));
        await assertResponse(res, {
          status: 200,
          headers: { "Cache-Control": "private, no-store, max-age=0" },
        });
      } finally { restore(); }
    },
  },
  {
    name: "response carries security headers",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const { url } = validUrl();
        const res = await callWorker(worker, env, url);
        await assertResponse(res, {
          status: 200,
          headers: {
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store, max-age=0",
            Pragma: "no-cache",
          },
        });
      } finally { restore(); }
    },
  },
  {
    name: "structured log exists and excludes secrets and raw key",
    run: async () => {
      const { env, restore, worker, logs } = await createMockEnv();
      try {
        const { url, exp } = validUrl();
        const sig = sign(TEST_SECRET, KEY, exp);
        await callWorker(worker, env, url);
        assert(logs.length >= 1, "at least one log event expected");
        const events = logs.flatMap((args) => args.filter((a) => a && typeof a === "object"));
        const event = events.find((e) => e.event === "viapost_media_request");
        assert(event, "viapost_media_request event must be logged");
        assertEqual(event.response_status, 200, "log response_status");
        assertEqual(event.outcome, "ok", "log outcome");
        assertEqual(event.http_method, "GET", "log http_method");
        assertLogSafe(logs, [TEST_SECRET, sig, String(exp), KEY, url]);
      } finally { restore(); }
    },
  },
  {
    name: "Range request log marks range_applied true",
    run: async () => {
      const { env, restore, worker, logs } = await createMockEnv();
      try {
        const { url } = validUrl();
        await callWorker(worker, env, url, { headers: { Range: "bytes=0-4" } });
        const events = logs.flatMap((args) => args.filter((a) => a && typeof a === "object"));
        const event = events.find((e) => e.event === "viapost_media_request");
        assert(event, "request event expected");
        assertEqual(event.range_requested, true, "log range_requested");
        assertEqual(event.range_applied, true, "log range_applied");
        assertEqual(event.response_status, 206, "log response_status");
        assertEqual(event.outcome, "partial_content", "log outcome");
      } finally { restore(); }
    },
  },
  {
    name: "alarm clears the alarm and releases all DO storage",
    run: async () => {
      const { env, restore, worker, instances } = await createMockEnv();
      try {
        const { url } = validUrl();
        await callWorker(worker, env, url);
        assertEqual(instances.size, 1, "counter instances after one request");
        const { instance, ctx } = [...instances.values()][0];
        assert(ctx.storage.alarmAt > 0, "alarm scheduled on first use");
        await instance.alarm();
        assertEqual(ctx.storage.deleteAlarmCalls, 1, "deleteAlarm calls");
        assertEqual(ctx.storage.deleteAllCalls, 1, "deleteAll calls");
        assertEqual(ctx.storage.alarmAt, null, "alarm cleared");
        assertEqual(ctx.storage.sql.rows.length, 0, "stored rows after alarm");
      } finally { restore(); }
    },
  },
  {
    // `new URL()` normalizes `..` out of the path, so the key becomes
    // `secret.mp4` while the signature was computed over the raw key;
    // the HMAC mismatch must result in 403, never in a file read.
    name: "path traversal key fails signature check (403)",
    run: async () => {
      const { env, restore, worker } = await createMockEnv();
      try {
        const key = "test/../secret.mp4";
        const exp = futureExp();
        const url = `${BASE}/${encodeURI(key)}?exp=${exp}&sig=${sign(TEST_SECRET, key, exp)}`;
        await assertResponse(await callWorker(worker, env, url), { status: 403 });
      } finally { restore(); }
    },
  },
  {
    name: "percent-encoded key is signed on its decoded form",
    run: async () => {
      const key = "test/my video.mp4";
      const { env, restore, worker } = await createMockEnv({
        objects: { [key]: { body: "space", contentType: "video/mp4" } },
      });
      try {
        const exp = futureExp();
        const res = await callWorker(worker, env, urlFor(key, exp, sign(TEST_SECRET, key, exp)));
        await assertResponse(res, { status: 200, body: "space" });
      } finally { restore(); }
    },
  },

  // ------------------------------------------------------------------------
  // Large-scale simulations (small in-memory stand-ins for the multi-MB/GB
  // files produced by scripts/large-scale-test.mjs).
  // ------------------------------------------------------------------------

  {
    // 10MB-scale file expressed as a 100-byte mock body: 4 requests allowed,
    // the 5th is denied with 429/Retry-After and the stored counter does
    // not increase afterwards.
    name: "10MB-scale: 4 requests allowed, 5th denied (429) and count frozen",
    run: async () => {
      const key = "test/large-10mb.mp4";
      const body = Buffer.alloc(100, 65); // valid mock bytes
      const { env, restore, worker, logs, instances } = await createMockEnv({
        maxRequests: "4",
        objects: { [key]: { body, contentType: "video/mp4" } },
      });
      try {
        const exp = futureExp();
        const url = urlFor(key, exp, sign(TEST_SECRET, key, exp));

        // Expectation 1: 100 full responses, 4 x 100 bytes.
        for (let i = 1; i <= 4; i += 1) {
          const res = await callWorker(worker, env, url);
          assertEqual(res.status, 200, `large 10MB response #${i} status`);
          assertEqual(res.headers.get("Content-Length"), "100", `large 10MB response #${i} length`);
          const { byteCount } = await readAllBytes(res);
          assertEqual(byteCount, 100, `large 10MB response #${i} body bytes`);
        }

        // Expectation 2: the 5th request is denied.
        const denied = await callWorker(worker, env, url);
        assertEqual(denied.status, 429, "large 10MB 5th response status");
        assert(denied.headers.get("Retry-After"), "429 should carry Retry-After");

        // Expectation 3: mock DO counter + last log request_count equal the limit.
        assertEqual(mockCounterCount(instances), 4, "mock DO stored count after limit");
        assertEqual(lastRequestCount(logs), 4, "last logged request_count after limit");

        // Expectation 4: further attempts stay denied and the count does not move.
        const again = await callWorker(worker, env, url);
        assertEqual(again.status, 429, "large 10MB 6th response status");
        assertEqual(mockCounterCount(instances), 4, "mock DO stored count after repeat denial");
        assertEqual(lastRequestCount(logs), 4, "last logged request_count after repeat denial");

        // Expectation 5: every event logs the same signed_url_id and
        // max_requests. object_size is only set when R2 was actually read
        // (denied requests never reach R2, so it stays null there).
        const events = extractRequestEvents(logs);
        assertEqual(events.length, 6, "large 10MB logged events");
        for (const e of events) {
          assertEqual(e.max_requests, 4, "logged max_requests");
        }
        for (const e of events.slice(0, 4)) {
          assertEqual(e.object_size, 100, "logged object_size (R2-read events)");
          assertEqual(e.response_status, 200, "logged status (allowed events)");
        }
        for (const e of events.slice(4)) {
          assertEqual(e.object_size, null, "logged object_size (denied events)");
          assertEqual(e.response_status, 429, "logged status (denied events)");
        }
        assertEqual(new Set(events.map((e) => e.signed_url_id)).size, 1, "single signed_url_id");
      } finally { restore(); }
    },
  },

  {
    // 500MB-scale file expressed as a 1000-byte mock body: reading only part
    // of the body (simulated abort, then a retry) must still consume slots.
    name: "500MB-scale: partial read then retry consumes slots before denial",
    run: async () => {
      const key = "test/large-500mb.mp4";
      const body = Buffer.alloc(1000, 66);
      const { env, restore, worker, logs, instances } = await createMockEnv({
        maxRequests: "6",
        objects: { [key]: { body, contentType: "video/mp4" } },
      });
      try {
        const exp = futureExp();
        const url = urlFor(key, exp, sign(TEST_SECRET, key, exp));

        // Attempt 1: read 100 of 1000 bytes, then stop (simulated interruption).
        const first = await callWorker(worker, env, url);
        assertEqual(first.status, 200, "large 500MB first status");
        const reader = first.body.getReader();
        let stopped = 0;
        while (stopped < 100) {
          const chunk = await reader.read();
          if (chunk.done) break;
          stopped += chunk.value.length;
        }
        assert(stopped >= 100, "first download must stream at least 100 bytes before stopping");
        reader.cancel().catch(() => {});

        // Attempt 2: retry; only 512 bytes are consumed before stopping.
        const second = await callWorker(worker, env, url);
        assertEqual(second.status, 200, "large 500MB retry status");
        const { byteCount: take } = await readAllBytes(second);
        assertEqual(take, 1000, "retry streamed bytes");

        // Attempt 3-5: full downloads.
        for (let i = 0; i < 3; i += 1) {
          const res = await callWorker(worker, env, url);
          assertEqual(res.status, 200, `large 500MB full #${i} status`);
          await readAllBytes(res);
        }

        // Attempt 6: Range GET of the last 100 bytes.
        const ranged = await callWorker(worker, env, url, {
          headers: { Range: "bytes=900-999" },
        });
        assertEqual(ranged.status, 206, "large 500MB range status");
        assertEqual(ranged.headers.get("Content-Range"), "bytes 900-999/1000", "large 500MB range header");
        const { byteCount: rangeBytes } = await readAllBytes(ranged);
        assertEqual(rangeBytes, 100, "large 500MB range bytes");

        // Attempt 7: denied.
        const denied = await callWorker(worker, env, url);
        assertEqual(denied.status, 429, "large 500MB 7th status");

        // Expectation: 6 slots consumed, attempts observable in logs.
        assertEqual(mockCounterCount(instances), 6, "mock DO stored count 500MB");
        assertEqual(lastRequestCount(logs), 6, "last logged request_count 500MB");
        const events = extractRequestEvents(logs);
        assertEqual(events.length, 7, "large 500MB logged events");
        assertEqual(events[0].response_status, 200, "first event status");
        assertEqual(events[5].response_status, 206, "sixth event status");
        assertEqual(events[6].response_status, 429, "seventh event status");
      } finally { restore(); }
    },
  },

  {
    // 2GB-scale file expressed as a 2048-byte mock body: 6 multi-part Range
    // requests against the same signed URL share one counter and reassemble
    // the complete object byte-for-byte.
    name: "2GB-scale: 6 multi-part Range requests reassemble the full file",
    run: async () => {
      const key = "test/large-2gb.mp4";
      const body = Buffer.alloc(2048);
      for (let i = 0; i < body.length; i += 1) body[i] = i % 251; // deterministic
      const { env, restore, worker, logs, instances } = await createMockEnv({
        maxRequests: "8",
        objects: { [key]: { body, contentType: "video/mp4" } },
      });
      try {
        const exp = futureExp();
        const url = urlFor(key, exp, sign(TEST_SECRET, key, exp));

        const partSize = 341; // 6 parts: 5 x 341 + 343 tail
        const reassembled = [];
        for (let part = 0; part < 6; part += 1) {
          const start = part * partSize;
          const end = part === 5 ? body.length - 1 : start + partSize - 1;
          const res = await callWorker(worker, env, url, {
            headers: { Range: `bytes=${start}-${end}` },
          });
          assertEqual(res.status, 206, `large 2GB part ${part} status`);
          assertEqual(
            res.headers.get("Content-Range"),
            `bytes ${start}-${end}/${body.length}`,
            `large 2GB part ${part} header`,
          );
          const { bytes } = await readAllBytes(res);
          assertEqual(bytes.length, end - start + 1, `large 2GB part ${part} bytes`);
          reassembled.push(Buffer.from(bytes));
        }

        // Expectation 1: reassembled bytes equal the original object.
        assert(Buffer.concat(reassembled).equals(body), "reassembled bytes must equal original");

        // Expectation 2: exactly 6 requests consumed, counters agree with logs.
        assertEqual(mockCounterCount(instances), 6, "mock DO stored count 2GB");
        assertEqual(lastRequestCount(logs), 6, "last logged request_count 2GB");
        const events = extractRequestEvents(logs);
        assertEqual(events.length, 6, "large 2GB logged events");
        for (const e of events) {
          assertEqual(e.response_status, 206, "event status");
          assertEqual(e.outcome, "partial_content", "event outcome");
          assertEqual(e.range_applied, true, "event range_applied");
        }

        // Expectation 3: the same signed URL has earlier-request accounting
        // remaining (8 - 6 = 2), then 3 more downloads push it over the edge.
        for (let i = 0; i < 2; i += 1) {
          const res = await callWorker(worker, env, url, {
            headers: { Range: "bytes=0-99" },
          });
          assertEqual(res.status, 206, `large 2GB extra part ${i} status`);
          await readAllBytes(res);
        }
        assertEqual(mockCounterCount(instances), 8, "mock DO stored count 2GB after 8");

        const denied = await callWorker(worker, env, url);
        assertEqual(denied.status, 429, "large 2GB 9th status");
        assertEqual(mockCounterCount(instances), 8, "mock DO stored count 2GB after denial");
      } finally { restore(); }
    },
  },
];
