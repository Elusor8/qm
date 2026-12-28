import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createAgentConversationLinkStore } from "../src/conversations/agent-conversation-link-store.ts";
import { createAgentConversationProjector } from "../src/conversations/agent-conversation-projector.ts";
import type { ConversationProjectionEvent } from "../src/conversations/conversation-projection-event.ts";
import {
  createPostgresProjectionReaderStore,
  projectionReaderAudienceKey,
  retireLegacyConversationProjection,
} from "../src/conversations/conversation-projection-reader-store.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { scopeId } from "../src/types.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL to run projection reader Postgres tests";
const audience = {
  mailbox: "pg-reader.example.viz",
  adapterKind: "https://example.invalid/adapter",
  adapterInstance: "qm",
  externalScope: "thread",
  externalPrincipalRef: "alice",
};

before(async () => {
  if (!URL) return;
  const pg = (await import("pg")).default;
  const pool = new pg.Pool({ connectionString: URL });
  await pool.query(
    "DROP TABLE IF EXISTS agent_conversation_projection_holds, agent_conversation_projection_event_index, agent_conversation_projection_skips, agent_conversation_projection_outbox, agent_conversation_projection_readers CASCADE",
  );
  await pool.end();
});

test("Postgres reader atomically versions checkpoint, outbox and bounded skip evidence", { skip }, async () => {
  const store = createPostgresProjectionReaderStore(URL!);
  const key = projectionReaderAudienceKey(audience);
  assert.equal(
    await store.acceptPage({
      audience,
      expectedVersion: 0,
      jobs: [
        {
          id: "event:1",
          audienceKey: key,
          eventId: "event",
          projectionRevision: 1,
          destinationRevision: 1,
          payload: { body: "processing copy" },
          createdAt: 1,
          availableAt: 0,
          attempts: 0,
          state: "ready",
          subscriptionKey: "subscription-1",
          msgId: "msg-1",
        },
      ],
      skips: Array.from({ length: 110 }, (_, index) => ({
        projectionRevision: index + 2,
        msgId: `msg-${index}`,
        code: "E_PROOF_UNAVAILABLE",
        subscriptionKey: `subscription-${index}`,
      })),
      afterCursor: "cursor-111",
    }),
    true,
  );
  assert.equal((await store.get(audience)).afterCursor, "cursor-111");
  assert.equal((await store.pending(10, Date.now())).length, 1);
  assert.equal((await store.skips(audience)).length, 100);
  assert.equal(await store.held(key, "subscription-0"), true);
  assert.equal(await store.held(key, "subscription-109"), true);
  assert.equal(await store.held(key, "unrelated"), false);
  assert.equal(await store.releaseGap(audience, "msg-0", "operator accepted incomplete history"), true);
  assert.equal(await store.held(key, "subscription-0"), false);
});

test("Postgres reader reset clears the stored cursor and bumps the version", { skip }, async () => {
  const resetAudience = { ...audience, externalPrincipalRef: "reset-reader" };
  const store = createPostgresProjectionReaderStore(URL!);
  await store.acceptPage({ audience: resetAudience, expectedVersion: 0, jobs: [], skips: [], afterCursor: "refused" });
  assert.equal(await store.reset(resetAudience, 1, "E_BAD_CURSOR", "cursor is invalid"), true);
  assert.equal(await store.reset(resetAudience, 1, "E_BAD_CURSOR", "cursor is invalid"), false);
  const checkpoint = await store.get(resetAudience);
  assert.deepEqual([checkpoint.afterCursor, checkpoint.version, checkpoint.recoveryCode], [null, 2, "E_BAD_CURSOR"]);
});

test("Postgres gap holds follow the newest revision, whichever version of the code wrote them", { skip }, async () => {
  const gapAudience = { ...audience, externalPrincipalRef: "gap-reader" };
  const key = projectionReaderAudienceKey(gapAudience);
  const store = createPostgresProjectionReaderStore(URL!);
  const pg = createPgPool(URL!, []);
  const replay = (projectionRevision: number) => ({
    id: "gap:event",
    audienceKey: key,
    eventId: "gap-event",
    projectionRevision,
    destinationRevision: 1,
    payload: { projectionRevision },
    createdAt: Date.now(),
    availableAt: Date.now(),
    attempts: 0,
    state: "ready" as const,
    subscriptionKey: "gap-subscription",
    msgId: "gap-msg",
  });
  const gap = (projectionRevision: number) => ({
    projectionRevision,
    msgId: "gap-msg",
    code: "E_RETAINED_EVENT_GAP",
    subscriptionKey: "gap-subscription",
  });
  const accept = async (jobs: ReturnType<typeof replay>[], skips: ReturnType<typeof gap>[]) =>
    assert.equal(
      await store.acceptPage({
        audience: gapAudience,
        expectedVersion: (await store.get(gapAudience)).version,
        jobs,
        skips,
        afterCursor: "cursor",
      }),
      true,
    );
  const held = () => store.held(key, "gap-subscription");
  const rewriteRevision = (projectionRevision: number | null) =>
    pg.query("UPDATE agent_conversation_projection_holds SET projection_revision=$2 WHERE audience_key=$1", [
      key,
      projectionRevision,
    ]);

  await accept([replay(1)], [gap(2)]);
  assert.equal(await held(), true);
  await accept([replay(2)], [gap(4)]);
  assert.equal(await held(), true);
  await accept([replay(1)], []);
  assert.equal(await held(), true);

  for (const writtenByOldInstance of [null, 2]) {
    await rewriteRevision(writtenByOldInstance);
    await accept([replay(1)], []);
    assert.equal(await held(), true);
  }

  await rewriteRevision(4);
  assert.equal(await store.releaseGap(gapAudience, "gap-msg", "operator accepted incomplete history"), true);
  await accept([replay(1)], [gap(2)]);
  await accept([], [gap(4)]);
  assert.equal(await held(), false);
  await accept([], [gap(6)]);
  assert.equal(await held(), true);
  await accept([replay(7)], []);
  assert.equal(await held(), false);
  await accept([replay(9)], [gap(8)]);
  await accept([], [gap(8)]);
  assert.equal(await held(), false);

  await rewriteRevision(null);
  await accept([], [gap(8)]);
  assert.equal(await held(), false);
  await rewriteRevision(null);
  await accept([], [gap(10)]);
  assert.equal(await held(), true);

  await accept([replay(10)], []);
  assert.equal(await held(), false);
  await pg.query(
    "INSERT INTO agent_conversation_projection_skips(audience_key,projection_revision,msg_id,code,created_at) VALUES($1,12,'gap-msg','E_RETAINED_EVENT_GAP',$2)",
    [key, Date.now()],
  );
  assert.equal(await store.releaseGap(gapAudience, "gap-msg", "operator accepted incomplete history"), true);
  await accept([], [gap(12)]);
  assert.equal(await held(), false);
});

test("Postgres gap learns its conversation from an older turn, without being released", { skip }, async () => {
  const lateAudience = { ...audience, externalPrincipalRef: "late-gap-reader" };
  const key = projectionReaderAudienceKey(lateAudience);
  const store = createPostgresProjectionReaderStore(URL!);
  await store.acceptPage({
    audience: lateAudience,
    expectedVersion: 0,
    jobs: [],
    skips: [{ projectionRevision: 4, msgId: "late-msg", code: "E_RETAINED_EVENT_GAP" }],
    afterCursor: "cursor-4",
  });
  assert.equal(await store.held(key, "unrelated"), true);
  await store.acceptPage({
    audience: lateAudience,
    expectedVersion: 1,
    jobs: [
      {
        id: "late:event",
        audienceKey: key,
        eventId: "late-event",
        projectionRevision: 1,
        destinationRevision: 1,
        payload: {},
        createdAt: Date.now(),
        availableAt: Date.now(),
        attempts: 0,
        state: "ready",
        subscriptionKey: "late-subscription",
        msgId: "late-msg",
      },
    ],
    skips: [],
    afterCursor: "cursor-1",
  });
  assert.equal(await store.held(key, "unrelated"), false);
  assert.equal(await store.held(key, "late-subscription"), true);
});

test("Postgres accepted work keeps its first binding when a later revision replaces it", { skip }, async () => {
  const bindingAudience = { ...audience, externalPrincipalRef: "binding-reader" };
  const key = projectionReaderAudienceKey(bindingAudience);
  const store = createPostgresProjectionReaderStore(URL!);
  const read = async (projectionRevision: number, payload: object) =>
    store.acceptPage({
      audience: bindingAudience,
      expectedVersion: (await store.get(bindingAudience)).version,
      jobs: [
        {
          id: "binding:event",
          audienceKey: key,
          eventId: "binding-event",
          projectionRevision,
          destinationRevision: 0,
          payload,
          createdAt: Date.now(),
          availableAt: Date.now(),
          attempts: 0,
          state: "ready",
          subscriptionKey: "binding-subscription",
          msgId: "binding-msg",
        },
      ],
      skips: [],
      afterCursor: "cursor",
    });
  const accepted = async () => (await store.allOutbox(500)).find((job) => job.id === "binding:event")?.payload;
  await read(1, { event: "first" });
  await read(2, { event: "second", binding: { sessionId: "open" } });
  assert.deepEqual(await accepted(), { event: "second", binding: { sessionId: "open" } });
  await read(3, { event: "third", binding: { sessionId: "newer" } });
  assert.deepEqual(await accepted(), { event: "third", binding: { sessionId: "open" } });
});

test("Postgres expired work read again starts a new retention period", { skip }, async () => {
  const expiredAudience = { ...audience, externalPrincipalRef: "expired-reader" };
  const key = projectionReaderAudienceKey(expiredAudience);
  const store = createPostgresProjectionReaderStore(URL!);
  const read = async (createdAt: number) =>
    store.acceptPage({
      audience: expiredAudience,
      expectedVersion: (await store.get(expiredAudience)).version,
      jobs: [
        {
          id: "expired:event",
          audienceKey: key,
          eventId: "expired-event",
          projectionRevision: 1,
          destinationRevision: 0,
          payload: { createdAt },
          createdAt,
          availableAt: createdAt,
          attempts: 0,
          state: "ready",
          subscriptionKey: "expired-subscription",
          msgId: "expired-msg",
        },
      ],
      skips: [],
      afterCursor: "cursor",
    });
  await read(5);
  await store.prune(10);
  await read(20);
  await store.prune(10);
  const row = (await store.allOutbox(500)).find((job) => job.id === "expired:event");
  assert.deepEqual([row?.state, row?.payload], ["ready", { createdAt: 20 }]);
});

test("Postgres concurrent reader versions cannot regress accepted progress", { skip }, async () => {
  const concurrentAudience = { ...audience, externalPrincipalRef: "concurrent-reader" };
  const first = createPostgresProjectionReaderStore(URL!);
  const second = createPostgresProjectionReaderStore(URL!);
  const results = await Promise.all(
    [first, second].map((store, index) =>
      store.acceptPage({
        audience: concurrentAudience,
        expectedVersion: 0,
        jobs: [],
        skips: [],
        afterCursor: `cursor-${index}`,
      }),
    ),
  );
  assert.deepEqual(results.sort(), [false, true]);
  const checkpoint = await first.get(concurrentAudience);
  assert.equal(checkpoint.version, 1);
  assert.match(checkpoint.afterCursor ?? "", /^cursor-[01]$/);
});

test("Postgres unbound work and expiry evidence survive store restarts", { skip }, async () => {
  const key = projectionReaderAudienceKey(audience);
  const first = createPostgresProjectionReaderStore(URL!);
  const checkpoint = await first.get(audience);
  await first.acceptPage({
    audience,
    expectedVersion: checkpoint.version,
    jobs: [
      {
        id: "unbound:event",
        audienceKey: key,
        eventId: "unbound-event",
        projectionRevision: 200,
        destinationRevision: 0,
        payload: { body: "unbound body" },
        createdAt: 1,
        availableAt: 0,
        attempts: 0,
        state: "awaiting_binding",
        subscriptionKey: "unbound-subscription",
        msgId: "unbound-msg",
      },
    ],
    skips: [],
    afterCursor: "cursor-unbound",
  });
  const restarted = createPostgresProjectionReaderStore(URL!);
  assert.equal(
    (await restarted.pending(10, Date.now())).some((row) => row.id === "unbound:event"),
    true,
  );
  await restarted.prune(2);
  const afterPruneRestart = createPostgresProjectionReaderStore(URL!);
  const evidence = (await afterPruneRestart.allOutbox(100)).find((row) => row.id === "unbound:event")!;
  assert.equal(evidence.state, "expired");
  assert.deepEqual(evidence.payload, { expired: true, eventId: "unbound-event", projectionRevision: 200 });
});

test("legacy capture retirement migrates bindings once and preserves conversation links", { skip }, async () => {
  const pg = createPgPool(URL!, []);
  await pg.query("CREATE TABLE IF NOT EXISTS agent_conversation_captures(id TEXT PRIMARY KEY,json JSONB NOT NULL)");
  await pg.query("CREATE TABLE IF NOT EXISTS agent_conversation_links(id TEXT PRIMARY KEY,json JSONB NOT NULL)");
  await pg.query("TRUNCATE agent_conversation_captures,agent_conversation_links");
  await pg.query("INSERT INTO agent_conversation_links(id,json) VALUES('link-1','{\"conversationId\":\"conv-1\"}')");
  await pg.query(`INSERT INTO agent_conversation_captures(id,json) VALUES('capture-1',$1)`, [
    JSON.stringify({
      context: {
        owner: "U1",
        ownerScopeId: "personal:U1",
        threadRef: "slack:C1:1",
        sessionId: "session-1",
        surface: "slack",
      },
      call: {
        serverId: "zipviz",
        runtimeContext: { threadRef: "slack:C1:1" },
        conversationBinding: { mailbox: audience.mailbox, remoteName: "zipviz_conversation_open" },
      },
      createdAt: 1,
    }),
  ]);
  await retireLegacyConversationProjection(pg);
  await retireLegacyConversationProjection(pg);
  assert.equal((await pg.q("SELECT COUNT(*)::int AS n FROM agent_conversation_projection_pending_bindings"))[0]!.n, 1);
  assert.equal((await pg.q("SELECT COUNT(*)::int AS n FROM agent_conversation_links"))[0]!.n, 1);
});

test(
  "Postgres session boundary preserves contiguous projection order and in-place revisions across restart",
  { skip },
  async () => {
    const stamp = Date.now();
    const threadRef = `web:projection-order:${stamp}`;
    const subscriptionKey = `subscription:${stamp}`;
    const first = createPostgresSessionStore(URL!, { now: () => stamp });
    const session = await first.getOrCreateByThread(threadRef, "dm", scopeId("personal", "U1"), undefined, "web");
    const apply = async (
      store: ReturnType<typeof createPostgresSessionStore>,
      turn: number,
      revision: number,
      eventId: string,
    ) => {
      let lease = null;
      for (let attempt = 0; attempt < 20 && !lease; attempt += 1) {
        lease = (await store.acquireLease(session.id, "backfill")).lease;
        if (!lease) await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.ok(lease);
      const marker = `zvconv:${subscriptionKey}:${turn}`;
      try {
        return await store.applyProjection(lease, {
          subscriptionKey,
          marker,
          turn,
          revision,
          scopeLabel: session.scopeId,
          entry: {
            type: "user",
            payload: { ts: marker, overheard: true, projectionRevision: revision, eventId, text: eventId },
            scopeLabel: session.scopeId,
          },
        });
      } finally {
        await store.releaseLease(lease);
      }
    };

    const reverse = await Promise.all([apply(first, 8, 1, "event-a"), apply(first, 7, 1, "event-z")]);
    assert.deepEqual(
      reverse.map((result) => result.status),
      ["blocked", "blocked"],
    );
    assert.equal((await first.getEntries(session.id)).length, 0);

    const restarted = createPostgresSessionStore(URL!, { now: () => stamp });
    assert.equal((await apply(restarted, 3, 1, "gap-turn-3")).status, "blocked");
    assert.equal((await apply(restarted, 1, 1, "turn-1")).status, "inserted");
    assert.equal((await apply(restarted, 3, 1, "gap-turn-3")).status, "blocked");
    assert.equal((await apply(restarted, 2, 1, "turn-2")).status, "inserted");
    assert.equal((await apply(createPostgresSessionStore(URL!), 3, 1, "turn-3")).status, "inserted");

    const beforeRevision = await restarted.getEntries(session.id);
    const turnTwoSeq = beforeRevision.find(
      (entry) => (entry.payload as { eventId?: string }).eventId === "turn-2",
    )!.seq;
    assert.equal((await apply(restarted, 2, 2, "turn-2-revised")).status, "updated");
    assert.equal((await apply(restarted, 2, 1, "turn-2-stale")).status, "unchanged");
    const entries = await createPostgresSessionStore(URL!).getEntries(session.id);
    assert.deepEqual(
      entries.map((entry) => (entry.payload as { eventId: string }).eventId),
      ["turn-1", "turn-2-revised", "turn-3"],
    );
    assert.equal(entries[1]!.seq, turnTwoSeq);
  },
);

test("Postgres real projector recovers an invisible skipped turn at a higher revision", { skip }, async () => {
  const stamp = Date.now();
  const owner = "U1";
  const conversationId = `conv-skip-revision-${stamp}`;
  const threadRef = `web:skip-revision:${stamp}`;
  const ownerScopeId = scopeId("group", `G-${stamp}`);
  const sessions = createPostgresSessionStore(URL!);
  const session = await sessions.getOrCreateByThread(threadRef, "group", ownerScopeId, undefined, "web");
  const links = createAgentConversationLinkStore();
  const deliveries = createDeliveryStore();
  let visible = false;
  const directory = {
    get: async () => null,
    channelMember: async () => visible,
    groupMember: async () => visible,
    listChannelsFor: async () => [],
  };
  const destination = { type: "web", target: threadRef, audienceScopeId: ownerScopeId } as const;
  await links.record({
    owner,
    createdBy: owner,
    ownerScopeId,
    conversationId,
    mailbox: audience.mailbox,
    peer: "bob.example.viz",
    openerThreadRef: threadRef,
    openerSessionId: session.id,
    surface: "web",
    destination,
  });
  const link = await links.get({ owner, mailbox: audience.mailbox, conversationId });
  assert.ok(link);
  const projector = createAgentConversationProjector({
    links,
    deliveries,
    projectionSessions: sessions,
    directory,
    toolDefs: () => [],
    owner,
    ownerScopeId,
    threadRef,
    sessionId: session.id,
    surface: "web",
    destination,
  });
  const event = (revision: number): ConversationProjectionEvent => ({
    event_id: `event-${conversationId}`,
    projection_revision: revision,
    source: "zipviz-signed-v3",
    authoritative: true,
    mailbox: audience.mailbox,
    conversation_id: conversationId,
    turn: 1,
    side: "us",
    from: audience.mailbox,
    to: "bob.example.viz",
    msg_id: `msg-${conversationId}`,
    body: revision === 1 ? "invisible" : "visible revision",
    body_trust: "own",
    ledger_status: "committed",
    signed: {
      envelope_v: 3,
      signature: "sig",
      timestamp: "2026-09-11T00:00:00Z",
      expires_at: "2026-09-12T00:00:00Z",
      reply_to: null,
      intent: "propose",
      state: "active",
      goal_ref: "goal",
      authority_claim: null,
      acting_for_claim: null,
      reply_by: null,
      wake: null,
      outcome_code: null,
      human_summary: null,
    },
    receipt: {
      present: revision > 1,
      status: revision > 1 ? "accepted" : null,
      received_at: null,
      signed_receipt: null,
    },
    timing: {},
    correlation: {
      adapter_kind: audience.adapterKind,
      adapter_instance: audience.adapterInstance,
      external_scope: audience.externalScope,
      external_conversation_ref: threadRef,
      external_event_id: null,
      disposition: null,
    },
  });

  assert.equal(await projector.projectEvent(event(1), link, link.createdAt), "undeliverable");
  const skipped = (await sessions.getEntries(session.id)).find(
    (entry) => (entry.payload as { kind?: string }).kind === "agent_conversation_projection_skip",
  );
  assert.ok(skipped);
  assert.equal((skipped.payload as { projectionRevision?: number }).projectionRevision, 1);
  visible = true;
  assert.equal(await projector.projectEvent(event(2), link, link.createdAt), "projected");
  const entries = await createPostgresSessionStore(URL!).getEntries(session.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.seq, skipped.seq);
  assert.equal((entries[0]!.payload as { kind?: string }).kind, "agent_conversation_projection");
  assert.equal((entries[0]!.payload as { projectionRevision?: number }).projectionRevision, 2);
  assert.match((entries[0]!.payload as { text?: string }).text ?? "", /visible revision/);
});
