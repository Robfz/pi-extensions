/** lib.ts: the public entry point, run against a fake `pi` executable on PATH. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type AgentConfig, runAgent, runScript } from "../lib.ts";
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

const agents = (): AgentConfig[] => [piAgent("general"), piAgent("reviewer", { thinking: "high" })];
const base = () => ({ cwd: tmp, agents: agents() });

describe("runScript", () => {
	test("resolves to the script's return value", async () => {
		const result = await runScript({ ...base(), script: "return { n: args.n * 2, list: [1, 2] };", args: { n: 21 } });
		assert.deepEqual(result, { n: 42, list: [1, 2] });
	});

	test("rejects with the status and error when the script throws", async () => {
		await assert.rejects(runScript({ ...base(), name: "boom", script: 'throw new Error("kaput");' }), /"boom" failed: .*kaput/);
	});

	test("rejects with the status when the signal aborts", async () => {
		const ac = new AbortController();
		const run = runScript({ ...base(), script: "await new Promise(() => {});", signal: ac.signal });
		setTimeout(() => ac.abort(), 100);
		await assert.rejects(run, /aborted/);
	});

	test("onLog gets every line exactly once, in order, including the last line before return", async () => {
		const lines: string[] = [];
		// More lines than details.logs keeps, progress ticks around the agent() call, and a last line right before return.
		const script = `for (let i = 0; i < 600; i++) log("line " + i); await agent("pause"); log("final"); return 1;`;
		await runScript({ ...base(), script, onLog: (line) => lines.push(line) });
		assert.deepEqual(lines, [...Array.from({ length: 600 }, (_, i) => `line ${i}`), "final"]);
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
		assert.equal(result.error, "fake failure");
	});
});

describe("agent validation", () => {
	const cases: [string, AgentConfig[], RegExp][] = [
		["bad thinking level", [piAgent("general"), piAgent("deep", { thinking: "huge" as never })], /"deep".*thinking "huge"/],
		["unknown runner", [piAgent("general"), piAgent("ext", { runner: "docker" as never })], /"ext".*runner "docker"/],
		["duplicate name", [piAgent("general"), piAgent("general", { model: "x" })], /"general".*duplicate/],
	];
	for (const [label, invalid, message] of cases) {
		test(`${label} rejects before any child starts`, async () => {
			fs.rmSync(marker, { force: true });
			await assert.rejects(runScript({ cwd: tmp, agents: invalid, script: 'return (await agent("x")).ok;' }), message);
			await assert.rejects(runAgent({ cwd: tmp, agents: invalid, agent: "general", task: "x" }), message);
			assert.equal(fs.existsSync(marker), false);
		});
	}
});
