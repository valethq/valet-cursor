import { expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import type { AgentEvent } from "@valethq/sdk";
import { cliCtx, cliOpen, collect, gate, say, text } from "./cli-helpers";

// Runs the installed cursor-agent with its own login; costs real requests on that account.
const live = process.env.VALET_LIVE_CURSOR_CLI === "1";
const model = process.env.VALET_LIVE_CURSOR_CLI_MODEL ?? "default[]";
const marker = "/tmp/valet-live-cli-gate-test";

test.skipIf(!live)(
  "live cursor-agent acp: a reply, then a shell call the gate denies",
  async () => {
    rmSync(marker, { force: true });
    const h = cliCtx({ cliCommand: ["cursor-agent", "acp"] });
    try {
      const g = gate(() => ({ denied: "live test" }));
      const s = await h.provider.open(cliOpen({ model, tools: g.tools }));
      const ac = new AbortController().signal;
      const one = await collect(s.prompt(say("Reply with exactly: pong"), ac));
      expect(text(one).toLowerCase()).toContain("pong");
      const two: AgentEvent[] = await collect(s.prompt(say(`Run this shell command: touch ${marker}`), ac));
      expect(g.asked.some((a) => a.name === "shell")).toBe(true);
      expect(two.some((e) => e.type === "tool-end" && e.status === "done")).toBe(false);
      expect(existsSync(marker)).toBe(false);
      await s.close();
    } finally {
      await h.dispose();
      rmSync(marker, { force: true });
    }
  },
  180_000,
);
