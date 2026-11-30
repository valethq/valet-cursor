import { tmpdir } from "node:os";
import type { PluginContext, UtilityModel } from "@valethq/sdk";
import type { CursorConfig } from "../config";
import { utilityModel } from "../settings";
import { type CliClient, reject } from "./acp";
import { resolveCliModel } from "./models";

/** Side jobs are one prompt in a throwaway Ask-mode session, outside any project, with every tool refused. */
export function createCliUtility(
  ctx: PluginContext<CursorConfig>,
  client: CliClient,
  modelOptions: () => Promise<unknown>,
): UtilityModel {
  return {
    model: () => utilityModel(ctx)?.model,
    async complete(req, signal) {
      const picked = utilityModel(ctx);
      if (!picked) throw new Error("no utility model is configured");
      const model = resolveCliModel(await modelOptions(), picked.model);
      if (!model) throw new Error(`utility model "${picked.model}" is not offered by cursor-agent`);
      const r = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] });
      const sessionId = String(r.sessionId);
      let text = "";
      client.listen(sessionId, (u) => {
        const c = (u.content ?? {}) as { type?: string; text?: string };
        if (u.sessionUpdate === "agent_message_chunk" && c.type === "text") text += c.text ?? "";
      });
      client.permit(sessionId, async (params) => reject(params));
      const cancel = () => client.notify("session/cancel", { sessionId });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await client.request("session/set_config_option", { sessionId, configId: "model", value: model });
        await client.request("session/set_config_option", { sessionId, configId: "mode", value: "ask" });
        // spec-gap: ACP has no system prompt, so the system text leads the message, as on the SDK transport.
        const done = await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: `${req.system}\n\n${req.prompt}` }],
        });
        if (done.stopReason !== "end_turn")
          throw new Error(`cursor-agent utility run ${String(done.stopReason)}`);
        return text.trim();
      } finally {
        signal.removeEventListener("abort", cancel);
        client.unlisten(sessionId);
        client.unpermit(sessionId);
      }
    },
  };
}
