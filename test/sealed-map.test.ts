import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { createMcpServerStore, mapMcpServerSecrets, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { createMemoryMap } from "../src/persistence/durable-map.ts";
import { createSealedMap } from "../src/persistence/sealed-map.ts";
import { scopeId, type Webhook } from "../src/types.ts";
import { createWebhookStore, mapWebhookSecrets } from "../src/webhooks/webhook-store.ts";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";

const key = deriveConnectorKey("synthetic key material", "stored-secrets");
const otherKey = deriveConnectorKey("different key material", "stored-secrets");
const HOOK_SECRET = "synthetic-signing-secret".repeat(2);
const BEARER = "synthetic-bearer-token";
const CLIENT_SECRET = "synthetic-client-secret";

const hook = {
  ownerScopeId: scopeId("personal", "U1"),
  owner: "U1",
  createdBy: "U1",
  action: "triage the issue",
  verification: { scheme: "github" as const, secret: HOOK_SECRET },
};

const server = (overrides: Partial<McpServer>): McpServer => ({
  id: "crm",
  name: "CRM",
  url: "https://crm.example.com/mcp",
  auth: "none",
  readOnly: true,
  enabled: true,
  updatedAt: 1,
  updatedBy: "U1",
  ...overrides,
});

const bearerServer = server({ auth: "bearer", bearerToken: BEARER });
const clientServer = server({
  id: "erp",
  auth: "client-credentials",
  clientId: "erp-client",
  clientSecret: CLIENT_SECRET,
});

test("a webhook secret is stored sealed and still reads back for verification", async () => {
  const backing = createMemoryMap<Webhook>();
  const store = createWebhookStore(createSealedMap(backing, mapWebhookSecrets, key));
  const created = await store.create(hook);
  assert.equal(created.verification.secret, HOOK_SECRET);
  assert.equal((await store.get(created.id))?.verification.secret, HOOK_SECRET);
  assert.equal((await store.list())[0]?.verification.secret, HOOK_SECRET);

  await store.recordFire(created.id, { at: 5, deliveryId: "d-1" });
  await store.setEnabled(created.id, false);
  assert.equal((await store.create(hook)).id, created.id, "creating it again still finds the same webhook");
  assert.equal((await store.get(created.id))?.verification.secret, HOOK_SECRET);
  assert.ok(!JSON.stringify(await backing.all()).includes(HOOK_SECRET));
});

test("connector credentials are stored sealed and still read back for calls", async () => {
  const backing = createMemoryMap<McpServer>();
  const store = createMcpServerStore(createSealedMap(backing, mapMcpServerSecrets, key));
  await store.put(bearerServer);
  await store.put(clientServer);
  assert.deepEqual(await store.list(), [bearerServer, clientServer]);
  assert.deepEqual(await store.get("erp"), clientServer);
  const stored = JSON.stringify(await backing.all());
  assert.ok(!stored.includes(BEARER) && !stored.includes(CLIENT_SECRET));
  assert.ok(stored.includes("erp-client"), "only the secrets are sealed");
});

test("rows stored before this change keep working and are sealed once", async () => {
  const backing = createMemoryMap<McpServer>();
  await backing.put("crm", bearerServer);
  await backing.put("erp", clientServer);
  await backing.put("open", server({ id: "open" }));
  const sealed = createSealedMap(backing, mapMcpServerSecrets, key);
  assert.deepEqual(await sealed.get("crm"), bearerServer);

  assert.equal(await sealed.sealExisting(), 2);
  const stored = JSON.stringify(await backing.all());
  assert.ok(!stored.includes(BEARER) && !stored.includes(CLIENT_SECRET));
  assert.deepEqual(await sealed.get("crm"), bearerServer);
  assert.deepEqual(await sealed.get("erp"), clientServer);
  assert.equal(await sealed.sealExisting(), 0);
  assert.equal(JSON.stringify(await backing.all()), stored);
});

test("the app starts and stops sealing stored rows with the rest of its background work", async (t) => {
  for (const backgroundWorkEnabled of [true, false]) {
    const built = buildApp(testConfig({ backgroundWorkEnabled }));
    const start = t.mock.method(built.storedSecretSealer, "start");
    const stop = t.mock.method(built.storedSecretSealer, "stop");
    built.runtime.start();
    await built.runtime.stop();
    assert.equal(start.mock.callCount(), backgroundWorkEnabled ? 1 : 0);
    assert.equal(stop.mock.callCount(), 1);
  }
});

test("a secret sealed under another key reads as missing without hiding the other rows", async () => {
  const backing = createMemoryMap<McpServer>();
  await createSealedMap(backing, mapMcpServerSecrets, otherKey).put("crm", bearerServer);
  const sealed = createSealedMap(backing, mapMcpServerSecrets, key);
  await sealed.put("erp", clientServer);
  const rows = await sealed.all();
  assert.deepEqual(
    rows.map((row) => [row.id, row.bearerToken ?? row.clientSecret]),
    [
      ["crm", undefined],
      ["erp", CLIENT_SECRET],
    ],
  );
  const before = JSON.stringify(await backing.get("crm"));
  await sealed.sealExisting();
  await sealed.merge("crm", { enabled: false });
  assert.equal((await backing.get("crm"))?.bearerToken, JSON.parse(before).bearerToken, "the sealed value is kept");
});

test("one malformed stored credential does not stop the other rows from being read or sealed", async () => {
  const backing = createMemoryMap<McpServer>();
  await backing.put(
    "broken",
    server({ id: "broken", auth: "bearer", bearerToken: { odd: true } as unknown as string }),
  );
  await backing.put("crm", bearerServer);
  const sealed = createSealedMap(backing, mapMcpServerSecrets, key);
  assert.equal(await sealed.sealExisting(), 1);
  assert.ok(!JSON.stringify(await backing.all()).includes(BEARER));
  assert.equal((await sealed.entries()).length, 2);
  assert.equal((await sealed.get("broken"))?.bearerToken, undefined, "a credential that is not text reads as missing");
  assert.deepEqual(await sealed.get("crm"), bearerServer);
});

test("a webhook stored with a malformed secret works again once it is registered again", async () => {
  const backing = createMemoryMap<Webhook>();
  const { id } = await createWebhookStore(backing).create(hook);
  await backing.merge(id, {
    verification: { ...hook.verification, secret: { odd: true } as unknown as string },
  });
  const store = createWebhookStore(createSealedMap(backing, mapWebhookSecrets, key));
  assert.equal((await store.create(hook)).verification.secret, HOOK_SECRET);
  assert.equal((await store.get(id))?.verification.secret, HOOK_SECRET);
});

test("two passes at once count each converted row once", async () => {
  const backing = createMemoryMap<McpServer>();
  await backing.put("crm", bearerServer);
  const sealed = createSealedMap(backing, mapMcpServerSecrets, key);
  const counts = await Promise.all([sealed.sealExisting(), sealed.sealExisting()]);
  assert.equal(counts[0] + counts[1], 1);
  assert.deepEqual(await sealed.get("crm"), bearerServer);
});

test("a webhook whose secret no longer opens works again once it is registered again", async () => {
  const backing = createMemoryMap<Webhook>();
  const before = await createWebhookStore(createSealedMap(backing, mapWebhookSecrets, otherKey)).create(hook);
  const store = createWebhookStore(createSealedMap(backing, mapWebhookSecrets, key));
  assert.equal((await store.get(before.id))?.verification.secret, undefined);

  const again = await store.create(hook);
  assert.equal(again.id, before.id);
  assert.equal(again.verification.secret, HOOK_SECRET);
  assert.equal((await store.get(before.id))?.verification.secret, HOOK_SECRET);
  assert.ok(!JSON.stringify(await backing.all()).includes(HOOK_SECRET));
});

test("a webhook stored with a short secret can still be registered again, before and after a key change", async () => {
  const short = { ...hook, verification: { scheme: "github" as const, secret: "synthetic-short" } };
  const backing = createMemoryMap<Webhook>();
  const beforeTheMinimum = createWebhookStore({ ...backing, get: async () => ({}) as Webhook });
  const { id } = await beforeTheMinimum.create(short);
  await createSealedMap(backing, mapWebhookSecrets, otherKey).sealExisting();

  for (const current of [otherKey, key]) {
    const store = createWebhookStore(createSealedMap(backing, mapWebhookSecrets, current));
    await store.setEnabled(id, false);
    const again = await store.create(short);
    assert.deepEqual([again.id, again.enabled], [id, true]);
    assert.equal((await store.get(id))?.verification.secret, "synthetic-short");
  }
  assert.ok(!JSON.stringify(await backing.all()).includes("synthetic-short"));
});

test("an old plain text secret that happens to start with a similar word is still sealed", async () => {
  const backing = createMemoryMap<McpServer>();
  const lookalike = server({ auth: "bearer", bearerToken: "sealed:synthetic-bearer-token" });
  await backing.put("crm", lookalike);
  const sealed = createSealedMap(backing, mapMcpServerSecrets, key);
  assert.equal(await sealed.sealExisting(), 1);
  assert.ok(!JSON.stringify(await backing.all()).includes("synthetic-bearer-token"));
  assert.deepEqual(await sealed.get("crm"), lookalike);
});
