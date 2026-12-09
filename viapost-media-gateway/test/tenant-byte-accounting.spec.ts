// TenantQuotaDO byte accounting (infra prompt §12/§14):
// reserve → settle/release → idempotency → UTC-day bucket + unlimited mode.
import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import type { TenantQuotaDO } from "../src/durable-objects/tenant-quota";

type TenantApi = {
  reserveTenantBytes(i: {
    reservationId: string;
    utcDay: string;
    expectedBytes: string;
    dailyTransferLimitBytes: string | null;
    accessMode: string;
    providerId?: string | null;
    providerByteBudget?: string | null;
    platformPolicyRevision?: number;
    tenantPolicyVersion?: number;
  }): Promise<{ decision: string }>;
  settleTenantBytes(i: { reservationId: string; bytesForwarded: string; completion: string }): Promise<{ decision: string }>;
  releaseTenantReservation(id: string): Promise<{ decision: string }>;
  tenantByteTotals(day: string, providerId?: string | null): Promise<{ usedBytes: string; reservedBytes: string }>;
  reclaimOrphanedTenantReservations(nowMs: number): Promise<{ released: string[] }>;
  markTenantStreamStarted(id: string): Promise<{ decision: string }>;
};

describe("TenantQuotaDO byte accounting", () => {
  let api: TenantApi;
  let seat = 2000;
  const DAY_A = "2026-12-07";
  const DAY_B = "2026-12-08";

  beforeEach(() => {
    seat++;
    api = env.TENANT_QUOTA.getByName(`tenant:quota-${seat}:quota`) as unknown as TenantApi;
  });

  it("reserve → settle bills actual bytes to the RESERVATION day, not settle day", async () => {
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-1", utcDay: DAY_A, expectedBytes: "5000", dailyTransferLimitBytes: "20000", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("ALLOW");
    expect((await api.settleTenantBytes({ reservationId: "t-1", bytesForwarded: "4800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    const totalsA = await api.tenantByteTotals(DAY_A);
    expect(totalsA.usedBytes).toBe("4800");
    expect(totalsA.reservedBytes).toBe("0");
    // Other UTC day is untouched (settlement never re-derives today).
    expect((await api.tenantByteTotals(DAY_B)).usedBytes).toBe("0");
  });

  it("same reservationId + identical payload → EXISTS, different limit → CONFLICT", async () => {
    await api.reserveTenantBytes({ reservationId: "t-dup", utcDay: DAY_A, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-dup", utcDay: DAY_A, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("EXISTS");
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-dup", utcDay: DAY_A, expectedBytes: "1000", dailyTransferLimitBytes: "9999", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("CONFLICT");
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-dup", utcDay: DAY_B, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("CONFLICT");
  });

  it("over limit → DENY_LIMIT; null limit is unlimited admission but still records usage", async () => {
    await api.reserveTenantBytes({ reservationId: "t-big", utcDay: DAY_A, expectedBytes: "9000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    await api.settleTenantBytes({ reservationId: "t-big", bytesForwarded: "9000", completion: "COMPLETED" });
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-over", utcDay: DAY_A, expectedBytes: "2000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("DENY_LIMIT");
    // Unlimited (null): admission always succeeds, usage still recorded.
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-unlim", utcDay: DAY_A, expectedBytes: "999999999999999", dailyTransferLimitBytes: null, accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("ALLOW");
    await api.settleTenantBytes({ reservationId: "t-unlim", bytesForwarded: "999999999999999", completion: "COMPLETED" });
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("1000000000008999");
  });

  it("duplicate settle → SETTLED (no double bill); released reservation settle → RELEASED", async () => {
    await api.reserveTenantBytes({ reservationId: "t-set", utcDay: DAY_A, expectedBytes: "700", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    await api.settleTenantBytes({ reservationId: "t-set", bytesForwarded: "700", completion: "COMPLETED" });
    expect((await api.settleTenantBytes({ reservationId: "t-set", bytesForwarded: "700", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("700");

    await api.reserveTenantBytes({ reservationId: "t-rel", utcDay: DAY_A, expectedBytes: "500", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    expect((await api.releaseTenantReservation("t-rel")).decision).toBe("RELEASED");
    expect((await api.settleTenantBytes({ reservationId: "t-rel", bytesForwarded: "500", completion: "COMPLETED" })).decision).toBe("RELEASED");
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("700");
    expect((await api.tenantByteTotals(DAY_A)).reservedBytes).toBe("0");
  });

  it("UNCERTAIN bills full outstanding reservation (conservative recovery)", async () => {
    await api.reserveTenantBytes({ reservationId: "t-unc", utcDay: DAY_A, expectedBytes: "3000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    expect((await api.settleTenantBytes({ reservationId: "t-unc", bytesForwarded: "0", completion: "UNCERTAIN" })).decision).toBe("SETTLED");
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("3000");
  });

  it("provider fetch double-applies to overall daily + provider budget (same reservationId)", async () => {
    await api.reserveTenantBytes({ reservationId: "p-1", utcDay: DAY_A, expectedBytes: "5000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "tiktok" });
    await api.settleTenantBytes({ reservationId: "p-1", bytesForwarded: "5000", completion: "COMPLETED" });
    expect((await api.tenantByteTotals(DAY_A, "tiktok")).usedBytes).toBe("5000");
    // Overall daily counter ALSO includes provider traffic (per §1 spec).
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("5000");
    // Provider over-budget denies (both counters checked).
    expect(
      (await api.reserveTenantBytes({ reservationId: "p-2", utcDay: DAY_A, expectedBytes: "6000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "tiktok" })).decision,
    ).toBe("DENY_LIMIT");
    // A fresh dashboard request of 4000 also fits the overall daily counter.
    expect(
      (await api.reserveTenantBytes({ reservationId: "d-1", utcDay: DAY_A, expectedBytes: "4000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" })).decision,
    ).toBe("ALLOW");
  });

  it("overall daily limit enforces across providers (80+80 > 100 overall)", async () => {
    await api.reserveTenantBytes({ reservationId: "p-a", utcDay: DAY_A, expectedBytes: "8000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "tiktok" });
    await api.settleTenantBytes({ reservationId: "p-a", bytesForwarded: "8000", completion: "COMPLETED" });
    // Second provider would fit its own provider budget, but overall daily
    // (8000 + 8000 > 10000) still denies — provider counters never hide
    // from the overall daily counter.
    expect(
      (await api.reserveTenantBytes({ reservationId: "p-b", utcDay: DAY_A, expectedBytes: "8000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "youtube" })).decision,
    ).toBe("DENY_LIMIT");
  });

  it("policy snapshot in reservation: retry with different revision → CONFLICT", async () => {
    await api.reserveTenantBytes({ reservationId: "t-pol", utcDay: DAY_A, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW", platformPolicyRevision: 2, tenantPolicyVersion: 5 });
    expect(
      (await api.reserveTenantBytes({ reservationId: "t-pol", utcDay: DAY_A, expectedBytes: "1000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW", platformPolicyRevision: 3, tenantPolicyVersion: 5 })).decision,
    ).toBe("CONFLICT");
  });

  it("providerByteBudget is independent from dailyTransferLimitBytes (P0)", async () => {
    // overall daily is huge, but the per-provider budget is tiny → deny on provider counter
    // (pass providerByteBudget explicitly: its budget overrides the daily one for that counter)
    const tiny = { providerByteBudget: "4000", dailyTransferLimitBytes: "1000000" };
    expect(
      (await api.reserveTenantBytes({ reservationId: "pb-1", utcDay: DAY_A, expectedBytes: "5000", dailyTransferLimitBytes: tiny.dailyTransferLimitBytes, accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: tiny.providerByteBudget })).decision,
    ).toBe("DENY_LIMIT");
    // same provider, smaller request → allow; provider usage stays under its own budget
    expect(
      (await api.reserveTenantBytes({ reservationId: "pb-2", utcDay: DAY_A, expectedBytes: "3000", dailyTransferLimitBytes: tiny.dailyTransferLimitBytes, accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: tiny.providerByteBudget })).decision,
    ).toBe("ALLOW");
    await api.settleTenantBytes({ reservationId: "pb-2", bytesForwarded: "3000", completion: "COMPLETED" });
    expect((await api.tenantByteTotals(DAY_A, "tiktok")).usedBytes).toBe("3000");
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("3000");
    // next request inside the provider budget but crossing it → deny provider counter only
    expect(
      (await api.reserveTenantBytes({ reservationId: "pb-3", utcDay: DAY_A, expectedBytes: "2000", dailyTransferLimitBytes: tiny.dailyTransferLimitBytes, accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: tiny.providerByteBudget })).decision,
    ).toBe("DENY_LIMIT");
  });

  it("providerByteBudget=null is unlimited admission but usage still recorded (P0)", async () => {
    expect(
      (await api.reserveTenantBytes({ reservationId: "p-unlim-1", utcDay: DAY_A, expectedBytes: "5000", dailyTransferLimitBytes: "1000000", accessMode: "PROVIDER_FETCH", providerId: "youtube", providerByteBudget: null })).decision,
    ).toBe("ALLOW");
    await api.settleTenantBytes({ reservationId: "p-unlim-1", bytesForwarded: "5000", completion: "COMPLETED" });
    expect((await api.tenantByteTotals(DAY_A, "youtube")).usedBytes).toBe("5000");
  });

  it("requests WITHOUT providerByteBudget fall back to dailyTransferLimitBytes for the provider counter (back-compat)", async () => {
    // No providerByteBudget passed (undefined) → provider counter limit is the daily one.
    expect(
      (await api.reserveTenantBytes({ reservationId: "pb-legacy-1", utcDay: DAY_A, expectedBytes: "9000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "tiktok" })).decision,
    ).toBe("ALLOW");
    await api.settleTenantBytes({ reservationId: "pb-legacy-1", bytesForwarded: "9000", completion: "COMPLETED" });
    expect((await api.tenantByteTotals(DAY_A, "tiktok")).usedBytes).toBe("9000");
    expect(
      (await api.reserveTenantBytes({ reservationId: "pb-legacy-2", utcDay: DAY_A, expectedBytes: "2000", dailyTransferLimitBytes: "10000", accessMode: "PROVIDER_FETCH", providerId: "tiktok" })).decision,
    ).toBe("DENY_LIMIT");
  });

  it("cross-DO orphan reclaim: no-stream-started Tenant row past TTL releases without billing (P0)", async () => {
    await api.reserveTenantBytes({ reservationId: "orphan-t-1", utcDay: DAY_A, expectedBytes: "4000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    const before = Date.now() - 70_000; // Well past RESERVATION_TTL_MS (60s)
    const { released } = await api.reclaimOrphanedTenantReservations(before + 10 * 60_000);
    expect(released).toContain("orphan-t-1");
    expect((await api.tenantByteTotals(DAY_A)).usedBytes).toBe("0");
    expect((await api.tenantByteTotals(DAY_A)).reservedBytes).toBe("0");
    // Re-run is idempotent — never resurrected, never double-released
    const re = await api.reclaimOrphanedTenantReservations(before + 20 * 60_000);
    expect(re.released).not.toContain("orphan-t-1");
    // Settled/released rows are never orphan-reclaimed
    expect((await api.settleTenantBytes({ reservationId: "orphan-t-1", bytesForwarded: "4000", completion: "COMPLETED" })).decision).toBe("RELEASED");
  });

  it("stream-started Tenant rows are NOT orphan-reclaimed (P0)", async () => {
    await api.reserveTenantBytes({ reservationId: "started-t-1", utcDay: DAY_A, expectedBytes: "4000", dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });
    expect((await api.markTenantStreamStarted("started-t-1")).decision).toBe("MARKED");
    const { released } = await api.reclaimOrphanedTenantReservations(Date.now() + 10 * 60_000);
    expect(released).not.toContain("started-t-1");
    expect((await api.tenantByteTotals(DAY_A)).reservedBytes).toBe("4000");
  });
});
