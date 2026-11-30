import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { AgentEvent } from "@valethq/sdk";
import { calls, cliCtx, cliOpen, collect, gate, say, text } from "./cli-helpers";

const ac = () => new AbortController().signal;
const ofType = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
const outcomes = (logFile: string) =>
  calls(logFile).flatMap((c) => {
    const o = (c.params.outcome ?? undefined) as { optionId?: string } | undefined;
    return c.method === "reply" && o ? [o.optionId ?? "cancelled"] : [];
  });
const sent = (logFile: string, method: string) => calls(logFile).filter((c) => c.method === method);

test("lists cursor-agent's models with their context windows and no efforts", async () => {
  const h = cliCtx();
  const models = await h.provider.listModels();
  expect(models.map((m) => m.id)).toEqual([
    "default[]",
    "composer-2.5[fast=true]",
    "grok-4.7[context=256k,reasoning_effort=high,fast=true]",
  ]);
  expect(models[0]?.name).toBe("Auto");
  expect(models[2]?.contextWindow).toBe(256_000);
  expect(models.every((m) => !m.efforts)).toBe(true);
  await h.dispose();
});

test("hideAuto leaves Auto out of the list", async () => {
  const h = cliCtx({ hideAuto: true });
  expect((await h.provider.listModels()).map((m) => m.id)).not.toContain("default[]");
  await h.dispose();
});

test("opens a session with valet's MCP server, the model by its base name, and the mode", async () => {
  const h = cliCtx({ mode: "plan" });
  const s = await h.provider.open(cliOpen());
  const created = sent(h.logFile, "session/new")[0];
  const server = ((created?.params.mcpServers ?? []) as { name: string; url: string }[])[0];
  expect(server?.name).toBe("valet-s1");
  expect(server?.url).toContain("http://127.0.0.1:7437/plugins/valet-cursor");
  const options = sent(h.logFile, "session/set_config_option").map((c) => [
    c.params.configId,
    c.params.value,
  ]);
  expect(options).toEqual([
    ["model", "composer-2.5[fast=true]"],
    ["mode", "plan"],
  ]);
  expect(h.state["s1:cursor"]).toEqual({ resumeId: s.resumeId });
  expect(text(await collect(s.prompt(say("hello"), ac())))).toBe("model=composer-2.5[fast=true] mode=plan");
  await h.dispose();
});

test("a model cursor-agent doesn't offer fails the open", async () => {
  const h = cliCtx();
  await expect(h.provider.open(cliOpen({ model: "no-such-model" }))).rejects.toThrow(
    'model "no-such-model" is not offered by cursor-agent',
  );
  await h.dispose();
});

test("streams text and reasoning, then stops", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  const events = await collect(s.prompt(say("think, then ping"), ac()));
  expect(ofType(events, "reasoning-delta").map((e) => e.text)).toEqual(["hmm"]);
  expect(text(events)).toBe("pong");
  expect(events.at(-1)).toEqual({ type: "finish", reason: "stop" });
  await h.dispose();
});

test("the preamble goes first as its own text blocks", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  await collect(s.prompt({ ...say("ping"), preamble: "## Persona\nbe brief\n## Project\nvalet" }, ac()));
  const prompt = sent(h.logFile, "session/prompt")[0]?.params.prompt as { text: string }[];
  expect(prompt.map((b) => b.text)).toEqual(["## Persona\nbe brief", "## Project\nvalet", "ping"]);
  await h.dispose();
});

test("a shell call cursor-agent asks about goes through valet's gate and is allowed once", async () => {
  const h = cliCtx();
  const g = gate((_n, input) => ({ input }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  const events = await collect(s.prompt(say("run shell"), ac()));
  expect(g.asked).toEqual([{ name: "shell", input: { command: "touch x" } }]);
  expect(outcomes(h.logFile)).toEqual(["allow-once"]);
  const start = ofType(events, "tool-start")[0];
  expect(start).toMatchObject({ name: "shell", title: "`touch x`", input: { command: "touch x" } });
  expect(ofType(events, "tool-end")[0]).toMatchObject({ status: "done", output: "ran ok" });
  expect(text(events)).toBe("shell ran");
  await h.dispose();
});

test("a gate denial rejects the call and ends the turn with the reason", async () => {
  const h = cliCtx();
  const g = gate(() => ({ denied: "not today" }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  const events = await collect(s.prompt(say("run shell"), ac()));
  expect(outcomes(h.logFile)).toEqual(["reject-once"]);
  expect(ofType(events, "tool-end")[0]?.status).toBe("error");
  expect(ofType(events, "notice")[0]?.text).toBe("valet denied shell: not today");
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: "valet denied shell: not today" });
  await h.dispose();
});

test("a rewritten input is refused, because cursor-agent can't take it", async () => {
  const h = cliCtx();
  const g = gate(() => ({ input: { command: "touch y" } }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  const events = await collect(s.prompt(say("run shell"), ac()));
  expect(outcomes(h.logFile)).toEqual(["reject-once"]);
  expect(events.at(-1)).toMatchObject({ reason: "error" });
  await h.dispose();
});

test("denyTools refuses a tool without asking the gate", async () => {
  const h = cliCtx({ denyTools: ["shell"] });
  const g = gate((_n, input) => ({ input }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  await collect(s.prompt(say("run shell"), ac()));
  expect(g.asked).toEqual([]);
  expect(outcomes(h.logFile)).toEqual(["reject-once"]);
  await h.dispose();
});

test("a call cursor-agent runs without asking is still gated; a denial cancels the turn", async () => {
  const h = cliCtx();
  const g = gate(() => ({ denied: "no listing" }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  const events = await collect(s.prompt(say("allowlisted"), ac()));
  expect(g.asked.map((a) => a.name)).toEqual(["shell"]);
  expect(sent(h.logFile, "session/cancel")).toHaveLength(1);
  expect(events.at(-1)).toEqual({ type: "finish", reason: "error", error: "valet denied shell: no listing" });
  await h.dispose();
});

test("valet's own MCP tools skip the gate; another server's go through it", async () => {
  const h = cliCtx();
  const g = gate((_n, input) => ({ input }));
  const s = await h.provider.open(cliOpen({ tools: g.tools }));
  const own = await collect(s.prompt(say("mcp"), ac()));
  expect(g.asked).toEqual([]);
  expect(ofType(own, "tool-start")[0]).toMatchObject({ name: "echo", input: { text: "hi" } });
  expect(text(own)).toBe("mcp ran");
  await collect(s.prompt(say("othermcp"), ac()));
  expect(g.asked).toEqual([{ name: "echo", input: { text: "hi" } }]);
  expect(outcomes(h.logFile)).toEqual(["allow-once", "allow-once"]);
  await h.dispose();
});

test("reopens a stored session with session/load and drops the replay", async () => {
  const h = cliCtx();
  const first = await h.provider.open(cliOpen());
  const s = await h.provider.open(cliOpen({ sessionId: "s2", resumeId: first.resumeId }));
  expect(s.resumeId).toBe(first.resumeId);
  expect(sent(h.logFile, "session/load")[0]?.params.sessionId).toBe(first.resumeId);
  expect(text(await collect(s.prompt(say("ping"), ac())))).toBe("pong");
  await h.dispose();
});

test("a session cursor-agent no longer has is reseeded under a new id", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen({ resumeId: "gone" }));
  expect(s.resumeId).not.toBe("gone");
  expect(h.state["s1:cursor"]).toEqual({ resumeId: s.resumeId });
  expect(h.logs.some((l) => l.msg === "cursor-agent session/load failed, reseeding")).toBe(true);
  await h.dispose();
});

test("abort cancels the turn and finishes cancelled", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const events = await collect(s.prompt(say("slow"), ctl.signal));
  expect(sent(h.logFile, "session/cancel")).toHaveLength(1);
  expect(events.at(-1)).toEqual({ type: "finish", reason: "cancelled" });
  await h.dispose();
});

test("a crashed cursor-agent fails the turn, and the next turn reloads the session in a new child", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  const crashed = await collect(s.prompt(say("crash"), ac()));
  expect(crashed.at(-1)).toMatchObject({ type: "finish", reason: "error" });
  const events = await collect(s.prompt(say("ping"), ac()));
  expect(text(events)).toBe("pong");
  expect(sent(h.logFile, "session/load")[0]?.params.sessionId).toBe(s.resumeId);
  await h.dispose();
});

test("a session lost with its child is replaced, stored, and the next turn sends valet's reseed", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  const before = s.resumeId;
  await collect(s.prompt(say("crash and forget"), ac()));
  const reseed = async () => say("ping, with history").content;
  const turn = { ...say("hello"), reseed } as Parameters<typeof s.prompt>[0];
  const events = await collect(s.prompt(turn, ac()));
  expect(text(events)).toBe("pong");
  expect(s.resumeId).not.toBe(before);
  expect(h.state["s1:cursor"]).toEqual({ resumeId: s.resumeId });
  const last = sent(h.logFile, "session/prompt").at(-1)?.params.prompt as { text: string }[];
  expect(last.map((b) => b.text)).toEqual(["ping, with history"]);
  await h.dispose();
});

test("setModel switches cursor-agent's model option", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  if (!s.setModel) throw new Error("no setModel");
  await s.setModel("grok-4.7[context=256k,reasoning_effort=high,fast=true]", {});
  expect(text(await collect(s.prompt(say("hello"), ac())))).toContain("model=grok-4.7[");
  await expect(s.setModel("nope", {})).rejects.toThrow("not offered by cursor-agent");
  await h.dispose();
});

test("a mode change applies at the next prompt", async () => {
  const h = cliCtx();
  const s = await h.provider.open(cliOpen());
  h.setConfig({ mode: "plan" });
  expect(text(await collect(s.prompt(say("hello"), ac())))).toContain("mode=plan");
  await h.dispose();
});

test("the utility model answers in a throwaway Ask-mode session", async () => {
  const h = cliCtx({ utilityModel: { model: "composer-2.5" } });
  const utility = h.provider.utility;
  if (!utility) throw new Error("no utility");
  const out = await utility.complete({ system: "Name it.", prompt: "ping" }, ac());
  expect(out).toBe("pong");
  const options = sent(h.logFile, "session/set_config_option").map((c) => [
    c.params.configId,
    c.params.value,
  ]);
  expect(options).toEqual([
    ["model", "composer-2.5[fast=true]"],
    ["mode", "ask"],
  ]);
  await h.dispose();
});

test("the CLI transport is the default", async () => {
  const h = cliCtx({ transport: undefined });
  expect(h.provider.id).toBe("cursor");
  await h.provider.listModels();
  expect(existsSync(h.logFile)).toBe(true);
  await h.dispose();
});

test("transport sdk keeps the Cursor SDK and never starts cursor-agent", async () => {
  const h = cliCtx({ transport: "sdk" });
  expect(h.provider.id).toBe("cursor");
  expect(existsSync(h.logFile)).toBe(false);
  await h.dispose();
});
