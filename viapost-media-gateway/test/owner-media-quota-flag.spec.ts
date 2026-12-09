// Slice 88 — CHARACTERIZATION pins for OwnerMediaDO `includeQuotaInTx`.
//
// AUDIT SUMMARY (grep-verified 2026-12-08, Gateway src only):
//   * Defined once: `AdmitArgs.includeQuotaInTx: boolean`
//     (src/durable-objects/owner-media.ts:52; carried no comment —
//     slice64 report §2 note, at since-shifted line :30).
//   * Written once in src: Gateway HTTP path always passes `true`
//     (src/index.ts:492, read-only verified — the admit() call at :486).
//   * Read NOWHERE in src: `grep includeQuotaInTx src/` returns only the
//     definition (:52) and the HTTP write (:492). admit() (owner-media.ts
//     :96-184) never references `args.includeQuotaInTx` on any branch —
//     quota check (:154-159) is unconditional on
//     `dailyLimitBytes !== null`, reservation (:160-165) unconditional.
//   This file proves that behaviorally (not just by grep): the SAME
//   admit/settle/recoverLease sequences run under flag ∈ {true, false,
//   absent} against fresh owners and must produce IDENTICAL results and
//   snapshots — including the slice-3b exact-limit boundary
//   (occupied = delivered+reserved+uncertain; occupancy == limit admits,
//   limit+1 rejects whole). If any cell ever differs, the field is LIVE
//   on that path: this file fails, and the divergent cell must be
//   re-pinned as actual semantics (flagged), not silently adjusted.
//
// CHARACTERIZATION (actual current code, pinned — NOT spec intent):
//   The quota check/settle/recover arithmetic below is slice-3b/4
//   behavior (see owner-media-admission.spec.ts); slice 88 only varies
//   the flag. Deterministic: fixed nowMs, no sleeps, s88-unique owners.
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";

type GrantStatus = "ACTIVE" | "EXPIRED" | "REVOKED" | "SUSPENDED";

type AdmitArgs = {
  grantId: string;
  streamId: string;
  expectedBytes: number;
  fileSizeBytes: number;
  grantStatus: GrantStatus;
  // Optional locally so the `absent` cell can omit the key entirely at
  // runtime (DO type requires it; the DO never reads it — see header).
  includeQuotaInTx?: boolean;
  utcDate: string;
  forceRollback: boolean;
  dailyLimitBytes: number | null;
  accessType: "DASHBOARD_PREVIEW" | "PROVIDER_FETCH";
  mediaId: string;
  maxDashboardStreamsPerUser: number;
  maxDashboardStreamsPerMedia: number;
  nowMs?: number;
  leaseTtlMs?: number;
  maxStreamDurationMs?: number;
};

type AdmitResult = { status: "ADMITTED" | "REJECTED"; reason?: string; reservationId?: string; usageRevision?: number };
type Snapshot = {
  activeRows: number;
  settledMarkers: number;
  usageRow: { date: string; revision: number; reservedBytes: number; deliveredBytes: number; uncertainBytes: number } | null;
};

type DOStub = {
  admit(args: AdmitArgs): Promise<AdmitResult>;
  snapshot(): Promise<Snapshot>;
  settle(streamId: string, enqueuedBytes: number, nowMs?: number): Promise<{ status: "SETTLED" | "ALREADY_SETTLED"; deliveredBytes?: number }>;
  recoverLease(streamId: string, nowMs?: number): Promise<{ status: "UNCERTAIN" | "ALREADY_SETTLED" | "TOO_EARLY"; uncertainBytes?: number }>;
};

function owner(name: string): DOStub {
  return (env as unknown as { OWNER_MEDIA: { getByName(n: string): unknown } }).OWNER_MEDIA.getByName(name) as unknown as DOStub;
}

const DAY = "2026-12-08";
const T0 = 1_760_000_000_000;

const FLAGS = [true, false, "absent"] as const;
type Flag = (typeof FLAGS)[number];
const flagLabel = (f: Flag): string => (f === "absent" ? "absent" : String(f));

function makeArgs(streamId: string, flag: Flag, over: Partial<AdmitArgs> = {}): AdmitArgs {
  const a: AdmitArgs = {
    grantId: "grant-s88",
    streamId,
    expectedBytes: 100,
    fileSizeBytes: 100_000,
    grantStatus: "ACTIVE",
    utcDate: DAY,
    forceRollback: false,
    dailyLimitBytes: 1000,
    accessType: "PROVIDER_FETCH",
    mediaId: "media-s88",
    maxDashboardStreamsPerUser: 10,
    maxDashboardStreamsPerMedia: 10,
    nowMs: T0,
    leaseTtlMs: 60_000,
    maxStreamDurationMs: 30_000,
  };
  if (flag !== "absent") a.includeQuotaInTx = flag;
  Object.assign(a, over);
  return a;
}

// --- Normalized views (RPC results may carry undefined keys; normalize
// so cross-flag equality compares semantics, not key presence). ---
function normResult(r: AdmitResult) {
  return { status: r.status, reason: r.reason ?? null, reservationId: r.reservationId ?? null, usageRevision: r.usageRevision ?? null };
}
function normSnap(s: Snapshot) {
  return {
    activeRows: s.activeRows,
    settledMarkers: s.settledMarkers,
    usageRow: s.usageRow ? { ...s.usageRow } : null,
  };
}

// --- Shared sequences: identical streamIds/bytes across flags (owners
// differ, so no cross-flag collision). Each sequence returns normalized
// results + snapshots in call order. ---

async function boundarySequence(stub: DOStub, flag: Flag) {
  const a1 = await stub.admit(makeArgs("s88-b1", flag, { expectedBytes: 600 }));
  const a2 = await stub.admit(makeArgs("s88-b2", flag, { expectedBytes: 400 })); // occupied == 1000 == limit
  const snapExact = await stub.snapshot();
  const a3 = await stub.admit(makeArgs("s88-b3", flag, { expectedBytes: 1 })); // limit + 1 -> rejected whole
  const snapFinal = await stub.snapshot();
  return {
    results: [normResult(a1), normResult(a2), normResult(a3)],
    snapExact: normSnap(snapExact),
    snapFinal: normSnap(snapFinal),
  };
}

async function settleSequence(stub: DOStub, flag: Flag) {
  const a1 = await stub.admit(makeArgs("s88-s1", flag, { expectedBytes: 500 }));
  const settled = await stub.settle("s88-s1", 120);
  const snapAfterSettle = await stub.snapshot();
  const a2 = await stub.admit(makeArgs("s88-s2", flag, { expectedBytes: 880 })); // delivered 120 + 880 == limit
  const a3 = await stub.admit(makeArgs("s88-s3", flag, { expectedBytes: 1 }));
  const snapFinal = await stub.snapshot();
  return {
    results: [normResult(a1), normResult(a2), normResult(a3)],
    settled: { status: settled.status, deliveredBytes: settled.deliveredBytes ?? null },
    snapAfterSettle: normSnap(snapAfterSettle),
    snapFinal: normSnap(snapFinal),
  };
}

async function recoverSequence(stub: DOStub, flag: Flag) {
  const a1 = await stub.admit(makeArgs("s88-r1", flag, { expectedBytes: 500 }));
  const recovered = await stub.recoverLease("s88-r1", T0 + 60_001); // past the 60s lease deadline
  const snapAfterRecover = await stub.snapshot();
  const a2 = await stub.admit(makeArgs("s88-r2", flag, { expectedBytes: 500 })); // uncertain 500 + 500 == limit
  const a3 = await stub.admit(makeArgs("s88-r3", flag, { expectedBytes: 1 }));
  const snapFinal = await stub.snapshot();
  return {
    results: [normResult(a1), normResult(a2), normResult(a3)],
    recovered: { status: recovered.status, uncertainBytes: recovered.uncertainBytes ?? null },
    snapAfterRecover: normSnap(snapAfterRecover),
    snapFinal: normSnap(snapFinal),
  };
}

describe("Slice 88 — CHARACTERIZATION: includeQuotaInTx has no observable effect on admit/settle/recoverLease", () => {
  for (const flag of FLAGS) {
    const label = flagLabel(flag);

    it(`CHARACTERIZATION [includeQuotaInTx=${label}] quota boundary: exact-limit admit, +1 rejected whole, no delta on reject`, async () => {
      const out = await boundarySequence(owner(`user:s88-${label}-boundary:owner`), flag);
      expect(out.results).toEqual([
        { status: "ADMITTED", reason: null, reservationId: "s88-b1", usageRevision: 1 },
        { status: "ADMITTED", reason: null, reservationId: "s88-b2", usageRevision: 2 },
        { status: "REJECTED", reason: "QUOTA_EXCEEDED", reservationId: null, usageRevision: null },
      ]);
      expect(out.snapExact).toEqual({
        activeRows: 2,
        settledMarkers: 0,
        usageRow: { date: DAY, revision: 2, reservedBytes: 1000, deliveredBytes: 0, uncertainBytes: 0 },
      });
      expect(out.snapFinal).toEqual(out.snapExact); // rejected admit changed nothing
    });

    it(`CHARACTERIZATION [includeQuotaInTx=${label}] settle accounting: reserved->delivered, delivered still occupies quota to the exact limit`, async () => {
      const out = await settleSequence(owner(`user:s88-${label}-settle:owner`), flag);
      expect(out.results).toEqual([
        { status: "ADMITTED", reason: null, reservationId: "s88-s1", usageRevision: 1 },
        { status: "ADMITTED", reason: null, reservationId: "s88-s2", usageRevision: 3 },
        { status: "REJECTED", reason: "QUOTA_EXCEEDED", reservationId: null, usageRevision: null },
      ]);
      expect(out.settled).toEqual({ status: "SETTLED", deliveredBytes: 120 });
      expect(out.snapAfterSettle).toEqual({
        activeRows: 0,
        settledMarkers: 1,
        usageRow: { date: DAY, revision: 2, reservedBytes: 0, deliveredBytes: 120, uncertainBytes: 0 },
      });
      expect(out.snapFinal).toEqual({
        activeRows: 1,
        settledMarkers: 1,
        usageRow: { date: DAY, revision: 3, reservedBytes: 880, deliveredBytes: 120, uncertainBytes: 0 },
      });
    });

    it(`CHARACTERIZATION [includeQuotaInTx=${label}] recoverLease UNCERTAIN accounting: full reservation reserved->uncertain, uncertain still occupies quota to the exact limit`, async () => {
      const out = await recoverSequence(owner(`user:s88-${label}-recover:owner`), flag);
      expect(out.results).toEqual([
        { status: "ADMITTED", reason: null, reservationId: "s88-r1", usageRevision: 1 },
        { status: "ADMITTED", reason: null, reservationId: "s88-r2", usageRevision: 3 },
        { status: "REJECTED", reason: "QUOTA_EXCEEDED", reservationId: null, usageRevision: null },
      ]);
      expect(out.recovered).toEqual({ status: "UNCERTAIN", uncertainBytes: 500 });
      expect(out.snapAfterRecover).toEqual({
        activeRows: 0,
        settledMarkers: 1,
        usageRow: { date: DAY, revision: 2, reservedBytes: 0, deliveredBytes: 0, uncertainBytes: 500 },
      });
      expect(out.snapFinal).toEqual({
        activeRows: 1,
        settledMarkers: 1,
        usageRow: { date: DAY, revision: 3, reservedBytes: 500, deliveredBytes: 0, uncertainBytes: 500 },
      });
    });
  }

  it("CHARACTERIZATION cross-flag equivalence: true, false, and absent produce byte-identical normalized outcomes on all three sequences", async () => {
    const runs = new Map<string, unknown>();
    for (const flag of FLAGS) {
      const label = flagLabel(flag);
      const boundary = await boundarySequence(owner(`user:s88-eq-${label}-boundary:owner`), flag);
      const settle = await settleSequence(owner(`user:s88-eq-${label}-settle:owner`), flag);
      const recover = await recoverSequence(owner(`user:s88-eq-${label}-recover:owner`), flag);
      runs.set(label, { boundary, settle, recover });
    }
    expect(runs.get("false")).toEqual(runs.get("true"));
    expect(runs.get("absent")).toEqual(runs.get("true"));
  });
});
