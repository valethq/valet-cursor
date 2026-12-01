import { randomUUID } from "node:crypto";
import type { AgentProvider, AgentSession, PluginContext } from "@valethq/sdk";
import { type CursorConfig, DEFAULT_SECRET } from "./config";
import { type Catalog, modelLister, selectModel } from "./models";
import { isNotFound, realSdk, type SdkDeps } from "./sdk";
import { CursorSession } from "./session";
import { sessionDirectory } from "./session-project";
import { apiKey, autoReview, hideBuiltinTools, mode, preferences, sandbox } from "./settings";
import { createUtility } from "./utility";

export const PROVIDER_KEY = "cursor";

export function createProvider(
  ctx: PluginContext<CursorConfig>,
  catalog: Catalog,
  deps: SdkDeps = realSdk,
): { provider: AgentProvider; dispose(): Promise<void> } {
  const sessions = new Set<CursorSession>();
  const select = async (id: string, options: { effort?: string; fast?: boolean }) =>
    selectModel(id, options, await catalog.get(), ctx.config?.models, preferences(ctx));
  /** Whether Cursor's local store still has the agent. Only a definite "not found" reseeds. */
  const known = (id: string, cwd: string) =>
    deps.resume(id, { local: { cwd } }).then(
      (agent) => {
        agent.close();
        return true;
      },
      (e) => !isNotFound(e),
    );
  const provider: AgentProvider & { supportsRunnerWorktree: true } = {
    supportsRunnerWorktree: true,
    kind: "agent",
    id: PROVIDER_KEY,
    label: "Cursor",
    icon: "cursor",
    nativeSkillSources() {
      const sources = ctx.config?.settingSources;
      const available = !hideBuiltinTools(ctx);
      return {
        user: available && (sources?.includes("user") ?? false),
        workspace: available && (sources?.includes("project") ?? false),
      };
    },
    listModels: modelLister(
      () => ctx.config,
      catalog,
      () => preferences(ctx),
    ),
    utility: createUtility(ctx, deps, select),
    async open(opts): Promise<AgentSession> {
      const cwd = sessionDirectory(ctx, opts.sessionId, opts.cwd);
      const existing = opts.resumeId ? await known(opts.resumeId, cwd) : false;
      if (opts.resumeId && !existing)
        ctx.log.warn("cursor agent not found, reseeding", { resumeId: opts.resumeId });
      const id = opts.resumeId && existing ? opts.resumeId : randomUUID();
      const cursor: CursorSession = new CursorSession({
        deps,
        id,
        cwd,
        model: opts.model,
        effort: opts.effort,
        fast: opts.fast,
        tools: opts.tools,
        reseeded: opts.resumeId !== undefined && id !== opts.resumeId,
        existing,
        cfg: () => ctx.config ?? {},
        flags: () => ({
          hideBuiltinTools: hideBuiltinTools(ctx),
          autoReview: autoReview(ctx),
          sandbox: sandbox(ctx),
        }),
        mode: () => mode(ctx),
        apiKey: () => apiKey(ctx),
        select,
        missingKey: `no Cursor API key: set one in Settings, or put one in ~/.valet/secrets/${DEFAULT_SECRET} or ${DEFAULT_SECRET.toUpperCase()}`,
        log: ctx.log,
        readBlob: (blobId) => Bun.file(ctx.store.blobs.path(blobId)).bytes(),
        onNewId: (newId) =>
          ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, { resumeId: newId }),
        onClose: () => {
          sessions.delete(cursor);
        },
      });
      sessions.add(cursor);
      ctx.store.sessions.setProviderState(opts.sessionId, PROVIDER_KEY, { resumeId: id });
      return cursor;
    },
  };
  return {
    provider,
    dispose: async () => {
      await Promise.all([...sessions].map((s) => s.close()));
    },
  };
}
