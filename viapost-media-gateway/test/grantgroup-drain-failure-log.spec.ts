// Slice 172 — GrantGroupDO.drainSettlementIntents raw console.error
// migration to the structured logger (Slice 165 Q4).
//
// Site under test (grant-group.ts drain loop catch):
//   PRE : console.error("[GrantGroupDO] settlement intent delivery
//         failed", intent.reservationId, e)   // raw Error leaks
//   POST: exactly one structured media.settlement.dispatcher_failed
//         event (EXISTING catalog name — byte-quota-service sibling
//         drain site), carrying reservationId + outcome +
//         errorCode = error NAME only (Slice 133 rule:
//         `e instanceof Error ? e.name : "unknown"`), tenantRef /
//         providerId normalized (`|| undefined`) from the intent.
//         NEVER e.message, NEVER stack.
//
// Caller contract preserved verbatim (Slice 136): failed++ per
// intent, loop continues to later intents, intent stays pending,
// seedAlarm runs when pending remains, {delivered, failed} returned.
//
// Harness: real GrantGroupDO via env.GRANT_GROUP (slice-96/132 idiom);
// the drain is invoked through runInDurableObject (slice-106 idiom)
// because drainSettlementIntents takes a deliver CALLBACK — a plain
// function cannot cross the DO RPC stub boundary, but the in-DO
// instance method accepts it directly. Console capture mirrors the
// structured-failure-logs / event-catalog captureAll idiom, rendering
// Error args by name+message+stack so a leaked sentinel is visible.
import { describe, it, expect, vi, afterEach } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { GrantGroupDO } from "../src/durable-objects/grant-group";
import type { GrantRecord } from "../src/types";

const SENTINEL = "s172-sentinel-message-must-never-leak";
const DAY = "2026-12-09";
const PENDING_RETRY_MS = 60_000;

interface IntentLike {
  reservationId: string;
  tenantId: string;
  utcDay: string;
  bytesForwarded: string;
  completion: string;
  providerId: string | null;
}

interface GroupApi {
  initGroup(g: number, v: number, s: number, m: number): Promise<void>;
  createGrant(gr: GrantRecord): Promise<{ status: string }>;
  recordSettlementIntent(args: {
    reservationId: string;
    tenantId: string;
    utcDay: string;
    bytesForwarded: string;
    completion: string;
    providerId?: string | null;
  }): Promise<{ decision: string }>;
  pendingSettlementIntents(): Promise<IntentLike[]>;
}

interface DrainApi {
  drainSettlementIntents(
    deliver: (intent: IntentLike) => Promise<void>,
  ): Promise<{ delivered: number; failed: number }>;
}

type Payload = Record<string, unknown>;
type Call = { method: "log" | "warn" | "error"; args: unknown[] };

function captureAll(): { calls: Call[]; payloads: Payload[]; stop: () => void } {
  const calls: Call[] = [];
  const payloads: Payload[] = [];
  const spies = (["log", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      calls.push({ method: m, args });
      for (const a of args) if (a && typeof a === "object") payloads.push(a as Payload);
    }),
  );
  return { calls, payloads, stop: () => spies.forEach((s) => s.mockRestore()) };
}
afterEach(() => vi.restoreAllMocks());

/** Render every captured arg the way a log sink would surface it —
 *  Error objects by name+message+stack, strings verbatim — so the
 *  sentinel-absence assertion covers the raw pre-fix shape too. */
function renderAll(calls: Call[]): string {
  return calls
    .flatMap((c) =>
      c.args.map((a) => {
        if (a instanceof Error) return `${a.name}:${a.message}:${a.stack ?? ""}`;
        if (typeof a === "string") return a;
        try {
          return JSON.stringify(a) ?? String(a);
        } catch {
          return String(a);
        }
      }),
    )
    .join("\n");
}

function byEvent(payloads: Payload[], event: string): Payload[] {
  return payloads.filter((p) => p.event === event);
}

let seat = 172000;

function grantRecord(fp: string, t: string): GrantRecord {
  return {
    requestFingerprint: fp,
    grantFingerprint: fp,
    uuid: fp,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    tenantId: t,
    mediaFileId: "m1",
    r2ObjectKey: "k",
    deliveryFileName: "v.mp4",
    fileSizeBytes: "104857600",
    contentType: "video/mp4",
    etag: null,
    accessMode: "DASHBOARD_PREVIEW",
    methods: ["GET"],
    deliveryId: "d1",
    generation: 1,
    policySnapshotCanonical: null,
    status: "ACTIVE",
    blockReason: null,
    updatedAt: Date.now(),
  };
}

async function fresh(suffix: string): Promise<{
  raw: DurableObjectStub<GrantGroupDO>;
  stub: GroupApi;
}> {
  seat++;
  const g = seat;
  const raw = env.GRANT_GROUP.getByName(`slice172-${suffix}-${g}`) as unknown as DurableObjectStub<GrantGroupDO>;
  const stub = raw as unknown as GroupApi;
  await stub.initGroup(g, 2, 0, 64);
  expect((await stub.createGrant(grantRecord(`fp172-${suffix}-${g}`, `tenant-grant-${suffix}`))).status).toBe("CREATED");
  return { raw, stub };
}

async function seedIntent(
  stub: GroupApi,
  args: { reservationId: string; tenantId: string; providerId?: string | null },
): Promise<void> {
  expect(
    (
      await stub.recordSettlementIntent({
        reservationId: args.reservationId,
        tenantId: args.tenantId,
        utcDay: DAY,
        bytesForwarded: "1000",
        completion: "COMPLETED",
        providerId: args.providerId ?? null,
      })
    ).decision,
  ).toBe("RECORDED");
}

async function peekAlarm(raw: DurableObjectStub<GrantGroupDO>): Promise<number | null> {
  return runInDurableObject(raw, async (_instance, state) => await state.storage.getAlarm());
}

async function deleteAlarm(raw: DurableObjectStub<GrantGroupDO>): Promise<void> {
  await runInDurableObject(raw, async (_instance, state) => await state.storage.deleteAlarm());
}

/** Invoke the real DO drain method in-DO with an in-isolate deliver
 *  callback; attempts are recorded inside the DO callback and returned. */
async function drainWith(
  raw: DurableObjectStub<GrantGroupDO>,
  shouldThrow: (reservationId: string) => unknown,
): Promise<{ result: { delivered: number; failed: number }; attempts: string[] }> {
  return runInDurableObject(raw, async (instance) => {
    const attempts: string[] = [];
    const result = await (instance as unknown as DrainApi).drainSettlementIntents(async (intent) => {
      attempts.push(intent.reservationId);
      const thrown = shouldThrow(intent.reservationId);
      if (thrown !== undefined) throw thrown;
    });
    return { result, attempts };
  });
}

describe("Slice 172: GrantGroupDO drain failure -> structured dispatcher_failed (name-only)", () => {
  it("(a) sentinel TypeError on first intent: exactly one structured event, sentinel absent everywhere, loop continues, {delivered:1, failed:1}, pending retained, alarm seeded", async () => {
    const { raw, stub } = await fresh("mixed");
    const bad = "s172-mixed-bad";
    const good = "s172-mixed-good";
    await seedIntent(stub, { reservationId: bad, tenantId: "tenant-s172-mixed", providerId: "provider-s172" });
    await seedIntent(stub, { reservationId: good, tenantId: "tenant-s172-mixed", providerId: null });
    // Prove the drain's own seedAlarm (not recordSettlementIntent's) is
    // what re-seeds: clear the alarm, then drain with a pending remainder.
    await deleteAlarm(raw);

    const cap = captureAll();
    let drained: { result: { delivered: number; failed: number }; attempts: string[] };
    const before = Date.now();
    try {
      drained = await drainWith(raw, (id) => (id === bad ? new TypeError(SENTINEL) : undefined));
    } finally {
      cap.stop();
    }
    const after = Date.now();

    // Caller contract unchanged: counts, loop continuation, retention.
    expect(drained.result).toEqual({ delivered: 1, failed: 1 });
    expect(drained.attempts).toEqual([bad, good]);
    expect((await stub.pendingSettlementIntents()).map((i) => i.reservationId)).toEqual([bad]);

    // Alarm path unchanged: pending remains -> seedAlarm(now+60s bracket).
    const alarm = await peekAlarm(raw);
    expect(alarm).not.toBeNull();
    expect(alarm as number).toBeGreaterThanOrEqual(before + PENDING_RETRY_MS);
    expect(alarm as number).toBeLessThanOrEqual(after + PENDING_RETRY_MS);

    // Sentinel absent from ALL captured output (rendered + serialized)
    // — checked FIRST so the pre-fix RED fails on the leak itself.
    expect(renderAll(cap.calls)).not.toContain(SENTINEL);
    expect(JSON.stringify(cap.payloads)).not.toContain(SENTINEL);
    expect(cap.calls.filter((c) => c.args.some((a) => typeof a === "string"))).toHaveLength(0);

    // Structured migration: exactly one cataloged event, name-only error.
    const events = byEvent(cap.payloads, "media.settlement.dispatcher_failed");
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe("SETTLEMENT_DISPATCHER_FAILED");
    expect(events[0].reservationId).toBe(bad);
    expect(events[0].tenantRef).toBe("tenant-s172-mixed");
    expect(events[0].providerId).toBe("provider-s172");
    expect(events[0].errorCode).toBe("TypeError");
    expect(events[0]).not.toHaveProperty("errorMessage");
    // Emitted at error level (logEvent("error", …) -> console.error).
    const emitCall = cap.calls.find((c) => c.args.some((a) => a && typeof a === "object" && (a as Payload).event === "media.settlement.dispatcher_failed"));
    expect(emitCall?.method).toBe("error");
  });

  it("(b) all deliveries succeed: {delivered:2, failed:0}, zero dispatcher_failed events, pending empty", async () => {
    const { raw, stub } = await fresh("ok");
    await seedIntent(stub, { reservationId: "s172-ok-1", tenantId: "tenant-s172-ok", providerId: "provider-s172-ok" });
    await seedIntent(stub, { reservationId: "s172-ok-2", tenantId: "tenant-s172-ok", providerId: null });

    const cap = captureAll();
    let drained: { result: { delivered: number; failed: number }; attempts: string[] };
    try {
      drained = await drainWith(raw, () => undefined);
    } finally {
      cap.stop();
    }

    expect(drained.result).toEqual({ delivered: 2, failed: 0 });
    expect(drained.attempts).toEqual(["s172-ok-1", "s172-ok-2"]);
    expect(await stub.pendingSettlementIntents()).toEqual([]);
    expect(byEvent(cap.payloads, "media.settlement.dispatcher_failed")).toHaveLength(0);
    expect(renderAll(cap.calls)).not.toContain(SENTINEL);
  });

  it("(c) non-Error throw + empty tenant/provider refs: errorCode 'unknown', tenantRef/providerId ABSENT, sentinel absent, {delivered:0, failed:1}, pending retained", async () => {
    const { raw, stub } = await fresh("unknown");
    const bad = "s172-unknown-bad";
    await seedIntent(stub, { reservationId: bad, tenantId: "", providerId: "" });

    const cap = captureAll();
    let drained: { result: { delivered: number; failed: number }; attempts: string[] };
    try {
      drained = await drainWith(raw, () => SENTINEL);
    } finally {
      cap.stop();
    }

    expect(drained.result).toEqual({ delivered: 0, failed: 1 });
    expect((await stub.pendingSettlementIntents()).map((i) => i.reservationId)).toEqual([bad]);

    // Sentinel absence FIRST (pre-fix RED fails on the leak itself).
    expect(renderAll(cap.calls)).not.toContain(SENTINEL);
    expect(JSON.stringify(cap.payloads)).not.toContain(SENTINEL);

    const events = byEvent(cap.payloads, "media.settlement.dispatcher_failed");
    expect(events).toHaveLength(1);
    expect(events[0].reservationId).toBe(bad);
    expect(events[0].errorCode).toBe("unknown");
    expect(events[0]).not.toHaveProperty("tenantRef");
    expect(events[0]).not.toHaveProperty("providerId");
    expect(events[0]).not.toHaveProperty("errorMessage");
  });
});
