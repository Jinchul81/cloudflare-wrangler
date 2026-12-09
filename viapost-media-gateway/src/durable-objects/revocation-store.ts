// Slice 235 — D-REVOKE Option A T2 (Slice 227 plan): singleton KID
// revocation store. Accessed via env.REVOCATION_STORE.getByName("global")
// — the single global instance makes KID revocation global by
// construction (no per-shard/group replication). DO methods only this
// slice; the HTTP endpoint surface is out of scope (Slice 227 T6b).
// Follows the IdempotencyIndexDO constructor-table pattern.
import { DurableObject } from "cloudflare:workers";

export class RevocationStoreDO extends DurableObject<never> {
  constructor(ctx: DurableObjectState<never>, env: never) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS revoked_kids (
        key_id INTEGER PRIMARY KEY,
        revoked_at INTEGER
      );
    `);
  }

  /** Emergency signing-key revocation. INSERT OR IGNORE — idempotent. */
  revokeKey(keyId: number): { revoked: true } {
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO revoked_kids (key_id, revoked_at) VALUES (?, ?)",
        keyId,
        Date.now(),
      );
      return { revoked: true as const };
    });
  }

  isKeyRevoked(keyId: number): boolean {
    const rows = this.ctx.storage.sql.exec(
      "SELECT key_id FROM revoked_kids WHERE key_id = ? LIMIT 1",
      keyId,
    ).toArray();
    return rows.length > 0;
  }
}
