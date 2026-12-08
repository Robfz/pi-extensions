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
import { type AgentConfig, type AgentFields, type AgentRunner, validateAgentFields } from "./agents.ts";
import { type RunSpec, runSingleAgent } from "./runner.ts";
import { emptyUsage, errorMessage, getFinalOutput, getResultOutput, isFailedResult, type SingleResult, type UsageStats } from "./types.ts";
import { runUltraspawn } from "./ultraspawn.ts";

export type { AgentMode, AgentRunner, ThinkingLevel } from "./agents.ts";
export type { UsageStats } from "./types.ts";

/** An agent as the library takes it: the frontmatter fields of an agent file plus its body as `systemPrompt`. */
export type AgentDefinition = Omit<AgentFields, "runner"> & {
	/** Default "pi". Ultraspawn scripts run pi agents only. */
	runner?: AgentRunner;
	/** The agent's instructions (pi: appended to the system prompt; cursor: embedded in the prompt); may be empty. */
	systemPrompt: string;
};

/** Options shared by `runScript` and `runAgent`. */
export interface CommonOptions {
	/** Working directory of the child agents. */
	cwd: string;
	/** Every agent the run may use; validated like agent files, and an invalid one rejects the call. */
	agents: AgentDefinition[];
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
	/** Receives each `log()` entry once, in order, untruncated; an entry may contain newlines. Errors it throws are ignored. */
	onLog?: (text: string) => void;
	/**
	 * Called once when the run ends, also when it fails or aborts, with the usage summed over every child
	 * process; `contextTokens` is the largest single child's. Errors it throws are ignored.
	 */
	onUsage?: (usage: UsageStats) => void;
}

/** Rejection of `runScript` when the run does not finish with status "done". */
export class RunScriptError extends Error {
	/** "failed": the script threw or could not run; "aborted": `signal` aborted. `cause` is the signal's reason. */
	readonly status: "failed" | "aborted";

	constructor(status: "failed" | "aborted", message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "RunScriptError";
		this.status = status;
	}
}

export interface RunAgentOptions extends CommonOptions {
	/** Name of the agent in `agents` to run. */
	agent: string;
	task: string;
}

/** Result of `runAgent`; `reason` and `error` are set exactly when `ok` is false. */
export type RunAgentResult =
	| { ok: true; output: string; reason?: undefined; error?: undefined; usage: UsageStats }
	| {
			ok: false;
			/** Final assistant text so far; may be empty. */
			output: string;
			/** "aborted" when `signal` stopped the child, otherwise "error". */
			reason: "error" | "aborted";
			error: string;
			usage: UsageStats;
	  };

/** Validated, normalized internal configs for `agents`; throws on the first invalid agent or duplicate name. */
function toAgentConfigs(agents: AgentDefinition[]): AgentConfig[] {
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
		// `source` and `filePath` describe discovered agent files and only feed the spawn tool's rendering.
		return { ...result.fields, systemPrompt: agent.systemPrompt, source: "user", filePath: "<library>" };
	});
}

function piInvocation(piCommand = "pi"): NonNullable<RunSpec["piInvocation"]> {
	return (args) => ({ command: piCommand, args });
}

function totalUsage(results: SingleResult[]): UsageStats {
	const total = emptyUsage();
	for (const { usage } of results) {
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.cost += usage.cost;
		total.turns += usage.turns;
		total.contextTokens = Math.max(total.contextTokens, usage.contextTokens);
	}
	return total;
}

/**
 * Runs an ultraspawn script and resolves to its return value. Rejects with a RunScriptError when the run
 * ends with any other status than "done" (script error, abort).
 */
export async function runScript(options: RunScriptOptions): Promise<unknown> {
	const agents = toAgentConfigs(options.agents);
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
	const { status, error, results } = outcome.details;
	try {
		options.onUsage?.(totalUsage(results));
	} catch {
		/* a throwing callback must not replace the run's result or its RunScriptError */
	}
	if (status === "done") return outcome.result;
	if (status === "aborted") {
		throw new RunScriptError("aborted", `Ultraspawn "${name}" aborted`, { cause: options.signal?.reason });
	}
	throw new RunScriptError("failed", `Ultraspawn "${name}" failed: ${error ?? "no error reported"}`);
}

/**
 * Runs one agent on `task`. A failing or aborted child resolves with `ok: false`; invalid agents and an
 * `agent` name missing from `agents` reject.
 */
export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
	const agents = toAgentConfigs(options.agents);
	if (!agents.some((a) => a.name === options.agent)) {
		const available = agents.map((a) => JSON.stringify(a.name)).join(", ") || "none";
		throw new Error(`Unknown agent ${JSON.stringify(options.agent)}. Available agents: ${available}`);
	}
	let result: SingleResult;
	try {
		result = await runSingleAgent({
			defaultCwd: options.cwd,
			agents,
			agentName: options.agent,
			task: options.task,
			signal: options.signal,
			piInvocation: piInvocation(options.piCommand),
		});
	} catch (err) {
		// The child could not start, e.g. an unusable temp dir or a task Node refuses as a CLI argument.
		return { ok: false, output: "", reason: "error", error: errorMessage(err), usage: emptyUsage() };
	}
	const output = getFinalOutput(result.messages);
	if (!isFailedResult(result)) return { ok: true, output, usage: result.usage };
	const reason = result.stopReason === "aborted" ? "aborted" : "error";
	return { ok: false, output, reason, error: getResultOutput(result), usage: result.usage };
}
