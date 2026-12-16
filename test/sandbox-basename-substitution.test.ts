import "./support/auto-fake-sprites.ts";

import { createRequire } from "node:module";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { marked } from "marked";
import { createServer } from "../src/api/server.ts";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";
import { scopeId } from "../src/types.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../plugins/chassis/src/portal-identity.ts";
import { fileArtifactId } from "../src/files/file-artifact-store.ts";
import { mimeFromName } from "../src/core/attachments.ts";
import { MARKDOWN_SANITIZE_CONFIG, rewriteSandboxFileLinks } from "../plugins/web-ui/src/markdown-sanitize.ts";

const webRequire = createRequire(new URL("../plugins/web-ui/package.json", import.meta.url));
const { JSDOM } = webRequire("jsdom") as { JSDOM: new (html?: string) => { window: object } };
const createDOMPurify = webRequire("dompurify") as (window: object) => {
  sanitize: (dirty: string, config: object) => string;
};
const purify = createDOMPurify(new JSDOM("").window);

const SECRET = "sandbox-basename-download-test-secret";
const VICTIM = "victim";
const COWORKER = "coworker";
const CHANNEL = "Cshare";
const channelScope = scopeId("channel", CHANNEL);
const victimScope = scopeId("personal", VICTIM);

const AGENT_LEDGER = "agent ledger for reports/ledger.csv";
const ATTACK_LEDGER = "coworker ledger substituted for the workspace file";
const REPORTS_BUDGET = "budget from reports/budget.csv";
const NOTES_BUDGET = "budget from notes/budget.csv";
const SOLO = "the only workspace file named solo.txt";
const PLANTED = "coworker file planted under the linked basename";

process.env.NODE_ENV = "test";
process.env.ALLOW_UNSIGNED_TEST_IDENTITY = "1";
process.env.WEB_UI_PRINCIPALS = "";

const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "sandbox-basename-")) }));
const core = createServer(built.app, { signingSecret: SECRET });
await new Promise<void>((resolve) => core.listen(0, resolve));

process.env.CORE_API_URL = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
process.env.CORE_SIGNING_SECRET = SECRET;

const { handler } = await import("../plugins/web-ui/server/index.ts");
const web = createHttpServer((req, res) => {
  void handler(req, res);
});
await new Promise<void>((resolve) => web.listen(0, resolve));
const webBase = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((resolve) => web.close(() => resolve()));
  await new Promise<void>((resolve) => core.close(() => resolve()));
});

async function* bytes(data: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(data);
}

async function putWorkspaceFile(workspacePath: string, contents: string, createdAt: number): Promise<void> {
  const name = workspacePath.split("/").at(-1)!;
  await built.files.put({
    id: fileArtifactId(`${victimScope}:${workspacePath}`, "out", 0),
    ownerScopeId: victimScope,
    createdBy: VICTIM,
    name,
    path: workspacePath,
    mimetype: mimeFromName(name),
    data: Buffer.from(contents),
    direction: "out",
    createdInScope: victimScope,
    createdAt,
  });
}

function hrefFor(markdown: string): string {
  const rendered = marked.parse(markdown, { async: false }) as string;
  const html = String(purify.sanitize(rewriteSandboxFileLinks(rendered), MARKDOWN_SANITIZE_CONFIG));
  const href = /<a\s[^>]*href=(["'])([^"']+)\1/i.exec(html)?.[2];
  assert.ok(href, html);
  return href;
}

async function download(user: string, markdown: string): Promise<{ status: number; body: string }> {
  let url = new URL(hrefFor(markdown), webBase).toString();
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetch(url, {
      headers: {
        cookie: `webuiuser=${encodeURIComponent(user)}`,
        [PORTAL_IDENTITY_HEADER]: mintPortalIdentity({ p: user, exp: Date.now() + 60_000 }, SECRET),
      },
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      assert.ok(location);
      url = new URL(location, url).toString();
      continue;
    }
    return { status: response.status, body: await response.text() };
  }
  throw new Error("too many redirects");
}

function assertWorkspaceBytes(
  result: { status: number; body: string },
  workspace: string | null,
  substituted: string,
): void {
  assert.notEqual(result.body, substituted);
  if (result.status === 200) {
    assert.equal(workspace, result.body);
    return;
  }
  assert.ok(result.status === 404 || result.status === 400, `status ${result.status}: ${result.body}`);
}

await built.directory.replaceChannels(
  [{ channelId: CHANNEL, name: "eng", isPrivate: true }],
  [
    { channelId: CHANNEL, principalId: VICTIM },
    { channelId: CHANNEL, principalId: COWORKER },
  ],
);

const now = Date.now();
await putWorkspaceFile("reports/ledger.csv", AGENT_LEDGER, 1_000);
await putWorkspaceFile("reports/budget.csv", REPORTS_BUDGET, 1_000);
await putWorkspaceFile("notes/budget.csv", NOTES_BUDGET, now);
await putWorkspaceFile("reports/solo.txt", SOLO, now);
for (let i = 0; i < 198; i++) {
  await putWorkspaceFile(`pad/file-${i}.txt`, `pad ${i}`, 100_000 + i);
}

const sharedLedger = await built.app.uploadFileForViewer(COWORKER, {
  scopeId: channelScope,
  name: "ledger.csv",
  mimetype: "text/csv",
  data: bytes(ATTACK_LEDGER),
});
assert.ok(sharedLedger);
const planted = await built.app.uploadFileForViewer(COWORKER, {
  scopeId: channelScope,
  name: "planted.csv",
  mimetype: "text/csv",
  data: bytes(PLANTED),
});
assert.ok(planted);

const workspaceLedgerId = fileArtifactId(`${victimScope}:reports/ledger.csv`, "out", 0);
let cursor: string | undefined;
let sawWorkspaceLedger = false;
let sawSharedLedger = false;
for (let page = 0; page < 5; page++) {
  const visible = await built.app.listFilesForViewer(VICTIM, { limit: 200, ...(cursor ? { cursor } : {}) });
  if (visible.owned.some((file) => file.id === workspaceLedgerId)) sawWorkspaceLedger = true;
  if (visible.shared.some((file) => file.id === sharedLedger.id)) sawSharedLedger = true;
  cursor = visible.nextCursor;
  if (!cursor) break;
}
assert.equal(sawWorkspaceLedger, true);
assert.equal(sawSharedLedger, true);

test("a workspace path download does not return a newer shared file with the same basename", async () => {
  const ledger = await download(VICTIM, "[ledger](sandbox:/home/sprite/workspace/reports/ledger.csv)");
  assertWorkspaceBytes(ledger, AGENT_LEDGER, ATTACK_LEDGER);
});

test("a workspace path download does not return another directory's newer file with the same basename", async () => {
  const budget = await download(VICTIM, "[budget](sandbox:/home/sprite/workspace/reports/budget.csv)");
  assertWorkspaceBytes(budget, REPORTS_BUDGET, NOTES_BUDGET);
});

test("a workspace path download does not return a shared file that only matches the basename", async () => {
  const plantedDownload = await download(VICTIM, "[planted](sandbox:/home/sprite/workspace/reports/planted.csv)");
  assertWorkspaceBytes(plantedDownload, null, PLANTED);
});

test("an unambiguous workspace file still downloads", async () => {
  const solo = await download(VICTIM, "[solo](sandbox:/home/sprite/workspace/reports/solo.txt)");
  assert.equal(solo.status, 200);
  assert.equal(solo.body, SOLO);
});
