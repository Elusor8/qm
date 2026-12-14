import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import type { BudgetTracker, BudgetTrackerOptions } from "./budget.ts";
import {
  BUDGET_ORG_KEY,
  DEFAULT_BUDGET_HOLD_USD,
  DEFAULT_BUDGET_WINDOW_MS,
  onceAsync,
  refusedReservation,
} from "./budget.ts";
import { errMessage } from "../util/errors.ts";

export function createPostgresBudgetTracker(connectionString: string, opts: BudgetTrackerOptions = {}): BudgetTracker {
  const limitUsd = opts.limitUsd ?? Infinity;
  const orgLimitUsd = opts.orgLimitUsd ?? Infinity;
  const windowMs = opts.windowMs ?? DEFAULT_BUDGET_WINDOW_MS;
  const holdUsd = opts.holdUsd ?? DEFAULT_BUDGET_HOLD_USD;
  const { pool, q } = createPgPool(connectionString, [
    `CREATE TABLE IF NOT EXISTS budget_spend(
        id BIGSERIAL PRIMARY KEY,
        principal_id TEXT NOT NULL,
        at BIGINT NOT NULL,
        usd DOUBLE PRECISION NOT NULL
      )`,
    `CREATE INDEX IF NOT EXISTS budget_spend_by_principal_at ON budget_spend(principal_id, at)`,
  ]);
  const pendingWrites = new Set<Promise<void>>();
  let failedWrites = 0;

  async function persist(principalId: string, costUsd: number, now: number): Promise<void> {
    try {
      for (const key of [principalId, BUDGET_ORG_KEY]) {
        await q(
          `WITH ins AS (INSERT INTO budget_spend(principal_id, at, usd) VALUES ($1, $2, $3))
           DELETE FROM budget_spend WHERE principal_id = $1 AND at < $4`,
          [key, now, costUsd, now - windowMs],
        );
      }
    } catch (err) {
      failedWrites++;
      console.error("[budget] failed to persist spend:", errMessage(err));
    }
  }

  return {
    async reserve(principalId, now = Date.now()) {
      const failedWritesAtReserve = failedWrites;
      const outcome = await withPgTransaction(await pool(), async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('qm:budget-spend'))");
        const spentFor = async (key: string): Promise<number> => {
          const { rows } = await client.query(
            "SELECT COALESCE(SUM(usd), 0) AS spent FROM budget_spend WHERE principal_id = $1 AND at >= $2",
            [key, now - windowMs],
          );
          return Number(rows[0]?.spent ?? 0);
        };
        const spentUsd = await spentFor(principalId);
        if (spentUsd >= limitUsd) return { spentUsd, limitUsd };
        const orgSpent = await spentFor(BUDGET_ORG_KEY);
        if (orgSpent >= orgLimitUsd) return { spentUsd: orgSpent, limitUsd: orgLimitUsd };
        const { rows } = await client.query(
          "INSERT INTO budget_spend(principal_id, at, usd) VALUES ($1, $3, $4), ($2, $3, $4) RETURNING id",
          [principalId, BUDGET_ORG_KEY, now, holdUsd],
        );
        return { spentUsd: orgSpent, limitUsd: orgLimitUsd, holdIds: rows.map((row) => String(row.id)) };
      });
      const { holdIds } = outcome;
      if (!holdIds) return refusedReservation(outcome.spentUsd, outcome.limitUsd);
      return {
        allowed: true,
        spentUsd: outcome.spentUsd,
        limitUsd: outcome.limitUsd,
        release: onceAsync(async () => {
          await Promise.allSettled(pendingWrites);
          if (failedWrites !== failedWritesAtReserve) return;
          try {
            await q("DELETE FROM budget_spend WHERE id = ANY($1::bigint[])", [holdIds]);
          } catch (err) {
            console.error("[budget] failed to release spend hold:", errMessage(err));
          }
        }),
      };
    },
    async record(principalId, costUsd, now = Date.now()) {
      const write = persist(principalId, costUsd, now);
      pendingWrites.add(write);
      try {
        await write;
      } finally {
        pendingWrites.delete(write);
      }
    },
  };
}
