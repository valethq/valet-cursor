import { tmpdir } from "node:os";
import {
  type AgentProvider,
  type AgentSession,
  type McpServerEntry,
  type PluginContext,
  toolEndpoint,
} from "@valethq/sdk";
import { type CursorConfig, DEFAULT_CLI_COMMAND } from "../config";
import { hideAuto, mode } from "../settings";
import { CliClient, type Obj } from "./acp";
import { cliModels } from "./models";
import { CliSession } from "./session";
import { createCliUtility } from "./utility";

/** ACP's shape for an HTTP MCP server. */
export const acpMcpServer = (e: McpServerEntry): Obj => ({
  type: "http",
  name: e.name,
  url: e.url,
  headers: Object.entries(e.headers).map(([name, value]) => ({ name, value })),
});

// One name per session, so one cursor-agent process never routes a session's tool calls to another's endpoint.
const serverName = (sessionId: string) => `valet-${sessionId}`;

const TTL_MS = 10 * 60_000;

/**
 * The Cursor provider over the locally installed CLI (`cursor-agent acp`): one child for every session, signed in
 * with `cursor-agent login`. valet's tools reach it over MCP.
 */
export function createCliProvider(
  ctx: PluginContext<CursorConfig>,
  key: string,
): { provider: AgentProvider; reloadModels(): Promise<void>; dispose(): void } {
  const command = ctx.config?.cliCommand?.length ? ctx.config.cliCommand : DEFAULT_CLI_COMMAND;
  const client = new CliClient({ command, log: ctx.log });
  const sessions = new Set<CliSession>();
  const tools = toolEndpoint(ctx.http, {
    serverName: "valet",
    version: ctx.plugin.version,
    readBlob: (blobId) => Bun.file(ctx.store.blobs.path(blobId)).bytes(),
  });
  let cache: { at: number; options: unknown } | undefined;
  // cursor-agent lists its models only on a session; with none open yet, a throwaway one in tmpdir asks.
  // spec-gap: cursor-agent has no session/close or delete, so that session stays in its local store.
  const modelOptions = async (force = false): Promise<unknown> => {
    if (!force && client.configOptions) return client.configOptions;
    if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.options;
    const r = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
    cache = { at: Date.now(), options: r.configOptions };
    return r.configOptions;
  };
  const provider: AgentProvider = {
    kind: "agent",
    id: key,
    label: "Cursor",
    icon: "cursor",
    listModels: async () => cliModels(await modelOptions(), hideAuto(ctx), client.imageSupported),
    utility: createCliUtility(ctx, client, modelOptions),
    async open(opts): Promise<AgentSession> {
      const session = ctx.store.sessions.get(opts.sessionId);
      const project = session && ctx.store.projects.get(session.projectId);
      const cwd = project?.workspaceDir ?? opts.cwd;
      await client.ensure();
      const server = serverName(opts.sessionId);
      const mcpServers = [acpMcpServer({ ...tools.expose(opts.sessionId, opts.tools), name: server })];
      let id: string | undefined;
      let configOptions: unknown;
      if (opts.resumeId) {
        try {
          // session/load replays history as updates; no listener is set yet, so they are dropped.
          const r = await client.request("session/load", { sessionId: opts.resumeId, cwd, mcpServers });
          configOptions = r.configOptions;
          id = opts.resumeId;
        } catch (e) {
          ctx.log.warn("cursor-agent session/load failed, reseeding", {
            resumeId: opts.resumeId,
            error: String(e),
          });
        }
      }
      if (!id) {
        const r = await client.request("session/new", { cwd, mcpServers });
        id = String(r.sessionId);
        configOptions = r.configOptions;
      }
      const cs: CliSession = new CliSession({
        client,
        id,
        cwd,
        model: opts.model,
        configOptions,
        mcpServers,
        server,
        tools: opts.tools,
        denyTools: () => ctx.config?.denyTools ?? [],
        mode: () => mode(ctx),
        reseeded: opts.resumeId !== undefined && id !== opts.resumeId,
        log: ctx.log,
        blobPath: (blobId) => ctx.store.blobs.path(blobId),
        onNewId: (newId) => ctx.store.sessions.setProviderState(opts.sessionId, key, { resumeId: newId }),
        onClose: () => {
          sessions.delete(cs);
          tools.revoke(opts.sessionId);
        },
      });
      try {
        await cs.configure();
      } catch (e) {
        await cs.close();
        throw e;
      }
      sessions.add(cs);
      ctx.store.sessions.setProviderState(opts.sessionId, key, { resumeId: id });
      return cs;
    },
  };
  return {
    provider,
    async reloadModels() {
      await modelOptions(true);
    },
    dispose: () => {
      for (const s of [...sessions]) void s.close();
      client.dispose();
    },
  };
}
