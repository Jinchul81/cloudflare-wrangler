// Policy sync: PUT tenant effective policy → TenantQuotaDO revision rule (contract §6.2.1).
import type { GatewayEnv } from "../config";
import { canonicalJson, hashEffectivePolicy } from "../crypto/fingerprint";
import type { TenantQuotaDO, PolicyState, RevisionDecision } from "../durable-objects/tenant-quota";

export interface PolicySyncBody {
  tenantId: string;
  platformPolicyRevision: number;
  tenantPolicyVersion: number;
  effectivePolicyHash?: string;
  effectivePolicy: Record<string, unknown>;
  effectiveAt?: string;
}

export async function syncPolicy(
  env: GatewayEnv,
  body: PolicySyncBody,
): Promise<{ decision: RevisionDecision; applied: PolicyState | null }> {
  const stub = env.TENANT_QUOTA.getByName(`tenant:${body.tenantId}:quota`) as unknown as DurableObjectStub<TenantQuotaDO>;
  const hash = body.effectivePolicyHash ?? (await hashEffectivePolicy(body.effectivePolicy));
  const state: PolicyState = {
    platformPolicyRevision: body.platformPolicyRevision,
    tenantPolicyVersion: body.tenantPolicyVersion,
    effectivePolicyHash: hash,
    effectivePolicy: JSON.parse(canonicalJson(body.effectivePolicy)) as Record<string, unknown>,
    effectiveAt: body.effectiveAt ?? new Date().toISOString(),
  };
  return (stub as unknown as { applyPolicy(s: PolicyState): Promise<{ decision: RevisionDecision; applied: PolicyState | null }> }).applyPolicy(state);
}
