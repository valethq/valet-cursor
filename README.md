# valet-cursor

> **Deprecated.** New work goes into [valet-grok-build](https://github.com/valethq/valet-grok-build), which runs the locally installed `grok` CLI (Grok Build) and works on a free grok.com login. This plugin still works and still gets fixes; it is not archived.

`inference@1` agent provider `cursor`, built on the Cursor TypeScript SDK (`@cursor/sdk`). It names the `cursor` logo (`icon`), so a UI can show the Cursor mark behind another lab's model mark.

A [valet](https://github.com/valethq/valet-core) plugin: Cursor's local agent runs the loop and its own tools in-process, and valet mirrors the stream into messages and parts. Nothing is spawned and no JSON is parsed; turns go through `Agent.create` / `Agent.resume` and `agent.send(..., { onDelta })`.

Imports `@valethq/sdk` only, plus the Cursor SDK. The Cursor SDK is the one dependency this repo adds.

## Auth

The API key is a valet secret, not a setting: `~/.valet/secrets/cursor_api_key`, then the `CURSOR_API_KEY` environment variable (rename with `secret`). With neither, the SDK's own `Cursor.auth.login()` credential (`~/.cursor/sdk/auth.json`) is used if it exists. With none of the three, a prompt fails at once with `no Cursor API key: ...` instead of waiting out the SDK's auth retries. A paid Cursor plan is needed. The settings panel shows which source was found.

## Transports

`transport` picks how valet runs Cursor. It is read when the plugin starts, so a change needs a valet restart.

- **`cli`** (default): the locally installed Cursor CLI over ACP (`cursor-agent acp`, or `cliCommand`), signed in with `cursor-agent login`. The API key is not used. See [CLI transport](#cli-transport).
- **`sdk`**: `@cursor/sdk` with an API key or the SDK's login, described below. Set `transport: "sdk"` to keep using it.

## How it works

- One Cursor local agent per valet session. `open()` stores the agent id as `resumeId`. A new session pins a fresh UUID as the `agentId` and creates the agent on its first prompt.
- On reopen, `Agent.resume(resumeId)` checks Cursor's local store (`~/.cursor/projects/<cwd>`). A definite `agent_not_found` starts a new agent under a new id, so valet sends the preamble again; any other failure keeps the id and retries on the first prompt. The same replacement can happen when an idle agent is resumed: its id is stored, and that send uses valet's `reseed` content with the cached preamble.
- The first send after a resume passes `local.force`, which expires a run a crashed valet left active (otherwise Cursor answers `already has active run`).
- The preamble is prepended to the first message: Cursor's `systemPrompt` replaces the whole harness prompt and is gated per account.
- Idle agents are closed after `idleCloseMs` (default 15 min) and resumed by the next prompt.
- Effort and fast mode arrive as model options (`open({ effort, fast })`, `setModel(model, { effort, fast })`): the next send picks the closest real catalog variant for those options plus Max mode / `modelParams`. `listModels` lists each model once with its `efforts` and `fast`. Nothing is encoded in the model id.
- Abort calls `run.cancel()`. Cursor drops a run cancelled before it saved a step, so when no model call or step had finished, the next prompt carries the cancelled text.
- `compact()` runs `agent.summarize()`. It takes no instructions.

## Events

| Cursor `InteractionUpdate`              | valet `AgentEvent`                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `text-delta`                            | `text-delta`                                                                   |
| `thinking-delta`                        | `reasoning-delta`                                                              |
| `tool-call-started`                     | `tool-start` (MCP calls are named after the MCP tool)                          |
| `shell-output-delta` (stdout / stderr)  | `tool-update` with `outputDelta` on the named or latest open shell call        |
| `tool-call-completed`                   | `tool-end`: `done` / `error`, shell `exitCode`, output clipped to 4000 chars   |
| `model-call-completed`                  | `usage.contextTokens` (input + output of that call)                            |
| `turn-ended`                            | summed into the final `usage` (`inputTokens`, `outputTokens`)                  |
| `summary-started` / `summary-completed` | `compaction-start` / `compaction-end`                                          |
| run result                              | `finish`: `finished` -> `stop`, `cancelled` -> `cancelled`, `error` -> `error` |

Calls still open when a run ends get a `tool-end` (`cancelled` or `error`). Subagent (`tool-call-delta`), partial-call, token and step updates are not mirrored.

## Tools

- **Valet's tools are Cursor custom tools.** `ToolSurface.list()` is passed as `local.customTools` on every send, sorted by name, and each call runs `ToolSurface.call`, so valet's gate applies. Custom tools run in-process, so they need no MCP endpoint and are not blocked by Cursor's sandbox or Auto-review.
- **Built-ins go through valet's gate when they start.** On `tool-call-started` for a built-in, the plugin awaits `ToolSurface.authorize`. A denial, a gate that throws, or a rewritten input (Cursor can't take one) cancels the run and finishes with `valet denied <tool>: <reason>`. The SDK has no pre-tool hook, so whether the tool already ran depends on whether Cursor waits for `onDelta` before running it. That is not measured yet; `test/live.test.ts` checks it.
- **`denyTools`** maps to `disallowedTools`, `tools` to `tools`, and **`hideBuiltinTools`** sends `tools: ["mcp"]`, which leaves only valet's tools. `"mcp"` is always kept, because valet's custom tools ride on it.
- There are no interactive approvals: Cursor's SDK has none. `autoReview` and `sandbox` turn on Cursor's own classifier and sandbox.

## Models

`listModels` uses `config.models`, then Cursor's catalog (`Cursor.models.list()`, cached for 10 minutes, needs a key or login), then `composer-2.5` and `composer-2`.

Cursor's catalog lists every combination of a model's params as a variant (Claude Opus 4.8 has 40, all with the same name), so the plugin does not list variants. Each catalog model is one row in valet's picker:

- Efforts become `ModelInfo.efforts` (Cursor's `extra-high` is shown as `xhigh`), with `defaultEffort` from the catalog default.
- A model with a `fast` param advertises `fast: true`, and `fastByDefault` when the catalog default is fast.
- The selection's `ModelOptions.effort` / `ModelOptions.fast` pick the variant; unset effort runs the default, unset fast follows `fastByDefault`.
- Max mode (`maxMode` config, default off) chooses Max-mode variants so the advertised and sent context windows are the large ones. `thinking` keeps the catalog default unless `modelParams` pins it.
- The plugin sends the params of the closest real catalog variant, so a combination Cursor doesn't offer is never sent.

`hideAuto` (default off) leaves Cursor's Auto model (`default`) out of the catalog list. It only hides the row: a session or stored id already on `default` keeps running on Auto, and `default` added by hand to `models` is still listed.

Legacy `id?param=value` ids from 0.1.0 still work and are sent as written. Config `models` entries can list `efforts`, `defaultEffort`, `fast`, `fastByDefault`, and `effortParam` (default `effort`) for a model the catalog doesn't know.

The Utility model (default `composer-2`) runs one tool-free send in a throwaway agent under the temp dir; it may end in an effort (`composer-2-high`).

## CLI transport

With `transport: "cli"` one long-lived `cursor-agent acp` child serves every session. What was measured against cursor-agent 2026.11.22 is in `SPIKE.md`.

- `open()` creates a cursor-agent session (`session/new`) or reloads one (`session/load`; its history replay is dropped). The cursor-agent session id is the `resumeId`. A reload that fails starts a new session; if that happens mid-session (the child restarted and the session is gone), the new id is stored and the next turn sends valet's `reseed` content.
- Models are cursor-agent's own list (the ACP `model` option). Each value pins its params, such as `grok-4.7[context=256k,reasoning_effort=high,fast=true]`, and cursor-agent takes no other value, so the picker shows no effort or fast choice in this mode. An id from the SDK transport (`composer-2.5`) opens the CLI model with the same base name. `hideAuto` hides `default[]`.
- `mode` (`agent` / `plan`) is the ACP `mode` option, applied at every prompt.
- Valet's tools reach cursor-agent over MCP, one server per session (`valet-<sessionId>`). Their calls skip the built-in gate, because `ToolSurface.call` gates them.
- Every built-in call goes through valet's `tool.call` gate (`ToolSurface.authorize`) as it starts, named the way the SDK transport names them (`shell`, `edit`, `read`, ...). When cursor-agent asks permission (`session/request_permission`), a denial answers "Reject" and an allow answers "Allow once", never "always". A denial also ends the turn with `valet denied <tool>: <reason>`. `denyTools` refuses by name.
- A call cursor-agent's own allowlist runs without asking is still gated as it starts, but valet can't stop it before it runs, only end the turn. Keep cursor-agent's allowlist (`~/.cursor/cli-config.json`) empty to make every call ask.
- Abort sends `session/cancel`. cursor-agent reports no token usage over ACP and has no `/compact` or `session/close`, so this mode emits no `usage`, has no `compact()`, and `idleCloseMs` does not apply.
- The Utility model runs one prompt in a throwaway Ask-mode session with every tool refused.
- A plan limit comes back as reply text ("Upgrade your plan to continue"), not an error.

## Config

Settings are this plugin's config (valet-core 12.1): the UI edits them through core, and every value applies at the next prompt or agent start.
(`plugins.valet-cursor.config`)

| Key                | Meaning                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `transport`        | `cli` (default) or `sdk`. Needs a restart.                                                                                                             |
| `cliCommand`       | ACP command for the CLI transport. Default `["cursor-agent", "acp"]`. Needs a restart.                                                                 |
| `secret`           | Secret name for the API key. Default `cursor_api_key` (`~/.valet/secrets/cursor_api_key`, `CURSOR_API_KEY`).                                           |
| `mode`             | `agent` (default) or `plan`.                                                                                                                           |
| `denyTools`        | Built-ins Cursor may never offer (`disallowedTools`), e.g. `["shell"]`.                                                                                |
| `tools`            | Base set of built-ins. Unset keeps Cursor's defaults. `"mcp"` is added.                                                                                |
| `hideBuiltinTools` | Default `false`. `true` offers only valet's tools.                                                                                                     |
| `autoReview`       | Cursor's Auto-review for local tool calls. Unset keeps the SDK default.                                                                                |
| `sandbox`          | Cursor's local sandbox (`sandboxOptions.enabled`). Unset keeps the SDK default.                                                                        |
| `settingSources`   | Cursor settings layers to load. Default `[]`: valet supplies the persona and AGENTS.md.                                                                |
| `idleCloseMs`      | Default 900000; `0` never closes.                                                                                                                      |
| `utilityModel`     | Default `composer-2`; `""` turns side jobs off. May end in an effort.                                                                                  |
| `maxMode`          | Default `false`. Allow Max-mode variants (large context windows).                                                                                      |
| `hideAuto`         | Default `false`. Leave Cursor's Auto model (`default`) out of the picker.                                                                              |
| `modelParams`      | Per-model Cursor params, e.g. `{ "claude-opus-4-8": { "thinking": "false" } }`. Wins over the picker.                                                  |
| `models`           | Replace the model list (`id`, `name?`, `contextWindow?`, `maxOutputTokens?`, `efforts?`, `defaultEffort?`, `effortParam?`, `fast?`, `fastByDefault?`). |

The Account panel shows the active transport's sign-in status. The SDK reads its own login and renders the Plan usage card. The CLI checks its login with `cursor-agent status --format json`. Reload models refreshes the catalog for the running transport. SDK-only settings are shown when SDK is selected. A transport change takes effect after Valet restarts.

## Plan usage

The Plan usage card (a view-only settings panel above the config form) shows the plan name, how much included usage is left, when that bucket resets, and on-demand spend. The numbers are Cursor's dashboard RPCs `GetPlanInfo`, `GetCurrentPeriodUsage`, and `GetHardLimit`, the same ones the Cursor CLI usage view calls. The plugin exchanges its API key (`POST /auth/exchange_user_api_key` on `https://api2.cursor.sh`, or `CURSOR_API_ENDPOINT`) for a short-lived access token and keeps that token in memory. A reading is reused for a minute. "Refresh now" forces a new read, at most once every 10 seconds. With no API key and no `Cursor.auth.login()` credential, the card says so instead of calling Cursor.

## Tests

`bun test` runs against a fake SDK (`test/fake-sdk.ts`) and boots the real kernel once. The CLI transport runs against a fake cursor-agent (`test/fixtures/fake-cursor-agent.ts`) built from captured messages. The live tests are skipped unless `VALET_LIVE_CURSOR=1` and `CURSOR_API_KEY` are set; `VALET_LIVE_CURSOR_MODEL` picks the model (default `composer-2`). The live CLI test runs the installed `cursor-agent` with its own login when `VALET_LIVE_CURSOR_CLI=1`; `VALET_LIVE_CURSOR_CLI_MODEL` picks the model (default `default[]`, Auto).
