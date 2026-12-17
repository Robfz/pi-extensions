/**
 * Child-process runner for subagents: builds pi CLI args, spawns pi, and parses its
 * JSON event stream into a SingleResult. No TUI imports.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import { DELEGATION_TOOLS, emptyUsage, type SingleResult } from "./types.ts";

export interface RunSpec {
	defaultCwd: string;
	agents: AgentConfig[];
	agentName: string;
	/** Raw task; the runner prefixes it with "Task: ". */
	task: string;
	cwd?: string;
	step?: number;
	signal?: AbortSignal;
	/** Receives the live in-progress result after every parsed event. */
	onUpdate?: (partial: SingleResult) => void;
	/** Resolves the pi command line; defaults to getPiInvocation. */
	piInvocation?: (args: string[]) => { command: string; args: string[] };
}

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

export async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

/** Process facts getPiInvocation reads; injectable for tests. */
export interface PiInvocationEnv {
	execPath: string;
	script: string | undefined;
	existsSync: (p: string) => boolean;
}

/**
 * Command line that re-runs the current pi: this runtime + its entry script, or the compiled binary.
 * Falls back to `pi` on PATH when the runtime binary is gone (e.g. a package manager upgraded node mid-session).
 */
export function getPiInvocation(
	args: string[],
	env: PiInvocationEnv = { execPath: process.execPath, script: process.argv[1], existsSync: fs.existsSync },
): { command: string; args: string[] } {
	if (!env.existsSync(env.execPath)) return { command: "pi", args };

	const currentScript = env.script;
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && env.existsSync(currentScript)) {
		return { command: env.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(env.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: env.execPath, args };
	}

	return { command: "pi", args };
}

/** Children get their own process group (POSIX) so a kill reaches the tools they started too. */
const USE_PROCESS_GROUPS = process.platform !== "win32";

/** Process group ids of live children, terminated if pi exits while they still run. */
const liveGroups = new Set<number>();
let exitHookInstalled = false;

/** Signals `proc`'s whole process group, or just `proc` when there is no group (Windows, or already gone). */
export function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (USE_PROCESS_GROUPS && proc.pid) {
		try {
			process.kill(-proc.pid, signal);
			return;
		} catch {
			/* ESRCH: group gone */
		}
	}
	try {
		proc.kill(signal);
	} catch {
		/* already exited */
	}
}

function trackGroup(pid: number | undefined): void {
	if (!USE_PROCESS_GROUPS || !pid) return;
	liveGroups.add(pid);
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const pgid of liveGroups) {
			try {
				process.kill(-pgid, "SIGTERM");
			} catch {
				/* gone */
			}
		}
	});
}

/**
 * pi CLI args for an agent, excluding the system prompt and task. pi's `--exclude-tools`
 * is last-wins, so DELEGATION_TOOLS is merged with the agent's own list into one flag.
 */
export function buildPiArgs(agent: AgentConfig): string[] {
	const args = ["--mode", "json", "-p", "--no-session"];
	if (agent.model) args.push("--model", agent.model);
	if (agent.thinking) args.push("--thinking", agent.thinking);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	const excluded = [...new Set([...(agent.excludedTools ?? []), ...DELEGATION_TOOLS])];
	args.push("--exclude-tools", excluded.join(","));
	return args;
}

export async function runSingleAgent(spec: RunSpec): Promise<SingleResult> {
	const { defaultCwd, agents, agentName, task, cwd, step, signal, onUpdate } = spec;
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: emptyUsage(),
			step,
		};
	}

	const args = buildPiArgs(agent);

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: agent.model,
		step,
	};

	// Queued parallel tasks still reach here after an abort; don't start a child just to kill it.
	if (signal?.aborted) {
		currentResult.stopReason = "aborted";
		currentResult.errorMessage = "Subagent was aborted";
		return currentResult;
	}

	const emitUpdate = () => {
		onUpdate?.(currentResult);
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}
		args.push(`Task: ${task}`);
		let wasAborted = false;
		const startedAt = Date.now();

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = (spec.piInvocation ?? getPiInvocation)(args);
			// `detached` only starts a new process group here: stdout/stderr stay piped and the child
			// handle stays referenced (no unref), so pi still waits for and reads the child as before.
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				detached: USE_PROCESS_GROUPS,
			});
			const pgid = proc.pid;
			trackGroup(pgid);
			let buffer = "";
			let killTimer: NodeJS.Timeout | undefined;
			// SIGTERM the group, then SIGKILL it 5 s later. The SIGKILL fires even when the child itself
			// has exited, to reach descendants that ignored SIGTERM (a no-op once the group is empty).
			const killProc = () => {
				wasAborted = true;
				killProcessTree(proc, "SIGTERM");
				killTimer = setTimeout(() => killProcessTree(proc, "SIGKILL"), 5000);
				killTimer.unref?.();
			};
			const markExited = () => {
				if (pgid) liveGroups.delete(pgid);
				signal?.removeEventListener("abort", killProc);
			};

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (!currentResult.provider) {
							currentResult.provider = msg.provider;
							currentResult.modelId = msg.responseModel ?? msg.model;
						}
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout?.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr?.on("data", (data) => {
				currentResult.stderr += data.toString();
			});

			proc.on("close", (code) => {
				markExited();
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});

			proc.on("error", (err) => {
				markExited();
				currentResult.stderr += `Failed to spawn "${invocation.command}": ${err.message}\n`;
				resolve(1);
			});

			if (signal) {
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		currentResult.durationMs = Date.now() - startedAt;
		if (wasAborted) {
			currentResult.stopReason = "aborted";
			currentResult.errorMessage ??= "Subagent was aborted";
		}
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

