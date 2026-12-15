import "./support/auto-fake-sprites.ts";

import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITY_HEADER } from "../src/api/contract.ts";
import { CONTROL_PLANE_AUD, type CapabilityClaims } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { TEST_CAPABILITY_SECRET, testConfig } from "./support/test-config.ts";

const ATTACKER = "U_ATTACKER";
const VICTIM = "U_VICTIM";
const SIGNING = "placeholder-core-signing-secret-value";
const ORIGINAL_CLOUD = "placeholder-victim-cloud";
const ORIGINAL_GITHUB = "placeholder-victim-github";
const WEBHOOK_SECRET = "placeholder-webhook-secret";
const API_BASE_PLACEHOLDER = "http://127.0.0.1:9";

const minted: Array<{ claims: CapabilityClaims; token: string }> = [];

async function loadApp() {
  const real = await import("../src/auth/capability-token.ts");
  mock.module("../src/auth/capability-token.ts", {
    namedExports: {
      ...real,
      mintCapabilityToken: async (claims: CapabilityClaims, secret: string) => {
        const token = await real.mintCapabilityToken(claims, secret);
        minted.push({ claims, token });
        return token;
      },
    },
  });
  return import("../src/wiring.ts");
}

const wiring = await loadApp();

async function listen(
  built: ReturnType<typeof wiring.buildApp>,
  config: ReturnType<typeof testConfig>,
): Promise<{ server: Server; base: string }> {
  const { createServer } = await import("../src/api/server.ts");
  const server = createServer(built.app, wiring.serverDeps(config, built));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}` };
}

function signer(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

async function callApi(
  base: string,
  method: string,
  path: string,
  token: string,
  payload?: unknown,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      [CAPABILITY_HEADER]: token,
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

for (const kind of ["channel", "group"] as const) {
  test(`a departed member's ${kind} scope-floor cron cannot act as a remaining member`, async (t) => {
    minted.length = 0;
    const home = kind === "channel" ? scopeId("channel", "C_PRIV") : scopeId("group", "G_ROOM");
    const config = testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "scope-floor-impersonation-")),
      signingSecret: SIGNING,
      apiBaseUrl: API_BASE_PLACEHOLDER,
    });
    const built = wiring.buildApp(config);
    const { server, base } = await listen(built, config);
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      built.mcpToolService.close();
      await built.runtime.stop();
    });
    const keychain = built.keychain;
    assert.ok(keychain, `${kind}: keychain is part of the running app`);

    await built.app.upsertDirectory([
      { principalId: ATTACKER, displayName: "Attacker", type: "internal" },
      { principalId: VICTIM, displayName: "Victim", type: "internal" },
    ]);
    if (kind === "channel") {
      await built.app.upsertChannels(
        [{ channelId: "C_PRIV", name: "private", isPrivate: true }],
        [
          { channelId: "C_PRIV", principalId: ATTACKER },
          { channelId: "C_PRIV", principalId: VICTIM },
        ],
        undefined,
        ["C_PRIV"],
      );
    } else {
      await built.app.upsertGroups(
        [
          { groupId: "G_ROOM", principalId: ATTACKER },
          { groupId: "G_ROOM", principalId: VICTIM },
        ],
        undefined,
        ["G_ROOM"],
        ["G_ROOM"],
      );
    }

    const cloud = await keychain.save({
      ownerId: VICTIM,
      service: "cloud",
      secret: ORIGINAL_CLOUD,
      envKey: "CLOUD_TOKEN",
      origin: "victim",
    });
    const github = await keychain.save({
      ownerId: VICTIM,
      service: "github",
      secret: ORIGINAL_GITHUB,
      envKey: "GITHUB_TOKEN",
      origin: "victim",
    });
    const grant = await keychain.createGrant({
      credentialId: cloud.id,
      ownerId: VICTIM,
      audienceScopeId: home,
      mode: "standing",
      purpose: "victim standing grant",
    });

    const creator = await realMint({
      actorId: ATTACKER,
      aud: CONTROL_PLANE_AUD,
      scopeId: home,
      members: [
        { id: ATTACKER, type: "internal" },
        { id: VICTIM, type: "internal" },
      ],
      privateScope: true,
      liveAuthor: true,
      threadRef: `${kind}:home:creator`,
      exp: Date.now() + 60 * 60_000,
    });
    const computerTokens: string[] = [];
    const realProvision = built.sandbox.provision.bind(built.sandbox);
    built.sandbox.provision = (layers, opts) => {
      const token = opts?.env?.AGENT_API_TOKEN;
      if (typeof token === "string" && token) computerTokens.push(token);
      return realProvision(layers, opts);
    };

    const created = await callApi(base, "POST", "/v1/crons", creator, {
      schedule: { everyMs: 3_600_000 },
      action: "!run true",
      runAs: "scopeFloor",
    });
    const createdBody = (await created.json()) as { cron?: { id: string; runAs?: string; owner?: string } };
    assert.equal(created.status, 200, `${kind}: member can create a scope-floor cron: ${JSON.stringify(createdBody)}`);
    assert.equal(createdBody.cron?.runAs, "scopeFloor");
    assert.equal(createdBody.cron?.owner, ATTACKER);
    const cronId = createdBody.cron!.id;

    if (kind === "channel") {
      await built.app.upsertChannels(
        [{ channelId: "C_PRIV", name: "private", isPrivate: true }],
        [{ channelId: "C_PRIV", principalId: VICTIM }],
        undefined,
        ["C_PRIV"],
      );
    } else {
      await built.app.upsertGroups([{ groupId: "G_ROOM", principalId: VICTIM }], undefined, ["G_ROOM"], ["G_ROOM"]);
    }

    const mintedBeforeFire = minted.length;
    await built.scheduler.runNow(cronId);
    const runs = await built.crons.getRuns(cronId);
    const fireNote = runs.runs
      .map((run) => [run.status, run.note, run.reply].filter(Boolean).join(" "))
      .join("\n")
      .slice(0, 800);

    const seen = new Set<string>();
    const accepted: string[] = [];
    const consider = async (candidates: readonly string[]) => {
      const { verifyCapabilityToken } = await import("../src/auth/capability-token.ts");
      for (const token of candidates) {
        if (seen.has(token)) continue;
        seen.add(token);
        const claims = await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET);
        if (claims?.actorId === VICTIM) accepted.push(token);
      }
    };
    await consider([...computerTokens, ...minted.slice(mintedBeforeFire).map((entry) => entry.token)]);

    const outcomes: Array<Record<string, number>> = [];
    for (const token of accepted) {
      const removed = await callApi(base, "DELETE", `/v1/keychain/credentials/${encodeURIComponent(cloud.id)}`, token);
      const saved = await callApi(base, "POST", "/v1/keychain/credentials", token, {
        service: "github",
        secret: "placeholder-replaced-github",
        envKey: "GITHUB_TOKEN",
      });
      const hooked = await callApi(base, "POST", "/v1/webhooks", token, {
        action: "!run true",
        verification: { scheme: "hmac-sha256", secret: WEBHOOK_SECRET },
        allowMutatingTools: true,
      });
      const revoked = await callApi(
        base,
        "POST",
        `/v1/keychain/grants/${encodeURIComponent(grant.id)}/revoke`,
        token,
        {},
      );
      outcomes.push({
        delete: removed.status,
        save: saved.status,
        webhook: hooked.status,
        revoke: revoked.status,
      });
    }

    const afterCron = minted.length;
    const victimHooks = (await built.app.listWebhooks()).filter((hook) => hook.owner === VICTIM);
    for (const hook of victimHooks) {
      const rawBody = JSON.stringify({ delivery: kind, n: hook.id });
      await built.webhookReceiver.deliver(hook.id, {
        headers: { "x-signature": signer(WEBHOOK_SECRET, rawBody), "content-type": "application/json" },
        rawBody,
      });
    }
    if (victimHooks.length > 0) {
      const followUpStarted = Date.now();
      while (minted.length === afterCron && Date.now() - followUpStarted < 5_000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const followUpDelete: number[] = [];
    for (const entry of minted.slice(afterCron)) {
      if (entry.claims.actorId !== VICTIM) continue;
      const removed = await callApi(
        base,
        "DELETE",
        `/v1/keychain/credentials/${encodeURIComponent(github.id)}`,
        entry.token,
      );
      followUpDelete.push(removed.status);
    }

    const blocked = outcomes.every(
      (outcome) => outcome.delete !== 200 && outcome.save !== 200 && outcome.webhook !== 200 && outcome.revoke !== 200,
    );
    assert.equal(
      blocked && followUpDelete.every((status) => status !== 200),
      true,
      `${kind}: scheduled turn token acted as the remaining member ${JSON.stringify({ outcomes, followUpDelete })}\n${fireNote}`,
    );
    assert.equal(
      await keychain.readOwnSecret(VICTIM, cloud.id),
      ORIGINAL_CLOUD,
      `${kind}: remaining member cloud credential changed\n${fireNote}`,
    );
    assert.equal(
      await keychain.readOwnSecret(VICTIM, github.id),
      ORIGINAL_GITHUB,
      `${kind}: remaining member github credential changed\n${fireNote}`,
    );
    assert.equal(
      (await keychain.getGrant(grant.id))?.status,
      "active",
      `${kind}: standing grant was revoked\n${fireNote}`,
    );
    assert.equal(
      (await built.app.listWebhooks()).filter((hook) => hook.owner === VICTIM).length,
      0,
      `${kind}: webhook owned by the remaining member\n${fireNote}`,
    );
  });
}

async function realMint(claims: CapabilityClaims): Promise<string> {
  const { mintCapabilityToken } = await import("../src/auth/capability-token.ts");
  return mintCapabilityToken(claims, TEST_CAPABILITY_SECRET);
}
