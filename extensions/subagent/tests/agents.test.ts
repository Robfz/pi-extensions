/** agents.ts: agent definition rules (validateAgentFields) and discovery skipping invalid agent files. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { discoverAgents, type RawAgentFields, validateAgentFields } from "../agents.ts";

const base = { name: "a", description: "d" };

describe("validateAgentFields", () => {
	const invalid: [string, RawAgentFields, RegExp][] = [
		["missing name", { description: "d" }, /^name is required$/],
		["missing description", { name: "a" }, /^description is required$/],
		["non-string name", { name: 123, description: "d" }, /^name must be a string$/],
		["non-string description", { name: "a", description: { x: 1 } }, /^description must be a string$/],
		["non-string model", { ...base, model: 42 }, /^model must be a string$/],
		["tools of another type", { ...base, tools: 3 }, /^tools must be/],
		["tools with a non-string item", { ...base, tools: ["read", 1] }, /^tools must be/],
		["excludedTools of another type", { ...base, excludedTools: { bash: true } }, /^excludedTools must be/],
		["unknown runner", { ...base, runner: "docker" }, /^runner "docker"/],
		["unknown mode", { ...base, runner: "cursor", mode: "edit" }, /^mode "edit"/],
		["mode on a pi agent", { ...base, mode: "plan" }, /^mode is only supported by the cursor runner$/],
		["excludedTools on a cursor agent", { ...base, runner: "cursor", excludedTools: "bash" }, /^excludedTools is not supported/],
		["thinking on a cursor agent", { ...base, runner: "cursor", thinking: "high" }, /^thinking is not supported/],
		["unknown thinking level", { ...base, thinking: "huge" }, /^thinking "huge"/],
		["non-string thinking", { ...base, thinking: 3 }, /^thinking 3/],
	];
	for (const [label, raw, error] of invalid) {
		test(`rejects ${label}`, () => {
			const result = validateAgentFields(raw);
			assert.equal(result.ok, false);
			if (!result.ok) assert.match(result.error, error);
		});
	}

	test("defaults runner to pi, splits tool lists, and treats empty values as absent", () => {
		const result = validateAgentFields({ ...base, tools: " read, bash ,", excludedTools: [], thinking: null, model: "m" });
		assert.deepEqual(result, {
			ok: true,
			fields: {
				...base,
				runner: "pi",
				tools: ["read", "bash"],
				excludedTools: undefined,
				model: "m",
				thinking: undefined,
				mode: undefined,
			},
		});
	});

	test("treats empty model and mode as absent", () => {
		const result = validateAgentFields({ ...base, model: null, mode: null });
		assert.ok(result.ok);
		assert.equal(result.fields.model, undefined);
		assert.equal(result.fields.mode, undefined);
	});

	test("accepts mode on a cursor agent and thinking on a pi agent", () => {
		assert.equal(validateAgentFields({ ...base, runner: "cursor", mode: "plan" }).ok, true);
		assert.equal(validateAgentFields({ ...base, thinking: "max" }).ok, true);
	});
});

describe("discoverAgents", () => {
	test("loads valid project agent files and skips invalid ones", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-agents-test-"));
		try {
			const dir = path.join(cwd, ".pi", "agents");
			fs.mkdirSync(dir, { recursive: true });
			const write = (file: string, frontmatter: string, body = "Prompt.") =>
				fs.writeFileSync(path.join(dir, file), `---\n${frontmatter}\n---\n${body}\n`);
			write("good.md", "name: good\ndescription: Good agent\ntools: read, bash\nthinking: low");
			write("bad-thinking.md", "name: bad-thinking\ndescription: d\nthinking: huge");
			write("bad-mode.md", "name: bad-mode\ndescription: d\nmode: plan");
			write("no-description.md", "name: no-description");

			const { agents, projectAgentsDir } = discoverAgents(cwd, "project");
			assert.equal(projectAgentsDir, dir);
			assert.deepEqual(
				agents.map(({ name, runner, tools, thinking, systemPrompt, source }) => ({ name, runner, tools, thinking, systemPrompt, source })),
				[{ name: "good", runner: "pi", tools: ["read", "bash"], thinking: "low", systemPrompt: "Prompt.", source: "project" }],
			);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});
