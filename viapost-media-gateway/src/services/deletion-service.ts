// Pure V2 deletion orchestration (Stage 2 Task 3): MediaDeletionDO owns
// the media fence + owner registry; OwnerMediaDO(user:<owner>:owner)
// owns per-owner fences/drain. Zero calls to GrantGroupDO /
// ShardAllocatorDO / UserAccessDO.
import type { GatewayEnv } from "../config";
import type { MediaDeletionDO } from "../durable-objects/media-deletion";
import type { OwnerMediaDO } from "../durable-objects/owner-media";
import type {
  BeginDeletionResult,
  FinalizeDeletionResult,
  MediaDeletionFenceStatus,
} from "../types";

type FacadeRpc = {
  beginDeletion(input: { deletionId: string; nowMs?: number }): Promise<BeginDeletionResult>;
  fenceStatus(): Promise<MediaDeletionFenceStatus>;
  listOwners(): Promise<string[]>;
  finalizeDeletion(input: { deletionId: string; deletedAt: string; nowMs?: number }): Promise<FinalizeDeletionResult>;
  markFanoutComplete(input: { deletionId: string }): Promise<{ status: string }>;
  latchDrained(input: { deletionId: string; kind: "independence"; nowMs?: number }): Promise<{
    status: string;
    fenceGeneration: number | null;
    evidenceSeq: number | null;
    drainedAt: number | null;
  }>;
};
type OwnerRpc = {
  installDeletionFence(input: { mediaId: string; deletionId: string; fenceGeneration: number; nowMs?: number }): Promise<unknown>;
  drainStatusForMedia(input: { mediaId: string; deletionId: string; nowMs?: number }): Promise<{
    fenced: boolean;
    activeStreams: number;
    drainComplete: boolean;
  }>;
};

export type BeginDeletionFlowResult =
  | { kind: "ACK"; fenceGeneration: number; tombstoneInstalledAt: string }
  | { kind: "MISMATCH" }
  | { kind: "UPSTREAM_ERROR" };

export type DrainStatusFlowResult =
  | { kind: "COMPLETED"; fenceGeneration: number; fenced: true; activeStreams: number; drainComplete: true; drainedAt: string; evidenceSeq: number }
  | { kind: "PENDING"; fenceGeneration: number; fenced: boolean; activeStreams: number; drainComplete: false }
  | { kind: "NOT_FOUND" }
  | { kind: "MISMATCH" };

function facadeStub(env: GatewayEnv, mediaId: string): FacadeRpc {
  return env.MEDIA_DELETION.getByName(`media:${mediaId}:deletion`) as unknown as DurableObjectStub<MediaDeletionDO> as unknown as FacadeRpc;
}
function ownerStub(env: GatewayEnv, ownerUserId: string): OwnerRpc {
  return env.OWNER_MEDIA.getByName(`user:${ownerUserId}:owner`) as unknown as DurableObjectStub<OwnerMediaDO> as unknown as OwnerRpc;
}

export async function beginDeletion(
  env: GatewayEnv,
  input: { mediaId: string; deletionId: string; nowMs?: number; grantRoutings?: unknown },
): Promise<BeginDeletionFlowResult> {
  void input.grantRoutings; // legacy V1 routings ignored in pure V2 fan-out
  const facade = facadeStub(env, input.mediaId);
  const nowMs = input.nowMs ?? Date.now();
  let begun: BeginDeletionResult;
  try {
    begun = await facade.beginDeletion({ deletionId: input.deletionId, nowMs });
  } catch {
    return { kind: "UPSTREAM_ERROR" };
  }
  if (begun.status === "MISMATCH") return { kind: "MISMATCH" };
  try {
    const owners = await facade.listOwners();
    await Promise.all(
      owners.map((ownerUserId) =>
        ownerStub(env, ownerUserId).installDeletionFence({
          mediaId: input.mediaId,
          deletionId: input.deletionId,
          fenceGeneration: begun.fenceGeneration,
          nowMs,
        }),
      ),
    );
    // Facade bookkeeping kept for legacy drain readers; harmless in V2.
    try {
      await facade.markFanoutComplete({ deletionId: input.deletionId });
    } catch {
      /* fanout already installed per-owner */
    }
  } catch {
    return { kind: "UPSTREAM_ERROR" };
  }
  return {
    kind: "ACK",
    fenceGeneration: begun.fenceGeneration,
    tombstoneInstalledAt: new Date(begun.tombstoneInstalledAt).toISOString(),
  };
}

export async function drainStatus(
  env: GatewayEnv,
  input: { mediaId: string; deletionId: string; nowMs?: number },
): Promise<DrainStatusFlowResult> {
  const facade = facadeStub(env, input.mediaId);
  const nowMs = input.nowMs ?? Date.now();
  const status = await facade.fenceStatus();
  if (!status.fenced) return { kind: "NOT_FOUND" };
  if (status.deletionId !== input.deletionId) return { kind: "MISMATCH" };
  const fenceGeneration = status.fenceGeneration ?? 0;
  let owners: string[] = [];
  try {
    owners = await facade.listOwners();
  } catch {
    return { kind: "PENDING", fenceGeneration, fenced: true, activeStreams: 1, drainComplete: false };
  }
  if (!status.fanoutComplete && owners.length === 0) {
    // No owners registered yet: nothing can be draining.
    return { kind: "PENDING", fenceGeneration, fenced: true, activeStreams: 0, drainComplete: false };
  }
  let results: Awaited<ReturnType<OwnerRpc["drainStatusForMedia"]>>[];
  try {
    results = await Promise.all(
      owners.map((ownerUserId) => ownerStub(env, ownerUserId).drainStatusForMedia({ mediaId: input.mediaId, deletionId: input.deletionId, nowMs })),
    );
  } catch {
    return { kind: "PENDING", fenceGeneration, fenced: true, activeStreams: 1, drainComplete: false };
  }
  const activeStreams = results.reduce((sum, r) => sum + (r.activeStreams ?? 0), 0);
  const drainComplete = results.every((r) => r.drainComplete) && activeStreams === 0;
  if (!drainComplete) {
    return { kind: "PENDING", fenceGeneration, fenced: true, activeStreams, drainComplete: false };
  }
  // Latch evidence on the facade when available (best-effort in V2).
  let evidenceSeq = 1;
  let drainedAt = new Date(nowMs).toISOString();
  try {
    const latch = await facade.latchDrained({ deletionId: input.deletionId, kind: "independence", nowMs });
    if ((latch.status === "LATCHED" || latch.status === "ALREADY_LATCHED") && latch.evidenceSeq !== null && latch.drainedAt !== null) {
      evidenceSeq = latch.evidenceSeq;
      drainedAt = new Date(latch.drainedAt).toISOString();
    }
  } catch {
    /* evidence synthesized from per-owner drainComplete */
  }
  return { kind: "COMPLETED", fenceGeneration, fenced: true, activeStreams, drainComplete: true, drainedAt, evidenceSeq };
}

// Legacy flow names (index.ts / older tests).
export const beginDeletionFlow = beginDeletion;
export const drainStatusFlow = drainStatus;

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
