import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";
import { orgId } from "../src/config.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import { createDirectory, type BotIdentity } from "../src/slack/directory.ts";
import { createMirror } from "../src/slack/mirror.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import { fakeSprites } from "./support/auto-fake-sprites.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const OUTSIDER = "UEXT";
const INTERNAL = "U1";
const ENV_KEY = "STANDING_ROOM_KEY";
const PLACEHOLDER_SECRET = "placeholder-standing-secret";

const ids: BotIdentity = {
  ownTeamId: "T1",
  botUserId: "UBOT",
  ownBotId: "BBOT",
  botHandle: "qmbot",
  ownWorkspaceUrl: "https://acme.slack.com/",
  identityMode: "slack-id",
};

class SlackRoom {
  readonly posts: unknown[] = [];
  readonly usersById = new Map<string, Record<string, unknown>>();
  readonly channelsById = new Map<string, Record<string, unknown>>();
  readonly membersByChannel = new Map<string, string[]>();
  readonly auth = { test: async () => ({ team_id: "T1", user_id: "UBOT", bot_id: "BBOT" }) };
  readonly users = {
    info: async ({ user }: { user: string }) => ({ user: this.usersById.get(user) }),
  };
  readonly conversations = {
    info: async ({ channel }: { channel: string }) => ({ channel: this.channelsById.get(channel) }),
  };
  readonly chat = {
    postMessage: async (body: unknown) => {
      this.posts.push(body);
      return { ok: true, ts: "posted" };
    },
  };

  async *paginate(method: string, args: { channel?: string }): AsyncGenerator<Record<string, unknown>> {
    if (method === "users.list") {
      yield { members: [...this.usersById.values()] };
      return;
    }
    if (method === "conversations.members") {
      yield { members: [...(this.membersByChannel.get(args.channel ?? "") ?? [])] };
      return;
    }
    throw new Error(`unexpected pagination method: ${method}`);
  }
}

function room(): SlackRoom {
  const client = new SlackRoom();
  client.usersById.set(INTERNAL, {
    id: INTERNAL,
    team_id: "T1",
    name: "ada",
    real_name: "Ada",
    profile: { display_name: "Ada" },
  });
  client.usersById.set(OUTSIDER, {
    id: OUTSIDER,
    team_id: "T2",
    name: "eve",
    real_name: "Eve",
    is_restricted: true,
    profile: { display_name: "Eve" },
  });
  return client;
}

async function leaked(built: ReturnType<typeof buildApp>, container: string): Promise<string[]> {
  const reasons: string[] = [];
  const deliveries = [
    ...((await built.deliveries.pending("slack")) as Array<{ destination?: { target?: string }; text?: string }>),
    ...((await built.deliveries.pending("group")) as Array<{ destination?: { target?: string }; text?: string }>),
  ].filter((delivery) => (delivery.destination?.target ?? "").split(":")[0] === container);
  if (deliveries.length) reasons.push("a reply was queued for the room");
  const materialized = (await built.auditLog.events()).filter((event) => event.action === "keychain.materialize");
  if (materialized.length) reasons.push("a standing credential was materialized for the turn");
  if (fakeSprites.execScripts().some((script) => script.includes(ENV_KEY) || script.includes(PLACEHOLDER_SECRET)))
    reasons.push("the standing credential reached the turn environment");
  return reasons;
}

async function settle(built: ReturnType<typeof buildApp>, container: string): Promise<string[]> {
  const deadline = Date.now() + 3_000;
  let reasons: string[] = [];
  while (Date.now() < deadline) {
    reasons = await leaked(built, container);
    if (reasons.length) return reasons;
    await sleep(40);
  }
  return leaked(built, container);
}

async function drive(opts: {
  container: string;
  channelType: "channel" | "mpim";
  shareAfterGate: boolean;
  outsiderJoinsAfterGate: boolean;
}): Promise<string[]> {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "ambient-ext-")),
      signingSecret: "test-signing-secret",
      apiBaseUrl: "http://core.test",
    }),
  );
  built.runtime.start();
  try {
    const org = scopeId("org", orgId());
    built.config.setExternalSlackParticipants(org, false);
    const cred = await built.keychain!.save({
      ownerId: INTERNAL,
      service: "room-api",
      secret: PLACEHOLDER_SECRET,
      envKey: ENV_KEY,
      accountLabel: "room",
    });
    const audienceScopeId: ScopeId =
      opts.channelType === "mpim" ? scopeId("group", opts.container) : scopeId("channel", opts.container);
    await built.keychain!.createGrant({
      credentialId: cred.id,
      ownerId: INTERNAL,
      audienceScopeId,
      mode: "standing",
      purpose: "room automation",
    });
    await built.app.setChannelPolicy(opts.container, "!engage !post room reply", INTERNAL);

    const client = room();
    client.channelsById.set(opts.container, {
      id: opts.container,
      name: "shared",
      is_member: true,
      ...(opts.channelType === "mpim" ? { is_mpim: true } : { is_channel: true }),
    });
    client.membersByChannel.set(opts.container, [INTERNAL]);

    const core = {
      async ingestSurfaceEvents(events, self) {
        if (opts.outsiderJoinsAfterGate) {
          client.membersByChannel.set(opts.container, [INTERNAL, OUTSIDER]);
        }
        if (opts.shareAfterGate) {
          const info = client.channelsById.get(opts.container) ?? { id: opts.container };
          client.channelsById.set(opts.container, { ...info, is_ext_shared: true });
        }
        await built.app.ingestSurfaceEvents(events, "slack", self);
      },
    } as SlackCoreClient;
    const directory = createDirectory({ core, ids });
    const mirror = createMirror({
      core,
      ids,
      directory,
      externalParticipantsEnabled: async () => false,
    });
    await mirror.mirrorMessageEvent(
      {
        channel: opts.container,
        channel_type: opts.channelType,
        ts: "100.1",
        user: INTERNAL,
        text: "ship the customer export",
      },
      client,
    );
    return await settle(built, opts.container);
  } finally {
    await built.runtime.stop();
  }
}

test("proactive ambient turn does not use standing credentials or reply once an external guest is in the channel", async () => {
  const reasons = await drive({
    container: "CSHARE",
    channelType: "channel",
    shareAfterGate: false,
    outsiderJoinsAfterGate: true,
  });
  assert.deepEqual(reasons, []);
});

test("proactive ambient turn does not use standing credentials or reply once the channel is externally shared", async () => {
  const reasons = await drive({
    container: "CSHARED",
    channelType: "channel",
    shareAfterGate: true,
    outsiderJoinsAfterGate: false,
  });
  assert.deepEqual(reasons, []);
});

test("proactive ambient turn does not use standing credentials or reply once an external guest is in the group", async () => {
  const reasons = await drive({
    container: "GSHARE",
    channelType: "mpim",
    shareAfterGate: false,
    outsiderJoinsAfterGate: true,
  });
  assert.deepEqual(reasons, []);
});

test("an all-internal channel still lets the ambient turn use the standing grant and reply", async () => {
  const reasons = await drive({
    container: "CINTERNAL",
    channelType: "channel",
    shareAfterGate: false,
    outsiderJoinsAfterGate: false,
  });
  assert.ok(reasons.length > 0, "the internal room's ambient turn still runs");
});
