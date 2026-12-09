import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { syncPolicy } from "../src/services/policy-service";
import type { GatewayEnv } from "../src/config";

describe("policy service", () => {
  it("sync returns APPLY then DUPLICATE_OK for the same revision", async () => {
    const e = env as unknown as GatewayEnv;
    const policy = { providerGrantTtlSeconds: 7200, quotaTimezone: "UTC" };
    const first = await syncPolicy(e, { tenantId: "svc-tenant", platformPolicyRevision: 1, tenantPolicyVersion: 1, effectivePolicy: policy });
    expect(first.decision).toBe("APPLY");
    const second = await syncPolicy(e, { tenantId: "svc-tenant", platformPolicyRevision: 1, tenantPolicyVersion: 1, effectivePolicy: policy });
    expect(second.decision).toBe("DUPLICATE_OK");
  });
});
