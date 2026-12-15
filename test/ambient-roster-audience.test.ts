import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/wiring.ts";
import { testConfig } from "./support/test-config.ts";
import { orgId } from "../src/config.ts";
import { scopeId } from "../src/types.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const ALICE = "alice@acme.com";

type Room = {
  container: string;
  kind: "channel" | "group";
  seed(built: ReturnType<typeof buildApp>): Promise<void>;
};

async function ambientTurnRan(room: Room): Promise<boolean> {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ambient-roster-")) }));
  built.runtime.start();
  try {
    built.config.setExternalSlackParticipants(scopeId("org", orgId()), false);
    await built.directory.replace([{ principalId: ALICE, displayName: "Alice", type: "internal", slackId: "U1" }]);
    await room.seed(built);
    const cred = await built.keychain!.save({
      ownerId: ALICE,
      service: "room-api",
      secret: "placeholder-standing-secret",
      envKey: "STANDING_ROOM_KEY",
      accountLabel: "room",
    });
    await built.keychain!.createGrant({
      credentialId: cred.id,
      ownerId: ALICE,
      audienceScopeId: scopeId(room.kind, room.container),
      mode: "standing",
      purpose: "room automation",
    });
    await built.app.setChannelPolicy(room.container, "!engage !post room reply", ALICE);
    await built.app.ingestSurfaceEvents([
      { container: room.container, ts: "100.1", authorId: "U1", text: "ship it", kind: room.kind, createdAt: 1 },
    ]);
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const delivered = (await built.deliveries.pending("slack")).length > 0;
      const materialized = (await built.auditLog.events()).some((e) => e.action === "keychain.materialize");
      if (delivered || materialized) return true;
      await sleep(40);
    }
    return false;
  } finally {
    await built.runtime.stop();
  }
}

test("a proactive ambient turn runs in a channel whose synced roster is all internal", async () => {
  const ran = await ambientTurnRan({
    container: "C-internal",
    kind: "channel",
    seed: async (built) => {
      await built.directory.replaceChannels(
        [{ channelId: "C-internal", name: "internal", isPrivate: false }],
        [{ channelId: "C-internal", principalId: ALICE }],
      );
    },
  });
  assert.equal(ran, true);
});

test("a proactive ambient turn is refused in a channel synced as external", async () => {
  const ran = await ambientTurnRan({
    container: "C-external",
    kind: "channel",
    seed: async (built) => {
      await built.directory.replaceChannels(
        [{ channelId: "C-external", name: "external", isPrivate: false, isExternal: true }],
        [{ channelId: "C-external", principalId: ALICE }],
      );
    },
  });
  assert.equal(ran, false);
});

test("a proactive ambient turn is refused when the channel roster holds a non-internal member", async () => {
  const ran = await ambientTurnRan({
    container: "C-mixed",
    kind: "channel",
    seed: async (built) => {
      await built.directory.replaceChannels(
        [{ channelId: "C-mixed", name: "mixed", isPrivate: false }],
        [
          { channelId: "C-mixed", principalId: ALICE },
          { channelId: "C-mixed", principalId: "eve@partner.example" },
        ],
      );
    },
  });
  assert.equal(ran, false);
});

test("a proactive ambient turn is refused in a group whose roster is unknown", async () => {
  const ran = await ambientTurnRan({ container: "G-unknown", kind: "group", seed: async () => {} });
  assert.equal(ran, false);
});

test("a proactive ambient turn runs in a group whose synced roster is all internal", async () => {
  const ran = await ambientTurnRan({
    container: "G-internal",
    kind: "group",
    seed: async (built) => {
      await built.directory.upsertGroup("G-internal", [ALICE]);
    },
  });
  assert.equal(ran, true);
});
