import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

process.env.NODE_ENV = "test";
process.env.ALLOW_UNSIGNED_TEST_IDENTITY = "1";
process.env.CORE_API_URL = "http://127.0.0.1:9";
process.env.CORE_SIGNING_SECRET = "sandbox-link-download-test";
process.env.WEB_UI_PRINCIPALS = "alice";

const { handler } = await import("../server/index.ts");
const surface = createServer((req, res) => void handler(req, res));
await new Promise<void>((resolve) => surface.listen(0, resolve));
const base = `http://localhost:${(surface.address() as AddressInfo).port}`;

test.after(() => {
  surface.close();
});

const workspaceArtifactId = (scope: string, path: string): string =>
  createHash("sha256").update(`${scope}:${path}:out:0`).digest("hex").slice(0, 32);

const get = (query: string): Promise<Response> =>
  fetch(`${base}/api/files/workspace/content?${query}`, {
    headers: { cookie: "webuiuser=alice" },
    redirect: "manual",
  });

test("sandbox markdown download binds to the viewer's personal workspace file at that path", async () => {
  const response = await get("path=reports%2Finterview-list.csv");
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `/api/files/${workspaceArtifactId("personal:alice", "reports/interview-list.csv")}/content`,
  );
});

test("sandbox markdown download binds to the conversation scope's workspace file", async () => {
  const response = await get("path=reports%2Finterview-list.csv&scope=channel%3AC1");
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `/api/files/${workspaceArtifactId("channel:C1", "reports/interview-list.csv")}/content`,
  );
});

test("sandbox markdown download refuses paths that are not plain workspace paths", async () => {
  for (const query of ["", "path=", "path=..%2Fsecret.csv", "path=reports%2F%2Fa.csv", "path=a.csv&scope=bogus"]) {
    const response = await get(query);
    assert.equal(response.status, 400, query);
  }
});
