import type { ModelInfo, Option, PluginContext, RuntimeSubsection } from "@valethq/sdk";
import {
  type CursorConfig,
  DEFAULT_SECRET,
  DEFAULT_UTILITY_MODEL,
  type Effort,
  MODES,
  type Mode,
  TRANSPORTS,
  type Transport,
} from "./config";
import { asEffort, type Catalog, type Preferences } from "./models";
import type { SdkDeps } from "./sdk";
import { createUsage } from "./usage";

type Ctx = PluginContext<CursorConfig>;

// Settings are config (12.1): core fills in the manifest's defaults, so these fallbacks only matter without it.

/** The key from the apiKey setting. Undefined lets the SDK fall back to CURSOR_API_KEY and `Cursor.auth.login()`. */
export async function apiKey(ctx: Ctx): Promise<string | undefined> {
  return ctx.config?.apiKey?.trim() || undefined;
}

/** Read once at activation; the manifest marks a change as needing a restart. The CLI is the default. */
export function transport(ctx: Ctx): Transport {
  const v = ctx.config?.transport;
  return (TRANSPORTS as readonly string[]).includes(v ?? "") ? (v as Transport) : "cli";
}

export function mode(ctx: Ctx): Mode {
  const v = ctx.config?.mode;
  return (MODES as readonly string[]).includes(v ?? "") ? (v as Mode) : "agent";
}

/** The Utility model and its effort; no model (or an empty one) turns it off. */
export function utilityModel(ctx: Ctx): { model: string; effort?: Effort } | undefined {
  const v = ctx.config?.utilityModel ?? DEFAULT_UTILITY_MODEL;
  const model = v.model?.trim() ?? "";
  if (model === "") return undefined;
  const effort = asEffort(v.effort);
  return effort ? { model, effort } : { model };
}

export const hideBuiltinTools = (ctx: Ctx): boolean => ctx.config?.hideBuiltinTools ?? false;

/** Undefined leaves the SDK default. */
export const autoReview = (ctx: Ctx): boolean | undefined => ctx.config?.autoReview;

/** Undefined leaves the SDK default. */
export const sandbox = (ctx: Ctx): boolean | undefined => ctx.config?.sandbox;

/** Allow Max-mode variants (large context windows). Default false. */
export const maxMode = (ctx: Ctx): boolean => ctx.config?.maxMode ?? false;

/** Leave Cursor's Auto model out of the picker. Default false. */
export const hideAuto = (ctx: Ctx): boolean => ctx.config?.hideAuto ?? false;

export const preferences = (ctx: Ctx): Preferences => ({
  maxMode: maxMode(ctx),
  hideAuto: hideAuto(ctx),
  overrides: (id) => ctx.config?.modelParams?.[id] ?? {},
});

/** The Account status badge for the running transport (the `auth` view source). */
export async function authBadge(
  ctx: Ctx,
  deps: SdkDeps,
): Promise<{ text: string; tone: "good" | "critical" }> {
  const status = () => deps.authStatus().catch(() => ({ status: "logged-out" as const, email: undefined }));
  // The CLI transport runs on cursor-agent's own login; the API key is not used.
  if (transport(ctx) === "cli") {
    return (await status()).status === "logged-in"
      ? { text: "cursor-agent CLI: signed in", tone: "good" }
      : {
          text: "cursor-agent CLI: not signed in. Run cursor-agent login on this machine.",
          tone: "critical",
        };
  }
  if (await apiKey(ctx)) return { text: "API key found", tone: "good" };
  const s = await status();
  if (s.status === "logged-in")
    return { text: s.email ? `Cursor login: ${s.email}` : "Cursor login", tone: "good" };
  return {
    text: `No API key. Set one above, or put one in ~/.valet/secrets/${DEFAULT_SECRET}.`,
    tone: "critical",
  };
}

/**
 * settings@2: the manifest's Account subsection (transport, API key) reads its status badge from the `auth` view
 * and runs `reloadModels`; plan usage is a runtime subsection because its values live in the plugin.
 */
export function registerSettings(
  ctx: Ctx,
  deps: SdkDeps,
  catalog: Catalog,
  listModels: () => Promise<ModelInfo[]>,
): void {
  const usage = createUsage(ctx, { key: () => apiKey(ctx) });
  ctx.scopes.define({ name: "settings", version: 2, cardinality: "many" });
  ctx.onConfigChange(() => {}); // every value is read from ctx.config when it is used
  ctx.scopes.provide("settings", {
    options: {
      models: async (): Promise<Option[]> =>
        (await listModels()).map((m) => ({ value: m.id, label: m.name })),
      efforts: async ({ model }): Promise<Option[]> =>
        ((await listModels()).find((m) => m.id === model)?.efforts ?? []).map((e) => ({ value: e })),
    },
    actions: {
      reloadModels: () => catalog.clear(),
      refresh: () => usage.refresh(true),
    },
    views: {
      auth: () => authBadge(ctx, deps),
    },
    subsections: async (): Promise<RuntimeSubsection[]> => [
      { id: "usage", label: "Plan usage", order: -1, refreshMs: 15_000, items: await usage.view() },
    ],
  });
}
