import { DEFAULT_AGENT_INPUT_USD_PER_MTOK } from "../model/pi-models.ts";

export interface BudgetReservation {
  allowed: boolean;
  spentUsd: number;
  limitUsd: number;
  release(): Promise<void>;
}

export interface BudgetTracker {
  reserve(principalId: string, now?: number): Promise<BudgetReservation>;
  record(principalId: string, costUsd: number, now?: number): Promise<void>;
}

export interface BudgetTrackerOptions {
  limitUsd?: number;
  orgLimitUsd?: number;
  windowMs?: number;
  holdUsd?: number;
}

export const DEFAULT_BUDGET_WINDOW_MS = 86_400_000;
export const BUDGET_ORG_KEY = "@org";

export function estimateCostUsd(inputTokens: number, usdPerMTok = DEFAULT_AGENT_INPUT_USD_PER_MTOK): number {
  return (inputTokens / 1_000_000) * usdPerMTok;
}

export const DEFAULT_BUDGET_HOLD_USD = estimateCostUsd(100_000);

export function refusedReservation(spentUsd: number, limitUsd: number): BudgetReservation {
  return { allowed: false, spentUsd, limitUsd, release: async () => {} };
}

export function onceAsync(fn: () => Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= fn());
}

export function createBudgetTracker(opts: BudgetTrackerOptions = {}): BudgetTracker {
  const limitUsd = opts.limitUsd ?? Infinity;
  const orgLimitUsd = opts.orgLimitUsd ?? Infinity;
  const windowMs = opts.windowMs ?? DEFAULT_BUDGET_WINDOW_MS;
  const holdUsd = opts.holdUsd ?? DEFAULT_BUDGET_HOLD_USD;
  const spend = new Map<string, Array<{ at: number; usd: number }>>();

  function spentIn(principalId: string, now: number): number {
    const cutoff = now - windowMs;
    const kept = (spend.get(principalId) ?? []).filter((e) => e.at >= cutoff);
    spend.set(principalId, kept);
    return kept.reduce((s, e) => s + e.usd, 0);
  }

  function debit(principalId: string, entry: { at: number; usd: number }): void {
    const list = spend.get(principalId) ?? [];
    list.push(entry);
    spend.set(principalId, list);
  }

  return {
    async reserve(principalId, now = Date.now()) {
      const spentUsd = spentIn(principalId, now);
      if (spentUsd >= limitUsd) return refusedReservation(spentUsd, limitUsd);
      const orgSpent = spentIn(BUDGET_ORG_KEY, now);
      if (orgSpent >= orgLimitUsd) return refusedReservation(orgSpent, orgLimitUsd);
      const holds = [principalId, BUDGET_ORG_KEY].map((key) => {
        const entry = { at: now, usd: holdUsd };
        debit(key, entry);
        return { key, entry };
      });
      return {
        allowed: true,
        spentUsd: orgSpent,
        limitUsd: orgLimitUsd,
        release: onceAsync(async () => {
          for (const { key, entry } of holds) {
            const list = spend.get(key);
            if (list)
              spend.set(
                key,
                list.filter((e) => e !== entry),
              );
          }
        }),
      };
    },
    async record(principalId, costUsd, now = Date.now()) {
      for (const key of [principalId, BUDGET_ORG_KEY]) debit(key, { at: now, usd: costUsd });
    },
  };
}
