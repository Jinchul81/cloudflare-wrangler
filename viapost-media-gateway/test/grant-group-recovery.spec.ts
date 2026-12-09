// Slice 96: GrantGroupDO snapshot+journal recovery EQUIVALENCE pins.
//
// What is under pin: after the DO instance is torn down and a genuinely
// new instance is constructed over the same durable SQLite storage, the
// reconstructed in-memory grant map must be equivalent to the pre-eviction
// map — same records (JSON round-trip), same statuses, same fingerprint
// index. Recovery mechanism (src/durable-objects/grant-group.ts):
//   - constructor (L112-197): blockConcurrencyWhile creates the schema
//     tables, then recover() replays latest group_snapshot row + journal
//     entries with counter > snapshot_counter, ascending, whole-record
//     payloads, last-writer-wins per grantFingerprint (L738-766).
//   - mutate() (L881-893): every grant mutation increments global_counter,
//     appends one group_journal row (full-record JSON), and every 64th
//     mutation snapshots the whole map and compacts the journal (L858-873).
//
// HARNESS FIDELITY (stated honestly): these pins use the strongest
// reconstruction deterministically reachable in this harness —
// `evictDurableObject` from cloudflare:test (installed
// @cloudflare/vitest-plugin types, cloudflare-test.d.ts:69-72: graceful
// teardown, in-memory state discarded, durable storage preserved), after
// which the next RPC constructs a NEW GrantGroupDO instance whose
// constructor recovery path runs before any RPC is served. Neither
// recover() nor initGroup() is called after eviction in pins (a)-(e), so
// equivalence can only come from constructor snapshot+journal replay.
// This is NOT a persistent-storage Miniflare restart (no new Miniflare
// process reloading the SQLite file from disk — slice57 §57B candidate
// (1), APIs UNVERIFIED there) and NOT production eviction proof. The
// pre-existing grant-group.spec.ts pins remain the same-instance
// recover() seam at lower fidelity; this file supersedes that fidelity
// for the cells below without claiming platform-level restart proof.
//
// Characterization labels: (a)-(d) pin actual == expected equivalence;
// (e) pins the known slice84 gap (lazy expiry flip in resolveGrant,
// L705-712, mutates memory WITHOUT journaling via mutate(), so replay
// restores ACTIVE) and deliberately does NOT fix it — the semantics are
// tied to the slice84 Q1 architect question (stored-record validation /
// flip durability placement). If a future slice journals the flip, pin
// (e)'s ACTIVE peek will fail and must be updated with that decision.
import { describe, it, expect } from "vitest";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

interface GroupStub {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  resolveGrant(f: string): Promise<GrantRecord | null>;
  setGrantStatus(f: string, status: string): Promise<boolean>;
  revokeGrant(f: string): Promise<boolean>;
  recover(): Promise<void>;
}

let groupCounter = 900960;
function nextGroupId(): number {
  groupCounter += 1;
  return groupCounter;
}

/** Fully-populated record so JSON round-trip equality is meaningful. */
function grant(fingerprint: string, overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    requestFingerprint: `req-${fingerprint}`,
    grantFingerprint: fingerprint,
    uuid: "550e8400-e29b-41d4-a716-446655449609",
    expiresAt: "2099-01-01T00:00:00.000Z",
    tenantId: "tenant-slice96",
    providerId: "provider-slice96",
    providerByteBudget: "1048576",
    authenticatedUserId: "user-slice96",
    mediaFileId: "media-slice96",
    r2ObjectKey: "user/t/slice96.mp4",
    deliveryFileName: "slice96.mp4",
    fileSizeBytes: "1048576",
    contentType: "video/mp4",
    etag: '"etag-slice96"',
    accessMode: "PROVIDER_FETCH",
    methods: ["GET", "HEAD"],
    deliveryId: "delivery-slice96",
    generation: 7,
    policySnapshotCanonical: '{"providerGrantTtlSeconds":7200}',
    status: "ACTIVE",
    blockReason: null,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

/** Deep JSON clone: the exact value sent over RPC / journaled. */
function sentClone(record: GrantRecord): GrantRecord {
  return JSON.parse(JSON.stringify(record)) as GrantRecord;
}

async function freshGroup(name: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupStub }> {
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = raw as unknown as GroupStub;
  await stub.initGroup(nextGroupId(), 2, 0, 64);
  return { raw, stub };
}

/**
 * TRUE instance teardown (see header fidelity note): evicts the running
 * instance; the returned stub's next RPC constructs a new instance and
 * runs constructor recovery. Re-acquires by name so no stale stub is used.
 */
async function evictAndReacquire(name: string): Promise<{ raw: DurableObjectStub<GrantGroupDO>; stub: GroupStub }> {
  const rawBefore = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  await evictDurableObject(rawBefore);
  const raw = env.GRANT_GROUP.getByName(name) as unknown as DurableObjectStub<GrantGroupDO>;
  return { raw, stub: raw as unknown as GroupStub };
}

describe("Slice 96 GrantGroupDO reconstruction equivalence (evict -> new instance -> constructor recovery)", () => {
  it("[RECONSTRUCT-EQUIVALENT] (a) create -> evict -> resolveGrant returns the identical record after reconstruction", async () => {
    const name = "slice96-a";
    let { stub } = await freshGroup(name);
    const record = grant("s96-a");
    const expected = sentClone(record);
    expect((await stub.createGrant(record)).status).toBe("CREATED");

    // Tear the instance down; NO initGroup()/recover() after this point.
    ({ stub } = await evictAndReacquire(name));

    const found = await stub.resolveGrant("s96-a");
    // Byte-equal fields via JSON round-trip: toEqual over the clone sent
    // at create time, including generation/provider/policy fields.
    expect(found).toEqual(expected);
    expect(found?.generation).toBe(7);
    expect(found?.grantFingerprint).toBe("s96-a");
    expect(await stub.resolveGrant("s96-absent")).toBeNull();
  });

  it("[RECONSTRUCT-EQUIVALENT] (b) create -> setGrantStatus REVOKED -> evict -> reconstructed status is REVOKED (transition replays)", async () => {
    const name = "slice96-b";
    let { stub } = await freshGroup(name);
    const record = grant("s96-b");
    expect((await stub.createGrant(record)).status).toBe("CREATED");
    expect(await stub.setGrantStatus("s96-b", "REVOKED")).toBe(true);

    ({ stub } = await evictAndReacquire(name));

    const found = await stub.resolveGrant("s96-b");
    expect(found?.status).toBe("REVOKED");
    // All non-transition fields survive the journaled transition verbatim;
    // updatedAt is restamped by setGrantStatus (not asserted equal).
    expect(found).toEqual({ ...sentClone(record), status: "REVOKED", updatedAt: found?.updatedAt });
    expect(found?.updatedAt).toBeGreaterThanOrEqual(record.updatedAt);
  });

  it("[RECONSTRUCT-FINGERPRINT-INDEX] (c) duplicate fingerprint semantics preserved after reconstruction: same requestFingerprint -> EXISTS, different -> CONFLICT, original retained", async () => {
    const name = "slice96-c";
    let { stub } = await freshGroup(name);
    const record = grant("s96-c");
    const expected = sentClone(record);
    expect((await stub.createGrant(record)).status).toBe("CREATED");

    ({ stub } = await evictAndReacquire(name));

    // createGrant consults only the in-memory map (no recover() call):
    // EXISTS/CONFLICT here prove the fingerprint index was rebuilt by
    // constructor replay — an empty map would answer CREATED instead.
    expect((await stub.createGrant({ ...record })).status).toBe("EXISTS");
    expect((await stub.createGrant({ ...record, requestFingerprint: "req-other", tenantId: "tenant-other" })).status).toBe("CONFLICT");
    expect(await stub.resolveGrant("s96-c")).toEqual(expected);
  });

  it("[RECONSTRUCT-EQUIVALENT] (d) multiple grants with interleaved transitions replay to the same final map after reconstruction", async () => {
    const name = "slice96-d";
    let { stub } = await freshGroup(name);
    const a = grant("s96-d-a");
    const b = grant("s96-d-b");
    const c = grant("s96-d-c");

    // Interleave creates and transitions so journal order is
    // create A, create B, A->REVOKED, create C, B->SUSPENDED, A->REVOKED
    // (last-writer-wins per fingerprint is exercised on A).
    expect((await stub.createGrant(a)).status).toBe("CREATED");
    expect((await stub.createGrant(b)).status).toBe("CREATED");
    expect(await stub.setGrantStatus("s96-d-a", "REVOKED")).toBe(true);
    expect((await stub.createGrant(c)).status).toBe("CREATED");
    expect(await stub.setGrantStatus("s96-d-b", "SUSPENDED")).toBe(true);
    expect(await stub.revokeGrant("s96-d-a")).toBe(true);

    // Pre-eviction final map (deep-cloned via JSON, updatedAt included).
    const expectedA = sentClone((await stub.resolveGrant("s96-d-a")) as GrantRecord);
    const expectedB = sentClone((await stub.resolveGrant("s96-d-b")) as GrantRecord);
    const expectedC = sentClone((await stub.resolveGrant("s96-d-c")) as GrantRecord);
    expect(expectedA.status).toBe("REVOKED");
    expect(expectedB.status).toBe("SUSPENDED");
    expect(expectedC.status).toBe("ACTIVE");

    ({ stub } = await evictAndReacquire(name));

    expect(await stub.resolveGrant("s96-d-a")).toEqual(expectedA);
    expect(await stub.resolveGrant("s96-d-b")).toEqual(expectedB);
    expect(await stub.resolveGrant("s96-d-c")).toEqual(expectedC);
    expect(await stub.resolveGrant("s96-d-elsewhere")).toBeNull();
  });

  it("[KNOWN-GAP slice84-Q1] (e) past-expiry stored ACTIVE grant: reconstruction restores ACTIVE (lazy resolveGrant flip is not journaled), resolve flips to EXPIRED again — repeatable across evictions", async () => {
    const name = "slice96-e";
    let { raw, stub } = await freshGroup(name);
    const record = grant("s96-e", { expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await stub.createGrant(record)).status).toBe("CREATED");
    // Pre-eviction: resolveGrant's lazy flip (grant-group.ts:708-710)
    // sets EXPIRED in memory only — no mutate(), no journal row.
    expect((await stub.resolveGrant("s96-e"))?.status).toBe("EXPIRED");

    ({ raw, stub } = await evictAndReacquire(name));

    // Peek at the reconstructed in-memory map BEFORE any resolveGrant can
    // re-flip it: runInDurableObject constructs the new instance (running
    // constructor recovery) and hands us the live instance. The stored
    // journal payload still says ACTIVE, so replay restores ACTIVE.
    const storedStatus = await runInDurableObject(raw, (instance) => {
      const grants = (instance as unknown as { grants: Map<string, GrantRecord> }).grants;
      return grants.get("s96-e")?.status ?? null;
    });
    expect(storedStatus).toBe("ACTIVE");
    // Externally resolveGrant then flips it again — the slice84 behavior.
    expect((await stub.resolveGrant("s96-e"))?.status).toBe("EXPIRED");

    // Repeatable: a second eviction loses the in-memory flip again.
    ({ raw } = await evictAndReacquire(name));
    const storedStatus2 = await runInDurableObject(raw, (instance) => {
      const grants = (instance as unknown as { grants: Map<string, GrantRecord> }).grants;
      return grants.get("s96-e")?.status ?? null;
    });
    expect(storedStatus2).toBe("ACTIVE");
  });
});
