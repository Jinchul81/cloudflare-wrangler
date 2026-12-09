// P0-A / P0-B invariant guards:
//
//  A. Retained versions are an EXPLICIT list (RETAINED_DELIVERY_VERSIONS),
//     never a numeric lookback window. versionsForDispatcher() must return
//     Active + every retained version regardless of the active number
//     (v5 active must still sweep v1).
//  B. Production handler calls markStreamStartedBoth() only — never the
//     low-level markStreamStarted / markTenantStreamStarted RPCs directly.
//     GrantGroupDO is the authority for "stream started"; TenantQuotaDO
//     never decides it alone. These are enforced by a source-level CI
//     assertion so future refactors cannot regress the wiring.
import { describe, it, expect } from "vitest";
import * as configModule from "../src/config";
import * as indexModule from "../src/index";
import * as byteQuotaModule from "../src/services/byte-quota-service";
import { TenantQuotaDO } from "../src/durable-objects/tenant-quota";
import { versionsForDispatcher, RETAINED_DELIVERY_VERSIONS, SHARD_COUNT_BY_VERSION } from "../src/config";
import type { GatewayEnv } from "../src/config";

function envWithActive(active: number): GatewayEnv {
  return { ACTIVE_DELIVERY_VERSION: String(active) } as unknown as GatewayEnv;
}

describe("P0-B retained version dispatcher", () => {
  it("sweeps Active + every retained version even when active is v5 (no lookback window)", () => {
    const got = versionsForDispatcher(envWithActive(5));
    // RETAINED_DELIVERY_VERSIONS is [1,2,3]; v5 active must not drop v1.
    expect(got).toContain(5);
    for (const v of RETAINED_DELIVERY_VERSIONS) {
      expect(got).toContain(v);
    }
    // No version outside the declared set + active leaks in.
    expect(got.every((v) => SHARD_COUNT_BY_VERSION[v])).toBe(true);
    expect(got).toEqual([...new Set([5, ...RETAINED_DELIVERY_VERSIONS])].sort((a, b) => b - a));
  });

  it("active v2 still sweeps the retained list (not only lookback neighbours)", () => {
    const got = versionsForDispatcher(envWithActive(2));
    expect(got).toContain(2);
    for (const v of RETAINED_DELIVERY_VERSIONS) {
      expect(got).toContain(v);
    }
  });

  it("RETAINED_DELIVERY_VERSIONS is a declared array, not a number (lookback window rejected)", () => {
    expect(Array.isArray(RETAINED_DELIVERY_VERSIONS)).toBe(true);
    // The old numeric window constant must not exist.
    expect((configModule as Record<string, unknown>).RETAINED_VERSION_LOOKBACK).toBeUndefined();
  });
});

describe("P0-A production stream-started wiring invariant (CI source guard)", () => {
  it("byte-quota-service marks Grant first, then Tenant (authority order)", async () => {
    // In-span assertion on the exported entrypoint's own source: Grant
    // mark precedes Tenant mark so Grant is the authority on recovery.
    const src = String(byteQuotaModule.markStreamStartedBoth);
    expect(src.indexOf("markStreamStarted")).toBeLessThan(src.indexOf("markTenantStreamStarted"));
  });

  it("TenantQuotaDO never self-certifies stream-started (no Grant read-back inside reclaim)", async () => {
    const tenantSrc = String(TenantQuotaDO.prototype.reclaimOrphanedTenantReservations);
    expect(tenantSrc).not.toMatch(/GRANT_GROUP/);
    expect(tenantSrc).not.toContain("pendingSettlementIntents");
    const markSrc = String(TenantQuotaDO.prototype.markTenantStreamStarted);
    expect(markSrc).toContain("stream_started_at");
  });

  // The source-level CI guard lives in scripts/check-invariants.mjs
  // (npm run check-invariants): it greps src/index.ts for low-level
  // `.markStreamStarted(` / `.markTenantStreamStarted(` calls and fails
  // CI if the production handler bypasses markStreamStartedBoth().
  // Workerd vitest cannot read host fs via readFile, hence the node script.
});
