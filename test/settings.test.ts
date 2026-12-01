// biome-ignore-all lint/suspicious/noTemplateCurlyInString: settings refs are written ${resolver:arg}
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Display, PluginContext, Setting, SettingsContribution } from "@valethq/sdk";
import type { CursorConfig } from "../src/config";
import { hideAuto, hideBuiltinTools, maxMode, mode, registerSettings, utilityModel } from "../src/settings";
import { CATALOG } from "./catalog";
import { fakeSdk, say } from "./fake-sdk";
import { collect, fakeCtx, input, open } from "./helpers";

const ac = () => new AbortController().signal;

function ctxWith(config: CursorConfig) {
  const { ctx } = fakeCtx(config, fakeSdk(() => say("x")).deps);
  return ctx as unknown as PluginContext<CursorConfig>;
}

const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"));
const props: Record<string, { default?: unknown }> = {};
for (const sub of manifest.settings.sections.inference.subsections)
  for (const item of sub.items as Setting[]) if (item.input) props[item.id] = { default: item.input.default };

const badge = async (h: ReturnType<typeof fakeCtx>) => h.panel().views?.auth?.({});
const accountDoc = manifest.settings.sections.inference.subsections.find(
  (s: { id: string }) => s.id === "account",
) as { label: string; order: number; items: (Setting | Display)[] };

describe("settings are config", () => {
  test("accessors fall back to the same defaults the manifest declares", () => {
    const ctx = ctxWith({});
    expect(mode(ctx)).toBe(props.mode?.default as "agent");
    expect(hideBuiltinTools(ctx)).toBe(props.hideBuiltinTools?.default as boolean);
    expect(maxMode(ctx)).toBe(props.maxMode?.default as boolean);
    expect(hideAuto(ctx)).toBe(props.hideAuto?.default as boolean);
    expect(utilityModel(ctx)).toEqual(props.utilityModel?.default as { model: string });
  });

  test("config values win; an empty utility model turns side jobs off", () => {
    const ctx = ctxWith({
      mode: "plan",
      hideBuiltinTools: true,
      maxMode: true,
      hideAuto: true,
      utilityModel: { model: " " },
    });
    expect(mode(ctx)).toBe("plan");
    expect(hideBuiltinTools(ctx)).toBe(true);
    expect(maxMode(ctx)).toBe(true);
    expect(hideAuto(ctx)).toBe(true);
    expect(utilityModel(ctx)).toBeUndefined();
  });

  test("the manifest no longer carries a global fast toggle or custom models", () => {
    expect(props.fast).toBeUndefined();
    expect(props.customModels).toBeUndefined();
  });
});

describe("settings@2 contribution", () => {
  test("plan usage is a runtime subsection; auth is a view; reload and refresh are actions", async () => {
    const { deps } = fakeSdk(() => say("x"));
    const registered: SettingsContribution[] = [];
    const ctx = fakeCtx({}, deps).ctx;
    registerSettings(
      {
        ...ctx,
        config: ctx.config,
        onConfigChange() {},
        scopes: {
          define() {},
          provide(_s: string, impl: SettingsContribution) {
            registered.push(impl);
            return { dispose() {} };
          },
        },
      } as unknown as PluginContext<CursorConfig>,
      deps,
      { get: async () => undefined, clear() {} },
      async () => [],
    );
    expect(registered).toHaveLength(1);
    const subs = (await registered[0]?.subsections?.()) ?? [];
    expect(subs.map((s) => [s.id, s.label, s.refreshMs])).toEqual([["usage", "Plan usage", 15_000]]);
    expect(typeof registered[0]?.views?.auth).toBe("function");
    expect(typeof registered[0]?.actions?.reloadModels).toBe("function");
    expect(typeof registered[0]?.actions?.refresh).toBe("function");
  });

  test("Account holds the transport, the SDK-only API key, the sign-in status and Reload models", () => {
    expect(accountDoc.label).toBe("Account");
    expect(accountDoc.order).toBeLessThan(-1);
    const ids = accountDoc.items.map((i) => ("id" in i && i.id) || ("type" in i ? i.type : "?"));
    expect(ids).toEqual(["transport", "apiKey", "badge", "action", "cliCommand"]);
    const [transport, key, status, reload, cli] = accountDoc.items as [
      Setting,
      Setting,
      Display,
      Display,
      Setting,
    ];
    expect(transport.apply).toBe("restart");
    expect(transport.input.default).toBe("cli");
    expect(key.when).toEqual({ eq: ["transport", "sdk"] });
    expect(status).toEqual({ type: "badge", from: "auth" });
    expect(reload).toEqual({ type: "action", text: "Reload models", action: "reloadModels" });
    expect(cli.when).toEqual({ ne: ["transport", "sdk"] });
    expect(cli.apply).toBe("restart");
    const connection = manifest.settings.sections.inference.subsections.find(
      (s: { id: string }) => s.id === "models",
    ) as { items: Setting[] };
    expect(connection.items.map((i) => i.id)).not.toContain("transport");
    expect(connection.items.map((i) => i.id)).not.toContain("apiKey");
  });

  test("the old secret name migrates to an apiKey ref", () => {
    const apiKey = (manifest.settings.sections.inference.subsections as { items: Setting[] }[])
      .flatMap((s) => s.items)
      .find((s) => s.id === "apiKey");
    expect(apiKey?.input).toEqual({ type: "secret", default: "${secret:cursor_api_key}" });
    expect(apiKey?.migrate).toEqual([{ from: "secret", map: { template: "${secret:{}}" } }]);
  });

  test("the auth view reports where the SDK key comes from", async () => {
    const { deps } = fakeSdk(() => say("x"));
    expect(await badge(fakeCtx({ transport: "sdk" }, deps, { secrets: { cursor_api_key: "k" } }))).toEqual({
      text: "API key found",
      tone: "good",
    });
    expect(await badge(fakeCtx({ transport: "sdk" }, deps, { secrets: {} }))).toEqual({
      text: "No API key. Set one above, or put one in ~/.valet/secrets/cursor_api_key.",
      tone: "critical",
    });
    const loggedIn = fakeSdk(() => say("x"), { auth: async () => ({ status: "logged-in", email: "a@b.c" }) });
    expect(await badge(fakeCtx({ transport: "sdk" }, loggedIn.deps, { secrets: {} }))).toEqual({
      text: "Cursor login: a@b.c",
      tone: "good",
    });
  });

  test("CLI settings use the CLI account and refresh adapters instead of SDK plan usage", async () => {
    const { deps } = fakeSdk(() => say("x"));
    const h = fakeCtx({}, deps);
    let settings: SettingsContribution | undefined;
    const ctx = {
      ...h.ctx,
      scopes: {
        define() {},
        provide(_name: string, value: SettingsContribution) {
          settings = value;
          return { dispose() {} };
        },
      },
    } as unknown as PluginContext<CursorConfig>;
    let refreshed = false;
    registerSettings(ctx, deps, { get: async () => undefined, clear() {} }, async () => [], {
      auth: async () => ({ text: "CLI status", tone: "good" }),
      async reloadModels() {
        refreshed = true;
      },
    });
    expect(await settings?.views?.auth?.({})).toEqual({ text: "CLI status", tone: "good" });
    expect(await settings?.subsections?.()).toEqual([]);
    await settings?.actions?.reloadModels?.({});
    expect(refreshed).toBe(true);
  });
});

test("setConfig applies to the next prompt", async () => {
  const { deps, agents, sends } = fakeSdk(() => say("ok"));
  const h = fakeCtx({ mode: "plan", autoReview: true }, deps);
  h.setConfig({ mode: "agent", sandbox: true, hideBuiltinTools: true });
  const s = await open(h);
  await collect(s.prompt(input("hi"), ac()));
  expect(sends[0]?.options.mode).toBe("agent");
  expect(agents[0]?.options.local).toEqual({
    cwd: "/tmp",
    settingSources: [],
    autoReview: true,
    sandboxOptions: { enabled: true },
  });
  expect(agents[0]?.options.tools).toEqual(["mcp"]);
});

test("the utility model runs one tool-free send and returns its text", async () => {
  const { deps, agents, sends } = fakeSdk(async function* () {
    yield* say("Session name");
    return { result: "  Session name \n" };
  });
  const h = fakeCtx({}, deps);
  const out = await h.provider.utility?.complete({ system: "Name it.", prompt: "chat" }, ac());
  expect(out).toBe("Session name");
  expect(sends[0]?.text).toBe("Name it.\n\nchat");
  expect(agents[0]?.options.tools).toEqual([]);
  expect(agents[0]?.closed).toBe(true);
  h.setConfig({ utilityModel: { model: "" } });
  expect(h.provider.utility?.model()).toBeUndefined();
  expect(h.provider.utility?.complete({ system: "", prompt: "" }, ac())).rejects.toThrow("no utility model");
});

test("Max mode from config changes the advertised window; fast is a model option", async () => {
  const { deps, sends } = fakeSdk(() => say("ok"), { models: async () => CATALOG });
  const h = fakeCtx({ modelParams: { "claude-sonnet-5": { thinking: "false" } } }, deps);
  const window = async () =>
    (await h.provider.listModels()).find((m) => m.id === "claude-sonnet-5")?.contextWindow;
  expect(await window()).toBe(300_000);
  h.setConfig({ maxMode: true });
  h.panel().actions?.reloadModels?.({});
  expect(await window()).toBe(1_000_000);
  const s = await open(h, { model: "claude-sonnet-5", effort: "high", fast: true });
  await collect(s.prompt(input("hi"), ac()));
  expect(sends[0]?.options.model).toEqual({
    id: "claude-sonnet-5",
    params: [
      { id: "thinking", value: "false" },
      { id: "context", value: "1m" },
      { id: "effort", value: "high" },
    ],
  });
});

test("hideAuto drops Auto from the picker, but a session on it still runs", async () => {
  const { deps, sends } = fakeSdk(() => say("ok"), { models: async () => CATALOG });
  const h = fakeCtx({}, deps);
  const ids = async () => (await h.provider.listModels()).map((m) => m.id);
  expect(await ids()).toContain("default");
  h.setConfig({ hideAuto: true });
  expect(await ids()).not.toContain("default");
  expect(await ids()).toContain("composer-2.5");
  const s = await open(h, { model: "default" });
  expect((await collect(s.prompt(input("hi"), ac()))).at(-1)).toEqual({ type: "finish", reason: "stop" });
  expect(sends[0]?.options.model).toEqual({ id: "default" });
});

test("hideAuto from config.json", async () => {
  const h = fakeCtx({ hideAuto: true }, fakeSdk(() => say("ok"), { models: async () => CATALOG }).deps);
  expect((await h.provider.listModels()).map((m) => m.id)).not.toContain("default");
  h.setConfig({ hideAuto: false });
  expect((await h.provider.listModels()).map((m) => m.id)).toContain("default");
});
