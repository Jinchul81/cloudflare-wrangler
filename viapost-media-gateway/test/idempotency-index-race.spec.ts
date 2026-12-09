// Slice 98 — IdempotencyIndexDO claim/complete race characterization.
//
// Audit (source: src/durable-objects/idempotency-index.ts, re-read this slice):
// - One DO per bucket via idempotencyStub(): bucket = hex(grantFingerprint[0..8]) % 32,
//   DO name `idem:<bucket>` (grant-service.ts passes shardCount 32). The row PK is
//   grantFingerprint ALONE (HMAC of the grant UUID only — fingerprint.ts:5-7; tenantId
//   is NOT in the PK, it is inside requestFingerprint). Keyspace is therefore GLOBAL:
//   same grantFingerprint from "another tenant" (different request fingerprint) collides
//   on the same row and surfaces as CONFLICT, never as an independent row.
// - claim(): SELECT-then-INSERT inside ONE transactionSync (not INSERT OR IGNORE, but
//   transactionSync + the DO input gate serialize RPCs, so the check-and-insert is
//   atomic at the store boundary — same meaning of "real store" as slice 38).
//   Return shapes: winner CLAIMED with row=null; same-request replay returns the stored
//   row as PENDING / COMPLETED / FAILED by state; different-request returns CONFLICT
//   with the stored row (conflict check precedes the state check).
// - complete(): transactionSync SELECT; missing row THROWS ("idempotency row missing
//   on complete"); COMPLETED + same routing = no-op resolve; COMPLETED + different
//   routing THROWS ("completed routing mismatch"); any other state (PENDING, and
//   FAILED — see the labeled [CONCERN] pin) is UPDATEd to COMPLETED with the routing.
// - markFailed(): UPDATE ... WHERE state='PENDING' only; missing/COMPLETED rows are a
//   silent no-op resolve (unlike complete). NOTE: markFailed has NO caller in src/
//   today (grep: definition only), so FAILED is currently unreachable in production.
// - TTL: expiresAt is stored verbatim and NEVER consulted by claim/complete/get — a
//   stale PENDING claim blocks forever at the DO level (no lease/takeover). Recovery
//   relies on the caller: grant-service falls through on PENDING and re-runs allocation.
//   alarm() purges only FAILED rows older than 7d and re-arms at earliest
//   COMPLETED.expires_at+7d; it is NOT pinned here (platform-timed firing is not
//   reachable from this harness and no public API can backdate updated_at). Audit
//   finding (not fixed, not a race): setAlarm appears ONLY inside alarm() itself, so
//   the first alarm is never seeded by claim/complete/markFailed.
//
// All pins below are CHARACTERIZATION pins against the real DO via
// env.IDEMPOTENCY_INDEX.getByName (unique DO name per test; the production bucket
// helper is exercised explicitly in (c)). No sleeps; concurrent cells assert
// order-independent invariants, identifying the winner from the results themselves.
// Honest limit (slice 38 wording): DO RPCs serialize inside transactionSync, so
// Promise.all races prove the single-winner invariant at the store boundary, not
// lock-free parallelism.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { idempotencyStub } from "../src/durable-objects/idempotency-index";
import type { ClaimResult, IndexRow } from "../src/durable-objects/idempotency-index";
import type { GatewayEnv } from "../src/config";

type Routing = { deliveryVersion: number; shardId: number; groupId: number; url: string };
type IdemStub = {
  claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult>;
  complete(grantFingerprint: string, routing: Routing): Promise<void>;
  markFailed(grantFingerprint: string): Promise<void>;
  get(grantFingerprint: string): Promise<IndexRow | null>;
};

function stub(name: string): IdemStub {
  const e = env as unknown as GatewayEnv;
  return e.IDEMPOTENCY_INDEX.getByName(name) as unknown as IdemStub;
}

const EXP = 1_900_000_000_000;
const ROUTE: Routing = { deliveryVersion: 2, shardId: 3, groupId: 7, url: "https://media.viapost.net/tok-s98/file.mp4" };
const ROUTE_B: Routing = { deliveryVersion: 2, shardId: 4, groupId: 9, url: "https://media.viapost.net/tok-s98-b/file.mp4" };

function expectRouting(row: IndexRow, r: Routing): void {
  expect(row.deliveryVersion).toBe(r.deliveryVersion);
  expect(row.shardId).toBe(r.shardId);
  expect(row.groupId).toBe(r.groupId);
  expect(row.url).toBe(r.url);
}

describe("Slice 98 (a) — concurrent claims, same key", () => {
  it("(a1) N concurrent IDENTICAL claims: exactly one CLAIMED (row=null), rest PENDING replay of the winner row", async () => {
    const s = stub("s98-a1-identical");
    const fp = "fp-s98-a1";
    const results = await Promise.all(
      Array.from({ length: 8 }, () => s.claim(fp, "req-s98-a1", "uuid-s98-a1", EXP)),
    );
    const claimed = results.filter((r) => r.status === "CLAIMED");
    expect(claimed).toHaveLength(1);
    expect(claimed[0].row).toBeNull(); // actual winner shape: no row returned
    const stored = await s.get(fp);
    expect(stored).not.toBeNull();
    expect(stored).toMatchObject({
      grantFingerprint: fp, requestFingerprint: "req-s98-a1", uuid: "uuid-s98-a1",
      state: "PENDING", deliveryVersion: null, shardId: null, groupId: null, url: null, expiresAt: EXP,
    });
    for (const r of results) {
      if (r.status === "CLAIMED") continue;
      expect(r.status).toBe("PENDING"); // actual loser shape for identical retry (not EXISTS)
      expect(r.row).toEqual(stored);
    }
  });

  it("(a2) N concurrent DIFFERING-request claims: exactly one CLAIMED, rest CONFLICT; stored payload == winner's", async () => {
    const s = stub("s98-a2-differing");
    const fp = "fp-s98-a2";
    const reqs = Array.from({ length: 8 }, (_, i) => `req-s98-a2-${i}`);
    const uuids = Array.from({ length: 8 }, (_, i) => `uuid-s98-a2-${i}`);
    const results = await Promise.all(reqs.map((rq, i) => s.claim(fp, rq, uuids[i], EXP)));
    const winIdx = results.findIndex((r) => r.status === "CLAIMED");
    expect(winIdx).toBeGreaterThanOrEqual(0);
    expect(results.filter((r) => r.status === "CLAIMED")).toHaveLength(1);
    expect(results[winIdx].row).toBeNull();
    const stored = await s.get(fp);
    expect(stored?.requestFingerprint).toBe(reqs[winIdx]); // winner's payload, whoever serialized first
    expect(stored?.uuid).toBe(uuids[winIdx]);
    expect(stored?.state).toBe("PENDING");
    results.forEach((r, i) => {
      if (i === winIdx) return;
      expect(r.status).toBe("CONFLICT"); // actual loser shape for a forked request
      expect(r.row).toEqual(stored);
    });
  });
});

describe("Slice 98 (b) — claim vs complete ordering", () => {
  it("(b1) sequential claim -> complete lands COMPLETED with the routing", async () => {
    const s = stub("s98-b1-seq-claim-first");
    const fp = "fp-s98-b1";
    expect((await s.claim(fp, "req-s98-b1", "uuid-s98-b1", EXP)).status).toBe("CLAIMED");
    await s.complete(fp, ROUTE);
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, ROUTE);
  });

  it("(b2) sequential complete -> claim: complete on an empty key THROWS and creates nothing; claim then wins PENDING", async () => {
    const s = stub("s98-b2-seq-complete-first");
    const fp = "fp-s98-b2";
    // allSettled (not expect().rejects): handlers attach synchronously at call
    // time; the DO-RPC rejection otherwise surfaces as a vitest unhandled error.
    const [completeSettled] = await Promise.allSettled([s.complete(fp, ROUTE)]);
    expect(completeSettled.status).toBe("rejected");
    if (completeSettled.status === "rejected") {
      expect(String(completeSettled.reason)).toMatch(/idempotency row missing on complete/);
    }
    expect(await s.get(fp)).toBeNull(); // failed complete left no poison row
    const c = await s.claim(fp, "req-s98-b2", "uuid-s98-b2", EXP);
    expect(c.status).toBe("CLAIMED");
    const row = await s.get(fp);
    expect(row?.state).toBe("PENDING");
    expect(row?.url).toBeNull();
  });

  it("(b3) concurrent claim+complete on a fresh key: claim always CLAIMED; complete outcome and final state agree exactly", async () => {
    const s = stub("s98-b3-concurrent-fresh");
    const fp = "fp-s98-b3";
    const [claimSettled, completeSettled] = await Promise.allSettled([
      s.claim(fp, "req-s98-b3", "uuid-s98-b3", EXP),
      s.complete(fp, ROUTE),
    ]);
    expect(claimSettled.status).toBe("fulfilled");
    if (claimSettled.status === "fulfilled") {
      expect(claimSettled.value.status).toBe("CLAIMED");
      expect(claimSettled.value.row).toBeNull();
    }
    const row = await s.get(fp);
    expect(row).not.toBeNull();
    if (completeSettled.status === "fulfilled") {
      // claim serialized first: complete-after-claim ordering was enforced by the tx.
      expect(row?.state).toBe("COMPLETED");
      if (row) expectRouting(row, ROUTE);
    } else {
      // complete serialized first: it threw on the missing row, claim created PENDING.
      expect(String((completeSettled as PromiseRejectedResult).reason)).toMatch(/idempotency row missing on complete/);
      expect(row?.state).toBe("PENDING");
      expect(row?.deliveryVersion).toBeNull();
      expect(row?.url).toBeNull();
    }
  });

  it("(b4) pre-claimed key, concurrent complete + N same-request claims: all resolve, claims see PENDING-or-COMPLETED, final COMPLETED", async () => {
    const s = stub("s98-b4-preclaimed");
    const fp = "fp-s98-b4";
    expect((await s.claim(fp, "req-s98-b4", "uuid-s98-b4", EXP)).status).toBe("CLAIMED");
    // Create every RPC promise first (all in flight), then settle in homogeneous
    // groups so the settled value types stay ClaimResult / void respectively.
    const completeP = s.complete(fp, ROUTE);
    const claimPs = Array.from({ length: 4 }, () => s.claim(fp, "req-s98-b4", "uuid-s98-b4", EXP));
    const [completeSettled] = await Promise.allSettled([completeP]);
    const claimSettled = await Promise.allSettled(claimPs);
    expect(completeSettled.status).toBe("fulfilled");
    for (const st of claimSettled) {
      expect(st.status).toBe("fulfilled"); // same-request claim never throws / conflicts
      if (st.status !== "fulfilled") continue;
      // Serialization point decides the snapshot each claim observes; both are legal,
      // CLAIMED/CONFLICT/FAILED are not.
      expect(["PENDING", "COMPLETED"]).toContain(st.value.status);
      if (st.value.status === "PENDING") {
        expect(st.value.row?.state).toBe("PENDING");
        expect(st.value.row?.url).toBeNull();
      } else {
        expect(st.value.row?.state).toBe("COMPLETED");
        if (st.value.row) expectRouting(st.value.row, ROUTE);
      }
    }
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, ROUTE);
  });
});

describe("Slice 98 (c) — keyspace scope: different keys / tenants / buckets", () => {
  it("(c1) concurrent claims for DIFFERENT keys on the same DO instance are fully independent", async () => {
    const s = stub("s98-c1-diff-keys");
    const fps = Array.from({ length: 8 }, (_, i) => `fp-s98-c1-${i}`);
    const results = await Promise.all(fps.map((fp, i) => s.claim(fp, `req-s98-c1-${i}`, `uuid-s98-c1-${i}`, EXP)));
    expect(results.map((r) => r.status)).toEqual(fps.map(() => "CLAIMED"));
    for (let i = 0; i < fps.length; i++) {
      const row = await s.get(fps[i]);
      expect(row?.requestFingerprint).toBe(`req-s98-c1-${i}`);
      expect(row?.uuid).toBe(`uuid-s98-c1-${i}`);
      expect(row?.state).toBe("PENDING");
    }
  });

  it("(c2) production bucket helper: same-bucket fingerprints share one DO, different-bucket are isolated DOs", async () => {
    const e = env as unknown as GatewayEnv;
    const fpA = "00000000-s98c2-a"; // bucket 0
    const fpB = "00000001-s98c2-b"; // bucket 1
    const fpC = "00000020-s98c2-c"; // 0x20 = 32 -> bucket 0 (same DO as A)
    const sa = idempotencyStub(e.IDEMPOTENCY_INDEX, fpA, 32) as unknown as IdemStub;
    const sb = idempotencyStub(e.IDEMPOTENCY_INDEX, fpB, 32) as unknown as IdemStub;
    const sc = idempotencyStub(e.IDEMPOTENCY_INDEX, fpC, 32) as unknown as IdemStub;
    const [ra, rb, rc] = await Promise.all([
      sa.claim(fpA, "req-s98-c2-a", "uuid-s98-c2-a", EXP),
      sb.claim(fpB, "req-s98-c2-b", "uuid-s98-c2-b", EXP),
      sc.claim(fpC, "req-s98-c2-c", "uuid-s98-c2-c", EXP),
    ]);
    expect([ra.status, rb.status, rc.status]).toEqual(["CLAIMED", "CLAIMED", "CLAIMED"]);
    expect((await sa.get(fpA))?.requestFingerprint).toBe("req-s98-c2-a");
    expect((await sa.get(fpC))?.requestFingerprint).toBe("req-s98-c2-c"); // same DO idem:0
    expect((await sb.get(fpB))?.requestFingerprint).toBe("req-s98-c2-b");
    expect(await sa.get(fpB)).toBeNull(); // bucket 1 lives in a different DO
    expect(await sb.get(fpA)).toBeNull();
  });

  it("(c3) tenant collision is GLOBAL: same grantFingerprint, different request (e.g. other tenant) -> one CLAIMED, one CONFLICT, stored == winner", async () => {
    const s = stub("s98-c3-tenant-global");
    const fp = "fp-s98-c3";
    // tenantId is hashed into requestFingerprint (fingerprint.ts), so a second tenant
    // reusing the same grant UUID presents a different request fingerprint for the
    // same PK. The DO has no tenant namespacing on top of that.
    const tenants = ["req-s98-c3-tenantA", "req-s98-c3-tenantB"];
    const results = await Promise.all(tenants.map((rq) => s.claim(fp, rq, "uuid-s98-c3", EXP)));
    const winIdx = results.findIndex((r) => r.status === "CLAIMED");
    expect(winIdx).toBeGreaterThanOrEqual(0);
    expect(results.filter((r) => r.status === "CLAIMED")).toHaveLength(1);
    const stored = await s.get(fp);
    expect(stored?.requestFingerprint).toBe(tenants[winIdx]);
    const loser = results[1 - winIdx];
    expect(loser.status).toBe("CONFLICT");
    expect(loser.row).toEqual(stored);
  });
});

describe("Slice 98 (d) — complete-twice / complete-unknown semantics", () => {
  it("(d1) complete on unknown key rejects and stores nothing (contrast markFailed no-op in (e4))", async () => {
    const s = stub("s98-d1-complete-unknown");
    const fp = "fp-s98-d1";
    const [completeSettled] = await Promise.allSettled([s.complete(fp, ROUTE)]);
    expect(completeSettled.status).toBe("rejected");
    if (completeSettled.status === "rejected") {
      expect(String(completeSettled.reason)).toMatch(/idempotency row missing on complete/);
    }
    expect(await s.get(fp)).toBeNull();
    expect((await s.claim(fp, "req-s98-d1", "uuid-s98-d1", EXP)).status).toBe("CLAIMED");
  });

  it("(d2) complete twice, SAME routing: both resolve; second is a true no-op (routing and updatedAt unchanged)", async () => {
    const s = stub("s98-d2-complete-twice-same");
    const fp = "fp-s98-d2";
    await s.claim(fp, "req-s98-d2", "uuid-s98-d2", EXP);
    await s.complete(fp, ROUTE);
    const first = await s.get(fp);
    await s.complete(fp, ROUTE); // must resolve, not throw
    const second = await s.get(fp);
    expect(second).toEqual(first);
    expect(second?.state).toBe("COMPLETED");
  });

  it("(d3) complete twice, DIFFERENT routing: second rejects 'completed routing mismatch'; first routing is never overwritten", async () => {
    const s = stub("s98-d3-complete-twice-diff");
    const fp = "fp-s98-d3";
    await s.claim(fp, "req-s98-d3", "uuid-s98-d3", EXP);
    await s.complete(fp, ROUTE);
    const [secondSettled] = await Promise.allSettled([s.complete(fp, ROUTE_B)]);
    expect(secondSettled.status).toBe("rejected");
    if (secondSettled.status === "rejected") {
      expect(String(secondSettled.reason)).toMatch(/completed routing mismatch/);
    }
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, ROUTE);
  });

  it("(d4) concurrent complete x2 with DIFFERENT routings: exactly one wins, loser rejects mismatch, stored == winner's routing", async () => {
    const s = stub("s98-d4-concurrent-diff");
    const fp = "fp-s98-d4";
    await s.claim(fp, "req-s98-d4", "uuid-s98-d4", EXP);
    const routes = [ROUTE, ROUTE_B];
    const settled = await Promise.allSettled(routes.map((r) => s.complete(fp, r)));
    const winIdx = settled.findIndex((x) => x.status === "fulfilled");
    expect(winIdx).toBeGreaterThanOrEqual(0);
    expect(settled.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const loser = settled[1 - winIdx] as PromiseRejectedResult;
    expect(String(loser.reason)).toMatch(/completed routing mismatch/);
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, routes[winIdx]);
  });

  it("(d5) concurrent complete x2 with SAME routing: both resolve, stored routing intact", async () => {
    const s = stub("s98-d5-concurrent-same");
    const fp = "fp-s98-d5";
    await s.claim(fp, "req-s98-d5", "uuid-s98-d5", EXP);
    const settled = await Promise.allSettled([s.complete(fp, ROUTE), s.complete(fp, ROUTE)]);
    expect(settled.map((x) => x.status)).toEqual(["fulfilled", "fulfilled"]);
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, ROUTE);
  });
});

describe("Slice 98 (e) — replay shapes after terminal/in-flight states", () => {
  it("(e1) claim AFTER complete, same request: COMPLETED replay carrying the stored routing row", async () => {
    const s = stub("s98-e1-claim-after-complete");
    const fp = "fp-s98-e1";
    await s.claim(fp, "req-s98-e1", "uuid-s98-e1", EXP);
    await s.complete(fp, ROUTE);
    const replay = await s.claim(fp, "req-s98-e1", "uuid-s98-e1", EXP);
    expect(replay.status).toBe("COMPLETED");
    expect(replay.row?.state).toBe("COMPLETED");
    if (replay.row) expectRouting(replay.row, ROUTE);
  });

  it("(e2) claim AFTER complete, different request: CONFLICT (conflict check precedes state check), row is the COMPLETED row", async () => {
    const s = stub("s98-e2-conflict-after-complete");
    const fp = "fp-s98-e2";
    await s.claim(fp, "req-s98-e2", "uuid-s98-e2", EXP);
    await s.complete(fp, ROUTE);
    const replay = await s.claim(fp, "req-s98-e2-other", "uuid-s98-e2", EXP);
    expect(replay.status).toBe("CONFLICT");
    expect(replay.row?.state).toBe("COMPLETED");
    if (replay.row) expectRouting(replay.row, ROUTE);
  });

  it("(e3) claim during PENDING: same request -> PENDING row; different request -> CONFLICT row (still PENDING, routing nulls)", async () => {
    const s = stub("s98-e3-claim-while-pending");
    const fp = "fp-s98-e3";
    await s.claim(fp, "req-s98-e3", "uuid-s98-e3", EXP);
    const same = await s.claim(fp, "req-s98-e3", "uuid-s98-e3", EXP);
    expect(same.status).toBe("PENDING");
    expect(same.row?.state).toBe("PENDING");
    expect(same.row?.url).toBeNull();
    const diff = await s.claim(fp, "req-s98-e3-other", "uuid-s98-e3", EXP);
    expect(diff.status).toBe("CONFLICT");
    expect(diff.row?.state).toBe("PENDING");
    expect(diff.row?.requestFingerprint).toBe("req-s98-e3");
  });

  it("(e4) markFailed semantics: PENDING->FAILED; claim replays FAILED same-request / CONFLICT diff-request; markFailed on COMPLETED or unknown key is a silent no-op", async () => {
    const s = stub("s98-e4-markfailed");
    const fp = "fp-s98-e4";
    await s.claim(fp, "req-s98-e4", "uuid-s98-e4", EXP);
    await s.markFailed(fp);
    expect((await s.get(fp))?.state).toBe("FAILED");
    const same = await s.claim(fp, "req-s98-e4", "uuid-s98-e4", EXP);
    expect(same.status).toBe("FAILED");
    expect(same.row?.state).toBe("FAILED");
    const diff = await s.claim(fp, "req-s98-e4-other", "uuid-s98-e4", EXP);
    expect(diff.status).toBe("CONFLICT");
    expect(diff.row?.state).toBe("FAILED");
    // Terminal COMPLETED is not demoted by markFailed (WHERE state='PENDING').
    const fp2 = "fp-s98-e4-completed";
    await s.claim(fp2, "req-s98-e4b", "uuid-s98-e4b", EXP);
    await s.complete(fp2, ROUTE);
    await s.markFailed(fp2);
    expect((await s.get(fp2))?.state).toBe("COMPLETED");
    // Unknown key: resolves silently, creates nothing (contrast complete (d1) throws).
    await s.markFailed("fp-s98-e4-unknown");
    expect(await s.get("fp-s98-e4-unknown")).toBeNull();
  });

  it("[CONCERN characterization] complete AFTER markFailed resurrects FAILED -> COMPLETED (markFailed has no src caller today; flagged for architect, not fixed here)", async () => {
    const s = stub("s98-e5-complete-after-failed");
    const fp = "fp-s98-e5";
    await s.claim(fp, "req-s98-e5", "uuid-s98-e5", EXP);
    await s.markFailed(fp);
    expect((await s.get(fp))?.state).toBe("FAILED");
    // Actual current semantics: complete() only special-cases COMPLETED, so a FAILED
    // row is UPDATEd to COMPLETED. Pinned as-is; if the architect rules first-terminal
    // -wins, this pin is the RED tripwire for that fix.
    await s.complete(fp, ROUTE);
    const row = await s.get(fp);
    expect(row?.state).toBe("COMPLETED");
    if (row) expectRouting(row, ROUTE);
  });
});

describe("Slice 98 — TTL/expiry of claims", () => {
  it("a stale (already-expired) PENDING claim blocks forever at the DO level: same-request re-claim stays PENDING with the ORIGINAL expiresAt; complete still lands afterwards", async () => {
    const s = stub("s98-ttl-stale-pending");
    const fp = "fp-s98-ttl";
    // expiresAt=1 is long past. claim() never consults it: no lease, no takeover.
    expect((await s.claim(fp, "req-s98-ttl", "uuid-s98-ttl", 1)).status).toBe("CLAIMED");
    const again = await s.claim(fp, "req-s98-ttl", "uuid-s98-ttl", EXP);
    expect(again.status).toBe("PENDING"); // NOT re-CLAIMED despite expiry
    expect(again.row?.expiresAt).toBe(1); // winner's payload preserved verbatim
    const conflict = await s.claim(fp, "req-s98-ttl-other", "uuid-s98-ttl", EXP);
    expect(conflict.status).toBe("CONFLICT");
    await s.complete(fp, ROUTE);
    expect((await s.get(fp))?.state).toBe("COMPLETED");
    expect((await s.claim(fp, "req-s98-ttl", "uuid-s98-ttl", EXP)).status).toBe("COMPLETED");
  });
});
