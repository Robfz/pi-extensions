/**
 * status-bar extension
 *
 * Replaces pi's default footer entirely with a three-line layout (with a blank spacer):
 *
 *   Line 1:  <folder> <branch> <dirty-dot> <context-bar>                          <session-name>
 *   Line 2:  (blank spacer)
 *   Line 3:  <model> • <effort>                         <$cost [(sub)] [(sa $cost)] pct%/win>
 *
 * Every line is padded with 1 column on the left and right.
 *
 * - folder      basename(cwd), colored `accent`
 * - branch      git --show-current, colored `success`; omitted when not in a repo
 * - dirty-dot   ●  green=clean, yellow=staged-only, red=unstaged/untracked
 *               omitted when not in a repo
 * - context-bar 5-cell █/░ bar, colored by pi's own thresholds (dim ≤70, warning >70, error >90)
 * - session-name ctx.sessionManager.getSessionName(), right-anchored on line 1, colored `text`.
 *                When no name is set, renders "unnamed" in `dim`. Either is dropped if line 1
 *                has no room for it.
 * - model       model.name with a leading "Claude " stripped (so "Claude Opus 4.7" → "Opus 4.7"),
 *               colored `text`, followed by a dim "(<provider display name>)" for non-Anthropic
 *               providers (e.g. "(OpenCode Zen)")
 * - effort      thinking level when model.reasoning is true; colored using pi's matching
 *               `thinking{Level}` theme keys (so "high" glows the way pi glows it elsewhere)
 * - rest        only `$cost [(sub)] [(sa $cost)] pct%/win`; the rest of pi's default stats (tokens,
 *               cache R/W) are intentionally dropped. The `(auto)` flag is also dropped because the
 *               extension API does not expose auto-compact state.
 * - $cost       mirrors pi's footer: assistant usage + usage entries + tool-result usage +
 *               branch-summary/compaction usage, across all branches of the session file,
 *               minus the subagent extension's usage entries (kind "subagent"), which
 *               (sa $cost) shows instead. Rounded up to cents.
 * - (sa $cost)  subagent spend from the subagent extension's `subagent:spend` event, rounded up
 *               to cents; shown while any subagent call exists in the session.
 *
 * Hooks: session_start installs the footer once (idempotent) and refreshes the git dirty
 *        cache; turn_end refreshes the dirty cache and requests a re-render. Branch changes
 *        are picked up reactively via footerData.onBranchChange. The render closure reads
 *        a module-level `currentCtx` updated by both hooks, so per-session state stays fresh
 *        without re-installing (which would trigger the previous footer's dispose to clobber
 *        the new tuiRef). A `pi.events` subscription to `subagent:spend` stores the latest
 *        subagent spend and requests a re-render.
 */

import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
// Type-only: a value import would load a second copy of the subagent extension module.
import type { SubagentSpend } from "./subagent/index.ts";

const exec = promisify(execFile);

// ---------- git dirty status ---------------------------------------------------------------

type Dirty = "clean" | "staged" | "dirty" | "none";

/** Cached so render() stays synchronous. Refreshed on session_start, turn_end, branch change. */
let dirtyCache: Dirty = "none";

async function refreshDirty(cwd: string): Promise<Dirty> {
	try {
		const { stdout } = await exec("git", ["-C", cwd, "status", "--porcelain"], { timeout: 800 });
		if (!stdout.trim()) return "clean";

		let hasUnstaged = false;
		let hasStaged = false;
		for (const line of stdout.split("\n")) {
			if (!line) continue;
			const x = line[0];
			const y = line[1];
			if (x === "?" && y === "?") {
				hasUnstaged = true;
			} else {
				if (x !== " " && x !== "?") hasStaged = true;
				if (y !== " ") hasUnstaged = true;
			}
		}
		return hasUnstaged ? "dirty" : hasStaged ? "staged" : "clean";
	} catch {
		return "none"; // not a repo, git missing, or timeout
	}
}

// ---------- presentation helpers -----------------------------------------------------------

const LAB_PREFIXES = ["Claude "];
function shortModelName(name: string): string {
	for (const p of LAB_PREFIXES) {
		if (name.startsWith(p)) return name.slice(p.length);
	}
	return name;
}

/** Mirror pi's own token formatting: 999 → "999", 1500 → "1.5k", 1_500_000 → "1.5M". */
function formatTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Round up to whole cents. The epsilon keeps float artifacts (0.07 * 100 = 7.000000000000001) from rounding to $0.08. */
function formatCentsUp(usd: number): string {
	return (Math.ceil(usd * 100 - 1e-9) / 100).toFixed(2);
}

function contextBar(percent: number | null, theme: Theme): string {
	const cells = 5;
	if (percent == null) {
		return theme.fg("dim", "·····");
	}
	const filled = Math.min(cells, Math.max(0, Math.round(percent / (100 / cells))));
	const bar = "█".repeat(filled) + "░".repeat(cells - filled);
	if (percent > 90) return theme.fg("error", bar);
	if (percent > 70) return theme.fg("warning", bar);
	return theme.fg("dim", bar);
}

function dirtyDot(state: Dirty, theme: Theme): string {
	switch (state) {
		case "clean":
			return theme.fg("success", "●");
		case "staged":
			return theme.fg("warning", "●");
		case "dirty":
			return theme.fg("error", "●");
		case "none":
			return "";
	}
}

/** Map a pi thinking level to its matching theme color. */
function thinkingColor(level: string): ThemeColor {
	switch (level) {
		case "off":
			return "thinkingOff";
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		default:
			return "dim";
	}
}

// ---------- footer installation ------------------------------------------------------------

/** Holds the active TUI so out-of-band events (session_start, turn_end, subagent:spend) can request renders. */
let tuiRef: { requestRender(): void } | null = null;

/** Last payload from the subagent extension's "subagent:spend" channel; null until it emits. */
let subagentSpend: SubagentSpend | null = null;

/**
 * Latest ctx seen by a session lifecycle hook, refreshed on session_start and turn_end.
 * The render closure and the branch-change subscription read from this on every invocation
 * so per-session state (model, sessionManager, cwd) is never stale — and so installFooter
 * never needs to capture a particular ctx.
 */
let currentCtx: ExtensionContext | null = null;

/**
 * Idempotency guard for installFooter. Set to true after we mount the footer; cleared by
 * dispose so a future setFooter(undefined) by another extension can be recovered from. The
 * single-install discipline avoids the previous bug where two installs left a stale dispose
 * from the first mount nulling out the tuiRef set by the second.
 */
let installed = false;

function installFooter(initialCtx: ExtensionContext): void {
	if (installed) return;
	installed = true;
	initialCtx.ui.setFooter((tui, theme, footerData) => {
		tuiRef = tui;

		const unsubBranch = footerData.onBranchChange(() => {
			const ctx = currentCtx;
			if (!ctx) return;
			void refreshDirty(ctx.cwd).then((d) => {
				dirtyCache = d;
				tui.requestRender();
			});
		});

		return {
			invalidate() {},
			dispose: () => {
				tuiRef = null;
				unsubBranch();
				installed = false;
			},
			render(width: number): string[] {
				const ctx = currentCtx;
				if (!ctx) return ["", "", ""];
				// 1-column left/right padding
				const innerWidth = Math.max(0, width - 2);
				const pad = (line: string, lineWidth: number): string => {
					// `lineWidth` is the visible width of `line`; left+right pad it to `width`.
					const gap = Math.max(0, width - lineWidth - 1);
					return ` ${line}${" ".repeat(gap)}`;
				};

				// -------- line 1: folder, branch, dirty dot, context bar
				const folder = basename(ctx.cwd) || ctx.cwd;
				const branch = footerData.getGitBranch();
				const ctxUsage = ctx.getContextUsage();
				const percent = ctxUsage?.percent ?? null;

				const line1Parts: string[] = [theme.fg("accent", folder)];
				if (branch) line1Parts.push(theme.fg("success", branch));
				const dot = dirtyDot(dirtyCache, theme);
				if (dot) line1Parts.push(dot);
				line1Parts.push(contextBar(percent, theme));
				const line1Left = line1Parts.join(" ");
				const line1LeftTruncated = truncateToWidth(line1Left, innerWidth, theme.fg("dim", "…"));
				const line1LeftWidth = visibleWidth(line1LeftTruncated);

				// session name on the right of line 1; "unnamed" in dim when no name is set.
				// Either is dropped if line 1's left content leaves no room (with a 2-col gap).
				const rawSessionName = ctx.sessionManager.getSessionName();
				const sessionLabel = rawSessionName ?? "unnamed";
				const sessionColor: ThemeColor = rawSessionName ? "text" : "dim";
				let line1Padded: string;
				if (line1LeftWidth + 2 + visibleWidth(sessionLabel) <= innerWidth) {
					const sessionColored = theme.fg(sessionColor, sessionLabel);
					const gap = " ".repeat(innerWidth - line1LeftWidth - visibleWidth(sessionLabel));
					line1Padded = ` ${line1LeftTruncated}${gap}${sessionColored} `;
				} else {
					line1Padded = pad(line1LeftTruncated, line1LeftWidth);
				}

				// -------- line 3 left: model • effort
				const model = ctx.model;
				const modelName = model ? shortModelName(model.name ?? model.id) : "no-model";
				const providerLabel =
					model && model.provider !== "anthropic"
						? ` (${ctx.modelRegistry.getProviderDisplayName(model.provider)})`
						: "";
				let effort: string | null = null;
				if (model?.reasoning) {
					// pi's default footer reads state.thinkingLevel; extensions can read it by
					// scanning back for the latest thinking_level_change entry in the session.
					effort = "off";
					const entries = ctx.sessionManager.getEntries();
					for (let i = entries.length - 1; i >= 0; i--) {
						const e = entries[i];
						if (e.type === "thinking_level_change") {
							effort = e.thinkingLevel;
							break;
						}
					}
				}
				const modelColored = theme.fg("text", modelName) + theme.fg("dim", providerLabel);
				const modelWidth = visibleWidth(modelName) + visibleWidth(providerLabel);
				let leftRaw: string;
				let leftRawWidth: number;
				if (effort !== null) {
					const effortLabel = effort === "off" ? "thinking off" : effort;
					const effortColored = theme.fg(thinkingColor(effort), effortLabel);
					const sep = theme.fg("dim", " • ");
					leftRaw = modelColored + sep + effortColored;
					leftRawWidth = modelWidth + 3 + visibleWidth(effortLabel);
				} else {
					leftRaw = modelColored;
					leftRawWidth = modelWidth;
				}

				// Defensive: clamp left to innerWidth. On narrow terminals the model name
				// (plus effort) can exceed the whole footer; without this, the "doesn't fit"
				// branch below leaves `left` untruncated and the final line overflows `width`,
				// causing pi's renderer to wrap or clobber. Matches the line-1 left-side
				// treatment.
				let left: string;
				let leftWidth: number;
				if (leftRawWidth > innerWidth) {
					left = truncateToWidth(leftRaw, innerWidth, theme.fg("dim", "…"));
					leftWidth = visibleWidth(left);
				} else {
					left = leftRaw;
					leftWidth = leftRawWidth;
				}

				// -------- line 3 right: $cost [(sub)] [(sa $cost)] pct%/win
				// Same entries pi's native footer sums, across all branches of the session file, except
				// subagent usage: (sa $cost) covers it, including in-flight calls that have no entry yet.
				// "subagent" matches SUBAGENT_USAGE_KIND in ./subagent/types.ts.
				let totalCost = 0;
				for (const e of ctx.sessionManager.getEntries()) {
					if (e.type === "usage") totalCost += e.kind === "subagent" ? 0 : e.usage.cost.total;
					else if (e.type === "message" && e.message.role === "assistant") totalCost += e.message.usage.cost.total;
					else if (e.type === "message" && e.message.role === "toolResult") totalCost += e.message.usage?.cost.total ?? 0;
					else if (e.type === "branch_summary" || e.type === "compaction") totalCost += e.usage?.cost.total ?? 0;
				}
				const usingSubscription = model ? ctx.modelRegistry.isUsingOAuth(model) : false;

				const statParts: string[] = [];
				const spend = subagentSpend?.hasRun ? subagentSpend : null;
				if (totalCost || usingSubscription || spend) {
					let costStr = `$${formatCentsUp(totalCost)}`;
					if (usingSubscription) costStr += " (sub)";
					if (spend) costStr += ` (sa $${formatCentsUp(spend.cost)})`;
					statParts.push(costStr);
				}
				const window = ctxUsage?.contextWindow ?? model?.contextWindow ?? 0;
				const pctStr =
					percent === null
						? `?/${formatTokens(window)}`
						: `${percent.toFixed(1)}%/${formatTokens(window)}`;
				statParts.push(pctStr);

				const rightRaw = statParts.join(" ");
				const rightWidth = visibleWidth(rightRaw);
				let rightColored: string;
				if (percent !== null && percent > 90) rightColored = theme.fg("error", rightRaw);
				else if (percent !== null && percent > 70) rightColored = theme.fg("warning", rightRaw);
				else rightColored = theme.fg("dim", rightRaw);

				// -------- assemble line 3 (left + gap + right) inside innerWidth
				let line3: string;
				let line3Width: number;
				if (leftWidth + 2 + rightWidth <= innerWidth) {
					const gap = " ".repeat(innerWidth - leftWidth - rightWidth);
					line3 = left + gap + rightColored;
					line3Width = innerWidth;
				} else {
					const room = Math.max(0, innerWidth - leftWidth - 2);
					const truncatedRight = truncateToWidth(rightColored, room, "");
					const truncatedRightWidth = visibleWidth(truncatedRight);
					const gap = " ".repeat(Math.max(0, innerWidth - leftWidth - truncatedRightWidth));
					line3 = left + gap + truncatedRight;
					line3Width = leftWidth + (innerWidth - leftWidth - truncatedRightWidth) + truncatedRightWidth;
				}
				const line3Padded = pad(line3, line3Width);

				return [line1Padded, "", line3Padded];
			},
		};
	});
}

// ---------- entry --------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// Channel name matches SUBAGENT_SPEND_CHANNEL in ./subagent/types.ts.
	pi.events.on("subagent:spend", (data) => {
		subagentSpend = data as SubagentSpend;
		tuiRef?.requestRender();
	});

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		installFooter(ctx); // idempotent; first call installs, subsequent calls no-op
		dirtyCache = await refreshDirty(ctx.cwd);
		tuiRef?.requestRender();
	});

	pi.on("turn_end", async (_event, ctx) => {
		currentCtx = ctx;
		dirtyCache = await refreshDirty(ctx.cwd);
		tuiRef?.requestRender();
	});
}
