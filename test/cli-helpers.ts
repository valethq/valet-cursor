import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentProvider, PluginContext, ToolSurface } from "@valethq/sdk";
import type { CursorConfig } from "../src/config";
import plugin from "../src/index";

const FAKE = join(import.meta.dir, "fixtures", "fake-cursor-agent.ts");
const noop = () => {};

/** The plugin activated on the CLI transport against the fake cursor-agent. */
export function cliCtx(extra: CursorConfig = {}) {
  const logFile = join(mkdtempSync(join(tmpdir(), "fake-cursor-agent-")), "calls.log");
  const state: Record<string, unknown> = {};
  const logs: { level: string; msg: string; data?: unknown }[] = [];
  const disposers: (() => void | Promise<void>)[] = [];
  let provided: AgentProvider | undefined;
  let current: CursorConfig = { transport: "cli", cliCommand: ["bun", FAKE, "--log", logFile], ...extra };
  const logger = (level: string) => (msg: string, data?: Record<string, unknown>) =>
    logs.push({ level, msg, data });
  const ctx = {
    plugin: { id: "valet-cursor", version: "0.1.0" },
    http: {
      route: () => ({ dispose() {} }),
      url: (path: string) => `http://127.0.0.1:7437/plugins/valet-cursor${path}`,
    },
    get config() {
      return current;
    },
    log: { debug: logger("debug"), info: logger("info"), warn: logger("warn"), error: logger("error") },
    onDispose: (fn: () => void) => disposers.push(fn),
    onConfigChange: noop,
    scopes: {
      define: noop,
      provide: (s: string, impl: AgentProvider) => {
        if (s === "inference") provided = impl;
        return { dispose: noop };
      },
    },
    storage: { kv: { get: noop, set: noop, delete: noop, list: () => [] } },
    store: {
      sessions: {
        get: () => ({ projectId: "p1" }),
        setProviderState: (id: string, provider: string, s: unknown) => {
          state[`${id}:${provider}`] = s;
        },
      },
      projects: { get: () => ({ workspaceDir: "/tmp" }) },
      blobs: { path: (id: string) => id },
    },
  } as unknown as PluginContext<CursorConfig>;
  plugin.activate(ctx);
  return {
    provider: provided as AgentProvider,
    state,
    logs,
    logFile,
    setConfig: (patch: Partial<CursorConfig>) => {
      current = { ...current, ...patch };
    },
    dispose: async () => {
      for (const d of disposers.reverse()) await d();
    },
  };
}

export const calls = (logFile: string): { method: string; params: Record<string, unknown> }[] =>
  readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

export const allowAll: ToolSurface = {
  list: () => [],
  call: async () => ({ content: [] }),
  authorize: async (_name, input) => ({ input }),
};

export function gate(verdict: (name: string, input: unknown) => { input: unknown } | { denied: string }) {
  const asked: { name: string; input: unknown }[] = [];
  const tools: ToolSurface = {
    list: () => [],
    call: async () => ({ content: [] }),
    authorize: async (name, input) => {
      asked.push({ name, input });
      return verdict(name, input);
    },
  };
  return { tools, asked };
}

export async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of it) events.push(e);
  return events;
}

export const text = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === "text-delta" ? [e.text] : [])).join("");

export const say = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export const cliOpen = (extra: Partial<Parameters<AgentProvider["open"]>[0]> = {}) => ({
  sessionId: "s1",
  cwd: "/tmp",
  model: "composer-2.5",
  tools: allowAll,
  signal: new AbortController().signal,
  ...extra,
});
