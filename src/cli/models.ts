import type { ModelInfo } from "@valethq/sdk";
import { DEFAULT_LIMITS } from "../config";
import { contextTokens } from "../models";

type Option = { value?: unknown; name?: unknown };

/** cursor-agent's Auto model in its ACP option list. */
export const CLI_AUTO = "default[]";

export function optionsOf(configOptions: unknown, configId: string): { value: string; name: string }[] {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; options?: Option[] }[]) : []
  ).find((o) => o.id === configId);
  return (opt?.options ?? []).flatMap((o) =>
    typeof o.value === "string"
      ? [{ value: o.value, name: typeof o.name === "string" ? o.name : o.value }]
      : [],
  );
}

export function currentOf(configOptions: unknown, configId: string): string | undefined {
  const opt = (
    Array.isArray(configOptions) ? (configOptions as { id?: string; currentValue?: unknown }[]) : []
  ).find((o) => o.id === configId);
  return typeof opt?.currentValue === "string" ? opt.currentValue : undefined;
}

const base = (value: string) => value.replace(/\[.*$/, "");

const paramsOf = (value: string): Record<string, string> =>
  Object.fromEntries(
    (/\[(.*)\]$/.exec(value)?.[1] ?? "")
      .split(",")
      .filter((p) => p.includes("="))
      .map((p) => p.split("=", 2) as [string, string]),
  );

/**
 * cursor-agent's model option for a valet model id: the exact value, else the option with the same base model,
 * so an id saved under the SDK transport ("composer-2.5") still opens. "default" is Auto.
 */
export function resolveCliModel(configOptions: unknown, id: string): string | undefined {
  const options = optionsOf(configOptions, "model");
  if (options.some((o) => o.value === id)) return id;
  const want = base(id) === "default" ? "default" : base(id);
  return options.find((o) => base(o.value) === want)?.value;
}

/**
 * cursor-agent's model option list as valet's picker rows. Each value pins its params (effort, context, fast)
 * and cursor-agent takes no other value, so the rows carry no efforts.
 */
export function cliModels(configOptions: unknown, hideAuto: boolean, image: boolean): ModelInfo[] {
  // spec-gap: valet's effort picker has no way to reach cursor-agent's fixed variants, so effort is not offered.
  return optionsOf(configOptions, "model")
    .filter((o) => !(hideAuto && o.value === CLI_AUTO))
    .map((o) => ({
      id: o.value,
      name: o.value === CLI_AUTO ? "Auto" : o.name,
      contextWindow: contextTokens(paramsOf(o.value).context) ?? DEFAULT_LIMITS.contextWindow,
      maxOutputTokens: DEFAULT_LIMITS.maxOutputTokens,
      input: image ? ["text", "image"] : ["text"],
      reasoning: false,
    }));
}
