// Slice 94 — TenantQuotaDO concurrent reserve/settle CHARACTERIZATION pins.
//
// Audit basis (src/durable-objects/tenant-quota.ts, read before writing):
// - reserveTenantBytes / settleTenantBytes / releaseTenantReservation all run
//   in ONE ctx.storage.transactionSync per call, so the DO input gate
//   serializes concurrent RPCs: check-then-insert / check-then-settle cannot
//   interleave inside the transaction.
// - Reservation identity is reservationId (PRIMARY KEY). Same id + identical
//   payload -> EXISTS (or SETTLED/RELEASED once terminal); different payload
//   -> CONFLICT. Different ids are independent reservations.
// - Admission: used + reserved + requested > limit -> DENY_LIMIT, i.e. a sum
//   EXACTLY equal to the limit is admitted (strict >). null limit = unlimited
//   admission, usage still recorded. PROVIDER_FETCH double-applies to the
//   overall ('') counter and the provider counter under the same reservationId.
// - settleTenantBytes is idempotent: unknown id -> NOT_FOUND, released row ->
//   RELEASED, already-settled row -> SETTLED no-op (first settle wins, never
//   re-bills). UNCERTAIN bills the full expectedBytes. releaseTenantReservation
//   and reclaimOrphanedTenantReservations (TTL, no-stream-started only) are the
//   release/expire paths; settled/released rows are terminal no-ops there too.
//
// These pins are order-independent invariant assertions over Promise.all
// batches (no sleeps): which specific ids win admission may vary run to run;
// counts, sums, and totals may not. Fresh DO per test via seat-suffixed
// getByName, same pattern as tenant-byte-accounting.spec.ts.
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
};

const DAY = "2026-12-08";

function tenantApi(name: string): TenantApi {
  return env.TENANT_QUOTA.getByName(name) as unknown as TenantApi;
}

describe("Slice 94: TenantQuotaDO concurrent reserve/settle characterization", () => {
  let seat = 9400;
  let api: TenantApi;

  beforeEach(() => {
    seat++;
    api = tenantApi(`tenant:quota-conc94-${seat}:quota`);
  });

  function reserve(id: string, size: number, limit: string | null, extra: { accessMode?: string; providerId?: string; providerByteBudget?: string | null } = {}) {
    return api.reserveTenantBytes({
      reservationId: id,
      utcDay: DAY,
      expectedBytes: String(size),
      dailyTransferLimitBytes: limit,
      accessMode: extra.accessMode ?? "DASHBOARD_PREVIEW",
      ...(extra.providerId !== undefined ? { providerId: extra.providerId } : {}),
      ...(extra.providerByteBudget !== undefined ? { providerByteBudget: extra.providerByteBudget } : {}),
    });
  }

  // (a) N-way concurrent reserve over budget: admitted reserved sum <= B,
  // exactly floor-style for uniform sizes; distinct admitted ids == ALLOW count.
  it("(a) concurrent reserves over budget admit only up to B, never over", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `conc-a-${i}`);
    const results = await Promise.all(ids.map((id) => reserve(id, 3000, "10000")));
    const decisions = results.map((r) => r.decision);
    const allowIds = ids.filter((_, i) => decisions[i] === "ALLOW");
    expect(decisions.filter((d) => d === "ALLOW")).toHaveLength(3);
    expect(decisions.filter((d) => d === "DENY_LIMIT")).toHaveLength(7);
    expect(new Set(allowIds).size).toBe(allowIds.length);
    const admittedSum = allowIds.length * 3000;
    expect(admittedSum).toBeLessThanOrEqual(10000);
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.reservedBytes).toBe(String(admittedSum)); // "9000"
    expect(totals.usedBytes).toBe("0");
  });

  // (a boundary) A concurrent batch whose admitted sum lands EXACTLY on B is
  // admitted (strict > deny). Pins the boundary so `>` -> `>=` would RED this.
  it("(a) concurrent reserves summing exactly to B are admitted up to B", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `conc-exact-${i}`);
    const results = await Promise.all(ids.map((id) => reserve(id, 2000, "10000")));
    const decisions = results.map((r) => r.decision);
    expect(decisions.filter((d) => d === "ALLOW")).toHaveLength(5);
    expect(decisions.filter((d) => d === "DENY_LIMIT")).toHaveLength(3);
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("10000");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("0");
  });

  // (a provider dimension) Concurrent PROVIDER_FETCH reserves double-apply:
  // BOTH the overall and the provider counter stop at B under concurrency.
  it("(a) concurrent provider reserves cap overall AND provider counters at B", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `conc-prov-${i}`);
    const results = await Promise.all(
      ids.map((id) => reserve(id, 3000, "10000", { accessMode: "PROVIDER_FETCH", providerId: "tiktok", providerByteBudget: "10000" })),
    );
    const decisions = results.map((r) => r.decision);
    expect(decisions.filter((d) => d === "ALLOW")).toHaveLength(3);
    expect(decisions.filter((d) => d === "DENY_LIMIT")).toHaveLength(7);
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("9000");
    expect((await api.tenantByteTotals(DAY, "tiktok")).reservedBytes).toBe("9000");
    expect((await api.tenantByteTotals(DAY, "tiktok")).usedBytes).toBe("0");
  });

  // (b) Concurrent double-settle of the same reservation bills exactly once;
  // a concurrent settle of an unknown reservation is NOT_FOUND and touches
  // nothing. Both known settles report SETTLED (winner bills, loser no-ops).
  it("(b) concurrent settle x2 bills once; concurrent settle of unknown id is NOT_FOUND", async () => {
    expect((await reserve("conc-settle-1", 700, "10000")).decision).toBe("ALLOW");
    const [s1, s2, sUnknown] = await Promise.all([
      api.settleTenantBytes({ reservationId: "conc-settle-1", bytesForwarded: "650", completion: "COMPLETED" }),
      api.settleTenantBytes({ reservationId: "conc-settle-1", bytesForwarded: "650", completion: "COMPLETED" }),
      api.settleTenantBytes({ reservationId: "conc-settle-never-reserved", bytesForwarded: "650", completion: "COMPLETED" }),
    ]);
    expect(s1.decision).toBe("SETTLED");
    expect(s2.decision).toBe("SETTLED");
    expect(sUnknown.decision).toBe("NOT_FOUND");
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.usedBytes).toBe("650"); // once, not 1300
    expect(totals.reservedBytes).toBe("0");
    // First settle wins permanently: a later settle with different bytes is a no-op.
    expect((await api.settleTenantBytes({ reservationId: "conc-settle-1", bytesForwarded: "999", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("650");
  });

  // (c) Concurrent reserve+settle+release interleavings drain to consistent
  // totals: reserved -> used/release conservation holds exactly after the
  // batch, with no lost updates on the shared totals row.
  it("(c) concurrent reserve/settle/release batch drains to conserved totals", async () => {
    const first = await Promise.all([0, 1, 2, 3, 4].map((i) => reserve(`conc-drain-r${i}`, 1000, "100000")));
    expect(first.map((r) => r.decision)).toEqual(["ALLOW", "ALLOW", "ALLOW", "ALLOW", "ALLOW"]);

    const batch = await Promise.all([
      api.settleTenantBytes({ reservationId: "conc-drain-r0", bytesForwarded: "900", completion: "COMPLETED" }),
      api.settleTenantBytes({ reservationId: "conc-drain-r1", bytesForwarded: "1000", completion: "COMPLETED" }),
      api.releaseTenantReservation("conc-drain-r2"),
      api.settleTenantBytes({ reservationId: "conc-drain-r3", bytesForwarded: "0", completion: "UNCERTAIN" }),
      reserve("conc-drain-r5", 1000, "100000"),
      reserve("conc-drain-r6", 2000, "100000"),
    ]);
    expect(batch.map((r) => r.decision)).toEqual(["SETTLED", "SETTLED", "RELEASED", "SETTLED", "ALLOW", "ALLOW"]);

    const mid = await api.tenantByteTotals(DAY);
    expect(mid.usedBytes).toBe("2900"); // 900 + 1000 + 1000 (UNCERTAIN bills expected)
    expect(mid.reservedBytes).toBe("4000"); // r4 1000 + r5 1000 + r6 2000

    expect((await api.settleTenantBytes({ reservationId: "conc-drain-r4", bytesForwarded: "800", completion: "COMPLETED" })).decision).toBe("SETTLED");
    const end = await api.tenantByteTotals(DAY);
    expect(end.usedBytes).toBe("3700");
    expect(end.reservedBytes).toBe("3000");
    // Conservation: admitted expected 8000 = used+reserved (6700) + released (1000) + under-forwarded shorts (100+200).
    expect(Number(end.usedBytes) + Number(end.reservedBytes)).toBe(8000 - 1000 - 300);
  });

  // (c race) Concurrent settle vs release of the SAME reservation: exactly one
  // terminal outcome wins; the loser observes it as a no-op. Totals match the
  // winning branch either way; reserved always drains to 0.
  it("(c) concurrent settle-vs-release of one reservation has a single winner, consistent totals", async () => {
    expect((await reserve("conc-race-1", 500, "10000")).decision).toBe("ALLOW");
    const [settleRes, releaseRes] = await Promise.all([
      api.settleTenantBytes({ reservationId: "conc-race-1", bytesForwarded: "500", completion: "COMPLETED" }),
      api.releaseTenantReservation("conc-race-1"),
    ]);
    const totals = await api.tenantByteTotals(DAY);
    expect(totals.reservedBytes).toBe("0");
    const settleWon = settleRes.decision === "SETTLED" && releaseRes.decision === "SETTLED" && totals.usedBytes === "500";
    const releaseWon = settleRes.decision === "RELEASED" && releaseRes.decision === "RELEASED" && totals.usedBytes === "0";
    expect(settleWon || releaseWon).toBe(true);
  });

  // (d) Cross-tenant isolation under concurrency: two DO instances receiving
  // interleaved concurrent reserves (including identical reservationIds, which
  // are scoped per-DO) admit/settle independently against their own counters.
  it("(d) concurrent reserves on two tenant DOs are fully isolated", async () => {
    seat++;
    const apiB = tenantApi(`tenant:quota-conc94-${seat}:quota`);
    const reserveB = (id: string, size: number) =>
      apiB.reserveTenantBytes({ reservationId: id, utcDay: DAY, expectedBytes: String(size), dailyTransferLimitBytes: "10000", accessMode: "DASHBOARD_PREVIEW" });

    type Tagged = { side: "A" | "B"; id: string; decision: string };
    const calls: Promise<Tagged>[] = [];
    for (let i = 0; i < 5; i++) {
      if (i < 4) calls.push(reserve(`shared-${i}`, 3000, "10000").then((r) => ({ side: "A" as const, id: `shared-${i}`, decision: r.decision })));
      calls.push(reserveB(`shared-${i}`, 2000).then((r) => ({ side: "B" as const, id: `shared-${i}`, decision: r.decision })));
    }
    const results = await Promise.all(calls);
    const aAllow = results.filter((r) => r.side === "A" && r.decision === "ALLOW");
    const bAllow = results.filter((r) => r.side === "B" && r.decision === "ALLOW");
    expect(aAllow).toHaveLength(3);
    expect(results.filter((r) => r.side === "A" && r.decision === "DENY_LIMIT")).toHaveLength(1);
    expect(bAllow).toHaveLength(5); // B's full 5x2000 fits B's own budget, unaffected by A's denies
    expect(results.filter((r) => r.side === "B" && r.decision === "DENY_LIMIT")).toHaveLength(0);

    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("9000");
    expect((await apiB.tenantByteTotals(DAY)).reservedBytes).toBe("10000");

    // Settling one of A's admitted reservations leaves B entirely untouched.
    const victim = aAllow[0].id;
    expect((await api.settleTenantBytes({ reservationId: victim, bytesForwarded: "3000", completion: "COMPLETED" })).decision).toBe("SETTLED");
    expect((await api.tenantByteTotals(DAY)).usedBytes).toBe("3000");
    expect((await api.tenantByteTotals(DAY)).reservedBytes).toBe("6000");
    expect((await apiB.tenantByteTotals(DAY)).usedBytes).toBe("0");
    expect((await apiB.tenantByteTotals(DAY)).reservedBytes).toBe("10000");
  });
});
