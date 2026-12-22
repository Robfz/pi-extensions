/** The bundled scripts in ultraspawns/, run through the real runtime with scripted agent replies. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";
import { runUltraspawn, type WorktreeOps } from "../ultraspawn.ts";
import { makeFakeRunner, nextRunId, piAgent } from "./fake-runner.ts";

const SCRIPTS = path.resolve(import.meta.dirname, "../../../ultraspawns");
const AGENTS = ["scout", "worker", "reviewer", "rule-reviewer", "judge", "adversarial-reviewer", "verifier", "general"];

/** Reply that makes the child fail. */
const FAIL = "fail";
type Reply = object | typeof FAIL;

interface Finding {
	title: string;
	severity: string;
	file: string;
	line: number;
	description: string;
	evidence: string;
}
const finding = (title: string, severity: "critical" | "major" | "minor"): Finding => ({
	title,
	severity,
	file: "a.ts",
	line: 3,
	description: `about ${title}`,
	evidence: "x()",
});

const worktrees: Partial<WorktreeOps> = {
	getRepoRoot: async () => os.tmpdir(),
	createIsolatedWorktree: async () => ({ path: os.tmpdir(), baseCommit: "base" }),
	captureWorktreePatch: async () => "",
	removeWorktree: async () => {},
	sweepRunDir: async () => {},
};

/** Runs a bundled script; `labels` are the spawned agents' labels in start order. */
async function runScript(name: string, args: object, reply: (agent: string, task: string) => Reply) {
	const fake = makeFakeRunner((spec) => {
		const answer = reply(spec.agentName, spec.task);
		return answer === FAIL
			? { stopReason: "error", errorMessage: "boom" }
			: { output: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`` };
	});
	const { details, result } = await runUltraspawn({
		runId: nextRunId(),
		name,
		source: "user",
		script: fs.readFileSync(path.join(SCRIPTS, `${name}.js`), "utf8"),
		args,
		cwd: os.tmpdir(),
		agents: AGENTS.map((a) => piAgent(a)),
		agentScope: "user",
		projectAgentsDir: null,
		runner: fake.runner,
		worktrees,
	});
	assert.equal(details.status, "done", details.error);
	const report = String(result);
	assert.doesNotMatch(report, /undefined|\[object/);
	return { report, labels: details.agents.map((a) => a.label ?? a.agent) };
}

/** Text of the report section under `heading`, up to the next heading. */
function section(report: string, heading: string): string {
	const start = report.indexOf(`${heading}\n`);
	return start === -1 ? "" : (report.slice(start + heading.length).split(/\n#{2,3} /)[0] ?? "");
}

/** The raw findings embedded as the last JSON array in a judge's task, as a judge that merges nothing returns them. */
function judged(task: string, sourceKey: "sources" | "angles", rawKey: "source" | "angle") {
	const json = /(\[\n {2}\{[\s\S]*?\n\])/.exec(task)?.[1] ?? "[]";
	const raw = JSON.parse(json) as Record<string, unknown>[];
	return { findings: raw.map((f, i) => ({ ...f, id: `F${i + 1}`, [sourceKey]: [f[rawKey]], merged: 1 })) };
}

const verification = (status: string, severity: string) => ({ status, method: "ran it", evidence: "output", confidence: 0.9, severity });

describe("implement", () => {
	type Reviewer = "behavior" | "risk" | "maintainability" | "recheck" | "rule";
	interface Scenario {
		args?: object;
		rules?: { path: string; title: string }[];
		/** Findings of a reviewer's n-th run (1-based); default none. */
		review?: (who: Reviewer, run: number) => Finding[] | typeof FAIL;
		/** Fixer's status for a finding title; default "fixed". */
		fix?: (title: string) => string;
		verify?: object;
	}

	function whoReviews(task: string): Reviewer {
		if (task.startsWith("A change was reviewed")) return "recheck";
		if (task.includes("spec compliance")) return "behavior";
		return task.includes("injection") ? "risk" : "maintainability";
	}

	function implement(s: Scenario) {
		const runs = new Map<Reviewer, number>();
		const review = (who: Reviewer): Reply => {
			const n = (runs.get(who) ?? 0) + 1;
			runs.set(who, n);
			const findings = s.review?.(who, n) ?? [];
			if (findings === FAIL) return FAIL;
			return who === "rule" ? { applies: true, findings } : { findings };
		};
		return runScript("implement", { spec: "Build X", ...s.args }, (agent, task) => {
			switch (agent) {
				case "scout":
					return { head: "a".repeat(40), branch: "b", dirty: [], checks: "make test", rules: s.rules ?? [] };
				case "worker": {
					if (task.startsWith("Implement")) return { summary: "built", filesChanged: ["a.ts"], checksPass: true, deviations: [] };
					const ids = [...task.matchAll(/"title": "(.+)",[\s\S]*?"id": "(R\d-F\d+)"/g)];
					const byTitle = ids.map(([, title = "", id = ""]) => ({ id, status: s.fix?.(title) ?? "fixed", note: "note" }));
					return { outcomes: byTitle, checksPass: true, deviations: [] };
				}
				case "rule-reviewer":
					return review("rule");
				case "reviewer":
					return task.startsWith("Audit") ? { deviations: [] } : review(whoReviews(task));
				case "judge":
					return judged(task, "sources", "source");
				case "adversarial-reviewer":
					return { verdict: task.includes("bogus") ? "refuted" : "stands", argument: "because" };
				case "verifier":
					return s.verify ?? verification("verified", "major");
				default:
					return { checksRun: true, pass: true, output: "ok", files: ["a.ts"] };
			}
		});
	}
	const followUps = (report: string) => section(report, "## Follow-ups").trim();

	test("no findings: one round, no judge or fixer", async () => {
		const { report, labels } = await implement({});
		assert.deepEqual(labels, [
			"preflight", "implement", "behavior (r1)", "risk (r1)", "maintainability (r1)", "audit", "final checks",
		]);
		assert.match(report, /nothing critical or major left to fix after 1 review round /);
		assert.equal(followUps(report), "None.");
	});

	test("round 1 challenges only blocking findings, and the fixer may decline a minor one", async () => {
		const { report, labels } = await implement({
			rules: [{ path: "rules/x.md", title: "X" }],
			review: (who) => (who === "behavior" ? [finding("real", "major"), finding("bogus", "major"), finding("nit", "minor")] : []),
			fix: (title) => (title === "nit" ? "declined" : "fixed"),
		});
		assert.deepEqual(labels.filter((l) => /^R\d/.test(l)), ["R1-F1", "R1-F2"]);
		assert.match(section(report, "### Fixed"), /real/);
		assert.match(section(report, "### Declined by the fixer"), /nit/);
		assert.match(section(report, "## Appendix: refuted and not reproduced"), /bogus/);
		assert.match(report, /1 of 1 project rules applied/);
		assert.match(report, /nothing critical or major left to fix after 2 review rounds /);
	});

	test("a later round with only minor findings ends the loop and lists them as open", async () => {
		const { report, labels } = await implement({
			review: (who) => (who === "behavior" ? [finding("real", "major")] : who === "recheck" ? [finding("late", "minor")] : []),
		});
		assert.ok(!labels.includes("fix (r2)"));
		assert.match(section(report, "### Open minor findings"), /late/);
		assert.equal(followUps(report), "None.");
	});

	test("the last round's blocking findings are reported, not fixed", async () => {
		const { report, labels } = await implement({
			review: (who, n) => (who === "behavior" || who === "recheck" ? [finding(`${who} ${n}`, "major")] : []),
		});
		assert.deepEqual(labels.filter((l) => l.startsWith("fix")), ["fix (r1)", "fix (r2)"]);
		assert.match(followUps(report), /Open:.*recheck 2/);
		assert.match(report, /stopped after 3 review rounds with 1 open critical or major finding /);
	});

	test("maxRounds 1 fixes nothing", async () => {
		const { report, labels } = await implement({
			args: { maxRounds: 1 },
			review: (who) => (who === "behavior" ? [finding("real", "major"), finding("nit", "minor")] : []),
		});
		assert.ok(!labels.some((l) => l.startsWith("fix")));
		assert.match(followUps(report), /Open:.*real/);
		assert.match(section(report, "### Open minor findings"), /nit/);
	});

	test("a declined major finding is escalated, and unchanged code is not rechecked", async () => {
		const { report, labels } = await implement({
			review: (who) => (who === "behavior" ? [finding("real", "major")] : []),
			fix: () => "declined",
		});
		assert.ok(!labels.some((l) => l.startsWith("recheck")));
		assert.match(followUps(report), /Cannot fix:.*real/);
		assert.match(report, /stopped after 1 review round with 1 critical or major finding that couldn't be fixed/);
	});

	test("a reviewer that failed runs again alongside the recheck", async () => {
		const { report, labels } = await implement({
			review: (who, n) => (who === "behavior" ? [finding("real", "major")] : who === "risk" && n === 1 ? FAIL : []),
		});
		assert.deepEqual(labels.filter((l) => l.endsWith("(r2)")), ["recheck (r2)", "risk (r2)"]);
		assert.equal(followUps(report), "None.");
		assert.match(report, /nothing critical or major left to fix after 2 review rounds /);
	});

	test("a reviewer that failed runs again alone when there was nothing to fix", async () => {
		const { report, labels } = await implement({ review: (who, n) => (who === "risk" && n === 1 ? FAIL : []) });
		assert.deepEqual(labels.filter((l) => l.endsWith("(r2)")), ["risk (r2)"]);
		assert.match(report, /nothing critical or major left to fix after 2 review rounds /);
	});

	test("a failed recheck runs again", async () => {
		const { report, labels } = await implement({
			review: (who, n) => (who === "behavior" ? [finding("real", "major")] : who === "recheck" && n === 1 ? FAIL : []),
		});
		assert.deepEqual(labels.filter((l) => l.startsWith("recheck")), ["recheck (r2)", "recheck (r3)"]);
		assert.equal(followUps(report), "None.");
	});

	test("a reviewer that never succeeds is reported, and the result is not clean", async () => {
		const { report, labels } = await implement({ review: (who) => (who === "risk" ? FAIL : []) });
		assert.equal(labels.filter((l) => l.startsWith("risk")).length, 3);
		assert.match(followUps(report), /Unreviewed:.*risk/);
		assert.doesNotMatch(report, /nothing critical or major/);
	});

	test("only a reproduced finding takes the verifier's severity", async () => {
		const scenario = (status: string) =>
			implement({
				args: { verify: "major", maxRounds: 1 },
				review: (who) => (who === "behavior" ? [finding("real", "major")] : []),
				verify: verification(status, "minor"),
			});
		assert.match(followUps((await scenario("inconclusive")).report), /Open:.*real/);
		const verified = (await scenario("verified")).report;
		assert.equal(followUps(verified), "None.");
		assert.match(section(verified, "### Open minor findings"), /real/);
	});

	test('verify "all" covers minor findings in round 1 only', async () => {
		const { labels } = await implement({
			args: { verify: "all" },
			review: (who) => (who === "behavior" ? [finding("nit", "minor")] : who === "recheck" ? [finding("late", "minor")] : []),
		});
		assert.deepEqual(labels.filter((l) => /^R\d/.test(l)), ["R1-F1"]);
	});
});

describe("review", () => {
	const findings = [finding("one", "major"), finding("two", "minor"), finding("three", "minor")];

	function review(challenge: Reply) {
		return runScript("review", {}, (agent, task) => {
			switch (agent) {
				case "general":
					return { base: "main", mergeBase: "b".repeat(40), changedFiles: ["a.ts"], untrackedFiles: [], commitCount: 1, summary: "s" };
				case "reviewer":
					return { findings: task.includes("logic errors") ? findings : [] };
				case "judge":
					return judged(task, "angles", "angle");
				case "adversarial-reviewer":
					return challenge;
				default:
					return verification("verified", "major");
			}
		});
	}
	const verdict = (id: string, v: string) => ({ id, verdict: v, argument: "because" });

	test("one challenge for the list; only surviving blocking findings are verified", async () => {
		const { report, labels } = await review({ verdicts: [verdict("F1", "stands"), verdict("F2", "stands"), verdict("F3", "refuted")] });
		assert.deepEqual(labels, ["target", "correctness", "risk", "maintainability", "judge", "challenge", "F1"]);
		assert.match(report, /\*\*1 verified\*\*, 0 unconfirmed, 1 minor, 0 not reproduced, 1 refuted/);
		assert.match(section(report, "## Minor findings"), /two/);
		assert.match(section(report, "## Appendix: refuted findings"), /three/);
	});

	test("a refuted major finding is not verified", async () => {
		const { report, labels } = await review({ verdicts: [verdict("F1", "refuted")] });
		assert.ok(!labels.includes("F1"));
		assert.match(section(report, "## Appendix: refuted findings"), /one/);
	});

	test("a missing verdict refutes nothing", async () => {
		const { report, labels } = await review({ verdicts: [] });
		assert.ok(labels.includes("F1"));
		assert.match(report, /\*\*1 verified\*\*, 0 unconfirmed, 2 minor, 0 not reproduced, 0 refuted/);
		assert.match(section(report, "## Minor findings"), /no verdict returned/);
	});

	test("a failed challenge refutes nothing", async () => {
		const { report, labels } = await review(FAIL);
		assert.ok(labels.includes("F1"));
		assert.match(report, /\*\*1 verified\*\*, 0 unconfirmed, 2 minor, 0 not reproduced, 0 refuted/);
		assert.match(section(report, "## Failed agents"), /challenge/);
	});
});
