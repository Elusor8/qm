import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { createServer } from "../src/api/server.ts";
import type { TurnRequest } from "../src/types.ts";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "core-signing-secret".repeat(3);
const HELD_COMMAND = ["git", "push", `--${"force"}`, "origin", "main"].join(" ");
const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "held-wake-")) }));
const core = createServer(built.app, { signingSecret: SECRET, runs: built.runs, sessions: built.sessions });
await new Promise<void>((resolve) => core.listen(0, resolve));
const base = `http://localhost:${(core.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((resolve) => core.close(() => resolve()));
  await built.runtime.stop();
});

const actor = { externalId: "internal:owner" };

async function post(threadRef: string, turn: Record<string, unknown>, server = base) {
  const body = JSON.stringify({
    surface: "webhook",
    actor,
    conversation: { kind: "dm", threadRef },
    text: "You have new mail.",
    async: true,
    ...turn,
  });
  const path = `/v1/turns?_sourceAuthNonce=${randomUUID()}`;
  const res = await fetch(`${server}${path}`, {
    method: "POST",
    headers: { ...signedHeaders(SECRET, "POST", path, body), "content-type": "application/json" },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function holdThread(threadRef: string, wake: Partial<TurnRequest> = {}): Promise<string> {
  const held = await built.app.turn({
    surface: "webhook",
    actor,
    conversation: { kind: "dm", threadRef },
    text: `!run ${HELD_COMMAND}`,
    ...wake,
  });
  assert.equal(held.status, "pending_approval");
  return held.pendingApprovals![0]!.requestId;
}

test("a wake that an unanswered approval holds back is not reported as accepted, and works once it is answered", async () => {
  const threadRef = "agent:main:webhook:held";
  const wake = { triggered: true, idempotencyKey: "webhook:held:1" };
  const requestId = await holdThread(threadRef);

  for (const attempt of [1, 2]) {
    const refused = await post(threadRef, wake);
    assert.equal(refused.status, 409, `attempt ${attempt}`);
    assert.equal(refused.body.error, "approval_pending");
    assert.equal(refused.body.status, "pending_approval");
    assert.equal(refused.body.pendingApprovals[0].requestId, requestId);
    assert.equal(refused.body.runId, undefined);
  }
  assert.equal(await built.runs.activeForThread(threadRef), null);

  await post(threadRef, { async: false, text: "", approval: { requestId, approved: false } });
  const accepted = await post(threadRef, wake);
  assert.equal(accepted.status, 202);
  assert.ok(accepted.body.runId);
});

test("a wake that was held back is still refused when the approval is answered before the reply is sent", async (t) => {
  const threadRef = "agent:main:webhook:answered-meanwhile";
  const wake = { triggered: true, idempotencyKey: "webhook:answered-meanwhile:1" };
  const requestId = await holdThread(threadRef);
  const answeredMeanwhile = {
    ...built.app,
    turn: async (request: TurnRequest) => {
      const result = await built.app.turn(request);
      await post(threadRef, { async: false, text: "", approval: { requestId, approved: false } });
      return result;
    },
  };
  const racing = createServer(answeredMeanwhile, {
    signingSecret: SECRET,
    runs: built.runs,
    sessions: built.sessions,
  });
  await new Promise<void>((resolve) => racing.listen(0, resolve));
  t.after(() => new Promise<void>((resolve) => racing.close(() => resolve())));

  const refused = await post(threadRef, wake, `http://localhost:${(racing.address() as AddressInfo).port}`);
  assert.equal(refused.status, 409);
  assert.equal((await post(threadRef, wake)).status, 202);
});

test("ringing again for a wake that already ran and paused stops being refused once the approval is answered", async () => {
  const threadRef = "agent:main:webhook:paused";
  const wake = { triggered: true, idempotencyKey: "webhook:paused:1" };
  const requestId = await holdThread(threadRef, wake);
  assert.equal((await post(threadRef, wake)).status, 409);

  await post(threadRef, { async: false, text: "", approval: { requestId, approved: false } });
  const again = await post(threadRef, wake);
  assert.equal(again.status, 200);
  assert.equal(again.body.error, undefined);
});

test("a person's message in a held conversation still gets the approval to answer", async () => {
  const threadRef = "dm:owner:held";
  const requestId = await holdThread(threadRef);
  const reply = await post(threadRef, { text: "hello?", liveActor: true });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.status, "pending_approval");
  assert.equal(reply.body.pendingApprovals[0].requestId, requestId);
});
