import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createPostgresBudgetTracker } from "../src/ratelimit/postgres-budget.ts";
import type { BudgetTracker } from "../src/ratelimit/budget.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres budget tests";

async function admits(tracker: BudgetTracker, principalId: string, now?: number): Promise<boolean> {
  const reservation = await tracker.reserve(principalId, now);
  await reservation.release();
  return reservation.allowed;
}

beforeEach(async () => {
  if (!URL) return;
  const pg = (await import("pg")).default;
  const p = new pg.Pool({ connectionString: URL });
  await p.query("DROP TABLE IF EXISTS budget_spend CASCADE");
  await p.end();
});

test(
  "pg budget: spend is shared across trackers (instances), trips at the limit, and expires out of the window",
  { skip },
  async () => {
    const a = createPostgresBudgetTracker(URL!, { limitUsd: 1, windowMs: 60_000 });
    const b = createPostgresBudgetTracker(URL!, { limitUsd: 1, windowMs: 60_000 });

    assert.equal(await admits(a, "U1", 1000), true);
    await a.record("U1", 0.6, 1000);
    assert.equal(await admits(b, "U1", 1000), true, "under the cap is visible from another instance");
    await b.record("U1", 0.6, 1000);

    const tripped = await a.reserve("U1", 1000);
    assert.equal(tripped.allowed, false, "the cap holds fleet-wide, not per instance");
    assert.equal(tripped.spentUsd > 1, true);

    assert.equal(await admits(a, "U2", 1000), true, "budgets are per-principal");
    assert.equal(await admits(a, "U1", 1000 + 61_000), true, "spend outside the window no longer counts");
  },
);

test("pg budget: caps are opt-in — unconfigured allows, configured refuses", { skip }, async () => {
  const unbounded = createPostgresBudgetTracker(URL!);
  await unbounded.record("U1", 9_999, 1000);
  assert.equal(await admits(unbounded, "U1", 1000), true, "no configured cap = unlimited (upgrade safety)");
  const capped = createPostgresBudgetTracker(URL!, { limitUsd: 25 });
  const c = await capped.reserve("U1", 1000);
  assert.equal(c.allowed, false);
  assert.equal(c.spentUsd, 9_999);
});

test(
  "pg budget: concurrent reservations across instances admit one hold under a cap it exhausts",
  { skip },
  async () => {
    const a = createPostgresBudgetTracker(URL!, { orgLimitUsd: 1, holdUsd: 1 });
    const b = createPostgresBudgetTracker(URL!, { orgLimitUsd: 1, holdUsd: 1 });
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).reserve(`U${i}`, 1000)));
    assert.equal(burst.filter((r) => r.allowed).length, 1);
    await Promise.all(burst.map((r) => r.release()));
    assert.equal(await admits(a, "U9", 1000), true, "released holds no longer count");
  },
);

test("pg budget: a spend write that fails keeps the turn's hold debited", { skip }, async () => {
  const tracker = createPostgresBudgetTracker(URL!, { limitUsd: 1, holdUsd: 1 });
  const held = await tracker.reserve("U1", 1000);
  assert.equal(held.allowed, true);
  const pg = (await import("pg")).default;
  const p = new pg.Pool({ connectionString: URL });
  await p.query("ALTER TABLE budget_spend ADD CONSTRAINT budget_spend_positive CHECK (usd >= 0)");
  await p.end();
  await tracker.record("U1", -1, 1000);
  await held.release();
  assert.equal(await admits(tracker, "U1", 1000), false);
});
