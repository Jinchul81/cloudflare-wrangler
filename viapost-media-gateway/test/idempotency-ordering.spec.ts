// Slice 193 — IdempotencyIndexDO nextAlarmDue same-state multi-row
// ORDER BY direction pins (test-only; ZERO src changes).
//
// Provenance: characterization pins of the confirmed Slice 187 semantics
// (green pre/post the Slice 191 (state, updated_at) / (state, expires_at)
// indexes), written to pin ORDER BY direction. Slice 191's (191b) anchor
// and all of Slice 187's I1–I5 cells seed exactly ONE row per state, so
// `ORDER BY <timecol> ASC LIMIT 1` direction among multiple same-state
// candidates was entirely unpinned in IdempotencyIndexDO (the analogous
// ShardAllocatorDO ordering IS pinned by Slice 190b). Each cell below seeds
// TWO rows of the branch's state with different timecol values, deletes the
// alarm, and re-seeds via a production mutator, so the armed due can only
// come from the earliest same-state candidate — flipping ASC to DESC in
// either nextAlarmDue query must turn exactly that cell red.
//
// Harness: Slice 187/190/191 miniflare idiom — real DO via env namespace,
// alarm peek/delete via runInDurableObject, test-only SQL backdating of
// idempotency_index.updated_at (no production test hooks; no public API
// sets updated_at). Rows are always seeded via the production
// claim/complete/markFailed mutators; COMPLETED expires_at is pinned
// exactly via the production claim(expiresAt) argument.
import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type {
  ClaimResult,
  IdempotencyIndexDO,
  IndexRow,
} from "../src/durable-objects/idempotency-index";
import type { GatewayEnv } from "../src/config";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

type Routing = { deliveryVersion: number; shardId: number; groupId: number; url: string };
type IdemStub = {
  claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult>;
  complete(grantFingerprint: string, routing: Routing): Promise<void>;
  markFailed(grantFingerprint: string): Promise<void>;
  get(grantFingerprint: string): Promise<IndexRow | null>;
};

const ROUTE: Routing = { deliveryVersion: 2, shardId: 3, groupId: 7, url: "https://media.viapost.net/tok-s193/file.mp4" };

function fresh(name: string): { raw: DurableObjectStub<IdempotencyIndexDO>; stub: IdemStub } {
  const e = env as unknown as GatewayEnv;
  const raw = e.IDEMPOTENCY_INDEX.getByName(name) as unknown as DurableObjectStub<IdempotencyIndexDO>;
  return { raw, stub: raw as unknown as IdemStub };
}

/** storage.getAlarm() peek via the slice-187 runInDurableObject seam. */
async function peekAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function deleteAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => {
    await state.storage.deleteAlarm();
  });
}

/**
 * Test-only: set a row's updated_at to an exact instant (Slice 187/191
 * idiom — no public API can backdate updated_at). The row/state itself is
 * always created via the production claim/markFailed mutators.
 */
async function backdateUpdatedAt(
  raw: DurableObjectStub<IdempotencyIndexDO>,
  grantFingerprint: string,
  updatedAt: number,
): Promise<void> {
  await runInDurableObject(raw, (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE idempotency_index SET updated_at = ? WHERE grant_fingerprint = ?",
      updatedAt,
      grantFingerprint,
    );
  });
}

describe("Slice 193 — IdempotencyIndexDO same-state multi-row ORDER BY pins", () => {
  it("(193a) FAILED branch: two FAILED rows (base-6d, base-3d), no COMPLETED, lost alarm re-seeded via markFailed arms the EARLIER updated_at+7d (base+1d) exactly", async () => {
    const { raw, stub } = fresh("s193-failed-ordering");
    const base = Date.now();
    const olderFp = "fp-s193-a-older";
    const youngerFp = "fp-s193-a-younger";
    const olderUpdatedAt = base - 6 * DAY_MS; // due base+1d (young, future-due)
    const youngerUpdatedAt = base - 3 * DAY_MS; // due base+4d (young, future-due)

    // Seed both rows via the production mutators.
    expect((await stub.claim(olderFp, "req-s193-a-o", "uuid-s193-a-o", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(olderFp);
    expect((await stub.claim(youngerFp, "req-s193-a-y", "uuid-s193-a-y", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    await stub.markFailed(youngerFp);
    expect((await stub.get(olderFp))?.state).toBe("FAILED");
    expect((await stub.get(youngerFp))?.state).toBe("FAILED");

    // Pin both updated_at values to exact instants (test-only backdate).
    await backdateUpdatedAt(raw, olderFp, olderUpdatedAt);
    await backdateUpdatedAt(raw, youngerFp, youngerUpdatedAt);
    expect((await stub.get(olderFp))?.updatedAt).toBe(olderUpdatedAt);
    expect((await stub.get(youngerFp))?.updatedAt).toBe(youngerUpdatedAt);

    await deleteAlarm(raw); // lost alarm: the due below must come from seedAlarm()
    expect(await peekAlarm(raw)).toBeNull();

    // Re-seed via a production mutator: markFailed on the already-FAILED
    // older row is a no-op UPDATE (WHERE state = 'PENDING') that still runs
    // seedAlarm() post-tx (Slice 187 I1/I2 idiom), leaving both pinned
    // updated_at values unchanged.
    await stub.markFailed(olderFp);
    expect((await stub.get(olderFp))?.state).toBe("FAILED");
    expect((await stub.get(olderFp))?.updatedAt).toBe(olderUpdatedAt);
    expect((await stub.get(youngerFp))?.updatedAt).toBe(youngerUpdatedAt);

    // ORDER BY updated_at ASC LIMIT 1 must pick the older row:
    // due = (base-6d) + 7d = base+1d, not the younger row's base+4d.
    expect(await peekAlarm(raw)).toBe(olderUpdatedAt + WEEK_MS);
    expect(await peekAlarm(raw)).toBe(base + DAY_MS);
  });

  it("(193b) COMPLETED branch: two COMPLETED rows (expires_at base+1d, base+4d), no FAILED, lost alarm re-seeded via idempotent complete arms the EARLIER expires_at+7d (base+8d) exactly", async () => {
    const { raw, stub } = fresh("s193-completed-ordering");
    const base = Date.now();
    const earlierFp = "fp-s193-b-earlier";
    const laterFp = "fp-s193-b-later";
    const earlierExpiresAt = base + DAY_MS; // due base+8d (future-due)
    const laterExpiresAt = base + 4 * DAY_MS; // due base+11d (future-due)

    // Seed both rows via the production mutators; claim pins expires_at
    // exactly and complete() does not modify it.
    expect((await stub.claim(earlierFp, "req-s193-b-e", "uuid-s193-b-e", earlierExpiresAt)).status).toBe("CLAIMED");
    await stub.complete(earlierFp, ROUTE);
    expect((await stub.claim(laterFp, "req-s193-b-l", "uuid-s193-b-l", laterExpiresAt)).status).toBe("CLAIMED");
    await stub.complete(laterFp, ROUTE);
    expect((await stub.get(earlierFp))?.state).toBe("COMPLETED");
    expect((await stub.get(laterFp))?.state).toBe("COMPLETED");
    expect((await stub.get(earlierFp))?.expiresAt).toBe(earlierExpiresAt);
    expect((await stub.get(laterFp))?.expiresAt).toBe(laterExpiresAt);

    await deleteAlarm(raw); // lost alarm: the due below must come from seedAlarm()
    expect(await peekAlarm(raw)).toBeNull();

    // Re-seed via a production mutator: idempotent complete with the same
    // routing on the already-COMPLETED earlier row commits nothing new but
    // still runs seedAlarm() post-tx, leaving both expires_at values intact.
    await stub.complete(earlierFp, ROUTE);
    expect((await stub.get(earlierFp))?.state).toBe("COMPLETED");
    expect((await stub.get(earlierFp))?.expiresAt).toBe(earlierExpiresAt);
    expect((await stub.get(laterFp))?.expiresAt).toBe(laterExpiresAt);

    // ORDER BY expires_at ASC LIMIT 1 must pick the earlier row:
    // due = (base+1d) + 7d = base+8d, not the later row's base+11d.
    expect(await peekAlarm(raw)).toBe(earlierExpiresAt + WEEK_MS);
    expect(await peekAlarm(raw)).toBe(base + 8 * DAY_MS);
  });
});
