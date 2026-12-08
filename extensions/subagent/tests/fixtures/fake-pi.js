// Fake `pi --mode json` for lib tests: prints a session header and one assistant `message_end`, then exits.
// The task is the last argument. A task containing "FAIL" ends with stopReason "error" and exit code 1;
// any other task is answered with "<FAKE_PI_TAG> <task>". Appends its arguments as a JSON line to $FAKE_PI_MARKER.
const fs = process.getBuiltinModule("node:fs");
const task = process.argv.at(-1) ?? "";
const fail = task.includes("FAIL");
if (process.env.FAKE_PI_MARKER) fs.appendFileSync(process.env.FAKE_PI_MARKER, `${JSON.stringify(process.argv.slice(2))}\n`);
const message = {
	role: "assistant",
	content: fail ? [] : [{ type: "text", text: `${process.env.FAKE_PI_TAG ?? "fake-pi"} ${task}` }],
	api: "fake",
	provider: "fake",
	model: "fake-model",
	usage: { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { total: 0.01 } },
	stopReason: fail ? "error" : "stop",
	...(fail ? { errorMessage: "fake failure" } : {}),
	timestamp: Date.now(),
};
process.stdout.write(`${JSON.stringify({ type: "session", version: 3 })}\n`);
process.stdout.write(`${JSON.stringify({ type: "message_end", message })}\n`);
process.exitCode = fail ? 1 : 0;
