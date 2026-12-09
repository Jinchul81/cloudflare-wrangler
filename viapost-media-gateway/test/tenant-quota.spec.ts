import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import type { PolicyState } from "../src/durable-objects/tenant-quota";

const HASH_A = "sha256:" + "a".repeat(64);
const HASH_B = "sha256:" + "b".repeat(64);

function state(rev: number, ver: number, hash: string): PolicyState {
  return { platformPolicyRevision: rev, tenantPolicyVersion: ver, effectivePolicyHash: hash, effectivePolicy: { mode: "x" }, effectiveAt: new Date().toISOString() };
}

describe("TenantQuotaDO policy persistence", () => {
  it("apply → duplicate → stale → conflict, and survives re-instantiation", async () => {
    const ns = env.TENANT_QUOTA.getByName("tenant:test-tenant:quota") as unknown as {
      applyPolicy(s: PolicyState): Promise<{ decision: string; applied: PolicyState | null }>;
      current(): Promise<PolicyState | null>;
    };
    expect((await ns.applyPolicy(state(1, 1, HASH_A))).decision).toBe("APPLY");
    expect((await ns.applyPolicy(state(1, 2, HASH_B))).decision).toBe("APPLY");
    expect((await ns.applyPolicy(state(1, 2, HASH_B))).decision).toBe("DUPLICATE_OK");
    expect((await ns.applyPolicy(state(1, 2, HASH_A))).decision).toBe("CONFLICT");
    expect((await ns.applyPolicy(state(1, 1, HASH_B))).decision).toBe("STALE");

    const fresh = env.TENANT_QUOTA.getByName("tenant:test-tenant:quota") as unknown as {
      current(): Promise<PolicyState | null>;
    };
    const current = await fresh.current();
    expect(current?.platformPolicyRevision).toBe(1);
    expect(current?.tenantPolicyVersion).toBe(2);
    expect(current?.effectivePolicyHash).toBe(HASH_B);
  });
});
