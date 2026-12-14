import "./support/auto-fake-sprites.ts";

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer } from "../src/api/server.ts";
import { buildApp, type BuiltApp } from "../src/wiring.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, OAUTH_CONSENT_AUD } from "../src/auth/capability-token.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../plugins/chassis/src/portal-identity.ts";
import { PROVIDERS, openOAuthState, type FetchLike } from "../src/connectors/oauth.ts";
import type { ProvisionOptions, Sandbox } from "../src/sandbox/sandbox.ts";
import type { ConnectorTokenStore } from "../src/credentials/keychain.ts";
import type { App } from "../src/api/app.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "oauth-binding-signing-secret-value";
const CAPABILITY = "oauth-binding-capability-secret-value";
const PORTAL = "oauth-binding-portal-identity-secret";

const oauthEnv = Object.fromEntries(
  Object.values(PROVIDERS).flatMap((provider) => [
    [provider.clientIdEnv, "test-oauth-client-id"],
    [provider.clientSecretEnv, "test-oauth-client-secret"],
  ]),
) as NodeJS.ProcessEnv;

const ACCOUNT_SLOTS = [undefined, "personal", "company"] as const;

function sign(method: string, pathWithQuery: string, body = ""): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000);
  return {
    "content-type": "application/json",
    "x-timestamp": String(ts),
    "x-signature": signRequest(SECRET, ts, `${method}\n${pathWithQuery}\n${body}`),
  };
}

function portalActor(principalId: string): Record<string, string> {
  return {
    [PORTAL_IDENTITY_HEADER]: mintPortalIdentity({ p: principalId, exp: Date.now() + 60_000 }, PORTAL),
    "x-consent-clicker": principalId,
  };
}

function cookieHeader(res: Response): string {
  const jar = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function codeOf(body: string): string {
  if (body.trim().startsWith("{")) {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === "string" ? parsed.code : "";
  }
  return new URLSearchParams(body).get("code") ?? "";
}

function placeholderGrant(provider: string): string {
  return `placeholder-grant-${provider}-${randomUUID()}`;
}

function startHarness(fetchImpl: FetchLike): { base: string; built: BuiltApp; close: () => Promise<void> } {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "oauth-bind-")),
      signingSecret: SECRET,
      capabilitySecret: CAPABILITY,
      portalIdentitySecret: PORTAL,
    }),
  );
  const server: Server = createServer(built.app, {
    signingSecret: SECRET,
    capabilitySecret: CAPABILITY,
    portalIdentitySecret: PORTAL,
    requireSignedPortalIdentity: true,
    identity: built.identity,
    replayDedupe: built.replayDedupe,
    connectorTokens: built.connectorTokens,
    consentLinks: built.consentLinks,
    auditLog: built.auditLog,
    oauthEnv,
    oauthFetch: fetchImpl,
    publicUrl: "http://callback.test",
    portalUrl: "http://callback.test",
  });
  server.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    built,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function tokenFetch(grants: Map<string, string>, exchanges: { n: number }): FetchLike {
  return async (url, init) => {
    exchanges.n += 1;
    const code = codeOf(init.body);
    const grant = grants.get(code);
    if (!grant) throw new Error("token endpoint called for an unexpected authorization code");
    if (String(url).includes("slack.com")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, authed_user: { access_token: grant } }) };
    }
    return { ok: true, status: 200, json: async () => ({ access_token: grant, expires_in: 3600 }) };
  };
}

async function holdsGrant(store: ConnectorTokenStore, principalId: string, hosts: readonly string[], grant: string) {
  for (const host of hosts) {
    for (const accountType of ACCOUNT_SLOTS) {
      if ((await store.connectorAccessToken(host, principalId, accountType)) === grant) return true;
    }
  }
  return false;
}

async function dmEnvironments(app: App, sandbox: Sandbox, principalId: string, thread: string) {
  const captures: Record<string, string>[] = [];
  const real = sandbox.provision.bind(sandbox);
  sandbox.provision = (layers: Parameters<Sandbox["provision"]>[0], opts?: ProvisionOptions) => {
    if (opts?.env) captures.push({ ...opts.env });
    return real(layers, opts);
  };
  const res = await app.turn({
    surface: "test",
    actor: { externalId: principalId },
    conversation: { kind: "dm", threadRef: thread },
    text: "!run true",
  });
  assert.equal(res.status, "ok", res.reason);
  assert.ok(captures.length > 0, "the direct-message turn never provisioned an agent environment");
  return captures;
}

function grantInEnvironments(captures: Record<string, string>[], grant: string): boolean {
  return captures.some((env) => Object.values(env).includes(grant));
}

async function startDirect(
  base: string,
  provider: string,
  principalId: string,
  accountType?: string,
): Promise<{ authorizeUrl: string; cookies: string }> {
  const redirectUri = `http://callback.test/v1/connectors/oauth/${encodeURIComponent(provider)}/callback`;
  const params = new URLSearchParams({ principalId, redirectUri, returnTo: "/keychain" });
  if (accountType) params.set("accountType", accountType);
  const path = `/v1/connectors/oauth/${encodeURIComponent(provider)}/start?${params.toString()}`;
  const res = await fetch(`${base}${path}`, { headers: { ...sign("GET", path), ...portalActor(principalId) } });
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { authorizeUrl?: string };
  assert.equal(typeof body.authorizeUrl, "string");
  return { authorizeUrl: body.authorizeUrl!, cookies: cookieHeader(res) };
}

async function callback(
  base: string,
  provider: string,
  authorizeUrl: string,
  code: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
  const path = `/v1/connectors/oauth/${encodeURIComponent(provider)}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
  return fetch(`${base}${path}`, { headers, redirect: "manual" });
}

function reportedConnected(res: Response, body: string): boolean {
  const location = res.headers.get("location") ?? "";
  return /(?:^|[?&])status=connected(?:&|$)/.test(location) || /"ok"\s*:\s*true/.test(body);
}

describe("connector OAuth consent is bound to the person who approves it", { concurrency: 1 }, () => {
  test("a transferred direct-connect authorize URL does not give the starter the coworker's provider access", async () => {
    const grants = new Map<string, string>();
    const exchanges = { n: 0 };
    const srv = startHarness(tokenFetch(grants, exchanges));
    const provider = "google";
    const grant = placeholderGrant(provider);
    const code = `code-${randomUUID()}`;
    grants.set(code, grant);
    try {
      const started = await startDirect(srv.base, provider, "attacker");
      const state = await openOAuthState(new URL(started.authorizeUrl).searchParams.get("state") ?? "", {
        secret: SECRET,
      });
      assert.equal(state.principalId, "attacker");
      const foreign = await callback(srv.base, provider, started.authorizeUrl, code);
      const foreignBody = await foreign.text();
      const captures = await dmEnvironments(srv.built.app, srv.built.sandbox, "attacker", "dm:attacker:transferred");
      assert.equal(grantInEnvironments(captures, grant), false);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "attacker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "coworker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(exchanges.n, 0);
      assert.equal(foreignBody.includes(grant), false);
      assert.equal(reportedConnected(foreign, foreignBody), false);
      assert.equal(await srv.built.replayDedupe!.claim(`oauth:${state.nonce}`, Date.now() + 60_000), true);
    } finally {
      await srv.close();
    }
  });

  test("a coworker signed in to the portal cannot complete the starter's direct-connect callback", async () => {
    const grants = new Map<string, string>();
    const exchanges = { n: 0 };
    const srv = startHarness(tokenFetch(grants, exchanges));
    const grant = placeholderGrant("google");
    const code = `code-${randomUUID()}`;
    grants.set(code, grant);
    try {
      const started = await startDirect(srv.base, "google", "attacker");
      const foreign = await callback(srv.base, "google", started.authorizeUrl, code, {
        ...portalActor("coworker"),
      });
      const foreignBody = await foreign.text();
      const captures = await dmEnvironments(
        srv.built.app,
        srv.built.sandbox,
        "attacker",
        "dm:attacker:coworker-session",
      );
      assert.equal(grantInEnvironments(captures, grant), false);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "attacker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "coworker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(exchanges.n, 0);
      assert.equal(foreignBody.includes(grant), false);
      assert.equal(reportedConnected(foreign, foreignBody), false);
    } finally {
      await srv.close();
    }
  });

  test("a consent link the starter redeemed still does not accept the coworker's approval", async () => {
    const grants = new Map<string, string>();
    const exchanges = { n: 0 };
    const srv = startHarness(tokenFetch(grants, exchanges));
    const grant = placeholderGrant("google");
    const code = `code-${randomUUID()}`;
    grants.set(code, grant);
    try {
      const cap = await mintCapabilityToken(
        {
          actorId: "attacker",
          scopeId: "personal:attacker",
          aud: OAUTH_CONSENT_AUD,
          exp: Date.now() + CAPABILITY_TTL_MS,
        },
        CAPABILITY,
      );
      const mintBody = JSON.stringify({ provider: "google" });
      const mintRes = await fetch(`${srv.base}/v1/connectors/oauth/consent/mint`, {
        method: "POST",
        headers: { ...sign("POST", "/v1/connectors/oauth/consent/mint", mintBody), "x-agent-capability": cap },
        body: mintBody,
      });
      assert.equal(mintRes.status, 200, await mintRes.clone().text());
      const { connectPath } = (await mintRes.json()) as { connectPath: string };
      const linkId = connectPath.split("/").filter(Boolean).at(-1)?.split("?")[0] ?? "";
      const redeemPath = `/v1/connectors/oauth/consent/redeem/${linkId}`;
      const redeemRes = await fetch(`${srv.base}${redeemPath}`, {
        headers: { ...sign("GET", redeemPath), ...portalActor("attacker") },
      });
      assert.equal(redeemRes.status, 200, await redeemRes.clone().text());
      const decision = (await redeemRes.json()) as { status?: string; authorizeUrl?: string };
      assert.equal(decision.status, "authorize");
      assert.equal(typeof decision.authorizeUrl, "string");
      const foreign = await callback(srv.base, "google", decision.authorizeUrl!, code, portalActor("coworker"));
      const foreignBody = await foreign.text();
      assert.equal(await holdsGrant(srv.built.connectorTokens, "attacker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "coworker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(exchanges.n, 0);
      assert.equal(foreignBody.includes(grant), false);
      assert.equal(reportedConnected(foreign, foreignBody), false);
      assert.equal((await srv.built.consentLinks.peek(linkId)).ok, true);
    } finally {
      await srv.close();
    }
  });

  test("every connector provider rejects a transferred authorize URL before storing a token", async () => {
    const grants = new Map<string, string>();
    const exchanges = { n: 0 };
    const srv = startHarness(tokenFetch(grants, exchanges));
    try {
      const leaked: string[] = [];
      for (const provider of Object.keys(PROVIDERS)) {
        const grant = placeholderGrant(provider);
        const code = `code-${provider}-${randomUUID()}`;
        grants.set(code, grant);
        const started = await startDirect(srv.base, provider, "attacker");
        const state = await openOAuthState(new URL(started.authorizeUrl).searchParams.get("state") ?? "", {
          secret: SECRET,
        });
        const before = exchanges.n;
        const foreign = await callback(srv.base, provider, started.authorizeUrl, code);
        const foreignBody = await foreign.text();
        const stored = await holdsGrant(srv.built.connectorTokens, "attacker", PROVIDERS[provider]!.hosts, grant);
        const consumed = (await srv.built.replayDedupe!.claim(`oauth:${state.nonce}`, Date.now() + 60_000)) === false;
        if (
          exchanges.n !== before ||
          stored ||
          foreignBody.includes(grant) ||
          reportedConnected(foreign, foreignBody) ||
          consumed
        ) {
          leaked.push(provider);
        }
      }
      assert.deepEqual(leaked, []);
    } finally {
      await srv.close();
    }
  });

  test("the person who started the connection still receives their own provider token on a later DM", async () => {
    const grants = new Map<string, string>();
    const exchanges = { n: 0 };
    const srv = startHarness(tokenFetch(grants, exchanges));
    const grant = placeholderGrant("google");
    const code = `code-${randomUUID()}`;
    grants.set(code, grant);
    try {
      const started = await startDirect(srv.base, "google", "owner");
      const headers: Record<string, string> = { ...portalActor("owner") };
      if (started.cookies) headers.cookie = started.cookies;
      const done = await callback(srv.base, "google", started.authorizeUrl, code, headers);
      const body = await done.text();
      assert.equal(exchanges.n, 1);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "owner", PROVIDERS.google!.hosts, grant), true);
      assert.equal(await holdsGrant(srv.built.connectorTokens, "coworker", PROVIDERS.google!.hosts, grant), false);
      assert.equal(body.includes(grant), false);
      const captures = await dmEnvironments(srv.built.app, srv.built.sandbox, "owner", "dm:owner:own-connect");
      assert.equal(grantInEnvironments(captures, grant), true);
    } finally {
      await srv.close();
    }
  });
});
