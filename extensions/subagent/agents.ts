/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";

/** pi `--thinking` levels. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const VALID_THINKING: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	/** Maps to `pi --exclude-tools`. */
	excludedTools?: string[];
	model?: string;
	/** Maps to `pi --thinking`. */
	thinking?: ThinkingLevel;
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

/**
 * Parses a frontmatter tool list given as a comma-separated string or a YAML string array.
 * Returns undefined when absent or empty, and null when the value has any other type.
 */
function parseToolList(value: unknown): string[] | undefined | null {
	if (value === undefined || value === null) return undefined;
	let items: unknown[];
	if (typeof value === "string") items = value.split(",");
	else if (Array.isArray(value)) items = value;
	else return null;
	if (!items.every((t) => typeof t === "string")) return null;
	const list = (items as string[]).map((t) => t.trim()).filter(Boolean);
	return list.length > 0 ? list : undefined;
}

/**
 * Agent definition fields before validation, as written in frontmatter or passed by a library caller.
 * Keys not listed here are ignored.
 */
export type RawAgentFields = {
	name?: unknown;
	description?: unknown;
	model?: unknown;
	thinking?: unknown;
	tools?: unknown;
	excludedTools?: unknown;
};

export type AgentFields = Pick<
	AgentConfig,
	"name" | "description" | "tools" | "excludedTools" | "model" | "thinking"
>;

/**
 * Applies the agent definition rules and returns the normalized fields (tool lists split and trimmed),
 * or the first invalid field and why.
 */
export function validateAgentFields(raw: RawAgentFields): { ok: true; fields: AgentFields } | { ok: false; error: string } {
	const fail = (error: string) => ({ ok: false as const, error });
	if (!raw.name) return fail("name is required");
	if (typeof raw.name !== "string") return fail("name must be a string");
	if (!raw.description) return fail("description is required");
	if (typeof raw.description !== "string") return fail("description must be a string");

	// An empty `model:` parses as null and counts as absent; the runner passes the value as a CLI argument.
	const model = raw.model || undefined;
	if (model !== undefined && typeof model !== "string") return fail("model must be a string");

	const tools = parseToolList(raw.tools);
	if (tools === null) return fail("tools must be a comma-separated string or a string array");
	const excludedTools = parseToolList(raw.excludedTools);
	if (excludedTools === null) return fail("excludedTools must be a comma-separated string or a string array");

	// An empty `thinking:` parses as null and counts as absent, like the tool lists.
	const thinking = raw.thinking ?? undefined;
	if (thinking !== undefined && (typeof thinking !== "string" || !VALID_THINKING.includes(thinking))) {
		return fail(`thinking ${JSON.stringify(thinking)} is not one of: ${VALID_THINKING.join(", ")}`);
	}

	return {
		ok: true,
		fields: {
			name: raw.name,
			description: raw.description,
			tools,
			excludedTools,
			model,
			thinking: thinking as ThinkingLevel | undefined,
		},
	};
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		// Malformed YAML skips this file without breaking discovery of other agents.
		let frontmatter: RawAgentFields;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter<RawAgentFields>(content));
		} catch {
			continue;
		}

		// Invalid definitions are skipped so typos surface as "Unknown agent" instead of running with a different configuration.
		const validated = validateAgentFields(frontmatter);
		if (!validated.ok) continue;

		agents.push({ ...validated.fields, systemPrompt: body, source, filePath });
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** Nearest `.pi/<subdir>` directory at or above `cwd`. */
export function findNearestProjectDir(cwd: string, subdir: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, ".pi", subdir);
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectDir(cwd, "agents");

	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");

	const agentMap = new Map<string, AgentConfig>();

	if (scope === "both") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	} else {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
