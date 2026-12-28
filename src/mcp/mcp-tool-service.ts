// Turns registered MCP servers into callable agent tools.
//
// Maintains a cached snapshot of each enabled server's tool list (refreshed
// when the registry changes and on a slow interval), and executes calls with
// the server's configured credential. Every call is audited. Tool names are
// namespaced `<serverId>_<toolName>` so two servers can't collide with each
// other or with built-in tools.

import type { AuditLog } from "../audit/audit-log.ts";
import { errMessage, swallow } from "../util/errors.ts";
import { createMcpClient, mcpResultText, type McpAuth, type McpClient, type McpFetch } from "./mcp-client.ts";
import type { McpServer, McpServerStore } from "./mcp-server-store.ts";
import type { McpRuntimeContext, ZipvizSigning } from "./zipviz-runtime-context.ts";

const REFRESH_INTERVAL_MS = 5 * 60_000;
const MAX_TOOLS_PER_SERVER = 64;
const MAX_RESULT_CHARS = 60_000;
const MAX_MACHINE_RESULT_CHARS = 2_000_000;

export interface McpToolDescriptor {
  /** Namespaced tool name exposed to the model, e.g. "salesforce_query". */
  name: string;
  serverId: string;
  remoteName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  agentConversations: boolean;
}

export interface McpCallObservation {
  name: string;
  serverId?: string;
  runtimeContext?: McpRuntimeContext;
  args: Record<string, unknown>;
  conversationBinding?: { owner: string; mailbox: string; remoteName: string };
}

interface McpToolCallOptions {
  principalId?: string;
  runtimeContext?: McpRuntimeContext;
  readOnly?: boolean;
  onCallStart?: (call: McpCallObservation) => void | Promise<void>;
  onCallSuccess?: (call: McpCallObservation) => void | Promise<void>;
}

export class McpReadOnlyError extends Error {}
class McpMachineResultTooLargeError extends Error {}

export interface McpToolService {
  /** Current snapshot of injectable tools across enabled servers. */
  toolDefs(): McpToolDescriptor[];
  /** Call a namespaced tool. Returns the tool's text output (clamped). */
  call(name: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<string>;
  machineRead(name: string, args: Record<string, unknown>, options: McpToolCallOptions): Promise<string>;
  /** Force a registry re-read + tools/list refresh (admin save path, tests). */
  refresh(): Promise<void>;
  /** Probe a server config without persisting it. Returns its tool names. */
  probe(server: McpServer): Promise<string[]>;
  close(): void;
}

function authOf(server: McpServer): McpAuth {
  if (server.auth === "bearer" && server.bearerToken) return { mode: "bearer", token: server.bearerToken };
  if (server.auth === "client-credentials" && server.clientSecret)
    return { mode: "client-credentials", clientId: server.clientId ?? "", clientSecret: server.clientSecret };
  if (server.auth !== "none") throw new Error(`the credential for MCP server ${server.id} is missing; enter it again`);
  return { mode: "none" };
}

export function createMcpToolService(opts: {
  servers: McpServerStore;
  audit?: AuditLog;
  signingSecret?: string;
  fetchImpl?: McpFetch;
  now?: () => number;
  refreshIntervalMs?: number;
}): McpToolService {
  const now = opts.now ?? (() => Date.now());
  const clients = new Map<string, { client: McpClient; server: McpServer }>();
  let snapshot: McpToolDescriptor[] = [];
  let closed = false;

  function record(action: string, resource: string, status: string, principalId?: string): void {
    opts.audit?.record({
      at: now(),
      principalId: principalId || "system",
      action: `mcp.${action}`,
      resource,
      scopeLabel: "mcp-connectors",
      status,
    });
  }

  function zipvizOf(server: McpServer): ZipvizSigning | undefined {
    if (!server.zipviz) return undefined;
    return { binding: server.zipviz, secret: opts.signingSecret ?? "" };
  }

  function clientFor(server: McpServer): McpClient {
    const cached = clients.get(server.id);
    if (cached && JSON.stringify(cached.server) === JSON.stringify(server)) return cached.client;
    const zipviz = zipvizOf(server);
    const client = createMcpClient({
      url: server.url,
      auth: authOf(server),
      ...(zipviz ? { zipviz } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      now,
    });
    clients.set(server.id, { client, server });
    return client;
  }

  async function refresh(): Promise<void> {
    const servers = (await opts.servers.list()).filter((s) => s.enabled);
    const next: McpToolDescriptor[] = [];
    for (const server of servers) {
      try {
        const tools = (await clientFor(server).listTools()).slice(0, MAX_TOOLS_PER_SERVER);
        for (const tool of tools) {
          next.push({
            name: `${server.id}_${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
            serverId: server.id,
            remoteName: tool.name,
            description: tool.description || `${tool.name} on ${server.name}`,
            inputSchema: tool.inputSchema,
            readOnly: server.readOnly,
            agentConversations: server.zipviz !== undefined,
          });
        }
        record("list", server.id, `ok tools=${tools.length}`);
      } catch (e) {
        record("list", server.id, `error: ${errMessage(e)}`);
      }
    }
    // De-duplicate on the namespaced name; first server wins deterministically.
    const seen = new Set<string>();
    snapshot = next.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)));
  }

  const unsubscribe = opts.servers.onChange(() => {
    void refresh();
  });
  const timer = setInterval(() => {
    if (!closed) void refresh();
  }, opts.refreshIntervalMs ?? REFRESH_INTERVAL_MS);
  timer.unref?.();
  void refresh();

  async function invoke(
    name: string,
    args: Record<string, unknown>,
    options: McpToolCallOptions,
    machineRead: boolean,
  ): Promise<string> {
    const def = snapshot.find((t) => t.name === name);
    if (!def) throw new Error(`unknown MCP tool: ${name}`);
    const server = await opts.servers.get(def.serverId);
    if (!server || !server.enabled) throw new Error(`MCP server ${def.serverId} is not available`);
    if (machineRead && (!server.zipviz || def.remoteName !== "zipviz_conversation_projection_events"))
      throw new McpReadOnlyError(`MCP tool ${name} is unavailable to internal machine reads`);
    try {
      if (options.readOnly && !machineRead && !server.readOnly)
        throw new McpReadOnlyError(`MCP tool ${name} is unavailable in read-only turns`);
      const conversationBinding = server.zipviz
        ? { owner: server.zipviz.actorPrincipalId, mailbox: server.zipviz.mailbox, remoteName: def.remoteName }
        : undefined;
      if (options.onCallStart) {
        try {
          await options.onCallStart({
            name,
            serverId: def.serverId,
            runtimeContext: options.runtimeContext ? structuredClone(options.runtimeContext) : undefined,
            args: structuredClone(args),
            conversationBinding,
          });
        } catch (error) {
          swallow("MCP projection hint", error);
        }
      }
      const result = await clientFor(server).callTool(def.remoteName, args, options.runtimeContext);
      if (options.onCallSuccess && !result.isError) {
        void Promise.resolve()
          .then(() =>
            options.onCallSuccess!({
              name,
              serverId: def.serverId,
              runtimeContext: options.runtimeContext ? structuredClone(options.runtimeContext) : undefined,
              args: structuredClone(args),
              conversationBinding,
            }),
          )
          .catch((error) => swallow("MCP post-success projection hint", error));
      }
      const text = mcpResultText(result) || JSON.stringify(result.structuredContent ?? "") || "";
      if (machineRead) {
        if (text.length > MAX_MACHINE_RESULT_CHARS)
          throw new McpMachineResultTooLargeError(
            `MCP machine-read result exceeds ${MAX_MACHINE_RESULT_CHARS} characters`,
          );
        record("machine-read", `${def.serverId}/${def.remoteName}`, "ok", options.principalId);
        return text;
      }
      record("call", `${def.serverId}/${def.remoteName}`, "ok", options.principalId);
      return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : text;
    } catch (e) {
      record(
        machineRead ? "machine-read" : "call",
        `${def.serverId}/${def.remoteName}`,
        `error: ${errMessage(e)}`,
        options.principalId,
      );
      throw e;
    }
  }

  return {
    toolDefs: () => snapshot,
    call: (name, args, options = {}) => invoke(name, args, options, false),
    machineRead: (name, args, options) => invoke(name, args, options, true),
    refresh,
    async probe(server) {
      const zipviz = zipvizOf(server);
      const client = createMcpClient({
        url: server.url,
        auth: authOf(server),
        ...(zipviz ? { zipviz } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        now,
      });
      const tools = await client.listTools();
      return tools.map((t) => t.name);
    },
    close() {
      closed = true;
      clearInterval(timer);
      unsubscribe();
    },
  };
}
