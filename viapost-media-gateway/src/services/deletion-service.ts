// Deletion drain orchestration (Slice 234 Task 3 / Slice 248): the
// entrypoint-side cross-DO flows for the P0-20 D-R2 deletion contract,
// following the byte-quota-service template (DOs never call DOs — the
// facade MediaDeletionDO and the GrantGroupDOs are orchestrated only
// here). Begin = facade fence -> per-group installDeletionFence fan-out
// -> markFanoutComplete; DrainStatus = facade fenceStatus -> per-group
// drainStatusForMedia enumeration -> latchDrained; Finalize = validated
// passthrough to the facade (attestation parse is re-checked DO-side).
// The Worker never deletes R2 objects: the Backend owns physical
// deletion, this service only fences, enumerates, and latches evidence.
import type { GatewayEnv } from "../config";
import type { GrantGroupDO } from "../durable-objects/grant-group";
import type { MediaDeletionDO } from "../durable-objects/media-deletion";
import type {
  BeginDeletionResult,
  DrainStatusResult,
  FinalizeDeletionResult,
  GrantRoutingRef,
  LatchDrainedResult,
  MarkFanoutCompleteResult,
  MediaDeletionFenceStatus,
} from "../types";

type FacadeRpc = {
  beginDeletion(input: { deletionId: string; nowMs?: number }): Promise<BeginDeletionResult>;
  markFanoutComplete(input: { deletionId: string }): Promise<MarkFanoutCompleteResult>;
  fenceStatus(): Promise<MediaDeletionFenceStatus>;
  listGrantRegistrations(): Promise<GrantRoutingRef[]>;
  latchDrained(input: { deletionId: string; kind: "independence"; nowMs?: number }): Promise<LatchDrainedResult>;
  finalizeDeletion(input: { deletionId: string; deletedAt: string; nowMs?: number }): Promise<FinalizeDeletionResult>;
};

type GroupRpc = {
  installDeletionFence(input: {
    mediaId: string;
    deletionId: string;
    fenceGeneration: number;
    nowMs?: number;
  }): Promise<{ status: "INSTALLED" | "EXISTS" | "MISMATCH"; revokedCount: number }>;
  drainStatusForMedia(input: {
    mediaId: string;
    deletionId: string;
    nowMs?: number;
  }): Promise<{
    state: "DRAINED" | "PENDING" | "NO_FENCE" | "MISMATCH";
    blockingCount: number;
    terminalCount: number;
    nextBlockerDueAt: number | null;
  }>;
};

export type BeginDeletionFlowResult =
  | { kind: "ACK"; fenceGeneration: number; tombstoneInstalledAt: string }
  | { kind: "MISMATCH" }
  | { kind: "UPSTREAM_ERROR" };

function facadeStub(env: GatewayEnv, mediaId: string): FacadeRpc {
  const stub = env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as DurableObjectStub<MediaDeletionDO>;
  return stub as unknown as FacadeRpc;
}

function groupStub(env: GatewayEnv, routing: GrantRoutingRef): GroupRpc {
  const stub = env.GRANT_GROUP.getByName(
    `v${routing.deliveryVersion}:s${routing.shardId}:g${routing.groupId}`,
  ) as unknown as DurableObjectStub<GrantGroupDO>;
  return stub as unknown as GroupRpc;
}

/** Union of routings deduped by (deliveryVersion, shardId, groupId),
 *  sorted deterministically ascending so fan-out/enumeration order (and
 *  which group fails first) never depends on registration order. */
function dedupeSortRoutings(refs: readonly GrantRoutingRef[]): GrantRoutingRef[] {
  const byKey = new Map<string, GrantRoutingRef>();
  for (const ref of refs) {
    const key = `${ref.deliveryVersion}:${ref.shardId}:${ref.groupId}`;
    if (!byKey.has(key)) {
      byKey.set(key, { deliveryVersion: ref.deliveryVersion, shardId: ref.shardId, groupId: ref.groupId });
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.deliveryVersion - b.deliveryVersion || a.shardId - b.shardId || a.groupId - b.groupId,
  );
}

/**
 * W1 Begin flow: facade fence first (generation minted there), then
 * installDeletionFence per group over registrations UNION supplied
 * routings. Any throw — facade begin/list, group lookup/install, or the
 * fanout-complete mark — is UPSTREAM_ERROR and markFanoutComplete is
 * never reached on that path (a same-id retry resumes the fan-out
 * idempotently: groups return EXISTS). A group reporting MISMATCH is
 * likewise a fan-out failure (UPSTREAM_ERROR, no mark): the facade id
 * already matched, so the inconsistency is group-side state, not a
 * caller mismatch. All installed => markFanoutComplete => ACK echoing
 * the facade generation and the original tombstoneInstalledAt as ISO
 * (same-id re-Begin returns the originals).
 */
export async function beginDeletionFlow(
  env: GatewayEnv,
  input: { mediaId: string; deletionId: string; grantRoutings?: GrantRoutingRef[] },
): Promise<BeginDeletionFlowResult> {
  const facade = facadeStub(env, input.mediaId);
  let begun: BeginDeletionResult;
  try {
    begun = await facade.beginDeletion({ deletionId: input.deletionId });
  } catch {
    return { kind: "UPSTREAM_ERROR" };
  }
  if (begun.status === "MISMATCH") return { kind: "MISMATCH" };
  try {
    const registrations = await facade.listGrantRegistrations();
    const routes = dedupeSortRoutings([...registrations, ...(input.grantRoutings ?? [])]);
    for (const route of routes) {
      const installed = await groupStub(env, route).installDeletionFence({
        mediaId: input.mediaId,
        deletionId: input.deletionId,
        fenceGeneration: begun.fenceGeneration,
        nowMs: begun.tombstoneInstalledAt,
      });
      if (installed.status === "MISMATCH") return { kind: "UPSTREAM_ERROR" };
    }
    const marked = await facade.markFanoutComplete({ deletionId: input.deletionId });
    if (marked.status !== "MARKED") return { kind: "UPSTREAM_ERROR" };
  } catch {
    return { kind: "UPSTREAM_ERROR" };
  }
  return {
    kind: "ACK",
    fenceGeneration: begun.fenceGeneration,
    tombstoneInstalledAt: new Date(begun.tombstoneInstalledAt).toISOString(),
  };
}

async function completedFromLatch(
  facade: FacadeRpc,
  input: { deletionId: string; nowMs?: number },
  fenceGeneration: number,
): Promise<DrainStatusResult> {
  let latch: LatchDrainedResult;
  try {
    latch = await facade.latchDrained({ deletionId: input.deletionId, kind: "independence", nowMs: input.nowMs });
  } catch {
    return { kind: "PENDING", fenceGeneration };
  }
  if (
    (latch.status === "LATCHED" || latch.status === "ALREADY_LATCHED") &&
    latch.fenceGeneration !== null &&
    latch.evidenceSeq !== null &&
    latch.drainedAt !== null
  ) {
    return {
      kind: "COMPLETED",
      fenceGeneration: latch.fenceGeneration,
      evidence: {
        generation: latch.fenceGeneration,
        seq: latch.evidenceSeq,
        kind: "independence",
        drainedAt: new Date(latch.drainedAt).toISOString(),
      },
    };
  }
  return { kind: "PENDING", fenceGeneration };
}

/**
 * W2 DrainStatus flow. Facade fenceStatus: unfenced => NOT_FOUND; id
 * mismatch => MISMATCH; fanout incomplete => PENDING (even with zero
 * reservations — absence is not evidence). FINALIZED/DRAINED return the
 * latched COMPLETED via latchDrained's ALREADY_LATCHED stored
 * (seq, drainedAt). Otherwise every registered group is enumerated with
 * drainStatusForMedia in deterministic order: any throw, NO_FENCE,
 * MISMATCH, or PENDING degrades fail-closed to PENDING (the latch is
 * never taken on a group failure); all DRAINED (including zero groups)
 * => latchDrained => COMPLETED. A fenceStatus throw propagates (no
 * generation is known to report PENDING with; the HTTP layer maps it).
 */
export async function drainStatusFlow(
  env: GatewayEnv,
  input: { mediaId: string; deletionId: string; nowMs?: number },
): Promise<DrainStatusResult> {
  const facade = facadeStub(env, input.mediaId);
  const status = await facade.fenceStatus();
  if (!status.fenced) return { kind: "NOT_FOUND" };
  if (status.deletionId !== input.deletionId) return { kind: "MISMATCH" };
  const fenceGeneration = status.fenceGeneration ?? 0;
  if (!status.fanoutComplete) return { kind: "PENDING", fenceGeneration };
  if (status.state === "DRAINED" || status.state === "FINALIZED") {
    return completedFromLatch(facade, input, fenceGeneration);
  }
  let registrations: GrantRoutingRef[];
  try {
    registrations = await facade.listGrantRegistrations();
  } catch {
    return { kind: "PENDING", fenceGeneration };
  }
  for (const route of dedupeSortRoutings(registrations)) {
    let groupStatus: Awaited<ReturnType<GroupRpc["drainStatusForMedia"]>>;
    try {
      groupStatus = await groupStub(env, route).drainStatusForMedia({
        mediaId: input.mediaId,
        deletionId: input.deletionId,
        nowMs: input.nowMs,
      });
    } catch {
      return { kind: "PENDING", fenceGeneration };
    }
    if (groupStatus.state !== "DRAINED") return { kind: "PENDING", fenceGeneration };
  }
  return completedFromLatch(facade, input, fenceGeneration);
}

/**
 * W2b Finalize flow: validated passthrough to the facade finalizeDeletion
 * (the attestation parse and the NOT_FOUND -> MISMATCH ->
 * ALREADY_FINALIZED -> INVALID_ATTESTATION -> NOT_DRAINED precedence are
 * re-checked DO-side). The single normalization, per Task 3 cell 16: an
 * ALREADY_FINALIZED replay is mapped to FINALIZED (idempotent
 * redelivery); every other status passes through verbatim.
 */
export async function finalizeDeletionFlow(
  env: GatewayEnv,
  input: { mediaId: string; deletionId: string; deletedAt: string },
): Promise<FinalizeDeletionResult> {
  const result = await facadeStub(env, input.mediaId).finalizeDeletion({
    deletionId: input.deletionId,
    deletedAt: input.deletedAt,
  });
  if (result.status === "ALREADY_FINALIZED") return { status: "FINALIZED" };
  return result;
}
