import { mkdtempSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createApp } from "../src/api/app.ts";
import { createServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { createDirectoryStore } from "../src/directory/directory-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createMemorySessionStore } from "../src/sessions/memory-session-store.ts";
import { mintDeployGitAccess } from "../src/deploy/access-token.ts";
import { scopeId } from "../src/types.ts";

const SECRET = "deployment-git-body-limit-placeholder";
const ACCEPT_LIMIT = 64 * 1024 * 1024;
const CHUNK = Buffer.alloc(256 * 1024, 0x61);

interface FloodResult {
  status: number | null;
  sent: number;
  retained: number;
  peak: number;
  closedByServer: boolean;
}

function retainedSince(baseline: number): number {
  return process.memoryUsage().arrayBuffers - baseline;
}

async function fixture(): Promise<{
  base: string;
  close: () => Promise<void>;
  app: ReturnType<typeof createApp>;
  deploy: ReturnType<typeof createDeployService>;
}> {
  const deployStore = createDeployStore({ git: { repoRoot: mkdtempSync(join(tmpdir(), "git-body-repo-")) } });
  const acl: AclStore = createAclStore();
  const deploy = createDeployService({
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 9 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "git-body-deploy-")),
  });
  const identity = createIdentityService();
  const app = createApp({
    deploy,
    acl,
    directory: createDirectoryStore(),
    sessions: createMemorySessionStore(),
    identity,
  } as unknown as Parameters<typeof createApp>[0]);
  const server: Server = createServer(app, { signingSecret: SECRET, identity });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    app,
    deploy,
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function gitToken(deploymentId: string, permission: "read" | "write"): Promise<string> {
  return mintDeployGitAccess(SECRET, {
    deploymentId,
    permission,
    principalId: "U1",
    exp: Date.now() + 60_000,
  });
}

function basic(token: string): string {
  return `Basic ${Buffer.from(`deployment:${token}`).toString("base64")}`;
}

async function publish(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const deployment = await f.app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "node server.js",
    files: [{ path: "server.js", data: "console.log('v1')" }],
  });
  return deployment.id;
}

function post(
  base: string,
  deploymentId: string,
  tail: "git-upload-pack" | "git-receive-pack",
  authorization: string | null,
  framing: "chunked" | "content-length",
): Promise<FloodResult> {
  const baseline = process.memoryUsage().arrayBuffers;
  return new Promise((resolve) => {
    let sent = 0;
    let peak = 0;
    let settled = false;
    let clientAborted = false;
    const sample = () => {
      peak = Math.max(peak, retainedSince(baseline));
    };
    const finish = (status: number | null, closedByServer: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sample();
      clientAborted = true;
      req.destroy();
      resolve({ status, sent, retained: retainedSince(baseline), peak, closedByServer });
    };
    const headers: Record<string, string> = {
      "content-type":
        tail === "git-upload-pack" ? "application/x-git-upload-pack-request" : "application/x-git-receive-pack-request",
    };
    if (authorization) headers.authorization = authorization;
    if (framing === "content-length") headers["content-length"] = String(ACCEPT_LIMIT + CHUNK.length);
    const req = httpRequest(
      `${base}/v1/deployments/${encodeURIComponent(deploymentId)}/git/${tail}`,
      { method: "POST", headers },
      (res) => {
        res.resume();
        finish(res.statusCode ?? null, true);
      },
    );
    req.on("error", () => finish(null, !clientAborted));
    const timer = setTimeout(() => {
      clientAborted = true;
      req.destroy();
      finish(null, false);
    }, 20_000);
    const write = () => {
      if (settled) return;
      if (sent >= ACCEPT_LIMIT) {
        setTimeout(() => {
          if (settled) return;
          clientAborted = true;
          req.destroy();
          finish(null, false);
        }, 500);
        return;
      }
      const ok = req.write(CHUNK);
      sent += CHUNK.length;
      sample();
      if (!ok) req.once("drain", write);
      else setImmediate(write);
    };
    write();
  });
}

function assertBodyStaysBounded(service: string, result: FloodResult): void {
  const detail = `${service} sent=${result.sent} retained=${result.retained} peak=${result.peak} status=${result.status} closedByServer=${result.closedByServer}`;
  assert.ok(result.closedByServer, `unbounded deployment git body was accepted (${detail})`);
  assert.notEqual(result.status, 401, detail);
  assert.notEqual(result.status, 403, detail);
  if (result.status !== null) assert.ok(result.status >= 400 && result.status < 500, detail);
}

async function smallPost(
  base: string,
  deploymentId: string,
  tail: "git-upload-pack" | "git-receive-pack",
  token: string,
): Promise<number> {
  const response = await fetch(`${base}/v1/deployments/${encodeURIComponent(deploymentId)}/git/${tail}`, {
    method: "POST",
    headers: {
      authorization: basic(token),
      "content-type":
        tail === "git-upload-pack" ? "application/x-git-upload-pack-request" : "application/x-git-receive-pack-request",
    },
    body: Buffer.alloc(0),
  });
  await response.arrayBuffer();
  return response.status;
}

describe("deployment git request body bounds", { concurrency: false }, () => {
  test(
    "git-upload-pack with a read token rejects an oversized body before the core retains it",
    { timeout: 30_000 },
    async () => {
      const f = await fixture();
      try {
        const id = await publish(f);
        const token = await gitToken(id, "read");
        const small = await smallPost(f.base, id, "git-upload-pack", token);
        assert.ok(
          small !== 401 && small !== 403 && small !== 404 && small !== 413,
          `read token did not reach upload-pack (${small})`,
        );
        const flood = await post(f.base, id, "git-upload-pack", basic(token), "chunked");
        assertBodyStaysBounded("git-upload-pack", flood);
      } finally {
        await f.close();
      }
    },
  );

  test(
    "git-receive-pack with a write token rejects an oversized body before the core retains it",
    { timeout: 30_000 },
    async () => {
      const f = await fixture();
      try {
        const id = await publish(f);
        const versionsBefore = (await f.deploy.listDeployments())[0]!.versions.length;
        const write = await gitToken(id, "write");
        const small = await smallPost(f.base, id, "git-receive-pack", write);
        assert.ok(
          small !== 401 && small !== 403 && small !== 404 && small !== 413,
          `write token did not reach receive-pack (${small})`,
        );
        const flood = await post(f.base, id, "git-receive-pack", basic(write), "content-length");
        assertBodyStaysBounded("git-receive-pack", flood);
        const versionsAfter = (await f.deploy.listDeployments())[0]!.versions.length;
        assert.equal(versionsAfter, versionsBefore);
      } finally {
        await f.close();
      }
    },
  );

  test("a deployment git POST with no token is refused before the body is buffered", { timeout: 30_000 }, async () => {
    const f = await fixture();
    try {
      const id = await publish(f);
      const flood = await post(f.base, id, "git-upload-pack", null, "chunked");
      assert.equal(flood.status, 401);
      assert.ok(flood.sent < ACCEPT_LIMIT, `unauthenticated upload-pack consumed ${flood.sent} bytes`);
      assert.ok(flood.retained < 8 * 1024 * 1024, `unauthenticated upload-pack retained ${flood.retained} bytes`);
    } finally {
      await f.close();
    }
  });
});
