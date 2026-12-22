# agents/

Subagent definitions consumed by the `subagent` extension's `spawn` tool (see [`../extensions/subagent/`](../extensions/subagent/)).

- **Pi scans:** `~/.pi/agent/agents/*.md` (user scope, always loaded). The `spawn` tool also reads `.pi/agents/*.md` from the project tree when `agentScope: "both"` or `"project"`.
- **Format:** Markdown with YAML frontmatter. Required keys: `name`, `description`. Optional: `tools` (comma-separated allowlist → `pi --tools`), `excludedTools` (comma-separated denylist → `pi --exclude-tools`; the agent gets pi's default tools plus extension/MCP tools, minus the listed exact names; applied after `tools:` if both are set), `model` (`provider/id`, e.g. `anthropic/claude-opus-5-6`; a bare id fails when several authenticated providers offer it), `thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` → `pi --thinking`). An agent with an invalid value for one of these keys is skipped (surfaces as "Unknown agent"); any other frontmatter key is ignored.

  ```markdown
  ---
  name: my-agent
  description: What this agent does
  tools: read, grep, find, ls
  model: anthropic/claude-haiku-4-5
  ---

  System prompt body.
  ```

- **Linking:** per-file symlink from `~/.pi/agent/agents/<name>.md` → this directory's file.
- **Build step:** none.

```sh
$EDITOR agents/<name>.md
ln -s "$PWD/agents/<name>.md" ~/.pi/agent/agents/<name>.md
```

Directory is named `agents/` (not `agent-defs/` or `subagents/`) to match the upstream path 1:1 so the symlink mapping is trivial.

Bundled agents (from the upstream `subagent` extension example; descriptions locally sharpened for routing):

| Agent | Purpose | Model | Tools |
|---|---|---|---|
| `scout` | Fast codebase recon, returns compressed context for handoff; MCP access (e.g. Linear) via `tool_search`; read-only is prompt-level, not enforced | Sonnet 5.6 | read, bash, `tool_search` (+ MCP) |
| `planner` | Implementation plans from context | Fable 5.2 | read, grep, find, ls |
| `worker` | General-purpose, full capabilities; default for work requiring judgment | Opus 5.6 | (all default) |
| `reviewer` | Code review (read-only bash for `git diff`/`log`/`show`) | Opus 5.6 | read, grep, find, ls, bash |

Local additions:

| Agent | Purpose | Model | Tools |
|---|---|---|---|
| `web-scout` | Web research recon, returns compressed, cited findings; is instructed to call `web_enable` first; MCP access via `tool_search`; read-only is prompt-level, not enforced | Sonnet 5.6 | read, bash, `tool_search` (+ MCP), `web_enable` (+ web tools) |
| `figma-scout` | Explore a Figma node URL via the Figma remote MCP (`mcp__figma__*`, loaded with `tool_search`), report implementation-ready specs; read-only and Figma-only are prompt-level, not enforced | Opus 5.6 | read, bash, `tool_search` (+ MCP) |
| `cross-reviewer` | Cross-model code review from a Google model via OpenCode Zen — independent eyes vs. Anthropic authors (`thinking: high`) | Gemini 4 Neon | read, grep, find, ls, bash (read-only by prompt) |

Ultraspawn agents (used by `spawn` ultraspawn scripts such as [`../ultraspawns/review.js`](../ultraspawns/review.js) and [`../ultraspawns/implement.js`](../ultraspawns/implement.js); usable as plain agents too):

| Agent | Purpose | Model | Tools |
|---|---|---|---|
| `general` | Default agent for ultraspawn `agent()` calls. Its body is empty on purpose: the agent runs on pi's own system prompt with the task as its only instruction | pi default | (all default) |
| `judge` | Merges and dedupes findings from several reviewers into one list with stable ids (`F1`, …) | Opus 5.6 | read, grep, find, ls, bash (read-only by prompt) |
| `adversarial-reviewer` | Tries to refute findings against the code; per finding, verdict `stands` / `refuted` / `uncertain` (`thinking: high`) | Opus 5.6 | read, grep, find, ls, bash (read-only by prompt) |
| `verifier` | Verifies one finding by running code in a throwaway worktree: repro tests, test suites, dependency installs; never commits | Opus 5.6 | (all default) |
| `rule-reviewer` | Checks a change against one project rule (an ADR-like markdown file): whether it applies, and each violation the change introduces | Sonnet 5.6 | read, grep, find, ls, bash (read-only by prompt) |

No agent can launch agents of its own: every child gets `spawn` and `subagent` added to `--exclude-tools`, in every mode and whatever the agent file says.

Reference: `examples/extensions/subagent/` in the locally installed `@earendil-works/pi-coding-agent` package.
