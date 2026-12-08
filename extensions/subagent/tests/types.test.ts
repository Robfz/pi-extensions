// Run with: node --test extensions/subagent/tests/types.test.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptyUsage, type SingleResult, subagentUsageRecords } from "../types.ts";

function result(overrides: Partial<SingleResult>): SingleResult {
	return { agent: "scout", agentSource: "user", task: "t", exitCode: 0, messages: [], stderr: "", usage: emptyUsage(), ...overrides };
}

describe("subagentUsageRecords", () => {
	test("one record per child with usage, attributed to the reported provider and model", () => {
		const records = subagentUsageRecords({
			results: [
				result({
					provider: "anthropic",
					modelId: "claude-opus-5-5",
					model: "anthropic/claude-opus-5-5",
					usage: { ...emptyUsage(), input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.5 },
				}),
				result({ agent: "idle" }),
				result({ agent: "cursor", model: "composer-2.5-fast", usage: { ...emptyUsage(), input: 7 } }),
			],
		});
		assert.deepEqual(records, [
			{
				kind: "subagent",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 3,
					cacheWrite: 2,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
				},
				note: "scout",
			},
			{
				kind: "subagent",
				provider: "unknown",
				model: "composer-2.5-fast",
				usage: {
					input: 7,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 7,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				note: "cursor",
			},
		]);
	});

	test("non-details values yield nothing", () => {
		assert.deepEqual(subagentUsageRecords({}), []);
		assert.deepEqual(subagentUsageRecords(undefined), []);
	});
});
