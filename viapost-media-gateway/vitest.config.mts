import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const BACKEND_SECRET = "backend-test-secret-at-least-32-bytes-long-0001";
const SIGNING_SECRET = "test-signing-secret-at-least-32-bytes-long-0001";
const LOOKUP_SECRET = "test-lookup-key-secret-at-least-32-bytes-long-0001";
const KEY_ID = "viapost-prod-2026-01";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Inject test-only secrets into integration env for tests.
        // Slice 19: ALL 21 P0-03 catalog vars as TEST-ONLY synthetic
        // values (not defaults, not production quotas) so the Gateway
        // admission path's fail-loud full-catalog parse passes in the
        // integration suite. Lease/max (900/600, the exact +300 pair
        // boundary) reproduce the provisional constants in ms so existing
        // integration expectations stay stable. WORKERS_CACHE_MAX_OBJECT_SIZE_MB
        // is the one unset-allowed setting; it is SET here so this fixture
        // carries all 21 vars (unset -> null is pinned in
        // settings-catalog.spec.ts). READER_CACHE_SCHEMA_VERSION is a test
        // token only (real version format is U-09-open). wrangler.jsonc
        // vars are intentionally untouched: production provisioning is a
        // separate prerequisite (see Slice 19 report).
        // MiniflareOptions has no `vars` option: plain env vars are injected
        // via `bindings` (same mechanism as the secrets below), not `vars:`.
        bindings: {
          DASHBOARD_GRANT_TTL_SECONDS: "1100",
          DASHBOARD_GRANT_RENEW_BEFORE_SECONDS: "100",
          PROVIDER_GRANT_TTL_SECONDS: "1200",
          PROVIDER_GRANT_RENEW_BEFORE_SECONDS: "200",
          BROWSER_CACHE_TTL_SECONDS: "300",
          READER_CACHE_TTL_SECONDS: "400",
          WORKERS_CACHE_MAX_OBJECT_SIZE_MB: "5.5",
          USER_DAILY_TRANSFER_LIMIT_MB: "6.25",
          MAX_DASHBOARD_STREAMS_PER_USER: "71",
          MAX_DASHBOARD_STREAMS_PER_MEDIA: "72",
          MAX_STREAM_DURATION_SECONDS: "600",
          STREAM_LEASE_TTL_SECONDS: "900",
          SETTLED_STREAM_ID_RETENTION_SECONDS: "620",
          USAGE_SYNC_BATCH_DELAY_SECONDS: "630",
          DAILY_USAGE_RETENTION_DAYS: "640",
          MEDIA_DELIVERY_MODE: "CACHE_FIRST",
          READER_CACHE_SCHEMA_VERSION: "test-v1",
          USAGE_SYNC_AUTO_RETRY: "false",
          OPS_LOG_RETENTION_DAYS: "650",
          SECURITY_LOG_RETENTION_DAYS: "660",
          DEBUG_GRANT_RENEWAL_LOG: "false",
          // Prod wrangler.jsonc sets "v2" (Phase B); default V1 tests pinned "v1" (V2 tests override).
          GRANT_TOKEN_FORMAT: "v1",
          // Prod/staging wrangler.jsonc sets 16 MiB/5000 ms (B28 large-file
          // poll tuning); integration tests pin the 1 MiB/1000 ms code defaults.
          REVOCATION_POLL_BYTES: "1048576",
          REVOCATION_POLL_MS: "1000",
          VIAPOST_MEDIA_ENVIRONMENT: "local",
          BACKEND_HMAC_KEYRING: JSON.stringify({ [KEY_ID]: BACKEND_SECRET }),
          GRANT_URL_SIGNING_KEYRING: JSON.stringify({ 7: SIGNING_SECRET }),
          GRANT_LOOKUP_KEYRING: JSON.stringify({ 1: LOOKUP_SECRET }),
        },
        // R2 for Reader (integration): env.MEDIA_BUCKET is available in both the
        // test env and the Reader Worker via Service Binding.
        r2Buckets: ["viapost-media"],
        // Register Reader as an auxiliary Worker so the Service Binding
        // `{ binding: "MEDIA_READER", service: "viapost-media-reader" }` resolves
        // in the vitest pool (same bucket name as the binding).
        workers: [
          {
            name: "viapost-media-reader",
            modules: true,
            scriptPath: "test/reader-entry.js",
            compatibilityDate: "2026-12-06",
            r2Buckets: { MEDIA_BUCKET: "viapost-media" },
          },
        ],
      },
    }),
  ],
});
