import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/wiring.ts";
import type { Config } from "../src/config.ts";
import type { TurnRequest, TurnResult } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

const BURST = 8;
const UNDER_ONE_CALL_USD = 0.00001;

function isolatedConfig(overrides: Partial<Config> = {}): Config {
  const config = testConfig({
    dataDir: mkdtempSync(join(tmpdir(), "ap-bud-burst-")),
    rateLimitPerWindow: BURST * 4,
    ...overrides,
  });
  if (!Object.prototype.hasOwnProperty.call(overrides, "databaseUrl")) delete config.databaseUrl;
  return config;
}

function turn(actor: string, thread: string): TurnRequest {
  return {
    surface: "test",
    actor: { externalId: actor },
    conversation: { kind: "dm", threadRef: thread },
    text: "hello",
  };
}

function summarize(results: TurnResult[]): string {
  return results.map((result) => (result.reason ? `${result.status}:${result.reason}` : result.status)).join("; ");
}

async function callsInOneTurn(overrides: Partial<Config> = {}): Promise<number> {
  const { app, modelGateway } = buildApp(
    isolatedConfig({ budgetUsdPerWindow: 1_000_000, orgBudgetUsdPerWindow: 1_000_000, ...overrides }),
  );
  const result = await app.turn(turn("probe", "dm:probe:one"));
  assert.equal(result.status, "ok", result.reason);
  const calls = modelGateway.audit().length;
  assert.ok(calls >= 1, "a turn that is allowed records at least one model call");
  return calls;
}

async function burst(
  overrides: Partial<Config>,
  requests: TurnRequest[],
): Promise<{ results: TurnResult[]; calls: number }> {
  const { app, modelGateway } = buildApp(isolatedConfig(overrides));
  const results = await Promise.all(requests.map((request) => app.turn(request)));
  return { results, calls: modelGateway.audit().length };
}

test("concurrent turns cannot bill more model calls than one turn under the per-user cap", async () => {
  const callsPerTurn = await callsInOneTurn();
  const { results, calls } = await burst(
    { budgetUsdPerWindow: UNDER_ONE_CALL_USD },
    Array.from({ length: BURST }, (_, i) => turn("U1", `dm:U1:burst-${i}`)),
  );
  assert.ok(
    calls <= callsPerTurn,
    `a cap below one call's cost still started ${calls} model calls in one burst (one turn records ${callsPerTurn}): ${summarize(results)}`,
  );
});

test("concurrent turns from different principals cannot bill more model calls than one turn under the org cap", async () => {
  const callsPerTurn = await callsInOneTurn();
  const { results, calls } = await burst(
    { orgBudgetUsdPerWindow: UNDER_ONE_CALL_USD },
    Array.from({ length: BURST }, (_, i) => turn(i % 2 === 0 ? "U1" : "U2", `dm:org:burst-${i}`)),
  );
  assert.ok(
    calls <= callsPerTurn,
    `the org cap still started ${calls} model calls in one burst (one turn records ${callsPerTurn}): ${summarize(results)}`,
  );
});

const databaseUrl = process.env.DATABASE_URL;
const skipPostgres = databaseUrl ? false : "set DATABASE_URL (a Postgres) to run the durable budget burst tests";

async function resetBudgetTable(): Promise<void> {
  const pg = (await import("pg")).default;
  const pool = new pg.Pool({ connectionString: databaseUrl });
  await pool.query("DROP TABLE IF EXISTS budget_spend CASCADE");
  await pool.end();
}

test(
  "concurrent turns cannot bill more model calls than one turn under a durable per-user cap",
  { skip: skipPostgres },
  async () => {
    const callsPerTurn = await callsInOneTurn();
    await resetBudgetTable();
    const { results, calls } = await burst(
      { databaseUrl, budgetUsdPerWindow: UNDER_ONE_CALL_USD },
      Array.from({ length: BURST }, (_, i) => turn("U1", `dm:U1:pg-burst-${i}`)),
    );
    assert.ok(
      calls <= callsPerTurn,
      `durable per-user cap still started ${calls} model calls in one burst (one turn records ${callsPerTurn}): ${summarize(results)}`,
    );
  },
);
