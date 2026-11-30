// A fake `cursor-agent acp` built from shapes captured from cursor-agent 2026.11.22. Usage: bun fake-cursor-agent.ts --log <file>
import { appendFileSync, existsSync, readFileSync } from "node:fs";

type Obj = Record<string, unknown>;
const logFile = process.argv[process.argv.indexOf("--log") + 1] ?? "/dev/null";
const MODELS = [
  { value: "default[]", name: "Auto" },
  { value: "composer-2.5[fast=true]", name: "composer-2.5" },
  { value: "grok-4.7[context=256k,reasoning_effort=high,fast=true]", name: "grok-4.7" },
];
const MODES = ["agent", "plan", "ask"];
const sessions = new Map<string, { model: string; mode: string; server?: string }>();
let nextId = 1000;
const waiting = new Map<number, (r: Obj) => void>();
const cancelled = new Set<string>();

const write = (m: Obj) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (sessionId: string, u: Obj) =>
  write({ method: "session/update", params: { sessionId, update: u } });
const say = (sid: string, text: string) =>
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const ask = (params: Obj): Promise<Obj> => {
  const id = nextId++;
  write({ id, method: "session/request_permission", params });
  return new Promise((r) => waiting.set(id, r));
};
const PERM_OPTIONS = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

function configOptions(s: { model: string; mode: string }) {
  return [
    {
      id: "mode",
      category: "mode",
      type: "select",
      currentValue: s.mode,
      options: MODES.map((value) => ({ value, name: value })),
    },
    { id: "model", category: "model", type: "select", currentValue: s.model, options: MODELS },
  ];
}

async function tool(
  sid: string,
  callId: string,
  opts: { title: string; kind: string; rawInput: Obj; asks: boolean; mcp?: Obj },
) {
  update(sid, {
    sessionUpdate: "tool_call",
    toolCallId: callId,
    title: opts.mcp ? "MCP: tool" : opts.title,
    kind: opts.kind,
    status: "pending",
    rawInput: opts.mcp ? {} : opts.rawInput,
  });
  if (opts.mcp)
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      title: opts.title,
      rawInput: opts.mcp,
    });
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: callId, status: "in_progress" });
  if (opts.asks) {
    const r = await ask({
      sessionId: sid,
      toolCall: { toolCallId: callId, title: opts.title, kind: opts.kind, status: "pending" },
      options: PERM_OPTIONS,
    });
    const picked = ((r.outcome ?? {}) as Obj).optionId;
    if (picked !== "allow-once") {
      update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        rawOutput: { rejected: true },
      });
      return "rejected";
    }
  }
  await Bun.sleep(30);
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "ran ok" } }],
  });
  return "ran";
}

async function prompt(id: unknown, p: Obj) {
  const sid = String(p.sessionId);
  const s = sessions.get(sid);
  if (!s)
    return write({
      id,
      error: { code: -32603, message: "Internal error", data: { details: `Session ${sid} not found` } },
    });
  const text = ((p.prompt as Obj[]).map((b) => b.text).join(" ") ?? "") as string;
  cancelled.delete(sid);
  const end = (stopReason: string) => write({ id, result: { stopReason } });
  if (text.includes("crash")) {
    // "crash and forget": the session is gone from cursor-agent's store too.
    if (text.includes("forget")) appendFileSync(`${logFile}.lost`, `${sid}\n`);
    process.exit(3);
  }
  if (text.includes("think"))
    update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
  if (text.includes("limit")) {
    say(sid, "\n\nUpgrade your plan to continue");
    return end("end_turn");
  }
  if (text.includes("shell")) {
    const r = await tool(sid, "call-1\nfc_1", {
      title: "`touch x`",
      kind: "execute",
      rawInput: { command: "touch x" },
      asks: true,
    });
    say(sid, `shell ${r}`);
    return end("end_turn");
  }
  if (text.includes("allowlisted")) {
    await tool(sid, "call-2", { title: "`ls`", kind: "execute", rawInput: { command: "ls" }, asks: false });
    for (let i = 0; i < 50 && !cancelled.has(sid); i++) await Bun.sleep(10);
    if (cancelled.has(sid)) return end("cancelled");
    say(sid, "listed");
    return end("end_turn");
  }
  if (text.includes("mcp")) {
    const provider = text.includes("othermcp") ? "elsewhere" : s.server;
    const r = await tool(sid, "call-3", {
      title: `${provider}: echo`,
      kind: "other",
      rawInput: {},
      asks: true,
      mcp: { providerIdentifier: provider, toolName: "echo", args: { text: "hi" } },
    });
    say(sid, `mcp ${r}`);
    return end("end_turn");
  }
  if (text.includes("slow")) {
    for (let i = 0; i < 200 && !cancelled.has(sid); i++) {
      say(sid, `${i} `);
      await Bun.sleep(10);
    }
    return end(cancelled.has(sid) ? "cancelled" : "end_turn");
  }
  if (text.includes("ping")) say(sid, "pong");
  else say(sid, `model=${s.model} mode=${s.mode}`);
  end("end_turn");
}

function handle(m: Obj) {
  appendFileSync(
    logFile,
    `${JSON.stringify({ method: m.method ?? "reply", params: m.params ?? m.result ?? {} })}\n`,
  );
  const { id, method } = m;
  const p = (m.params ?? {}) as Obj;
  if (method === undefined) return waiting.get(id as number)?.((m.result ?? {}) as Obj);
  const serverOf = () => (p.mcpServers as Obj[] | undefined)?.[0]?.name as string | undefined;
  switch (method) {
    case "initialize":
      return write({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: true },
            promptCapabilities: { image: true },
            sessionCapabilities: { list: {} },
          },
          authMethods: [{ id: "cursor_login" }],
        },
      });
    case "session/new": {
      const sid = `fake-${crypto.randomUUID()}`;
      const s = { model: "default[]", mode: "agent", server: serverOf() };
      sessions.set(sid, s);
      return write({ id, result: { sessionId: sid, configOptions: configOptions(s) } });
    }
    case "session/load": {
      const sid = String(p.sessionId);
      const lost = existsSync(`${logFile}.lost`) ? readFileSync(`${logFile}.lost`, "utf8").split("\n") : [];
      if (!sid.startsWith("fake-") || lost.includes(sid))
        return write({
          id,
          error: { code: -32602, message: "Invalid params", data: { message: `Session "${sid}" not found` } },
        });
      const s = { model: "default[]", mode: "agent", server: serverOf() };
      sessions.set(sid, s);
      update(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
      say(sid, "old answer");
      return write({ id, result: { configOptions: configOptions(s) } });
    }
    case "session/set_config_option": {
      const s = sessions.get(String(p.sessionId));
      if (!s) return write({ id, error: { code: -32602, message: "Invalid params" } });
      if (p.configId === "model") {
        if (!MODELS.some((o) => o.value === p.value))
          return write({
            id,
            error: {
              code: -32602,
              message: "Invalid params",
              data: { message: `Invalid model value: ${p.value}` },
            },
          });
        s.model = String(p.value);
      } else if (p.configId === "mode") s.mode = String(p.value);
      return write({ id, result: { configOptions: configOptions(s) } });
    }
    case "session/prompt":
      return void prompt(id, p);
    case "session/cancel":
      cancelled.add(String(p.sessionId));
      return;
    default:
      if (id !== undefined) write({ id, error: { code: -32601, message: "Method not found" } });
  }
}

let buf = "";
for await (const chunk of process.stdin) {
  buf += Buffer.from(chunk).toString();
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(JSON.parse(line));
  }
}
