/** lib.ts: the public entry point, run against a fake `pi` executable on PATH. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type AgentDefinition, RunScriptError, runAgent, runScript, type UsageStats } from "../lib.ts";
import { piAgent } from "./fake-runner.ts";

const FAKE_PI = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.js");

let tmp: string;
let marker: string;
let pinnedPi: string;
const saved = { path: process.env.PATH, argv1: process.argv[1] };

/** Executable that runs the fake pi with FAKE_PI_TAG set, so tests can tell which command ran. */
function writeWrapper(file: string, tag: string): void {
	fs.writeFileSync(file, `#!/bin/sh\nFAKE_PI_TAG=${tag} exec "${process.execPath}" "${FAKE_PI}" "$@"\n`, { mode: 0o755 });
}

before(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-lib-test-"));
	fs.mkdirSync(path.join(tmp, "bin"));
	writeWrapper(path.join(tmp, "bin", "pi"), "path-pi");
	pinnedPi = path.join(tmp, "pinned-pi");
	writeWrapper(pinnedPi, "pinned-pi");
	process.env.PATH = `${path.join(tmp, "bin")}${path.delimiter}${saved.path}`;
	// What getPiInvocation would re-run: a script that answers differently from the fake pi.
	const argv1 = path.join(tmp, "caller-script.js");
	fs.writeFileSync(
		argv1,
		`process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "caller script" }], stopReason: "stop" } }) + "\\n");\n`,
	);
	process.argv[1] = argv1;
	marker = path.join(tmp, "marker");
	process.env.FAKE_PI_MARKER = marker;
});

after(() => {
	process.env.PATH = saved.path;
	process.argv[1] = saved.argv1;
	delete process.env.FAKE_PI_MARKER;
	fs.rmSync(tmp, { recursive: true, force: true });
});

const agents = (): AgentDefinition[] => [piAgent("general"), piAgent("reviewer", { thinking: "high" })];
const base = () => ({ cwd: tmp, agents: agents() });

/** Argument lists of the fake pi runs since the marker was last cleared. */
function recordedRuns(): string[][] {
	if (!fs.existsSync(marker)) return [];
	return fs.readFileSync(marker, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("runScript", () => {
	test("resolves to the script's return value", async () => {
		const result = await runScript({ ...base(), script: "return { n: args.n * 2, list: [1, 2] };", args: { n: 21 } });
		assert.deepEqual(result, { n: 42, list: [1, 2] });
	});

	test("rejects with a failed RunScriptError when the script throws", async () => {
		await assert.rejects(runScript({ ...base(), name: "boom", script: 'throw new Error("kaput");' }), (err) => {
			assert.ok(err instanceof RunScriptError);
			assert.equal(err.status, "failed");
			assert.match(err.message, /"boom" failed: .*kaput/);
			return true;
		});
	});

	test("rejects with an aborted RunScriptError carrying the abort reason when the signal aborts", async () => {
		const ac = new AbortController();
		const run = runScript({ ...base(), script: "await new Promise(() => {});", signal: ac.signal });
		const reason = new Error("stop");
		setTimeout(() => ac.abort(reason), 100);
		await assert.rejects(run, (err) => {
			assert.ok(err instanceof RunScriptError);
			assert.equal(err.status, "aborted");
			assert.equal(err.message, 'Ultraspawn "inline" aborted');
			assert.equal(err.cause, reason);
			return true;
		});
	});

	test("onUsage gets the usage summed over every child", async () => {
		const usages: UsageStats[] = [];
		const script = 'await agent("a"); await agent("b", { agent: "reviewer" }); return 1;';
		await runScript({ ...base(), script, onUsage: (u) => usages.push(u) });
		assert.equal(usages.length, 1);
		assert.deepEqual(usages[0], { input: 6, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.02, contextTokens: 8, turns: 2 });
	});

	test("onUsage is called before a failed run rejects", async () => {
		const usages: UsageStats[] = [];
		const run = runScript({ ...base(), script: 'await agent("a"); throw new Error("late");', onUsage: (u) => usages.push(u) });
		await assert.rejects(run, /late/);
		assert.equal(usages.length, 1);
		assert.equal(usages[0].output, 5);
	});

	test("onUsage is called on an aborted run", async () => {
		const usages: UsageStats[] = [];
		const ac = new AbortController();
		const run = runScript({
			...base(),
			script: 'await agent("a"); log("first done"); await new Promise(() => {});',
			signal: ac.signal,
			onLog: () => ac.abort(),
			onUsage: (u) => usages.push(u),
		});
		await assert.rejects(run, (err) => err instanceof RunScriptError && err.status === "aborted");
		assert.equal(usages.length, 1);
		assert.equal(usages[0].output, 5);
	});

	test("a throwing onUsage keeps the result and the RunScriptError", async () => {
		const onUsage = () => {
			throw new Error("boom");
		};
		assert.equal(await runScript({ ...base(), script: "return 42;", onUsage }), 42);
		await assert.rejects(
			runScript({ ...base(), script: 'throw new Error("kaput");', onUsage }),
			(err) => err instanceof RunScriptError && err.status === "failed",
		);
	});

	test("onLog gets every line exactly once, in order, including the last line before return", async () => {
		const lines: string[] = [];
		// More lines than details.logs keeps, progress ticks around the agent() call, and a last line right before return.
		const script = `for (let i = 0; i < 600; i++) log("line " + i); await agent("pause"); log("final"); return 1;`;
		await runScript({ ...base(), script, onLog: (line) => lines.push(line) });
		assert.deepEqual(lines, [...Array.from({ length: 600 }, (_, i) => `line ${i}`), "final"]);
	});

	test("onLog gets entries longer than the stored log limit in full", async () => {
		const lines: string[] = [];
		await runScript({ ...base(), script: 'log("x".repeat(5000)); return 1;', onLog: (line) => lines.push(line) });
		assert.deepEqual(lines, ["x".repeat(5000)]);
	});

	test("a throwing onLog does not break the run", async () => {
		const onLog = () => {
			throw new Error("boom");
		};
		assert.equal(await runScript({ ...base(), script: 'log("a"); log("b"); return "ok";', onLog }), "ok");
	});

	test("a non-finite concurrency falls back to the default", async () => {
		// The signal bounds the run: a NaN limit used as is would never start the agent.
		const signal = AbortSignal.timeout(5000);
		const result = await runScript({ ...base(), concurrency: Number.NaN, signal, script: 'return (await agent("hi")).ok;' });
		assert.equal(result, true);
	});

	test("piCommand overrides the pi command for agent() children", async () => {
		const result = await runScript({ ...base(), piCommand: pinnedPi, script: 'return (await agent("hi")).output;' });
		assert.match(String(result), /^pinned-pi Task: hi/);
	});

	test("agent() children run `pi` from PATH, not process.argv[1]", async () => {
		const result = await runScript({ ...base(), script: 'const r = await agent("hello"); return r.output;' });
		assert.match(String(result), /^path-pi Task: hello/);
	});
});

describe("runAgent", () => {
	test("returns the final assistant text from `pi` on PATH", async () => {
		const result = await runAgent({ ...base(), agent: "reviewer", task: "hello" });
		assert.deepEqual(result.ok, true);
		assert.equal(result.output, "path-pi Task: hello");
		assert.equal(result.error, undefined);
		assert.equal(result.usage.output, 5);
	});

	test("piCommand overrides the pi command", async () => {
		const result = await runAgent({ ...base(), agent: "general", task: "hi", piCommand: pinnedPi });
		assert.equal(result.output, "pinned-pi Task: hi");
	});

	test("returns ok: false with the error for a failing child", async () => {
		const result = await runAgent({ ...base(), agent: "general", task: "please FAIL" });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "error");
		assert.equal(result.error, "fake failure");
	});

	test("returns ok: false when the child cannot be started", async () => {
		const result = await runAgent({ ...base(), agent: "general", task: "nul \0 byte" });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "error");
		assert.match(result.error ?? "", /null bytes/);
	});

	test("passes the agent's settings to the child", async () => {
		fs.rmSync(marker, { force: true });
		const agent = piAgent("tuned", { model: "prov/m-1", thinking: "high", excludedTools: ["bash"], systemPrompt: "Be brief." });
		await runAgent({ cwd: tmp, agents: [agent], agent: "tuned", task: "hi" });
		const [args] = recordedRuns();
		const flag = (name: string) => args[args.indexOf(name) + 1];
		assert.equal(flag("--model"), "prov/m-1");
		assert.equal(flag("--thinking"), "high");
		assert.equal(flag("--exclude-tools"), "bash,spawn,subagent");
		assert.match(flag("--append-system-prompt"), /prompt-tuned\.md$/);
	});

	test("returns ok: false with reason aborted when the signal aborts", async () => {
		const result = await runAgent({ ...base(), agent: "general", task: "hi", signal: AbortSignal.abort() });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "aborted");
	});

	test("takes agents without file metadata", async () => {
		const agents: AgentDefinition[] = [{ name: "min", description: "Minimal agent", systemPrompt: "" }];
		const result = await runAgent({ cwd: tmp, agents, agent: "min", task: "hi" });
		assert.equal(result.output, "path-pi Task: hi");
	});

	test("rejects an agent name missing from agents before any child starts", async () => {
		fs.rmSync(marker, { force: true });
		await assert.rejects(runAgent({ ...base(), agent: "nope", task: "x" }), /Unknown agent "nope". Available agents: "general", "reviewer"/);
		assert.deepEqual(recordedRuns(), []);
	});

	test("normalizes agent fields the way agent files are read", async () => {
		fs.rmSync(marker, { force: true });
		const loose = { ...piAgent("loose"), runner: undefined, tools: "read, bash" } as unknown as AgentDefinition;
		const result = await runAgent({ cwd: tmp, agents: [loose], agent: "loose", task: "hi" });
		assert.equal(result.ok, true);
		const [args] = recordedRuns();
		assert.equal(args[args.indexOf("--tools") + 1], "read,bash");
	});
});

describe("agent validation", () => {
	const cases: [string, AgentDefinition[], RegExp][] = [
		["bad thinking level", [piAgent("general"), piAgent("deep", { thinking: "huge" as never })], /"deep".*thinking "huge"/],
		["unknown runner", [piAgent("general"), piAgent("ext", { runner: "docker" as never })], /"ext".*runner "docker"/],
		["duplicate name", [piAgent("general"), piAgent("general", { model: "x" })], /"general".*duplicate/],
		["missing name", [piAgent("general"), piAgent("")], /agent at index 1: name is required/],
		["missing systemPrompt", [piAgent("general"), piAgent("bare", { systemPrompt: undefined as never })], /"bare".*systemPrompt/],
	];
	for (const [label, invalid, message] of cases) {
		test(`${label} rejects before any child starts`, async () => {
			fs.rmSync(marker, { force: true });
			await assert.rejects(runScript({ cwd: tmp, agents: invalid, script: 'return (await agent("x")).ok;' }), message);
			await assert.rejects(runAgent({ cwd: tmp, agents: invalid, agent: "general", task: "x" }), message);
			assert.deepEqual(recordedRuns(), []);
		});
	}
});
