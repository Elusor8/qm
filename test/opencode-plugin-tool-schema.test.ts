import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import OpenCodeBridgePlugin from "../src/harness/opencode-plugin.ts";

const parameters = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", description: "Query text", minLength: 1, maxLength: 50, pattern: "^a" },
    count: { type: "integer", description: "Count", minimum: 1, maximum: 9, default: 3 },
    ratio: { type: "number", minimum: 0, maximum: 1 },
    tags: { type: "array", items: { type: "string", maxLength: 5 }, minItems: 1, maxItems: 4 },
  },
};

test("OpenCode receives tool limits as metadata its own Zod can read", async (t) => {
  const bridge = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify([{ name: "probe", description: "Probe", parameters }]));
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const address = bridge.address();
  assert(address && typeof address !== "string");
  const saved = { url: process.env.OPENCODE_BRIDGE_URL, secret: process.env.OPENCODE_BRIDGE_SECRET };
  process.env.OPENCODE_BRIDGE_URL = `http://127.0.0.1:${address.port}/`;
  process.env.OPENCODE_BRIDGE_SECRET = "test-only";
  t.after(async () => {
    if (saved.url === undefined) delete process.env.OPENCODE_BRIDGE_URL;
    else process.env.OPENCODE_BRIDGE_URL = saved.url;
    if (saved.secret === undefined) delete process.env.OPENCODE_BRIDGE_SECRET;
    else process.env.OPENCODE_BRIDGE_SECRET = saved.secret;
    await new Promise<void>((resolve, reject) => bridge.close((error) => (error ? reject(error) : resolve())));
  });

  const hooks = await OpenCodeBridgePlugin({ client: {} } as Parameters<typeof OpenCodeBridgePlugin>[0]);
  const args = hooks.tool!.probe!.args as Record<string, any>;

  assert.deepEqual(args.query.meta(), { description: "Query text", minLength: 1, maxLength: 50, pattern: "^a" });
  const count = args.count.unwrap().unwrap();
  assert.deepEqual(count.meta(), { description: "Count", type: "integer", minimum: 1, maximum: 9 });
  assert.deepEqual(args.ratio.unwrap().meta(), { minimum: 0, maximum: 1 });
  assert.deepEqual(args.tags.unwrap().meta(), { minItems: 1, maxItems: 4 });
  assert.deepEqual(args.tags.unwrap().element.meta(), { maxLength: 5 });
  assert.equal(args.query.safeParse("b").success, false);
  assert.equal(args.count.safeParse(10).success, false);
});
