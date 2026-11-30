import type { AgentEvent, AgentSession, Logger, ModelContent, ModelOptions, ToolSurface } from "@valethq/sdk";
import { allowOnce, type CliClient, type Obj, reject } from "./acp";
import { type CliCall, closeCliCalls, mapCliStop, mapCliUpdate, newCliTurnState } from "./events";
import { currentOf, resolveCliModel } from "./models";

export interface CliSessionInit {
  client: CliClient;
  /** cursor-agent's session id, also valet's resumeId. */
  id: string;
  cwd: string;
  model: string;
  configOptions: unknown;
  reseeded: boolean;
  /** This session's MCP server, passed again when the session is reloaded in a new child. */
  mcpServers: Obj[];
  server: string;
  tools: ToolSurface;
  denyTools(): string[];
  mode(): string;
  log: Logger;
  blobPath(id: string): string;
  /** The session was replaced by a new cursor-agent session; valet stores its id as the resumeId. */
  onNewId(id: string): void;
  onClose(): void;
}

type Block = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

/** A Cursor session over `cursor-agent acp`. */
export class CliSession implements AgentSession {
  readonly reseeded: boolean;
  private generation: number;
  /** valet's verdict per tool call this turn, shared by the start check and cursor-agent's permission request. */
  /** The session was replaced before the next turn, so that turn sends valet's reseed content. */
  private fresh = false;
  private verdicts = new Map<string, Promise<string | undefined>>();
  private calls?: Map<string, CliCall>;

  constructor(private init: CliSessionInit) {
    this.reseeded = init.reseeded;
    this.generation = init.client.generation;
    init.client.permit(init.id, (params) => this.permission(params));
  }

  get resumeId(): string {
    return this.init.id;
  }

  private async setOption(configId: string, value: string): Promise<void> {
    if (currentOf(this.init.configOptions, configId) === value) return;
    const r = await this.init.client.request("session/set_config_option", {
      sessionId: this.init.id,
      configId,
      value,
    });
    if (r.configOptions) this.init.configOptions = r.configOptions;
  }

  /** Applies the model and the configured mode; both are cursor-agent config options. */
  async configure(): Promise<void> {
    const value = resolveCliModel(this.init.configOptions, this.init.model);
    if (!value) throw new Error(`model "${this.init.model}" is not offered by cursor-agent`);
    await this.setOption("model", value);
    await this.setOption("mode", this.init.mode());
  }

  /**
   * Reloads the session after the child restarted; with no listener yet, the history replay is dropped. A session
   * cursor-agent no longer has is replaced by a new one, and the next turn is reseeded.
   */
  private async ready(): Promise<void> {
    const { client, cwd, mcpServers } = this.init;
    await client.ensure();
    if (this.generation === client.generation) return;
    let r: Obj;
    try {
      r = await client.request("session/load", { sessionId: this.init.id, cwd, mcpServers });
    } catch (e) {
      this.init.log.warn("cursor-agent session/load failed, starting a new session", {
        resumeId: this.init.id,
        error: String(e),
      });
      r = await client.request("session/new", { cwd, mcpServers });
      client.unpermit(this.init.id);
      this.init.id = String(r.sessionId);
      client.permit(this.init.id, (params) => this.permission(params));
      this.init.onNewId(this.init.id);
      this.fresh = true;
    }
    this.init.configOptions = r.configOptions ?? this.init.configOptions;
    this.generation = client.generation;
    await this.configure();
  }

  // spec-gap: the SDK's ModelOptions (effort, fast) have no cursor-agent counterpart; the model value pins them.
  async setModel(model: string, _options: ModelOptions): Promise<void> {
    await this.ready();
    const prev = this.init.model;
    this.init.model = model;
    try {
      await this.configure();
    } catch (e) {
      this.init.model = prev;
      throw e;
    }
  }

  // spec-gap: cursor-agent's ACP server has no session/close, so closing only detaches valet.
  async close(): Promise<void> {
    this.init.client.unlisten(this.init.id);
    this.init.client.unpermit(this.init.id);
    this.init.onClose();
  }

  /** valet's tool.call gate for a Cursor built-in. Returns the denial reason, if any. */
  private verdict(callId: string, call: CliCall): Promise<string | undefined> {
    let v = this.verdicts.get(callId);
    if (v) return v;
    v = (async () => {
      if (this.init.denyTools().includes(call.name)) return `${call.name} is turned off for Cursor in valet`;
      const r = await this.init.tools.authorize(call.name, call.input, { callId });
      if ("denied" in r) return r.denied;
      if (JSON.stringify(r.input) !== JSON.stringify(call.input))
        return "a policy hook rewrote the input, and cursor-agent cannot take a rewritten input";
      return undefined;
    })().catch((e: Error) => `the gate failed: ${e.message}`);
    this.verdicts.set(callId, v);
    return v;
  }

  /** cursor-agent asks before a call outside its allowlist: valet's gate answers, once, never "always". */
  private async permission(params: Obj): Promise<Obj> {
    const toolCall = (params.toolCall ?? {}) as Obj;
    const callId = String(toolCall.toolCallId ?? "");
    const call = this.calls?.get(callId);
    if (!call) return reject(params);
    if (call.valet) return allowOnce(params);
    const denial = await this.verdict(callId, call);
    if (denial === undefined) return allowOnce(params);
    this.init.log.info("cursor-agent tool call denied by valet", { tool: call.name, reason: denial });
    return reject(params);
  }

  private async blocks(input: { content: ModelContent[]; preamble?: string }): Promise<Block[]> {
    const head = (input.preamble?.split(/\n(?=## )/) ?? []).filter((t) => !!t);
    const content = await Promise.all(
      input.content.map(async (c): Promise<Block | undefined> => {
        if (c.type === "text") return { type: "text", text: c.text };
        if (c.type !== "image") return undefined;
        if (!this.init.client.imageSupported)
          return { type: "text", text: "[image not sent: cursor-agent does not accept images]" };
        const bytes = await Bun.file(this.init.blobPath(c.blobId)).bytes();
        return { type: "image", mimeType: c.mime, data: Buffer.from(bytes).toString("base64") };
      }),
    );
    return [
      ...head.map((text): Block => ({ type: "text", text })),
      ...content.filter((b): b is Block => b !== undefined),
    ];
  }

  async *prompt(
    input: Parameters<AgentSession["prompt"]>[0],
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    let blocks: Block[];
    try {
      await this.ready();
      // The mode is a setting read at each prompt, so a change applies without a restart.
      await this.setOption("mode", this.init.mode());
      // spec-gap: `reseed` is in @valethq/sdk 0.6.5's prompt input; this plugin still builds against 0.6.0's types.
      const { reseed } = input as { reseed?: () => Promise<ModelContent[]> };
      const content = this.fresh && reseed ? await reseed() : input.content;
      this.fresh = false;
      blocks = await this.blocks({ content, ...(input.preamble ? { preamble: input.preamble } : {}) });
    } catch (e) {
      yield { type: "finish", reason: "error", error: (e as Error).message };
      return;
    }
    yield* this.turn(blocks, signal);
  }

  private async *turn(blocks: Block[], signal: AbortSignal): AsyncIterable<AgentEvent> {
    const { client, id } = this.init;
    const st = newCliTurnState(this.init.server);
    this.calls = st.calls;
    const queue: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let denied: string | undefined;
    const push = (...events: AgentEvent[]) => {
      queue.push(...events);
      wake?.();
    };
    const cancel = () => client.notify("session/cancel", { sessionId: id });
    // Every built-in call is checked as it starts, the way the SDK transport does. A denial refuses the
    // permission request if cursor-agent asks one, and ends the turn either way.
    // spec-gap: a call cursor-agent's allowlist runs without asking can't be stopped before it runs.
    const check = (callId: string, call: CliCall) => {
      void this.verdict(callId, call).then((reason) => {
        if (!reason || denied || done) return;
        denied = `valet denied ${call.name}: ${reason}`;
        push({ type: "notice", level: "error", text: denied });
        cancel();
      });
    };
    client.listen(id, (u) => {
      const events = mapCliUpdate(u, st);
      push(...events);
      for (const e of events) {
        const call = e.type === "tool-start" ? st.calls.get(e.callId) : undefined;
        if (e.type === "tool-start" && call && !call.valet) check(e.callId, call);
      }
    });
    signal.addEventListener("abort", cancel);
    client
      .request("session/prompt", { sessionId: id, prompt: blocks })
      .then(
        (r) => {
          const stop = mapCliStop(r.stopReason);
          push(...closeCliCalls(st, stop.reason === "cancelled" || denied ? "cancelled" : "error"));
          if (denied) push({ type: "finish", reason: "error", error: denied });
          else push({ type: "finish", ...stop });
        },
        (e: Error) => {
          push(...closeCliCalls(st, "error"), { type: "finish", reason: "error", error: e.message });
        },
      )
      .finally(() => {
        done = true;
        wake?.();
      });
    if (signal.aborted) cancel();
    try {
      while (true) {
        const next = queue.shift();
        if (next) yield next;
        else if (done) return;
        else await new Promise<void>((r) => (wake = r));
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      client.unlisten(id);
      this.verdicts.clear();
    }
  }
}
