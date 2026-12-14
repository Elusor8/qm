import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BudgetTracker, createBudgetTracker, estimateCostUsd } from "../src/ratelimit/budget.ts";
import { DEFAULT_AGENT_INPUT_USD_PER_MTOK } from "../src/model/pi-models.ts";
import { buildApp } from "../src/wiring.ts";
import type { TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

async function admits(tracker: BudgetTracker, principalId: string, now?: number): Promise<boolean> {
  const reservation = await tracker.reserve(principalId, now);
  await reservation.release();
  return reservation.allowed;
}

test("budget tracker accumulates per-principal and trips at the limit", async () => {
  const b = createBudgetTracker({ limitUsd: 1, windowMs: 60_000 });
  assert.equal(await admits(b, "U1"), true);
  await b.record("U1", 0.6, 1000);
  assert.equal(await admits(b, "U1", 1000), true);
  await b.record("U1", 0.6, 1000);
  assert.equal(await admits(b, "U1", 1000), false);
  assert.equal(await admits(b, "U2", 1000), true);
  assert.equal(await admits(b, "U1", 1000 + 61_000), true);
});

test("caps are opt-in: an unconfigured tracker never refuses, a configured one does", async () => {
  const unbounded = createBudgetTracker();
  await unbounded.record("U1", 1_000_000);
  assert.equal(await admits(unbounded, "U1"), true, "no configured cap = unlimited (upgrade safety)");
  const capped = createBudgetTracker({ limitUsd: 25 });
  await capped.record("U1", 26);
  assert.equal(await admits(capped, "U1"), false);
  assert.equal(estimateCostUsd(1000) > 0, true);
  assert.equal(estimateCostUsd(1_000_000), DEFAULT_AGENT_INPUT_USD_PER_MTOK);
});

test("the org cap holds across principals", async () => {
  const b = createBudgetTracker({ limitUsd: 100, orgLimitUsd: 1, windowMs: 60_000 });
  await b.record("U1", 0.6, 1000);
  await b.record("U2", 0.6, 1000);
  assert.equal(await admits(b, "U3", 1000), false);
});

test("an in-flight reservation holds the per-user and org caps until it is released", async () => {
  const b = createBudgetTracker({ limitUsd: 0.00001, orgLimitUsd: 0.00001, holdUsd: 0.5 });
  const first = await b.reserve("U1", 1000);
  assert.equal(first.allowed, true);
  const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => b.reserve(i % 2 ? "U1" : "U2", 1000)));
  assert.deepEqual(
    burst.map((r) => r.allowed),
    Array(8).fill(false),
  );
  await first.release();
  await first.release();
  assert.equal(await admits(b, "U2", 1000), true, "releasing the hold frees the reserved amount exactly once");
  await b.record("U1", 0.001, 1000);
  assert.equal(await admits(b, "U1", 1000), false, "recorded spend still counts after the hold is released");
});

test("concurrent turns are admitted one at a time once the cap cannot absorb another hold", async () => {
  const config = testConfig({
    dataDir: mkdtempSync(join(tmpdir(), "ap-bud-")),
    budgetUsdPerWindow: 0.00001,
    rateLimitPerWindow: 32,
  });
  delete config.databaseUrl;
  const { app } = buildApp(config);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      app.turn({
        surface: "test",
        actor: { externalId: "U1" },
        conversation: { kind: "dm", threadRef: `dm:U1:burst-${i}` },
        text: "hello",
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "ok").length, 1);
  assert.equal(results.filter((r) => /budget exceeded/.test(r.reason ?? "")).length, 7);
});

test("a principal over budget is refused by the app", async () => {
  const config = testConfig({
    dataDir: mkdtempSync(join(tmpdir(), "ap-bud-")),
    budgetUsdPerWindow: 0.00001,
  });
  const { app } = buildApp(config);
  const dm = (text: string): TurnRequest => ({
    surface: "test",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "dm:U1:t1" },
    text,
  });

  const first = await app.turn(dm("hello"));
  assert.equal(first.status, "ok");
  const second = await app.turn(dm("again"));
  assert.equal(second.status, "refused");
  assert.match(second.reason ?? "", /budget exceeded/);
});
