import { sendJson } from "../../http.ts";
import type { ApiCtx } from "../route.ts";
import { audit, authorizeAdmin, isObj, orgScope } from "../shared.ts";
import type { ProjectionReaderAudience } from "../../../conversations/conversation-projection-reader-store.ts";

export async function listConversationProjectionState(ctx: ApiCtx): Promise<void> {
  const actor = await authorizeAdmin(ctx, orgScope(ctx.deps));
  if (!actor) return;
  if (!ctx.deps.conversationProjection) return sendJson(ctx.res, 404, { error: "not_found" });
  audit(ctx.deps, {
    principalId: actor.id,
    action: "conversation-projection.list",
    resource: "conversation-projections",
    scopeLabel: orgScope(ctx.deps),
  });
  return sendJson(ctx.res, 200, await ctx.deps.conversationProjection.diagnostics());
}

const AUDIENCE_FIELDS = ["mailbox", "adapterKind", "adapterInstance", "externalScope", "externalPrincipalRef"] as const;

async function operatorDecision(ctx: ApiCtx) {
  const actor = await authorizeAdmin(ctx, orgScope(ctx.deps));
  if (!actor) return null;
  const service = ctx.deps.conversationProjection;
  if (!service) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return null;
  }
  const body = isObj(ctx.body) ? ctx.body : {};
  const audience = isObj(body.audience) ? body.audience : {};
  if (AUDIENCE_FIELDS.some((field) => typeof audience[field] !== "string")) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "audience required" });
    return null;
  }
  if (typeof body.reason !== "string" || body.reason.trim().length < 8) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "an explicit operator reason is required" });
    return null;
  }
  const named = Object.fromEntries(AUDIENCE_FIELDS.map((field) => [field, audience[field]]));
  const reason = body.reason.trim();
  return {
    actor,
    service,
    body,
    audience: named as unknown as ProjectionReaderAudience,
    reason: `operator ${actor.id}: ${reason}`,
    detail: JSON.stringify({ reason, audience: named }),
  };
}

export async function releaseConversationProjectionGap(ctx: ApiCtx): Promise<void> {
  const decision = await operatorDecision(ctx);
  if (!decision) return;
  const { actor, service, body, audience, reason, detail } = decision;
  if (typeof body.msgId !== "string")
    return sendJson(ctx.res, 400, { error: "bad_request", message: "msgId required" });
  if (!(await service.releaseGap(audience, body.msgId, reason))) return sendJson(ctx.res, 404, { error: "not_found" });
  audit(ctx.deps, {
    principalId: actor.id,
    action: "conversation-projection.gap-release",
    resource: body.msgId,
    scopeLabel: orgScope(ctx.deps),
    detail,
  });
  return sendJson(ctx.res, 200, { ok: true });
}

export async function resetConversationProjectionReader(ctx: ApiCtx): Promise<void> {
  const decision = await operatorDecision(ctx);
  if (!decision) return;
  const { actor, service, audience, reason, detail } = decision;
  if (!(await service.resetReader(audience, reason))) return sendJson(ctx.res, 404, { error: "not_found" });
  audit(ctx.deps, {
    principalId: actor.id,
    action: "conversation-projection.reader-reset",
    resource: audience.mailbox,
    scopeLabel: orgScope(ctx.deps),
    detail,
  });
  return sendJson(ctx.res, 200, { ok: true });
}
