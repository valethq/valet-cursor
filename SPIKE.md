# Spike: Cursor SDK (`@cursor/sdk` 1.4.1)

Measured on this host with Bun 1.4.4, no API key, and a throwaway `HOME`, so nothing was billed:

- **Pinned ids work.** `Agent.create({ agentId, local: { cwd } })` keeps the given id and writes the agent to `~/.cursor/projects/<cwd slug>` before any send. `Agent.resume(id)` of that id works from a new process.
- **Missing agents are a typed error.** `Agent.resume` of an unknown id throws `AgentNotFoundError` with `code: "agent_not_found"`. `Agent.messages.list` of an unknown id returns `[]`.
- **A crashed process leaves the agent busy.** After the creating process exited, the next process's first send failed with `Agent <id> already has active run`. `local.force` on that send is the SDK's recovery path for this.
- **The options valet sends are accepted.** `settingSources: []`, `tools: ["mcp"]`, `disallowedTools: ["shell"]`, `sandboxOptions`, `autoReview` and `local.customTools` pass validation. The first failure is auth.
- **No key is slow.** Without a key or login, a send fails with `[unknown] Invalid User API Key` after about 15 s of retries, so the plugin checks for a key or `Cursor.auth.status()` first. `Cursor.models.list()` without a key throws `ConfigurationError` at once.
- **Update shapes.** From the shipped types: `shell-output-delta.event` is the proto's `{ case, value }`, with `case` `stdout` / `stderr` carrying `value.data`. `model-call-completed.usage.inputTokens` is the whole prompt, cache included.

## Open items (need a key)

- Whether Cursor waits for `onDelta` on `tool-call-started` before it runs the tool. If it does, valet's gate on built-ins is a real pre-check; if not, it only stops the run after the fact. `test/live.test.ts` covers it.
- The `providerIdentifier` Cursor reports for custom tools. The docs name the server `custom-user-tools`, and the plugin uses that to skip the built-in gate for valet's own tools.
- Whether a run cancelled before its first step really drops the prompt (T3 Code reports it does), and the exact point Cursor saves a run.
- Context fill. The plugin uses the last model call's input + output; Cursor's checkpoint also holds a `usedTokens` / `maxTokens` pair that is not public API.
- Steering (`run.steer`) has no slot in `AgentSession`, so it is unused.

# Spike: `cursor-agent acp` (Cursor CLI 2026.11.22)

Measured on observatory on 2026-11-30 with a raw JSON-RPC capture client, signed in with `cursor-agent login`. Requests were billed to that account. The captures are in `~/valet-staging/spike/cur/`.

- **Initialize.** `agentCapabilities`: `loadSession`, image prompts, `mcpCapabilities.http/sse`, `sessionCapabilities: { list }`. No `resume`, `close` or delete. One auth method, `cursor_login`. About 0.7 s.
- **Sessions.** `session/new` takes 1.6 to 2.3 s and returns a UUID, `modes` (`agent`, `plan`, `ask`), `models`, and `configOptions` `mode` and `model`. The model values pin their params (`grok-4.7[context=256k,reasoning_effort=high,fast=true]`, `default[]` for Auto). `set_config_option` with any other value fails `-32602 Invalid params: Invalid model value: ...`.
- **Turns.** Standard `session/update` only: `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `session_info_update` (title), `available_commands_update`. The prompt result is `{ stopReason }` with no usage. A one-word reply on Auto took about 2 s.
- **Permissions.** cursor-agent asks the client with `session/request_permission` for a shell command not in its allowlist (`Not in allowlist: touch`) and for every MCP call, offering `allow-once`, `allow-always` and `reject-once`. Answering `reject-once` kept `touch` from running; the call closed `completed` with no output, and an MCP call closed with `rawOutput: { rejected: true }`. The request arrives about 300 ms after the call's `in_progress` update.
- **Tool calls.** A shell `tool_call` carries `kind: "execute"`, a readable title, and `rawInput.command`. An MCP call is announced as `MCP: tool` with no input; the next update carries `rawInput: { providerIdentifier: <server>, toolName, args }`. Call ids contain a newline.
- **Load.** `session/load` in a new process replays history (`user_message_chunk`, tool calls with `replay-*` ids, `agent_message_chunk`), then the model remembers it. An unknown id fails `-32602 Session "<id>" not found`; prompting it fails `-32603` with `data.details`.
- **Cancel.** `session/cancel` ended a streaming reply within 5 ms with `stopReason: "cancelled"`.
- **Plan limits.** On this account `composer-2.5[fast=true]` answered `Upgrade your plan to continue` as plain reply text with `end_turn`. Auto worked.

Not measured: a successful built-in call's output shape (the plan limit stopped it), compaction, and whether cursor-agent ever reports usage.
