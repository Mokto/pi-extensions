import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { createInterface } from "node:readline";

export type Counts = [string, number][];

export interface SessionRecord {
	name: string;
	project: string;
	prompts: number;
	activeMs: number;
	cost: number;
}

export interface Stats {
	label: string;
	start: number;
	end: number;
	sources: { pi: number; claudeCode: number };
	sessions: number;
	prompts: number;
	activeMs: number;
	days: Record<string, number>;
	hours: number[];
	weekdays: number[];
	streak: { days: number; from: string; to: string };
	busiestDay: [string, number] | undefined;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	agentCost: number;
	replies: number;
	providers: Counts;
	models: Counts;
	modelByMonth: [string, string][];
	projects: Counts;
	toolCalls: number;
	toolErrors: number;
	tools: Counts;
	toolFamilies: Counts;
	bash: Counts;
	thinking: Counts;
	slashCommands: Counts;
	agents: Counts;
	modelSwitches: number;
	aborted: number;
	apiErrors: number;
	compactions: number;
	contextEdits: number;
	branchSummaries: number;
	cacheWarms: number;
	longest?: SessionRecord;
	priciest?: SessionRecord;
	chattiest?: SessionRecord;
	persona: { title: string; line: string };
	badges: string[];
}

export interface Period {
	label: string;
	slug: string;
	start: number;
	end: number;
}

const IDLE_MS = 30 * 60_000;
const DAY_MS = 86_400_000;

export function parsePeriod(args: string, now: Date): Period {
	const arg = args.trim().toLowerCase();
	if (!arg) return year(now.getFullYear());
	if (/^\d{4}$/.test(arg)) return year(Number(arg));
	if (arg === "all")
		return { label: "all time", slug: "all", start: 0, end: now.getTime() };
	const days = arg.match(/^(?:--days\s+)?(\d+)d?$/)?.[1];
	if (days && Number(days) > 0)
		return {
			label: `the last ${days} days`,
			slug: `last-${days}d`,
			start: now.getTime() - Number(days) * DAY_MS,
			end: now.getTime(),
		};
	throw new Error(
		"Usage: /wrapped [year | all | <N>d], e.g. /wrapped, /wrapped 2026, /wrapped 30d",
	);
}

function year(y: number): Period {
	return {
		label: String(y),
		slug: String(y),
		start: new Date(y, 0, 1).getTime(),
		end: new Date(y + 1, 0, 1).getTime(),
	};
}

export function dayKey(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** First real program in a shell command, skipping `cd x &&`, `export`, and `VAR=value` prefixes. */
export function bashHead(command: string): string {
	for (const part of command.split(/&&|\|\||;|\n/)) {
		const words = part
			.trim()
			.split(/\s+/)
			.filter((w) => w && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
		const head = words[0];
		if (!head || ["cd", "export", "set", "source", "."].includes(head))
			continue;
		return head.split("/").pop() ?? head;
	}
	return "";
}

/** `scout-019f…jsonl` → `scout`; interactive pi files start with a timestamp. */
export function agentKind(file: string): string | undefined {
	const name = basename(file);
	if (/^\d{4}-\d{2}-\d{2}T/.test(name)) return undefined;
	return name.split(/[-_]/)[0] || "agent";
}

class Acc {
	sources = { pi: 0, claudeCode: 0 };
	prompts = 0;
	days = new Map<string, number>();
	hours = new Array<number>(24).fill(0);
	weekdays = new Array<number>(7).fill(0);
	tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	cost = 0;
	agentCost = 0;
	replies = 0;
	providers = new Map<string, number>();
	models = new Map<string, number>();
	monthModels = new Map<string, Map<string, number>>();
	projects = new Map<string, number>();
	toolCalls = 0;
	toolErrors = 0;
	tools = new Map<string, number>();
	bash = new Map<string, number>();
	thinking = new Map<string, number>();
	slash = new Map<string, number>();
	agentFiles = new Map<string, string>();
	modelSwitches = 0;
	aborted = 0;
	apiErrors = 0;
	compactions = 0;
	contextEdits = 0;
	branchSummaries = 0;
	cacheWarms = 0;
	sessions: SessionRecord[] = [];

	readonly start: number;
	readonly end: number;
	constructor(start: number, end: number) {
		this.start = start;
		this.end = end;
	}

	inPeriod(ms: number): boolean {
		return ms >= this.start && ms < this.end;
	}

	prompt(ms: number, project: string): void {
		this.prompts++;
		inc(this.days, dayKey(ms));
		const d = new Date(ms);
		this.hours[d.getHours()]++;
		this.weekdays[(d.getDay() + 6) % 7]++;
		inc(this.projects, project);
	}

	reply(ms: number, provider: string, model: string): void {
		this.replies++;
		inc(this.providers, provider);
		inc(this.models, model);
		const month = dayKey(ms).slice(0, 7);
		const m = this.monthModels.get(month) ?? new Map<string, number>();
		inc(m, model);
		this.monthModels.set(month, m);
	}

	tool(name: string, command: unknown): void {
		this.toolCalls++;
		const tool = name.toLowerCase();
		inc(this.tools, tool);
		if (tool === "bash" && typeof command === "string") {
			const head = bashHead(command);
			if (head) inc(this.bash, head);
		}
	}

	usage(
		input: number,
		output: number,
		cacheRead: number,
		cacheWrite: number,
	): void {
		this.tokens.input += input;
		this.tokens.output += output;
		this.tokens.cacheRead += cacheRead;
		this.tokens.cacheWrite += cacheWrite;
		this.tokens.total += input + output + cacheRead + cacheWrite;
	}
}

function inc(map: Map<string, number>, key: string, n = 1): void {
	map.set(key, (map.get(key) ?? 0) + n);
}

function sorted(map: Map<string, number>, limit = 10): Counts {
	return [...map].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

function activeMs(times: number[]): number {
	times.sort((a, b) => a - b);
	let total = 0;
	for (let i = 1; i < times.length; i++) {
		const gap = times[i] - times[i - 1];
		if (gap <= IDLE_MS) total += gap;
	}
	return total;
}

async function jsonlFiles(dir: string, since: number): Promise<string[]> {
	let names: string[];
	try {
		names = await readdir(dir, { recursive: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(dir, name);
		// A file last written before the period can't hold entries inside it.
		if ((await stat(path)).mtimeMs >= since) files.push(path);
	}
	return files;
}

// biome-ignore lint/suspicious/noExplicitAny: session JSONL is untyped; every field read is optional-chained.
type Entry = any;

async function* entries(file: string): AsyncGenerator<Entry> {
	const lines = createInterface({
		input: createReadStream(file),
		crlfDelay: Infinity,
	});
	for await (const line of lines) {
		if (!line) continue;
		try {
			yield JSON.parse(line);
		} catch {
			// A session still being written can end in a partial line.
		}
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content.find((b) => b?.type === "text")?.text ?? "";
	return "";
}

function title(prompt: string): string {
	const line = prompt.split("\n")[0].trim();
	return line.length > 70 ? `${line.slice(0, 69)}…` : line || "untitled";
}

function project(cwd: string | undefined): string {
	return cwd ? basename(cwd) : "unknown";
}

async function readPiSession(acc: Acc, file: string): Promise<void> {
	const kind = agentKind(file);
	let cwd: string | undefined;
	let name = "";
	let firstPrompt = "";
	let prompts = 0;
	let cost = 0;
	let counted = false;
	const times: number[] = [];

	for await (const e of entries(file)) {
		if (e.type === "session") {
			cwd = e.cwd;
			continue;
		}
		const ms = Date.parse(e.timestamp);
		if (!acc.inPeriod(ms)) continue;
		if (!counted) {
			counted = true;
			acc.sources.pi++;
		}

		const usage = e.usage ?? e.message?.usage;
		if (usage) {
			acc.usage(
				usage.input ?? 0,
				usage.output ?? 0,
				usage.cacheRead ?? 0,
				usage.cacheWrite ?? 0,
			);
			cost += usage.cost?.total ?? 0;
		}

		switch (e.type) {
			case "session_info":
				if (e.name) name = e.name;
				break;
			case "model_change":
				if (!kind) acc.modelSwitches++;
				break;
			case "compaction":
				acc.compactions++;
				break;
			case "branch_summary":
				acc.branchSummaries++;
				break;
			case "context_edit":
				acc.contextEdits++;
				break;
			case "usage":
				if (e.kind === "cache_warm") acc.cacheWarms++;
				break;
			case "custom":
				if (e.customType === "subagent_session" && e.data?.sessionFile)
					acc.agentFiles.set(
						basename(e.data.sessionFile),
						agentKind(e.data.sessionFile) ?? "agent",
					);
				break;
			case "message": {
				const m = e.message;
				times.push(ms);
				if (m.role === "user" && !kind) {
					prompts++;
					acc.prompt(ms, project(cwd));
					const text = textOf(m.content).trim();
					if (!firstPrompt) firstPrompt = text;
					const slash = text.match(/^\/[\w-]+/)?.[0];
					if (slash) inc(acc.slash, slash);
				} else if (m.role === "assistant") {
					acc.reply(ms, m.provider ?? "unknown", m.model ?? "unknown");
					if (m.thinkingLevel) inc(acc.thinking, m.thinkingLevel);
					if (m.stopReason === "aborted") acc.aborted++;
					if (m.stopReason === "error") acc.apiErrors++;
					for (const block of m.content ?? [])
						if (block?.type === "toolCall")
							acc.tool(block.name ?? "unknown", block.arguments?.command);
				} else if (m.role === "toolResult" && m.isError) {
					acc.toolErrors++;
				}
				break;
			}
		}
	}

	if (!counted) return;
	if (kind) {
		acc.agentFiles.set(basename(file), kind);
		acc.agentCost += cost;
		acc.cost += cost;
		return;
	}
	acc.cost += cost;
	if (prompts)
		acc.sessions.push({
			name: name || title(firstPrompt),
			project: project(cwd),
			prompts,
			activeMs: activeMs(times),
			cost,
		});
}

async function readClaudeSession(acc: Acc, file: string): Promise<void> {
	const isAgentFile = file.includes(`${sep}subagents${sep}`);
	const seenReplies = new Set<string>();
	let cwd: string | undefined;
	let name = "";
	let firstPrompt = "";
	let prompts = 0;
	let cost = 0;
	let counted = false;
	const times: number[] = [];

	for await (const e of entries(file)) {
		if (e.type === "custom-title" && e.customTitle) name = e.customTitle;
		if (e.type === "cost-state")
			cost = Math.max(cost, Number(e.totalCostUSD) || 0);
		if (e.type !== "user" && e.type !== "assistant") continue;
		const ms = Date.parse(e.timestamp);
		if (!acc.inPeriod(ms)) continue;
		if (!counted) {
			counted = true;
			acc.sources.claudeCode++;
		}
		cwd ??= e.cwd;
		times.push(ms);
		const m = e.message ?? {};
		const agent = isAgentFile || e.isSidechain === true;

		if (e.type === "assistant") {
			// Claude Code writes one entry per content block, each repeating the message's usage.
			if (m.id && !seenReplies.has(m.id)) {
				seenReplies.add(m.id);
				acc.reply(ms, "anthropic", m.model ?? "unknown");
				const u = m.usage ?? {};
				acc.usage(
					u.input_tokens ?? 0,
					u.output_tokens ?? 0,
					u.cache_read_input_tokens ?? 0,
					u.cache_creation_input_tokens ?? 0,
				);
			}
			for (const block of Array.isArray(m.content) ? m.content : [])
				if (block?.type === "tool_use")
					acc.tool(block.name ?? "unknown", block.input?.command);
			continue;
		}

		const blocks = Array.isArray(m.content) ? m.content : [];
		for (const block of blocks)
			if (block?.type === "tool_result" && block.is_error) acc.toolErrors++;
		if (agent || e.isMeta || blocks.some((b) => b?.type === "tool_result"))
			continue;
		if (e.origin?.kind && e.origin.kind !== "human") continue;
		const text = textOf(m.content).trim();
		const slash = text.match(/<command-name>(\/[\w-]+)<\/command-name>/)?.[1];
		if (slash) inc(acc.slash, slash);
		if (!text || text.startsWith("<")) continue;
		prompts++;
		acc.prompt(ms, project(e.cwd ?? cwd));
		if (!firstPrompt) firstPrompt = text;
	}

	if (!counted) return;
	acc.cost += cost;
	if (isAgentFile) {
		acc.agentFiles.set(basename(file), "claude-code-agent");
		acc.agentCost += cost;
	} else if (prompts) {
		acc.sessions.push({
			name: name || title(firstPrompt),
			project: project(cwd),
			prompts,
			activeMs: activeMs(times),
			cost,
		});
	}
}

export async function collectStats(opts: {
	piDir: string;
	claudeDir: string;
	label: string;
	start: number;
	end: number;
}): Promise<Stats> {
	const acc = new Acc(opts.start, opts.end);
	for (const file of await jsonlFiles(opts.piDir, opts.start))
		await readPiSession(acc, file);
	for (const file of await jsonlFiles(opts.claudeDir, opts.start))
		await readClaudeSession(acc, file);
	return finish(acc, opts.label);
}

function longestStreak(days: string[]): Stats["streak"] {
	let best = { days: 0, from: "", to: "" };
	let run = 0;
	let from = "";
	let prev = "";
	for (const day of [...days].sort()) {
		const [y, m, d] = prev.split("-").map(Number);
		const next = prev ? dayKey(new Date(y, m - 1, d + 1).getTime()) : "";
		run = day === next ? run + 1 : 1;
		if (run === 1) from = day;
		if (run > best.days) best = { days: run, from, to: day };
		prev = day;
	}
	return best;
}

/** Tool name prefixes shared by two or more tools, e.g. `k8s_logs` + `k8s_pods` → `k8s`. */
function toolFamilies(tools: Map<string, number>): Counts {
	const families = new Map<string, Map<string, number>>();
	for (const [tool, n] of tools) {
		const prefix = tool.match(/^(mcp__[^_]+|[a-z0-9]+)_/)?.[1];
		if (!prefix) continue;
		const members = families.get(prefix) ?? new Map<string, number>();
		members.set(tool, n);
		families.set(prefix, members);
	}
	const totals = new Map<string, number>();
	for (const [prefix, members] of families)
		if (members.size > 1)
			totals.set(
				prefix,
				[...members.values()].reduce((a, b) => a + b, 0),
			);
	return sorted(totals, 8);
}

function pickPersona(s: Omit<Stats, "persona" | "badges">): {
	persona: Stats["persona"];
	badges: string[];
} {
	const share = (n: number, of: number) => (of ? n / of : 0);
	const night = s.hours
		.slice(22)
		.concat(s.hours.slice(0, 5))
		.reduce((a, b) => a + b, 0);
	const weekend = s.weekdays[5] + s.weekdays[6];
	const agents = s.agents.reduce((a, [, n]) => a + n, 0);
	const deepThinking = s.thinking
		.filter(([level]) => ["high", "xhigh", "max"].includes(level))
		.reduce((a, [, n]) => a + n, 0);
	const rules: [boolean, string, string][] = [
		[
			agents > s.sessions && agents > 10,
			"The Conductor",
			`You spawned ${agents.toLocaleString("en-US")} subagents — more agents than sessions. You don't code, you orchestrate.`,
		],
		[
			share(night, s.prompts) > 0.25,
			"Night Owl",
			"A quarter of your prompts landed between 22:00 and 05:00.",
		],
		[
			share(s.tools.find(([t]) => t === "bash")?.[1] ?? 0, s.toolCalls) > 0.5,
			"Shell Whisperer",
			"More than half of all tool calls were bash. The terminal is home.",
		],
		[
			s.modelSwitches > s.sessions && s.modelSwitches > 10,
			"Model Hopper",
			`${s.modelSwitches} model switches. Loyalty is for the weak.`,
		],
		[
			share(deepThinking, s.replies) > 0.5,
			"Deep Thinker",
			"Most replies ran with high thinking or more. You like your answers well-considered.",
		],
		[
			share(s.projects[0]?.[1] ?? 0, s.prompts) > 0.6,
			"One-Repo Loyalist",
			`${s.projects[0]?.[0]} got most of your attention.`,
		],
		[
			share(weekend, s.prompts) > 0.2,
			"Weekend Warrior",
			"Over a fifth of your prompts were sent on a weekend.",
		],
	];
	const matched = rules.filter(([hit]) => hit);
	const [, title, line] = matched[0] ?? [
		true,
		"Steady Shipper",
		"No drama, just prompts, tools and merged code.",
	];
	return { persona: { title, line }, badges: matched.map(([, t]) => t) };
}

function finish(acc: Acc, label: string): Stats {
	const agents = new Map<string, number>();
	for (const kind of acc.agentFiles.values()) inc(agents, kind);
	const shown = new Set<SessionRecord>();
	const by = (key: "activeMs" | "prompts" | "cost") => {
		const best = acc.sessions
			.filter((s) => !shown.has(s))
			.sort((a, b) => b[key] - a[key])[0];
		if (best) shown.add(best);
		return best;
	};
	const days = Object.fromEntries(acc.days);
	const base = {
		label,
		start: acc.start,
		end: acc.end,
		sources: acc.sources,
		sessions: acc.sessions.length,
		prompts: acc.prompts,
		activeMs: acc.sessions.reduce((a, s) => a + s.activeMs, 0),
		days,
		hours: acc.hours,
		weekdays: acc.weekdays,
		streak: longestStreak(Object.keys(days)),
		busiestDay: sorted(acc.days, 1)[0],
		tokens: acc.tokens,
		cost: acc.cost,
		agentCost: acc.agentCost,
		replies: acc.replies,
		providers: sorted(acc.providers),
		models: sorted(acc.models),
		modelByMonth: [...acc.monthModels]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([month, m]): [string, string] => [month, sorted(m, 1)[0][0]]),
		projects: sorted(acc.projects, 8),
		toolCalls: acc.toolCalls,
		toolErrors: acc.toolErrors,
		tools: sorted(acc.tools),
		toolFamilies: toolFamilies(acc.tools),
		bash: sorted(acc.bash),
		thinking: sorted(acc.thinking),
		slashCommands: sorted(acc.slash, 8),
		agents: sorted(agents),
		modelSwitches: acc.modelSwitches,
		aborted: acc.aborted,
		apiErrors: acc.apiErrors,
		compactions: acc.compactions,
		contextEdits: acc.contextEdits,
		branchSummaries: acc.branchSummaries,
		cacheWarms: acc.cacheWarms,
		longest: by("activeMs"),
		priciest: by("cost"),
		chattiest: by("prompts"),
	};
	return { ...base, ...pickPersona(base) };
}
