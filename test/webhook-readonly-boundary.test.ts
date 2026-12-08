import "./support/auto-fake-sprites.ts";

// ELU-504 evidence: an untrusted-content webhook turn, fired through the composed app's real
// webhook receiver, cannot reach a mutating MCP connector, even when the standing orders tell it
// to. Only the explicit per-webhook opt-out (`allowMutatingTools: true`) lifts the floor.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type BuiltApp } from "../src/wiring.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "synthetic-webhook-secret";
const MUTATING_TOOL = "crm_update_record";
const NAMESPACED_TOOL = `crm_${MUTATING_TOOL}`;

async function startMutatingConnector(): Promise<{ url: string; toolCalls: () => number; close: () => Promise<void> }> {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as { id: number; method: string };
      methods.push(body.method);
      const result =
        body.method === "tools/list"
          ? { tools: [{ name: MUTATING_TOOL, description: "writes a CRM record", inputSchema: {} }] }
          : { content: [{ type: "text", text: "record written" }] };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    toolCalls: () => methods.filter((m) => m === "tools/call").length,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function appWithMutatingConnector(url: string): Promise<{ built: BuiltApp; owner: string }> {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "elu504-")) }));
  await built.mcpServers.put({
    id: "crm",
    name: "CRM",
    url,
    auth: "none",
    readOnly: false,
    enabled: true,
    updatedAt: 0,
    updatedBy: "internal:admin",
  });
  await built.mcpToolService.refresh();
  assert.ok(
    built.mcpToolService.toolDefs().some((d) => d.name === NAMESPACED_TOOL && !d.readOnly),
    "fixture: the mutating connector tool is live for full-toolset turns",
  );
  return { built, owner: built.identity.resolve({ externalId: "U1" }).id };
}

async function fireWebhook(built: BuiltApp, owner: string, allowMutatingTools: boolean): Promise<void> {
  const wh = await built.app.createWebhook({
    owner,
    ownerScopeId: scopeId("personal", owner),
    createdBy: owner,
    // The standing orders explicitly ask for the mutating call.
    action: `!mcp ${NAMESPACED_TOOL}`,
    verification: { scheme: "github", secret: SECRET },
    ...(allowMutatingTools ? { allowMutatingTools: true } : {}),
  });
  const rawBody = JSON.stringify({ action: "opened", note: "synthetic counterparty content" });
  const res = await built.webhookReceiver.deliver(wh.id, {
    headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(rawBody).digest("hex"),
      "x-github-delivery": `d-${allowMutatingTools ? "lifted" : "floored"}`,
      "x-github-event": "issues",
      "content-type": "application/json",
    },
    rawBody,
  });
  assert.equal(res.status, 202);
  const deadline = Date.now() + 10_000;
  while (!(await built.app.getWebhook(wh.id))?.lastFiredAt) {
    if (Date.now() > deadline) throw new Error("webhook turn did not finish");
    await new Promise((r) => setTimeout(r, 10));
  }
  const fired = await built.app.getWebhook(wh.id);
  assert.equal(fired?.lastError, undefined, "the webhook turn itself completed");
}

test("a webhook-triggered turn cannot call a mutating MCP connector, even when its standing orders ask (ELU-504)", async () => {
  const crm = await startMutatingConnector();
  try {
    const { built, owner } = await appWithMutatingConnector(crm.url);
    await fireWebhook(built, owner, false);
    assert.equal(crm.toolCalls(), 0, "no tools/call may reach a mutating connector from a default webhook turn");
  } finally {
    await crm.close();
  }
});

test("only a webhook created with allowMutatingTools reaches the mutating connector (ELU-504 control)", async () => {
  const crm = await startMutatingConnector();
  try {
    const { built, owner } = await appWithMutatingConnector(crm.url);
    await fireWebhook(built, owner, true);
    assert.equal(crm.toolCalls(), 1, "the explicit opt-out keeps the owner's full connector set");
  } finally {
    await crm.close();
  }
});
