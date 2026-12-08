/**
 * Library entry point for headless Node scripts: runs ultraspawn scripts and single agents without the
 * `spawn` tool. This is the only module external code should import; the rest of this directory is internal.
 *
 * There is no approval gating: callers are trusted code running their own scripts. There is also no agent
 * discovery and no saved-ultraspawn lookup; callers pass every agent they use. Children run `pi` from PATH
 * (or `piCommand`), never the calling script.
 *
 * Children run in their own process groups and are only killed through `signal`: a caller that can be
 * interrupted should abort the signal on SIGINT/SIGTERM and wait for the call to settle before exiting.
 */

import { randomUUID } from "node:crypto";
import { type AgentConfig, validateAgentFields } from "./agents.ts";
import { type RunSpec, runSingleAgent } from "./runner.ts";
import { getFinalOutput, getResultOutput, isFailedResult, type UsageStats } from "./types.ts";
import { runUltraspawn } from "./ultraspawn.ts";

export type { AgentConfig, AgentMode, AgentRunner, ThinkingLevel } from "./agents.ts";
export type { UsageStats } from "./types.ts";

interface CommonOptions {
	/** Working directory of the child agents. */
	cwd: string;
	/** Every agent the run may use; validated like agent files, and an invalid one rejects the call. */
	agents: AgentConfig[];
	signal?: AbortSignal;
	/** Command that starts pi; default `pi` on PATH. */
	piCommand?: string;
}

export interface RunScriptOptions extends CommonOptions {
	/** Ultraspawn script source: the body of an async function (see README, Ultraspawn mode). */
	script: string;
	/** The script's `args` global; default `{}`. */
	args?: unknown;
	/** Run name used in error messages; default "inline". */
	name?: string;
	/** Max concurrent child agents; default 16 (also when not a finite number). */
	concurrency?: number;
	/** Receives each `log()` entry once, in order, untruncated; an entry may contain newlines. */
	onLog?: (text: string) => void;
}

export interface RunAgentOptions extends CommonOptions {
	/** Name of the agent in `agents` to run. */
	agent: string;
	task: string;
}

export interface RunAgentResult {
	ok: boolean;
	/** Final assistant text; may be partial or empty when `ok` is false. */
	output: string;
	/** Why the run failed; set only when `ok` is false. */
	error?: string;
	usage: UsageStats;
}

/** Validated, normalized copies of `agents`; throws on the first invalid agent or duplicate name. */
function validateAgents(agents: AgentConfig[]): AgentConfig[] {
	const names = new Set<string>();
	return agents.map((agent, i) => {
		const label = typeof agent.name === "string" && agent.name ? JSON.stringify(agent.name) : `at index ${i}`;
		const invalid = (problem: string) => new Error(`Invalid agent ${label}: ${problem}`);
		const result = validateAgentFields(agent);
		if (!result.ok) throw invalid(result.error);
		// Agent files always have a body; the runner calls string methods on it.
		if (typeof agent.systemPrompt !== "string") throw invalid("systemPrompt must be a string");
		if (names.has(result.fields.name)) throw invalid("duplicate name");
		names.add(result.fields.name);
		return { ...agent, ...result.fields };
	});
}

function piInvocation(piCommand = "pi"): NonNullable<RunSpec["piInvocation"]> {
	return (args) => ({ command: piCommand, args });
}

/**
 * Runs an ultraspawn script and resolves to its return value. Rejects when the run ends with any status
 * other than "done" (script error, abort), with the status and the reported error in the message.
 */
export async function runScript(options: RunScriptOptions): Promise<unknown> {
	const agents = validateAgents(options.agents);
	const name = options.name ?? "inline";
	const outcome = await runUltraspawn({
		runId: `lib-${randomUUID()}`,
		name,
		source: "inline",
		script: options.script,
		args: options.args ?? {},
		cwd: options.cwd,
		agents,
		agentScope: "user",
		projectAgentsDir: null,
		concurrency: options.concurrency,
		signal: options.signal,
		runner: runSingleAgent,
		piInvocation: piInvocation(options.piCommand),
		onLog: options.onLog,
	});
	const { status, error } = outcome.details;
	if (status !== "done") throw new Error(`Ultraspawn "${name}" ${status}: ${error ?? "no error reported"}`);
	return outcome.result;
}

/**
 * Runs one agent on `task`. A failing or aborted child resolves with `ok: false`; invalid agents and an
 * `agent` name missing from `agents` reject.
 */
export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
	const agents = validateAgents(options.agents);
	if (!agents.some((a) => a.name === options.agent)) {
		const available = agents.map((a) => JSON.stringify(a.name)).join(", ") || "none";
		throw new Error(`Unknown agent ${JSON.stringify(options.agent)}. Available agents: ${available}`);
	}
	const result = await runSingleAgent({
		defaultCwd: options.cwd,
		agents,
		agentName: options.agent,
		task: options.task,
		signal: options.signal,
		piInvocation: piInvocation(options.piCommand),
	});
	const output = getFinalOutput(result.messages);
	if (isFailedResult(result)) return { ok: false, output, error: getResultOutput(result), usage: result.usage };
	return { ok: true, output, usage: result.usage };
}
