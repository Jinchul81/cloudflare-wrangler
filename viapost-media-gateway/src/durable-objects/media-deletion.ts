// MediaDeletionDO — one per media (`media:{mediaId}:deletion`), the P0-20
// D-R2 deletion facade (Slice 234 T1). Owns the durable deletion fence row,
// fence-generation minting, grant registrations (media -> GrantGroupDO
// routing index), fanout-complete flag, the DRAINED latch, and the Finalize
// attestation guard. All state lives in SQLite; there are NO heap mirrors, so
// eviction/cold-start is a non-event — every RPC reads/writes SQL inside one
// transactionSync. This DO never calls other DOs (fan-out orchestration lives
// in the entrypoint-side deletion service, Task 3) and never touches R2:
// the Backend owns physical deletion; the Worker only fences and attests.
// The terminal fence row and registrations are retained indefinitely after
// FINALIZED (no GC path in this slice — Slice 234 OPEN_DECISION #2).
import { DurableObject } from "cloudflare:workers";
import type {
  BeginDeletionResult,
  DeletionFenceState,
  GrantRoutingRef,
  LatchDrainedResult,
  MarkFanoutCompleteResult,
  MediaDeletionFenceStatus,
  RegisterGrantResult,
  FinalizeDeletionResult,
} from "../types";

export interface RegisterGrantInput {
  grantFingerprint: string;
  grantUuid: string;
  deliveryVersion: number;
  shardId: number;
  groupId: number;
}

export interface BeginDeletionInput {
  deletionId: string;
  nowMs?: number;
}

export interface MarkFanoutCompleteInput {
  deletionId: string;
}

export interface LatchDrainedInput {
  deletionId: string;
  kind: "independence";
  nowMs?: number;
}

export interface FinalizeDeletionInput {
  deletionId: string;
  deletedAt: string;
  nowMs?: number;
}

interface FenceRow {
  id: number;
  media_id: string | null;
  deletion_id: string;
  state: DeletionFenceState;
  fence_generation: number;
  tombstone_installed_at: number;
  fanout_complete: number;
  evidence_seq: number;
  evidence_kind: string | null;
  drained_at: number | null;
  finalized_at: number | null;
}

interface RegistrationRow {
  grant_fingerprint: string;
  grant_uuid: string;
  delivery_version: number;
  shard_id: number;
  group_id: number;
}

export class MediaDeletionDO extends DurableObject<never> {
  private schemaReady = false;
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    // GrantGroupDO-style schema creation (no recovery needed: the facade
    // keeps no heap state, so there is nothing to replay).
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS deletion_fence (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          media_id TEXT,
          deletion_id TEXT NOT NULL,
          state TEXT NOT NULL,
          fence_generation INTEGER NOT NULL,
          tombstone_installed_at INTEGER NOT NULL,
          fanout_complete INTEGER NOT NULL DEFAULT 0,
          evidence_seq INTEGER NOT NULL DEFAULT 0,
          evidence_kind TEXT,
          drained_at INTEGER,
          finalized_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS grant_registrations (
          grant_fingerprint TEXT PRIMARY KEY,
          grant_uuid TEXT NOT NULL,
          delivery_version INTEGER NOT NULL,
          shard_id INTEGER NOT NULL,
          group_id INTEGER NOT NULL,
          registered_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_registrations_routing
          ON grant_registrations (delivery_version, shard_id, group_id);
        CREATE TABLE IF NOT EXISTS media_deletion_owners (
          owner_user_id TEXT PRIMARY KEY,
          registered_at_ms INTEGER NOT NULL
        );
      `);
      this.schemaReady = true;
    });
  }

  /** Media identity is implicit in the DO name (`media:{mediaId}:deletion`). */
  private mediaIdFromName(): string | null {
    const name = this.ctx.id.name;
    if (!name) return null;
    if (name.startsWith("media:") && name.endsWith(":deletion")) {
      return name.slice("media:".length, -":deletion".length);
    }
    return name;
  }

  private fenceRow(): FenceRow | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT * FROM deletion_fence WHERE id = 1")
      .toArray() as unknown as FenceRow[];
    return rows[0] ?? null;
  }

  private ensureOwnersSchema(): void {
    if (this.schemaReady) return;
    try {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS media_deletion_owners (owner_user_id TEXT PRIMARY KEY, registered_at_ms INTEGER NOT NULL)",
      );
      this.schemaReady = true;
    } catch (err) { this.schemaReady = false; throw err; }
  }

  async registerOwner(ownerUserId: string, nowMs?: number): Promise<void> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureOwnersSchema();
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO media_deletion_owners (owner_user_id, registered_at_ms) VALUES (?, ?)",
        ownerUserId, nowMs ?? Date.now(),
      );
    });
  }

  async listOwners(): Promise<string[]> {
    return this.ctx.storage.transactionSync(() => {
      this.ensureOwnersSchema();
      const rows = this.ctx.storage.sql
        .exec("SELECT owner_user_id FROM media_deletion_owners ORDER BY registered_at_ms ASC, rowid ASC")
        .toArray() as { owner_user_id: string }[];
      return rows.map((r) => r.owner_user_id);
    });
  }

  /**
   * Registration-before-creation index entry (media -> group routing).
   * Fence row present => FENCED (a grant can neither slip in unregistered-
   * and-unfenced nor register after fencing). Identical re-register
   * (INSERT OR IGNORE by fingerprint) => EXISTS.
   */
  async registerGrant(input: RegisterGrantInput): Promise<RegisterGrantResult> {
    return this.ctx.storage.transactionSync(() => {
      if (this.fenceRow()) return { status: "FENCED" as const };
      const existing = this.ctx.storage.sql
        .exec("SELECT grant_fingerprint FROM grant_registrations WHERE grant_fingerprint = ?", input.grantFingerprint)
        .toArray();
      if (existing.length > 0) return { status: "EXISTS" as const };
      this.ctx.storage.sql.exec(
        "INSERT INTO grant_registrations (grant_fingerprint, grant_uuid, delivery_version, shard_id, group_id, registered_at) VALUES (?, ?, ?, ?, ?, ?)",
        input.grantFingerprint,
        input.grantUuid,
        input.deliveryVersion,
        input.shardId,
        input.groupId,
        Date.now(),
      );
      return { status: "REGISTERED" as const };
    });
  }

  /**
   * Install the singleton fence row. Generation is minted here, exactly once
   * per media (`fence_generation = 1` at first install; stable across same-id
   * re-Begins, preserved across mismatch rejects — OPEN_DECISION #3). A
   * different deletionId never touches the row (byte-unchanged mismatch).
   */
  async beginDeletion(input: BeginDeletionInput): Promise<BeginDeletionResult> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.fenceRow();
      if (existing) {
        if (existing.deletion_id !== input.deletionId) return { status: "MISMATCH" as const };
        return {
          status: "FENCED" as const,
          fenceGeneration: existing.fence_generation,
          tombstoneInstalledAt: existing.tombstone_installed_at,
          alreadyFenced: true,
        };
      }
      const now = input.nowMs ?? Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO deletion_fence (id, media_id, deletion_id, state, fence_generation, tombstone_installed_at, fanout_complete, evidence_seq, evidence_kind, drained_at, finalized_at) VALUES (1, ?, ?, 'FENCED', 1, ?, 0, 0, NULL, NULL, NULL)",
        this.mediaIdFromName(),
        input.deletionId,
        now,
      );
      return {
        status: "FENCED" as const,
        fenceGeneration: 1,
        tombstoneInstalledAt: now,
        alreadyFenced: false,
      };
    });
  }

  /** Mark the group fan-out complete. Idempotent for the matching id. */
  async markFanoutComplete(input: MarkFanoutCompleteInput): Promise<MarkFanoutCompleteResult> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.fenceRow();
      if (!existing) return { status: "NOT_FOUND" as const };
      if (existing.deletion_id !== input.deletionId) return { status: "MISMATCH" as const };
      this.ctx.storage.sql.exec("UPDATE deletion_fence SET fanout_complete = 1 WHERE id = 1");
      return { status: "MARKED" as const };
    });
  }

  /** Pure SQL read; media is implicit in the DO name. */
  async fenceStatus(): Promise<MediaDeletionFenceStatus> {
    return this.ctx.storage.transactionSync(() => {
      const row = this.fenceRow();
      if (!row) {
        return {
          fenced: false,
          deletionId: null,
          fenceGeneration: null,
          state: null,
          fanoutComplete: false,
        };
      }
      return {
        fenced: true,
        deletionId: row.deletion_id,
        fenceGeneration: row.fence_generation,
        state: row.state,
        fanoutComplete: row.fanout_complete === 1,
      };
    });
  }

  /** All grant registrations (with fingerprint), in registration order. */
  async listGrantRegistrations(): Promise<GrantRoutingRef[]> {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT grant_fingerprint, grant_uuid, delivery_version, shard_id, group_id FROM grant_registrations ORDER BY registered_at ASC, rowid ASC",
        )
        .toArray() as unknown as RegistrationRow[];
      return rows.map((r) => ({
        grantFingerprint: r.grant_fingerprint,
        grantUuid: r.grant_uuid,
        deliveryVersion: r.delivery_version,
        shardId: r.shard_id,
        groupId: r.group_id,
      }));
    });
  }

  /**
   * Take the DRAINED latch. Only from FENCED|DRAINING: sets evidence_seq to
   * stored+1 (0 -> 1; seq is stable at 1 for this slice's per-deletion latch,
   * OPEN_DECISION #4), evidence_kind='independence' (the only kind this slice
   * emits or accepts; 'quiescence' is defined in types but never accepted),
   * and drained_at. Re-latch while DRAINED/FINALIZED returns the stored
   * (seq, drainedAt) unchanged.
   */
  async latchDrained(input: LatchDrainedInput): Promise<LatchDrainedResult> {
    if (input.kind !== "independence") {
      throw new Error(`Unsupported drainage evidence kind: ${String(input.kind)}`);
    }
    return this.ctx.storage.transactionSync(() => {
      const existing = this.fenceRow();
      if (!existing) {
        return { status: "NOT_FOUND" as const, fenceGeneration: null, evidenceSeq: null, drainedAt: null };
      }
      if (existing.deletion_id !== input.deletionId) {
        return {
          status: "MISMATCH" as const,
          fenceGeneration: existing.fence_generation,
          evidenceSeq: existing.evidence_seq,
          drainedAt: existing.drained_at,
        };
      }
      if (existing.state === "DRAINED" || existing.state === "FINALIZED") {
        return {
          status: "ALREADY_LATCHED" as const,
          fenceGeneration: existing.fence_generation,
          evidenceSeq: existing.evidence_seq,
          drainedAt: existing.drained_at,
        };
      }
      const now = input.nowMs ?? Date.now();
      const seq = existing.evidence_seq + 1;
      this.ctx.storage.sql.exec(
        "UPDATE deletion_fence SET state = 'DRAINED', evidence_seq = ?, evidence_kind = 'independence', drained_at = ? WHERE id = 1",
        seq,
        now,
      );
      return {
        status: "LATCHED" as const,
        fenceGeneration: existing.fence_generation,
        evidenceSeq: seq,
        drainedAt: now,
      };
    });
  }

  /**
   * Post-delete Finalize guard (cleanup only, never a delete authorization).
   * Requires the matching id, a parseable `deletedAt` attestation, and state
   * DRAINED; FINALIZED same-id is an idempotent zero-write ALREADY_FINALIZED.
   * Every reject leaves the row byte-unchanged. Row + registrations retained.
   * Precedence: NOT_FOUND -> MISMATCH -> ALREADY_FINALIZED ->
   * INVALID_ATTESTATION -> NOT_DRAINED.
   */
  async finalizeDeletion(input: FinalizeDeletionInput): Promise<FinalizeDeletionResult> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.fenceRow();
      if (!existing) return { status: "NOT_FOUND" as const };
      if (existing.deletion_id !== input.deletionId) return { status: "MISMATCH" as const };
      if (existing.state === "FINALIZED") return { status: "ALREADY_FINALIZED" as const };
      if (!Number.isFinite(Date.parse(input.deletedAt))) return { status: "INVALID_ATTESTATION" as const };
      if (existing.state !== "DRAINED") return { status: "NOT_DRAINED" as const };
      const now = input.nowMs ?? Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE deletion_fence SET state = 'FINALIZED', finalized_at = ? WHERE id = 1",
        now,
      );
      return { status: "FINALIZED" as const };
    });
  }
}
