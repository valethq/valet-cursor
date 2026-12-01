import { definePlugin } from "@valethq/sdk";
import { createCliProvider } from "./cli/provider";
import { cliAuthStatus } from "./cli/status";
import { type CursorConfig, DEFAULT_CLI_COMMAND } from "./config";
import { createCatalog } from "./models";
import { createProvider, PROVIDER_KEY } from "./provider";
import { realSdk } from "./sdk";
import { apiKey, registerSettings, transport } from "./settings";

export default definePlugin<CursorConfig>({
  activate(ctx) {
    const catalog = createCatalog(
      async () => {
        const key = await apiKey(ctx);
        if (key) return realSdk.listModels({ apiKey: key });
        return (await realSdk.authStatus()).status === "logged-in" ? realSdk.listModels() : undefined;
      },
      (e) => ctx.log.warn("cursor model catalog unavailable, using the built-in list", { error: e.message }),
    );
    const cli = transport(ctx) === "cli" ? createCliProvider(ctx, PROVIDER_KEY) : undefined;
    const { provider, dispose } = cli ?? createProvider(ctx, catalog);
    const command = (config: CursorConfig) =>
      config.cliCommand?.length ? config.cliCommand : DEFAULT_CLI_COMMAND;
    ctx.onConfigChange((next, prev) => {
      const launch = (config: CursorConfig) =>
        config.transport === "sdk" ? ["sdk"] : ["cli", ...command(config)];
      if (JSON.stringify(launch(next)) !== JSON.stringify(launch(prev)))
        throw new Error("Restart Valet to apply changes to the Cursor transport or CLI command.");
    });
    ctx.onDispose(dispose);
    ctx.scopes.provide("inference", provider, { key: PROVIDER_KEY });
    registerSettings(
      ctx,
      realSdk,
      catalog,
      () => provider.listModels(),
      cli && {
        auth: () => cliAuthStatus(command(ctx.config)),
        reloadModels: cli.reloadModels,
      },
    );
  },
});
