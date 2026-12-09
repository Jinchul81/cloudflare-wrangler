// Slice 101: ShardAllocatorDO allocation CHARACTERIZATION pins.
//
// Audit summary (src/durable-objects/shard-allocator.ts, re-read slice 101):
//   - Allocation model: one DO instance per (deliveryVersion, shard), named
//     `v${version}:s${shardId}` by callers (grant-service.ts:91,
//     byte-quota-service.ts:368). It does NOT allocate shards and has NO
//     tenant/user keying: tenantId/authenticatedUserId live only inside the
//     opaque GrantRecord JSON the caller stores. What it allocates is
//     sequential integer Group IDs inside a shard, starting at 0, from a
//     singleton allocator_state row (next_group_id / current_group_id /
//     high_watermark).
//   - Capacity model: dynamic growth, no finite pool and no exhaustion
//     error. Reservations fill the current group until
//     committed_count + reserved_count >= effectiveMax
//     (min(group.creation_max_grants, caller's maxGrants); production caller
//     passes maxGrantsPerGroup(env), default 64), then allocateGroup()
//     bumps next_group_id by 1 and installs the new group as current.
//     ReserveResult's GROUP_FULL/NOT_FOUND variants are never returned by
//     reserveGrant in current code.
//   - Atomicity: reserveGrant/commitGrant/abortGrant each run wholly in
//     one storage.transactionSync (shard-allocator.ts:55,91,106); DO input
//     gating serializes RPCs per instance. Lookups (getReservation,
//     getDebugState, listGroups) are read-through SQL with no tx.
//   - Release/reuse: abortGrant is the only release (PENDING -> FAILED,
//     reserved_count decremented once, FACT of the slot returned to the
//     CURRENT group only). Group IDs are never reused or decremented:
//     next_group_id/high_watermark are monotonic, and superseded groups
//     are never backfilled (allocation consults current_group_id only).
//   - Persistence (slice57 sibling inventory): SQLite read-through, like
//     UserAccessDO/IdempotencyIndexDO/TenantQuotaDO. No in-memory canonical
//     state: constructor CREATE TABLE IF NOT EXISTS (allocator_state,
//     reservations PK grant_fingerprint, groups PK group_id), every method
//     re-reads via storage.sql.exec. The (e) pin below therefore proves
//     reconstruction by evicting the instance (cloudflare:test
//     evictDurableObject, slice96 pattern): a NEW instance's constructor
//     re-creates-if-missing tables over preserved durable storage, and all
//     state must read back from SQL. Fidelity ceiling = plugin eviction in
//     one miniflare run, NOT a persistent-storage process restart.
//
// Labels: [CHARACTERIZATION] pins actual == source-derived expected. The
// commit-after-abort pin is [DEFECT]: commitGrant only special-cased
// COMMITTED, so committing a FAILED (aborted) reservation resurrected it
// AND decremented reserved_count a second time — stealing another live
// reservation's capacity slot (group over-admission: 3 grants in a max-2
// group, proven RED in slice 101 before the fix). Minimal fix in
// commitGrant: a FAILED reservation commits as CONFLICT (existing result
// vocabulary; grant-service already maps commit-CONFLICT to a client
// error) with no count movement.
import { describe, it, expect } from "vitest";
import { env, evictDurableObject } from "cloudflare:test";
import type { ShardAllocatorDO, ReserveResult } from "../src/durable-objects/shard-allocator";
import type { GrantRecord } from "../src/types";

interface AllocatorStub {
  reserveGrant(f: string, r: string, g: GrantRecord, m: number): Promise<ReserveResult>;
  commitGrant(f: string, r: string): Promise<{ status: string; groupId: number | null }>;
  abortGrant(f: string): Promise<{ status: string }>;
  getReservation(f: string): Promise<{ status: string; groupId: number | null; grant: GrantRecord | null } | null>;
  getDebugState(): Promise<{ nextGroupId: number; highWatermark: number; groups: number }>;
  listGroups(): Promise<number[]>;
}

function grant(fingerprint: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    requestFingerprint: fingerprint,
    grantFingerprint: fingerprint,
    uuid: "550e8400-e29b-41d4-a716-446655441011",
    expiresAt: "2099-01-01T00:00:00.000Z",
    tenantId: "tenant-slice101",
    mediaFileId: "media-101",
    r2ObjectKey: "user/t/slice101.mp4",
    deliveryFileName: "slice101.mp4",
    fileSizeBytes: "100",
    contentType: "video/mp4",
    etag: null,
    accessMode: "PROVIDER_FETCH",
    methods: ["GET"],
    deliveryId: "delivery-101",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function allocator(name: string): { raw: DurableObjectStub<ShardAllocatorDO>; stub: AllocatorStub } {
  const raw = env.SHARD_ALLOCATOR.getByName(name) as unknown as DurableObjectStub<ShardAllocatorDO>;
  return { raw, stub: raw as unknown as AllocatorStub };
}

function countByGroup(results: ReserveResult[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const r of results) {
    if (r.groupId === null) continue;
    counts.set(r.groupId, (counts.get(r.groupId) ?? 0) + 1);
  }
  return counts;
}

describe("Slice 101 ShardAllocatorDO allocation characterization", () => {
  it("[CHARACTERIZATION] (a) fresh state is empty; sequential distinct reserves fill groups to capacity then grow new groups (never GROUP_FULL)", async () => {
    const { stub } = allocator("slice101-seq");
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 0, highWatermark: 0, groups: 0 });
    expect(await stub.listGroups()).toEqual([]);

    const fps = ["s101-a1", "s101-a2", "s101-a3", "s101-a4", "s101-a5"];
    const results: ReserveResult[] = [];
    for (const fp of fps) results.push(await stub.reserveGrant(fp, fp, grant(fp), 2));

    // Sequential awaits: allocation order is code-guaranteed (current group
    // fills to capacity 2, then allocateGroup installs the next group).
    expect(results.map((r) => r.status)).toEqual(["RESERVED", "RESERVED", "RESERVED", "RESERVED", "RESERVED"]);
    expect(results.map((r) => r.groupId)).toEqual([0, 0, 1, 1, 2]);
    for (const [groupId, n] of countByGroup(results)) {
      expect(n).toBeLessThanOrEqual(2);
      expect(groupId).toBeGreaterThanOrEqual(0);
    }
    // Five distinct fingerprints -> five distinct PENDING reservations.
    for (let i = 0; i < fps.length; i++) {
      const row = await stub.getReservation(fps[i]);
      expect(row?.status).toBe("PENDING");
      expect(row?.groupId).toBe(results[i].groupId);
    }
    expect(await stub.listGroups()).toEqual([0, 1, 2]);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 3, highWatermark: 2, groups: 3 });
  });

  it("[CHARACTERIZATION] (b) concurrent distinct reserves via Promise.all: all succeed, no duplicate reservation, per-group counts exact (assignment order not pinned)", async () => {
    const { stub } = allocator("slice101-conc-distinct");
    const fps = Array.from({ length: 10 }, (_, i) => `s101-b${i}`);
    const results = await Promise.all(fps.map((fp) => stub.reserveGrant(fp, fp, grant(fp), 3)));

    expect(results.every((r) => r.status === "RESERVED" && r.groupId !== null)).toBe(true);
    // Which fingerprint lands in which group is scheduling-defined; counts are not.
    expect([...countByGroup(results).entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 1],
    ]);
    // Every fingerprint maps to exactly the group its own result reported.
    for (let i = 0; i < fps.length; i++) {
      const row = await stub.getReservation(fps[i]);
      expect(row?.status).toBe("PENDING");
      expect(row?.groupId).toBe(results[i].groupId);
    }
    expect(await stub.listGroups()).toEqual([0, 1, 2, 3]);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 4, highWatermark: 3, groups: 4 });
  });

  it("[CHARACTERIZATION] (b-dup) concurrent duplicate reserves (same fingerprint+request) collapse to exactly one RESERVED, rest EXISTS on the same group", async () => {
    const { stub } = allocator("slice101-conc-dup");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => stub.reserveGrant("s101-dup", "s101-dup", grant("s101-dup"), 64)),
    );
    expect(results.filter((r) => r.status === "RESERVED")).toHaveLength(1);
    expect(results.filter((r) => r.status === "EXISTS")).toHaveLength(5);
    expect(new Set(results.map((r) => r.groupId))).toEqual(new Set([0]));
    expect((await stub.getReservation("s101-dup"))?.status).toBe("PENDING");
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });
  });

  it("[CHARACTERIZATION] (c-current) abort frees a slot in the CURRENT group and the next reserve reuses that group's capacity (groupId pool unchanged)", async () => {
    const { stub } = allocator("slice101-release-current");
    expect((await stub.reserveGrant("s101-c1a", "s101-c1a", grant("s101-c1a"), 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-c1b", "s101-c1b", grant("s101-c1b"), 2)).groupId).toBe(0);
    expect((await stub.abortGrant("s101-c1a")).status).toBe("ABORTED");
    expect((await stub.getReservation("s101-c1a"))?.status).toBe("FAILED");

    // Freed slot is in the still-current group 0: next reserve lands there,
    // and only the reserve after that (group full again) grows group 1.
    expect((await stub.reserveGrant("s101-c1c", "s101-c1c", grant("s101-c1c"), 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-c1d", "s101-c1d", grant("s101-c1d"), 2)).groupId).toBe(1);
    // Watermark never rewound by the abort.
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 2, highWatermark: 1, groups: 2 });
    expect(await stub.listGroups()).toEqual([0, 1]);
  });

  it("[CHARACTERIZATION] (c-noncurrent) abort of a SUPERSEDED group's slot is not backfilled: allocation only ever considers the current group", async () => {
    const { stub } = allocator("slice101-release-stale");
    await stub.reserveGrant("s101-c2a", "s101-c2a", grant("s101-c2a"), 2);
    await stub.reserveGrant("s101-c2b", "s101-c2b", grant("s101-c2b"), 2);
    expect((await stub.reserveGrant("s101-c2c", "s101-c2c", grant("s101-c2c"), 2)).groupId).toBe(1);

    expect((await stub.abortGrant("s101-c2a")).status).toBe("ABORTED");
    // Group 0 now has a free slot, but current_group_id is 1: D joins group 1,
    // E grows group 2. Group 0's freed capacity is stranded forever.
    expect((await stub.reserveGrant("s101-c2d", "s101-c2d", grant("s101-c2d"), 2)).groupId).toBe(1);
    expect((await stub.reserveGrant("s101-c2e", "s101-c2e", grant("s101-c2e"), 2)).groupId).toBe(2);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 3, highWatermark: 2, groups: 3 });
  });

  it("[CHARACTERIZATION] (c-double) double-abort frees the slot exactly once; abort of unknown consumes nothing (follow-up reserves prove both)", async () => {
    const { stub } = allocator("slice101-double-abort");
    await stub.reserveGrant("s101-c3a", "s101-c3a", grant("s101-c3a"), 2);
    await stub.reserveGrant("s101-c3b", "s101-c3b", grant("s101-c3b"), 2);

    expect((await stub.abortGrant("s101-c3a")).status).toBe("ABORTED");
    // Second abort: status FAILED already, guarded no double-decrement, still ABORTED.
    expect((await stub.abortGrant("s101-c3a")).status).toBe("ABORTED");
    expect((await stub.getReservation("s101-c3a"))?.status).toBe("FAILED");

    expect((await stub.reserveGrant("s101-c3c", "s101-c3c", grant("s101-c3c"), 2)).groupId).toBe(0);
    // If the second abort had freed B's slot too, D would also fit group 0.
    expect((await stub.reserveGrant("s101-c3d", "s101-c3d", grant("s101-c3d"), 2)).groupId).toBe(1);

    expect((await stub.abortGrant("s101-c3-missing")).status).toBe("NOT_FOUND");
    // Unknown abort changed nothing: E still fits group 1's second slot.
    expect((await stub.reserveGrant("s101-c3e", "s101-c3e", grant("s101-c3e"), 2)).groupId).toBe(1);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 2, highWatermark: 1, groups: 2 });
  });

  it("[CHARACTERIZATION] (c-committed) abort of a COMMITTED reservation is ALREADY_COMMITTED and frees no capacity", async () => {
    const { stub } = allocator("slice101-abort-committed");
    await stub.reserveGrant("s101-c4a", "s101-c4a", grant("s101-c4a"), 2);
    await stub.reserveGrant("s101-c4b", "s101-c4b", grant("s101-c4b"), 2);
    expect((await stub.commitGrant("s101-c4a", "s101-c4a")).status).toBe("COMMITTED");

    expect((await stub.abortGrant("s101-c4a")).status).toBe("ALREADY_COMMITTED");
    expect((await stub.getReservation("s101-c4a"))?.status).toBe("COMMITTED");
    // Committed slot not freed: next reserve must grow group 1.
    expect((await stub.reserveGrant("s101-c4c", "s101-c4c", grant("s101-c4c"), 2)).groupId).toBe(1);
  });

  it("[DEFECT] (c-resurrect) commit after abort must NOT resurrect FAILED -> COMMITTED nor steal capacity (RED before fix: resurrected + double-decremented reserved_count)", async () => {
    const { stub } = allocator("slice101-commit-after-abort");
    await stub.reserveGrant("s101-c5a", "s101-c5a", grant("s101-c5a"), 2);
    expect((await stub.abortGrant("s101-c5a")).status).toBe("ABORTED");
    expect((await stub.getReservation("s101-c5a"))?.status).toBe("FAILED");

    // FAILED is terminal for commit: CONFLICT (existing vocabulary), no
    // resurrection, no reserved_count movement.
    const committed = await stub.commitGrant("s101-c5a", "s101-c5a");
    expect(committed.status).toBe("CONFLICT");
    expect(committed.groupId).toBe(0);
    expect((await stub.getReservation("s101-c5a"))?.status).toBe("FAILED");

    // Capacity accounting untouched by the rejected commit: the abort freed
    // exactly one slot, so B and C both fit group 0 and D grows group 1.
    // (Pre-fix RED: the resurrecting commit double-decremented reserved_count,
    // so C was pushed to group 1 with only B live in group 0 alongside the
    // phantom committed A.)
    expect((await stub.reserveGrant("s101-c5b", "s101-c5b", grant("s101-c5b"), 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-c5c", "s101-c5c", grant("s101-c5c"), 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-c5d", "s101-c5d", grant("s101-c5d"), 2)).groupId).toBe(1);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 2, highWatermark: 1, groups: 2 });
  });

  it("[CHARACTERIZATION] (d-unknown) commit/abort/getReservation of unknown fingerprints are no-write: NOT_FOUND/null, debug state untouched, follow-up reserve still group 0", async () => {
    const { stub } = allocator("slice101-unknown");
    const commit = await stub.commitGrant("s101-missing", "s101-missing");
    expect(commit).toEqual({ status: "NOT_FOUND", groupId: null });
    expect((await stub.abortGrant("s101-missing")).status).toBe("NOT_FOUND");
    expect(await stub.getReservation("s101-missing")).toBeNull();
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 0, highWatermark: 0, groups: 0 });
    expect(await stub.listGroups()).toEqual([]);

    const first = await stub.reserveGrant("s101-d1", "s101-d1", grant("s101-d1"), 2);
    expect(first.status).toBe("RESERVED");
    expect(first.groupId).toBe(0);
  });

  it("[CHARACTERIZATION] (d-conflict) reserve/commit with mismatched requestFingerprint -> CONFLICT, consume no slot and grow no group (follow-up reserves prove zero state change)", async () => {
    const { stub } = allocator("slice101-conflicts");
    const a = await stub.reserveGrant("s101-d2a", "req-a", grant("s101-d2a", { requestFingerprint: "req-a" }), 2);
    expect(a.status).toBe("RESERVED");
    expect(a.groupId).toBe(0);

    const reserveConflict = await stub.reserveGrant("s101-d2a", "req-other", grant("s101-d2a"), 2);
    expect(reserveConflict.status).toBe("CONFLICT");
    expect(reserveConflict.groupId).toBe(0);
    expect(reserveConflict.grant).toBeNull();

    const commitConflict = await stub.commitGrant("s101-d2a", "req-other");
    expect(commitConflict.status).toBe("CONFLICT");
    expect(commitConflict.groupId).toBe(0);
    expect((await stub.getReservation("s101-d2a"))?.status).toBe("PENDING");
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });

    // Neither conflict consumed group 0's second slot: B takes it, C grows.
    expect((await stub.reserveGrant("s101-d2b", "s101-d2b", grant("s101-d2b"), 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-d2c", "s101-d2c", grant("s101-d2c"), 2)).groupId).toBe(1);
  });

  it("[CHARACTERIZATION] (d-shape) no tenant/user validation or keying at the DO: empty-tenant/no-authenticated-user record reserves and is stored verbatim; same fingerprint in a differently-named allocator (another version/shard) is independent", async () => {
    const a = allocator("slice101-shape-a");
    const record = grant("s101-d3", { tenantId: "", authenticatedUserId: undefined });
    const reserved = await a.stub.reserveGrant("s101-d3", "s101-d3", record, 2);
    expect(reserved.status).toBe("RESERVED");
    expect(reserved.groupId).toBe(0);
    const stored = await a.stub.getReservation("s101-d3");
    expect(stored?.grant?.tenantId).toBe("");
    expect(stored?.grant?.authenticatedUserId).toBeUndefined();
    expect(stored?.grant?.grantFingerprint).toBe("s101-d3");

    // Production names are `v${version}:s${shardId}`: a different name is a
    // different allocator universe, even for the identical fingerprint.
    const b = allocator("slice101-shape-b");
    const other = await b.stub.reserveGrant("s101-d3", "s101-d3", record, 2);
    expect(other.status).toBe("RESERVED");
    expect(other.groupId).toBe(0);
    expect(await a.stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });
    expect(await b.stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });
  });

  it("[CHARACTERIZATION] (d-edge) degenerate maxGrants=0 is not rejected by the DO: every reserve grows a fresh group (production caller validates positive int before RPC)", async () => {
    const { stub } = allocator("slice101-max0");
    expect((await stub.reserveGrant("s101-d4a", "s101-d4a", grant("s101-d4a"), 0)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-d4b", "s101-d4b", grant("s101-d4b"), 0)).groupId).toBe(1);
    expect(await stub.listGroups()).toEqual([0, 1]);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 2, highWatermark: 1, groups: 2 });
  });

  it("[CHARACTERIZATION] (d-edge) empty-string fingerprints are not rejected by the DO (no runtime validation; caller contract is hex fingerprints)", async () => {
    const { stub } = allocator("slice101-empty-fp");
    const first = await stub.reserveGrant("", "", grant(""), 2);
    expect(first.status).toBe("RESERVED");
    expect(first.groupId).toBe(0);
    expect((await stub.getReservation(""))?.status).toBe("PENDING");
    const retry = await stub.reserveGrant("", "", grant(""), 2);
    expect(retry.status).toBe("EXISTS");
    expect(retry.groupId).toBe(0);
  });

  it("[RECONSTRUCT-EQUIVALENT] (e) evict -> new instance: watermark, groups, reservation statuses, stored grant JSON and capacity accounting all survive via SQLite read-through", async () => {
    const name = "slice101-reconstruct";
    let { raw, stub } = allocator(name);
    const recordA = grant("s101-ea");
    const recordB = grant("s101-eb");
    expect((await stub.reserveGrant("s101-ea", "s101-ea", recordA, 2)).groupId).toBe(0);
    expect((await stub.reserveGrant("s101-eb", "s101-eb", recordB, 2)).groupId).toBe(0);
    expect((await stub.commitGrant("s101-ea", "s101-ea")).status).toBe("COMMITTED");
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });

    // True instance teardown (slice96 pattern): next RPC constructs a NEW
    // ShardAllocatorDO over the preserved durable storage. No priming call
    // is made after eviction — reads below can only pass from SQL state.
    await evictDurableObject(raw);
    ({ stub } = allocator(name));

    expect(await stub.getDebugState()).toEqual({ nextGroupId: 1, highWatermark: 0, groups: 1 });
    expect(await stub.listGroups()).toEqual([0]);
    const aAfter = await stub.getReservation("s101-ea");
    expect(aAfter?.status).toBe("COMMITTED");
    expect(aAfter?.groupId).toBe(0);
    expect(aAfter?.grant).toEqual(JSON.parse(JSON.stringify(recordA)) as GrantRecord);
    const bAfter = await stub.getReservation("s101-eb");
    expect(bAfter?.status).toBe("PENDING");
    expect(bAfter?.groupId).toBe(0);

    // Reservation index survived: same request -> EXISTS, different -> CONFLICT.
    expect((await stub.reserveGrant("s101-ea", "s101-ea", recordA, 2)).status).toBe("EXISTS");
    expect((await stub.reserveGrant("s101-ea", "req-other", recordA, 2)).status).toBe("CONFLICT");
    // Capacity accounting survived: group 0 still full (1 committed + 1 reserved).
    expect((await stub.reserveGrant("s101-ec", "s101-ec", grant("s101-ec"), 2)).groupId).toBe(1);
    expect(await stub.getDebugState()).toEqual({ nextGroupId: 2, highWatermark: 1, groups: 2 });
  });
});
