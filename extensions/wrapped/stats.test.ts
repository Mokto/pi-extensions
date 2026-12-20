import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderHtml } from "./render.ts";
import { agentKind, bashHead, collectStats, parsePeriod } from "./stats.ts";

const jsonl = (...rows: object[]) =>
	rows.map((r) => JSON.stringify(r)).join("\n");
const at = (minute: number) =>
	new Date(Date.UTC(2026, 5, 1, 10, minute)).toISOString();
const usage = (cost: number) => ({
	input: 10,
	output: 5,
	cacheRead: 100,
	cacheWrite: 0,
	cost: { total: cost },
});

test("bashHead skips cd, export and env prefixes", () => {
	assert.equal(bashHead("cd ~/Repo/x && rg foo | head"), "rg");
	assert.equal(bashHead("export A=1; FOO=bar /usr/bin/git status"), "git");
	assert.equal(bashHead("cd /tmp"), "");
});

test("agentKind tells interactive files from subagent files", () => {
	assert.equal(agentKind("/s/2026-06-01T10-00-00-000Z_abc.jsonl"), undefined);
	assert.equal(agentKind("/s/scout-019f930b-9fd4-7d89.jsonl"), "scout");
	assert.equal(agentKind("/s/audit-complexity-019f930b-9fd4.jsonl"), "audit");
});

test("parsePeriod", () => {
	const now = new Date(2026, 11, 8);
	assert.equal(parsePeriod("", now).label, "2026");
	assert.equal(parsePeriod("30d", now).slug, "last-30d");
	assert.throws(() => parsePeriod("yesterday", now));
});

test("collectStats reads pi and Claude Code sessions", async () => {
	const root = mkdtempSync(join(tmpdir(), "wrapped-"));
	const piDir = join(root, "pi", "--repo--");
	const claudeDir = join(root, "claude", "-repo");
	mkdirSync(piDir, { recursive: true });
	mkdirSync(claudeDir, { recursive: true });

	writeFileSync(
		join(piDir, "2026-06-01T10-00-00-000Z_s1.jsonl"),
		jsonl(
			{ type: "session", cwd: "/home/me/platform", timestamp: at(0) },
			{ type: "session_info", name: "Fix login", timestamp: at(0) },
			{ type: "model_change", provider: "openai", timestamp: at(0) },
			{
				type: "message",
				timestamp: at(0),
				message: { role: "user", content: "/ship it" },
			},
			{
				type: "message",
				timestamp: at(10),
				message: {
					role: "assistant",
					provider: "openai",
					model: "gpt-6",
					thinkingLevel: "high",
					usage: usage(1),
					content: [
						{
							type: "toolCall",
							name: "bash",
							arguments: { command: "cd x && git diff" },
						},
					],
				},
			},
			{
				type: "message",
				timestamp: at(11),
				message: { role: "toolResult", isError: true },
			},
			{
				type: "custom",
				customType: "subagent_session",
				timestamp: at(12),
				data: { sessionFile: "/gone/scout-019f-aaaa.jsonl" },
			},
			// Two hours idle: must not count as hands-on time.
			{
				type: "message",
				timestamp: at(140),
				message: { role: "user", content: "again" },
			},
			// Outside the period.
			{
				type: "message",
				timestamp: "2025-01-01T00:00:00.000Z",
				message: { role: "user", content: "old" },
			},
		),
	);
	writeFileSync(
		join(piDir, "scout-019f-bbbb.jsonl"),
		jsonl(
			{ type: "session", cwd: "/home/me/platform", timestamp: at(0) },
			{
				type: "message",
				timestamp: at(1),
				message: { role: "user", content: "investigate" },
			},
			{
				type: "message",
				timestamp: at(2),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-x",
					usage: usage(2),
					content: [],
				},
			},
		),
	);
	const reply = {
		id: "msg_1",
		model: "claude-x",
		usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 },
	};
	writeFileSync(
		join(claudeDir, "c1.jsonl"),
		jsonl(
			{
				type: "user",
				cwd: "/home/me/data-pipeline",
				timestamp: at(20),
				message: { role: "user", content: "hello" },
			},
			{
				type: "assistant",
				timestamp: at(21),
				message: { ...reply, content: [{ type: "thinking" }] },
			},
			{
				type: "assistant",
				timestamp: at(21),
				message: {
					...reply,
					content: [
						{ type: "tool_use", name: "Bash", input: { command: "ls" } },
					],
				},
			},
			{ type: "cost-state", totalCostUSD: 0.5 },
		),
	);

	const s = await collectStats({
		piDir: join(root, "pi"),
		claudeDir: join(root, "claude"),
		...parsePeriod("2026", new Date(2026, 11, 8)),
	});

	assert.equal(s.sessions, 2);
	assert.equal(s.prompts, 3, "subagent and out-of-period prompts excluded");
	assert.deepEqual(s.agents, [["scout", 2]]);
	assert.equal(s.agentCost, 2);
	assert.equal(s.cost, 3.5);
	assert.equal(s.longest?.name, "Fix login");
	assert.equal(s.longest?.activeMs, 11 * 60_000);
	assert.equal(s.replies, 3, "Claude Code blocks of one message count once");
	assert.equal(s.tokens.total, 2 * 115 + 6);
	assert.deepEqual(s.bash, [
		["git", 1],
		["ls", 1],
	]);
	assert.deepEqual(s.tools, [["bash", 2]]);
	assert.equal(s.toolErrors, 1);
	assert.deepEqual(s.slashCommands, [["/ship", 1]]);
	assert.equal(s.modelSwitches, 1);
	assert.deepEqual(s.providers[0], ["anthropic", 2]);
	assert.deepEqual(s.projects, [
		["platform", 2],
		["data-pipeline", 1],
	]);
	assert.match(renderHtml(s), /Fix login/);
});
