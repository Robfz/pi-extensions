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

	test("splits tool lists and treats empty values as absent", () => {
		const result = validateAgentFields({ ...base, tools: " read, bash ,", excludedTools: [], thinking: null, model: "m" });
		assert.deepEqual(result, {
			ok: true,
			fields: {
				...base,
				tools: ["read", "bash"],
				excludedTools: undefined,
				model: "m",
				thinking: undefined,
			},
		});
	});

	test("treats empty model as absent", () => {
		const result = validateAgentFields({ ...base, model: null });
		assert.ok(result.ok);
		assert.equal(result.fields.model, undefined);
	});

	test("accepts a valid thinking level", () => {
		assert.equal(validateAgentFields({ ...base, thinking: "max" }).ok, true);
	});

	test("ignores and drops unknown keys", () => {
		const raw: RawAgentFields = { ...base, ...{ runner: "docker", mode: "plan" } };
		assert.deepEqual(validateAgentFields(raw), {
			ok: true,
			fields: { ...base, tools: undefined, excludedTools: undefined, model: undefined, thinking: undefined },
		});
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
			write("extra-keys.md", "name: extra-keys\ndescription: d\nrunner: other\ncolor: blue");
			write("no-description.md", "name: no-description");

			const { agents, projectAgentsDir } = discoverAgents(cwd, "project");
			assert.equal(projectAgentsDir, dir);
			assert.deepEqual(
				agents
					.map(({ name, tools, thinking, systemPrompt, source }) => ({ name, tools, thinking, systemPrompt, source }))
					.sort((x, y) => x.name.localeCompare(y.name)),
				[
					{ name: "extra-keys", tools: undefined, thinking: undefined, systemPrompt: "Prompt.", source: "project" },
					{ name: "good", tools: ["read", "bash"], thinking: "low", systemPrompt: "Prompt.", source: "project" },
				],
			);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});
