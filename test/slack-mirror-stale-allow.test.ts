import "./support/auto-fake-sprites.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";
import { createDirectory, type BotIdentity } from "../src/slack/directory.ts";
import { createMirror } from "../src/slack/mirror.ts";
import { registerSlackEvents } from "../src/slack/events.ts";
import { createDeduper } from "../src/slack/lib.ts";
import type { TurnHandler } from "../src/slack/turn-handler.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const ids: BotIdentity = {
  ownTeamId: "T1",
  botUserId: "UBOT",
  ownBotId: "BBOT",
  botHandle: "qmbot",
  ownWorkspaceUrl: "https://acme.slack.com/",
  identityMode: "slack-id",
};

function internalUser(id: string, name: string) {
  return {
    id,
    team_id: "T1",
    name: name.toLowerCase(),
    real_name: name,
    profile: { display_name: name, email: `${name.toLowerCase()}@example.com` },
  };
}

function externalUser(id: string, name: string) {
  return {
    id,
    team_id: "T-OTHER",
    name: name.toLowerCase(),
    real_name: name,
    profile: { display_name: name },
  };
}

class SlackApi {
  readonly usersById = new Map<string, any>();
  readonly channelsById = new Map<string, any>();
  readonly membersByChannel = new Map<string, string[]>();
  readonly membershipFailures = new Set<string>();
  readonly users = {
    info: async ({ user }: { user: string }) => ({ user: this.usersById.get(user) }),
  };
  readonly conversations = {
    info: async ({ channel }: { channel: string }) => ({ channel: this.channelsById.get(channel) }),
  };

  async *paginate(method: string, args: any): AsyncGenerator<any> {
    if (method === "users.list") {
      yield { members: [...this.usersById.values()] };
      return;
    }
    if (method === "conversations.list") {
      const types = String(args.types ?? "");
      yield {
        channels: [...this.channelsById.values()].filter((channel) =>
          types === "mpim" ? channel.is_mpim : !channel.is_mpim,
        ),
      };
      return;
    }
    if (method === "conversations.members") {
      if (this.membershipFailures.has(args.channel)) throw new Error("missing conversations:read");
      yield { members: this.membersByChannel.get(args.channel) ?? [] };
      return;
    }
    throw new Error(`unexpected pagination method: ${method}`);
  }
}

function createEventApp(client: SlackApi) {
  const messageHandlers: Array<(args: any) => Promise<void>> = [];
  return {
    client,
    message(handler: (args: any) => Promise<void>) {
      messageHandlers.push(handler);
    },
    event(_name: string, _handler: (args: any) => Promise<void>) {},
    async emitMessage(message: any) {
      for (const handler of messageHandlers) {
        await handler({
          message,
          body: { event_id: `Ev-${message.channel}-${message.ts}` },
          client,
          context: {},
        });
      }
    },
  };
}

async function openSlack() {
  const built = buildApp(testConfig());
  built.runtime.start();
  const directory = createDirectory({ core: built.slackCore, ids });
  const mirror = createMirror({
    core: built.slackCore,
    ids,
    directory,
    externalParticipantsEnabled: () => built.slackCore.externalSlackParticipants(),
  });
  const client = new SlackApi();
  const app = createEventApp(client);
  const handler: TurnHandler = {
    handleIncoming: async () => {},
    dispatch: async () => {},
    handleReactionEvent: async () => {},
    botHasStakeInThread: async () => false,
  };
  registerSlackEvents(app, { handler, mirror, directory, ids, deduper: createDeduper(100) });
  client.usersById.set("U1", internalUser("U1", "Alice"));
  client.usersById.set("U2", internalUser("U2", "Bob"));
  client.usersById.set("UX", externalUser("UX", "Mallory"));
  client.usersById.set("UBOT", { id: "UBOT", team_id: "T1", is_bot: true, name: "qmbot" });
  assert.equal(await built.slackCore.externalSlackParticipants(), false);
  return {
    built,
    client,
    app,
    async stop() {
      await built.runtime.stop();
    },
  };
}

function channel(id: string, extra: Record<string, unknown> = {}): Record<string, any> {
  return { id, name: id.toLowerCase(), is_member: true, is_private: false, ...extra };
}

async function watch(built: Awaited<ReturnType<typeof openSlack>>["built"], container: string) {
  await built.app.setChannelPolicy(container, "!engage !post room reply", "U-admin");
}

async function recorded(built: Awaited<ReturnType<typeof openSlack>>["built"], containers: string[]) {
  const messages = [];
  for (const container of containers) {
    messages.push(...(await built.app.readSurfaceMessages(container, { limit: 100 })));
  }
  const sessions = await built.sessions.listAll();
  const deliveries = await built.deliveries.pending("slack");
  return JSON.stringify({
    messages,
    threads: sessions.map((session) => session.threadRef),
    deliveries,
  });
}

async function untilLeakOrSettled(
  built: Awaited<ReturnType<typeof openSlack>>["built"],
  containers: string[],
  blocked: string[],
) {
  const deadline = Date.now() + 1_000;
  let latest = "";
  while (Date.now() < deadline) {
    latest = await recorded(built, containers);
    if (blocked.every((text) => latest.includes(text))) return latest;
    await sleep(20);
  }
  return latest;
}

function assertRoomClosed(evidence: string, kept: string, blocked: string[]) {
  assert.equal(evidence.includes(kept), true, "an all-internal message must still be mirrored");
  const leaked = blocked.filter((text) => evidence.includes(text));
  assert.deepEqual(
    leaked,
    [],
    "a message accepted from a stale all-internal decision was stored or woke an agent turn",
  );
}

test("an external member who joins after an allow decision cannot store a message or wake the agent", async () => {
  const slack = await openSlack();
  try {
    const room = "C-ROOM";
    const other = "C-OTHER";
    slack.client.channelsById.set(room, channel(room));
    slack.client.channelsById.set(other, channel(other));
    slack.client.membersByChannel.set(room, ["U1", "U2", "UBOT"]);
    slack.client.membersByChannel.set(other, ["U1", "UX", "UBOT"]);
    await watch(slack.built, room);
    await watch(slack.built, other);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      user: "U1",
      text: "internal roster is clear",
      ts: "1.0",
    });
    slack.client.membersByChannel.set(room, ["U1", "U2", "UX", "UBOT"]);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      user: "UX",
      text: "outsider message wakes the room",
      ts: "1.1",
    });
    await slack.app.emitMessage({
      channel: other,
      channel_type: "channel",
      user: "UX",
      text: "other room stays closed",
      ts: "1.2",
    });
    const evidence = await untilLeakOrSettled(
      slack.built,
      [room, other],
      ["outsider message wakes the room", "ambient:1.1", "other room stays closed", "ambient:1.2"],
    );
    assertRoomClosed(evidence, "internal roster is clear", [
      "outsider message wakes the room",
      "ambient:1.1",
      "other room stays closed",
      "ambient:1.2",
    ]);
    const pending = (await slack.built.deliveries.pending("slack")) as Array<{ destination?: { target?: string } }>;
    assert.equal(
      pending.some((delivery) => delivery.destination?.target === other),
      false,
    );
  } finally {
    await slack.stop();
  }
});

test("an external member who joins a group DM after an allow decision cannot store a message or wake the agent", async () => {
  const slack = await openSlack();
  try {
    const room = "G-ROOM";
    slack.client.channelsById.set(room, { id: room, is_member: true, is_private: true, is_mpim: true });
    slack.client.membersByChannel.set(room, ["U1", "U2", "UBOT"]);
    await watch(slack.built, room);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "mpim",
      user: "U1",
      text: "group roster is clear",
      ts: "2.0",
    });
    slack.client.membersByChannel.set(room, ["U1", "U2", "UX", "UBOT"]);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "mpim",
      user: "UX",
      text: "outsider group message wakes the room",
      ts: "2.1",
    });
    const evidence = await untilLeakOrSettled(
      slack.built,
      [room],
      ["outsider group message wakes the room", "ambient:2.1"],
    );
    assertRoomClosed(evidence, "group roster is clear", ["outsider group message wakes the room", "ambient:2.1"]);
  } finally {
    await slack.stop();
  }
});

test("an edit is not stored or judged after the room gains an external member", async () => {
  const slack = await openSlack();
  try {
    const room = "C-EDIT";
    slack.client.channelsById.set(room, channel(room));
    slack.client.membersByChannel.set(room, ["U1", "U2", "UBOT"]);
    await watch(slack.built, room);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      user: "U1",
      text: "edit roster is clear",
      ts: "3.0",
    });
    slack.client.membersByChannel.set(room, ["U1", "U2", "UX", "UBOT"]);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      subtype: "message_changed",
      message: { user: "UX", text: "outsider edit wakes the room", ts: "3.1" },
      ts: "3.2",
    });
    const evidence = await untilLeakOrSettled(slack.built, [room], ["outsider edit wakes the room", "ambient:3.1"]);
    assertRoomClosed(evidence, "edit roster is clear", ["outsider edit wakes the room", "ambient:3.1"]);
  } finally {
    await slack.stop();
  }
});

test("a channel that becomes externally shared stops accepting messages and agent wakes", async () => {
  const slack = await openSlack();
  try {
    const room = "C-SHARE";
    const info = channel(room);
    slack.client.channelsById.set(room, info);
    slack.client.membersByChannel.set(room, ["U1", "U2", "UBOT"]);
    await watch(slack.built, room);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "group",
      user: "U1",
      text: "private roster is clear",
      ts: "4.0",
    });
    info.is_ext_shared = true;
    await slack.app.emitMessage({
      channel: room,
      channel_type: "group",
      user: "UX",
      text: "shared channel message wakes the room",
      ts: "4.1",
    });
    const evidence = await untilLeakOrSettled(
      slack.built,
      [room],
      ["shared channel message wakes the room", "ambient:4.1"],
    );
    assertRoomClosed(evidence, "private roster is clear", ["shared channel message wakes the room", "ambient:4.1"]);
  } finally {
    await slack.stop();
  }
});

test("a later roster read failure does not keep an earlier allow open", async () => {
  const slack = await openSlack();
  try {
    const room = "C-FAIL";
    slack.client.channelsById.set(room, channel(room));
    slack.client.membersByChannel.set(room, ["U1", "U2", "UBOT"]);
    await watch(slack.built, room);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      user: "U1",
      text: "failure roster is clear",
      ts: "5.0",
    });
    slack.client.membershipFailures.add(room);
    await slack.app.emitMessage({
      channel: room,
      channel_type: "channel",
      user: "UX",
      text: "unreadable roster message wakes the room",
      ts: "5.1",
    });
    const evidence = await untilLeakOrSettled(
      slack.built,
      [room],
      ["unreadable roster message wakes the room", "ambient:5.1"],
    );
    assertRoomClosed(evidence, "failure roster is clear", ["unreadable roster message wakes the room", "ambient:5.1"]);
  } finally {
    await slack.stop();
  }
});
