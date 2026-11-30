import type { AgentEvent } from "@valethq/sdk";

type Obj = Record<string, unknown>;

const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});

/** ACP tool kinds as the names valet's gate sees for Cursor built-ins over the SDK. */
const KIND_NAMES: Record<string, string> = {
  execute: "shell",
  edit: "edit",
  delete: "delete",
  read: "read",
  search: "grep",
  fetch: "fetch",
  move: "move",
};

export interface CliCall {
  name: string;
  title?: string;
  input: Obj;
  /** An MCP call to this session's own valet server, already gated by `ToolSurface.call`. */
  valet: boolean;
  started: boolean;
  ran: boolean;
  ended: boolean;
  output: string;
}

export interface CliTurnState {
  calls: Map<string, CliCall>;
  /** This session's MCP server name, so its calls can be told apart from other MCP servers. */
  server: string;
}

export const newCliTurnState = (server: string): CliTurnState => ({ calls: new Map(), server });

function chunkText(u: Obj): string {
  const c = obj(u.content);
  return c.type === "text" && typeof c.text === "string" ? c.text : "";
}

function textOf(content: unknown): string {
  return (Array.isArray(content) ? content : [])
    .map((c) => {
      const o = obj(c);
      const inner = o.type === "content" ? obj(o.content) : o;
      return inner.type === "text" && typeof inner.text === "string" ? inner.text : "";
    })
    .join("");
}

// spec-gap: no successful built-in call was captured (the plan limit stopped it), so output is read from the
// standard ACP content and, failing that, any string fields of rawOutput.
function outputOf(u: Obj): string {
  const fromContent = textOf(u.content);
  if (fromContent) return fromContent;
  const raw = obj(u.rawOutput);
  for (const k of ["output", "stdout", "content", "text"])
    if (typeof raw[k] === "string") return raw[k] as string;
  return "";
}

/** Updates the call record from a tool_call / tool_call_update; MCP calls carry providerIdentifier and toolName. */
function track(u: Obj, st: CliTurnState): CliCall {
  const callId = String(u.toolCallId ?? "");
  let call = st.calls.get(callId);
  if (!call) {
    call = { name: "tool", input: {}, valet: false, started: false, ran: false, ended: false, output: "" };
    st.calls.set(callId, call);
  }
  if (typeof u.kind === "string" && call.name === "tool") call.name = KIND_NAMES[u.kind] ?? u.kind;
  const raw = obj(u.rawInput);
  if (typeof raw.toolName === "string") {
    call.name = raw.toolName;
    call.input = obj(raw.args);
    call.valet = raw.providerIdentifier === st.server;
  } else if (Object.keys(raw).length) call.input = raw;
  if (typeof u.title === "string" && u.title) call.title = u.title;
  return call;
}

function mapTool(u: Obj, st: CliTurnState): AgentEvent[] {
  const callId = String(u.toolCallId ?? "");
  const call = track(u, st);
  const events: AgentEvent[] = [];
  // The announcement of an MCP call is "MCP: tool" with no input; the first update names it.
  const named = u.sessionUpdate === "tool_call_update" || Object.keys(obj(u.rawInput)).length > 0;
  if (!call.started && named) {
    call.started = true;
    events.push({
      type: "tool-start",
      callId,
      name: call.name,
      ...(call.title ? { title: call.title } : {}),
      input: call.input,
    });
  }
  const out = outputOf(u);
  if (out) {
    const delta = out.startsWith(call.output) ? out.slice(call.output.length) : `\n${out}`;
    call.output += delta;
    if (delta) events.push({ type: "tool-update", callId, outputDelta: delta });
  }
  if (u.status === "in_progress" && !call.ran) {
    call.ran = true;
    events.push({ type: "tool-update", callId, status: "running" });
  }
  if ((u.status === "completed" || u.status === "failed") && !call.ended) {
    call.ended = true;
    // Observed live: a refused permission still closes the call "completed", with rawOutput.rejected.
    const rejected = obj(u.rawOutput).rejected === true;
    events.push({
      type: "tool-end",
      callId,
      status: u.status === "completed" && !rejected ? "done" : "error",
      output: rejected && !call.output ? "rejected" : call.output,
    });
  }
  return events;
}

export function mapCliUpdate(u: Obj, st: CliTurnState): AgentEvent[] {
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return chunkText(u) ? [{ type: "text-delta", text: chunkText(u) }] : [];
    case "agent_thought_chunk":
      return chunkText(u) ? [{ type: "reasoning-delta", text: chunkText(u) }] : [];
    case "tool_call":
    case "tool_call_update":
      return mapTool(u, st);
    default:
      return [];
  }
}

/** Closes tool calls a turn left open. */
export function closeCliCalls(st: CliTurnState, status: "error" | "cancelled"): AgentEvent[] {
  return [...st.calls.entries()].flatMap(([callId, c]): AgentEvent[] => {
    if (!c.started || c.ended) return [];
    c.ended = true;
    return [{ type: "tool-end", callId, status, output: c.output }];
  });
}

export function mapCliStop(reason: unknown): {
  reason: "stop" | "cancelled" | "length" | "error";
  error?: string;
} {
  if (reason === "end_turn") return { reason: "stop" };
  if (reason === "cancelled") return { reason: "cancelled" };
  if (reason === "max_tokens" || reason === "max_turn_requests") return { reason: "length" };
  return { reason: "error", error: `cursor-agent stop reason: ${String(reason)}` };
}
