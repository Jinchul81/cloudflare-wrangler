// Slice 106 — IdempotencyIndexDO alarm seeding (slice 98 Q2 latent defect).
//
// Audit (source: src/durable-objects/idempotency-index.ts, re-read this slice):
// - alarm() (:148-158 pre-fix) deletes FAILED rows with updated_at < now-7d, then
//   re-arms at earliest COMPLETED.expires_at+7d. COMPLETED/PENDING rows are never
//   deleted; PENDING is ignored by the alarm entirely.
// - setAlarm appears ONLY inside alarm() itself (slice 98 audit), so the FIRST
//   alarm is never seeded by claim/complete/markFailed and the FAILED purge is
//   unreachable. Seeding per alarm()'s own semantics therefore needs BOTH
//   candidates: FAILED purge due = earliest FAILED.updated_at+7d (the only due a
//   markFailed-only DO can offer), COMPLETED re-arm due = earliest
//   COMPLETED.expires_at+7d. Next due = min of the candidates that exist.
// - claim/complete/markFailed are single transactionSync ops (slice 98). The fix
//   seeds the alarm AFTER the tx commits (setAlarm is async, cannot run inside
//   transactionSync); a lost seed self-heals on the next mutating op. The tx
//   itself stays byte-for-byte the slice-98-pinned atomic op.
//
// Harness evidence (no invented APIs):
// - storage.getAlarm() peek via runInDurableObject(stub, (instance, state) => ...)
//   — slice 96 pattern (test/grant-group-recovery.spec.ts), typed in
//   node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts:23-30.
// - runDurableObjectAlarm(stub) — same .d.ts:37-39 ("Immediately runs and removes
//   the Durable Object pointed-to by stub's alarm if one is scheduled. Returns
//   true if an alarm ran"). Alarm FIRING is therefore reachable in this harness.
// - Backdating updated_at has no public API (slice 98), so purgeable-row setup
//   uses state.storage.sql.exec inside runInDurableObject (test-only storage
//   write; the purge itself is the real alarm()).
//
// RED expectation on pre-fix code: every alarm-seeding pin fails with
// getAlarm() === null after the state-changing op; the (d) pins are
// characterization pins that stay green before and after (throw paths seed
// nothing).
import { describe, it, expect } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type {
  ClaimResult,
  IdempotencyIndexDO,
  IndexRow,
} from "../src/durable-objects/idempotency-index";
import type { GatewayEnv } from "../src/config";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type Routing = { deliveryVersion: number; shardId: number; groupId: number; url: string };
type IdemStub = {
  claim(grantFingerprint: string, requestFingerprint: string, uuid: string, expiresAt: number): Promise<ClaimResult>;
  complete(grantFingerprint: string, routing: Routing): Promise<void>;
  markFailed(grantFingerprint: string): Promise<void>;
  get(grantFingerprint: string): Promise<IndexRow | null>;
};

const ROUTE: Routing = { deliveryVersion: 2, shardId: 3, groupId: 7, url: "https://media.viapost.net/tok-s106/file.mp4" };
const ROUTE_B: Routing = { deliveryVersion: 2, shardId: 4, groupId: 9, url: "https://media.viapost.net/tok-s106-b/file.mp4" };

function fresh(name: string): { raw: DurableObjectStub<IdempotencyIndexDO>; stub: IdemStub } {
  const e = env as unknown as GatewayEnv;
  const raw = e.IDEMPOTENCY_INDEX.getByName(name) as unknown as DurableObjectStub<IdempotencyIndexDO>;
  return { raw, stub: raw as unknown as IdemStub };
}

/** storage.getAlarm() peek via the slice-96 runInDurableObject seam. */
async function peekAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

/** Test-only: make a FAILED row purgeable (no public API can backdate updated_at). */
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

async function fireAlarm(raw: DurableObjectStub<IdempotencyIndexDO>): Promise<boolean> {
  return runDurableObjectAlarm(raw as unknown as DurableObjectStub);
}

describe("Slice 106 (a) — state-changing ops seed the alarm", () => {
  it("(a1) markFailed on a claimed key seeds alarm at FAILED.updated_at+7d (and claim alone seeds nothing: PENDING is not a candidate)", async () => {
    const { raw, stub } = fresh("s106-a1-markfailed-seeds");
    const fp = "fp-s106-a1";
    expect((await stub.claim(fp, "req-s106-a1", "uuid-s106-a1", Date.now() + 30 * DAY_MS)).status).toBe("CLAIMED");
    expect(await peekAlarm(raw)).toBeNull(); // PENDING-only DO offers no due yet

    const before = Date.now();
    await stub.markFailed(fp);
    const row = await stub.get(fp);
    expect(row?.state).toBe("FAILED");

    const alarm = await peekAlarm(raw);
    expect(alarm).not.toBeNull();
    expect(alarm).toBe((row as IndexRow).updatedAt + RETENTION_MS); // exact per alarm() purge semantics
    expect(alarm as number).toBeGreaterThan(before);
    expect(alarm as number).toBeLessThanOrEqual(Date.now() + RETENTION_MS);
  });

  it("(a2) complete on a claimed key seeds alarm at COMPLETED.expires_at+7d (alarm()'s own re-arm computation)", async () => {
    const { raw, stub } = fresh("s106-a2-complete-seeds");
    const fp = "fp-s106-a2";
    const expiresAt = Date.now() + 60_000;
    expect((await stub.claim(fp, "req-s106-a2", "uuid-s106-a2", expiresAt)).status).toBe("CLAIMED");
    expect(await peekAlarm(raw)).toBeNull();

    await stub.complete(fp, ROUTE);
    expect((await stub.get(fp))?.state).toBe("COMPLETED");

    const alarm = await peekAlarm(raw);
    expect(alarm).toBe(expiresAt + RETENTION_MS);
    expect(alarm as number).toBeGreaterThan(expiresAt);
  });
});

describe("Slice 106 (b) — repeat ops never postpone an earlier alarm", () => {
  it("(b1) a later computed due does not move an already-earlier alarm (guard: existing <= due keeps)", async () => {
    const { raw, stub } = fresh("s106-b1-no-postpone");
    const fp = "fp-s106-b1";
    const farExpiresAt = Date.now() + 30 * DAY_MS;
    await stub.claim(fp, "req-s106-b1", "uuid-s106-b1", farExpiresAt);
    await stub.markFailed(fp);
    const seeded = await peekAlarm(raw);
    expect(seeded).not.toBeNull(); // FAILED due ~= now+7d

    // FAILED->COMPLETED resurrection (slice 98 (e5) current semantics): the row's
    // computed due becomes farExpiresAt+7d (~now+37d). Without the guard this op's
    // seeding would postpone the purge alarm by ~30 days.
    await stub.complete(fp, ROUTE);
    expect((await stub.get(fp))?.state).toBe("COMPLETED");
    expect(await peekAlarm(raw)).toBe(seeded);
  });

  it("(b2) completing a second key with a later expiry leaves the first key's earlier alarm untouched", async () => {
    const { raw, stub } = fresh("s106-b2-earliest-wins");
    const expA = Date.now() + DAY_MS;
    const expB = Date.now() + 90 * DAY_MS;
    await stub.claim("fp-s106-b2-a", "req-s106-b2-a", "uuid-s106-b2-a", expA);
    await stub.complete("fp-s106-b2-a", ROUTE);
    const first = await peekAlarm(raw);
    expect(first).toBe(expA + RETENTION_MS);

    await stub.claim("fp-s106-b2-b", "req-s106-b2-b", "uuid-s106-b2-b", expB);
    await stub.complete("fp-s106-b2-b", ROUTE_B);
    expect(await peekAlarm(raw)).toBe(first);
  });
});

describe("Slice 106 (c) — alarm firing purges and reschedules/clears", () => {
  it("(c1) firing purges the aged FAILED row, keeps COMPLETED intact, reschedules at COMPLETED.expires_at+7d", async () => {
    const { raw, stub } = fresh("s106-c1-fire-purge-reschedule");
    const failedFp = "fp-s106-c1-failed";
    const doneFp = "fp-s106-c1-completed";
    const expB = Date.now() + DAY_MS;

    await stub.claim(failedFp, "req-s106-c1-f", "uuid-s106-c1-f", Date.now() + 30 * DAY_MS);
    await stub.markFailed(failedFp);
    await stub.claim(doneFp, "req-s106-c1-c", "uuid-s106-c1-c", expB);
    await stub.complete(doneFp, ROUTE);
    expect(await peekAlarm(raw)).not.toBeNull();

    await backdateUpdatedAt(raw, failedFp, Date.now() - RETENTION_MS - DAY_MS); // purgeable: older than 7d
    expect(await fireAlarm(raw)).toBe(true);

    expect(await stub.get(failedFp)).toBeNull(); // purged by the real alarm()
    const kept = await stub.get(doneFp);
    expect(kept?.state).toBe("COMPLETED"); // COMPLETED rows are never deleted by alarm()
    expect(await peekAlarm(raw)).toBe(expB + RETENTION_MS); // rescheduled per alarm()'s computation
  });

  it("(c2) firing with only a purgeable FAILED row clears the alarm (no candidates remain)", async () => {
    const { raw, stub } = fresh("s106-c2-fire-clears");
    const fp = "fp-s106-c2";
    await stub.claim(fp, "req-s106-c2", "uuid-s106-c2", Date.now() + 30 * DAY_MS);
    await stub.markFailed(fp);
    expect(await peekAlarm(raw)).not.toBeNull();

    await backdateUpdatedAt(raw, fp, Date.now() - RETENTION_MS - DAY_MS);
    expect(await fireAlarm(raw)).toBe(true);

    expect(await stub.get(fp)).toBeNull();
    expect(await peekAlarm(raw)).toBeNull();
  });

  it("(c3) firing purges the aged FAILED row but reschedules at the surviving young FAILED row's due", async () => {
    const { raw, stub } = fresh("s106-c3-fire-reschedules-failed");
    const oldFp = "fp-s106-c3-old";
    const youngFp = "fp-s106-c3-young";
    await stub.claim(oldFp, "req-s106-c3-o", "uuid-s106-c3-o", Date.now() + 30 * DAY_MS);
    await stub.markFailed(oldFp);
    await stub.claim(youngFp, "req-s106-c3-y", "uuid-s106-c3-y", Date.now() + 30 * DAY_MS);
    await stub.markFailed(youngFp);
    const young = await stub.get(youngFp);
    expect(young?.state).toBe("FAILED");

    await backdateUpdatedAt(raw, oldFp, Date.now() - RETENTION_MS - DAY_MS);
    expect(await fireAlarm(raw)).toBe(true);

    expect(await stub.get(oldFp)).toBeNull();
    expect((await stub.get(youngFp))?.state).toBe("FAILED"); // too young to purge
    expect(await peekAlarm(raw)).toBe((young as IndexRow).updatedAt + RETENTION_MS);
  });
});

describe("Slice 106 (d) — failed ops seed nothing (characterization, green pre/post fix)", () => {
  it("(d1) complete on an unknown key throws and leaves no row and no alarm", async () => {
    const { raw, stub } = fresh("s106-d1-failed-complete-no-seed");
    const fp = "fp-s106-d1";
    const [settled] = await Promise.allSettled([stub.complete(fp, ROUTE)]);
    expect(settled.status).toBe("rejected");
    if (settled.status === "rejected") {
      expect(String(settled.reason)).toMatch(/idempotency row missing on complete/);
    }
    expect(await stub.get(fp)).toBeNull();
    expect(await peekAlarm(raw)).toBeNull();
  });

  it("(d2) a mismatched second complete throws and does not move the seeded alarm", async () => {
    const { raw, stub } = fresh("s106-d2-mismatch-no-seed");
    const fp = "fp-s106-d2";
    const expiresAt = Date.now() + 60_000;
    await stub.claim(fp, "req-s106-d2", "uuid-s106-d2", expiresAt);
    await stub.complete(fp, ROUTE);
    const seeded = await peekAlarm(raw);
    expect(seeded).toBe(expiresAt + RETENTION_MS);

    const [settled] = await Promise.allSettled([stub.complete(fp, ROUTE_B)]);
    expect(settled.status).toBe("rejected");
    if (settled.status === "rejected") {
      expect(String(settled.reason)).toMatch(/completed routing mismatch/);
    }
    expect(await peekAlarm(raw)).toBe(seeded);
  });
});
