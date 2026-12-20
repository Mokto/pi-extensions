// v2-specific: synthesis prompt assembly and severity-first report shape.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { getDiff, resolveBase } from "./git-diff.ts";
import { loadReviewed, saveReviewed } from "./incremental.ts";
import { memoryPath } from "./memory.ts";
import {
	AUDIT_TOOL_CONFIG,
	buildSynthesisPrompt,
	formatRawFindingsBySeverity,
	formatSeverityReport,
	lensRun,
	OPUS_MODEL,
	parseSynthesisOutput,
	presentReport,
	resolveLensModel,
	resolveSynthesisModel,
	runAuditTool,
	startSessionRelay,
	synthesisRun,
} from "./pipeline.ts";
import type { Finding, Lens, SynthesisOutput } from "./schema.ts";

test("buildSynthesisPrompt: no briefing section, lists every diff page and each lens's findings file with its ids", () => {
	const prompt = buildSynthesisPrompt(
		["/tmp/run-p1.diff", "/tmp/run-p2.diff"],
		[
			{
				lens: "security",
				path: "/tmp/run-findings-security.json",
				ids: ["sec-1", "sec-2"],
			},
		],
	);

	assert.doesNotMatch(prompt, /[Bb]riefing/); // no briefing concept: cold, diff-only
	assert.match(
		prompt,
		/2 pages[\s\S]*\/tmp\/run-p1\.diff[\s\S]*\/tmp\/run-p2\.diff/,
	);
	assert.match(
		prompt,
		/- security: `\/tmp\/run-findings-security\.json` \(sec-1, sec-2\)/,
	);
	assert.doesNotMatch(prompt, /biome/i);
});

test("resolveSynthesisModel: swaps to the synthesis Anthropic model, never a different provider", () => {
	assert.equal(
		resolveSynthesisModel("anthropic/claude-sonnet-5-5"),
		"anthropic/claude-sonnet-5-5",
	);
	assert.equal(resolveSynthesisModel("openai/gpt-5"), "openai/gpt-5");
	assert.equal(
		resolveSynthesisModel("deepseek/deepseek-v4-flash"),
		"deepseek/deepseek-v4-flash",
	);
});

test("formatSeverityReport: verdict first, with separate paragraphs for the consequence, fix and context", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "audit links ")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "nested"));
	writeFileSync(join(root, "nested/b [draft]&amp;#.ts"), "");
	writeFileSync(join(root, "a.ts"), "");
	const targetRoot = root.replaceAll(" ", "%20");
	const findings: Finding[] = [
		{
			id: "sec-1",
			lens: "security",
			kind: "issue",
			severity: "major",
			file: "a.ts",
			title: "SQL built from user input",
			plain: "plain sec",
			recommendation: "parameterize it",
			detail: "unparameterized query",
		},
		{
			id: "rob-1",
			lens: "robustness",
			kind: "issue",
			severity: "critical",
			file: "nested/b [draft]&amp;#.ts",
			line: 10,
			plain: "plain rob",
			recommendation: "lens rec",
			detail: "null deref",
			diffOnly: true,
		},
	];
	const byLens = new Map<Lens, Finding[]>([
		["security", [findings[0]]],
		["robustness", [findings[1]]],
	]);
	const synthesis: SynthesisOutput = {
		entries: [
			{
				id: "sec-1",
				verdict: "accepted",
				note: "only reachable from the admin route",
			},
			{
				id: "rob-1",
				verdict: "accepted",
				recommendation: "add a null check",
				note: "Not verified: whether the caller can pass a null value.",
			},
		],
		nonObvious: [],
	};

	const report = formatSeverityReport(
		byLens,
		synthesis,
		"",
		"Audit",
		false,
		root,
	).summary;
	assert.ok(report.startsWith("# Audit: 1 blocker · 1 should fix\n"));
	assert.doesNotMatch(report, /_Also:/, "zero counts stay hidden");
	const criticalIdx = report.indexOf("## Blocks merge");
	const majorIdx = report.indexOf("## Should fix");
	assert.ok(
		criticalIdx >= 0 && majorIdx > criticalIdx,
		"Critical section must come before Major",
	);
	assert.ok(
		report.includes(
			`[b \\[draft\\]\\&amp;\\#.ts:10](<${targetRoot}/nested/b%20[draft]%26amp;%23.ts#L10>)\n\nplain rob\n\n**Fix:** add a null check\n\n_Not verified: whether the caller can pass a null value._`,
		),
		report,
	);
	assert.ok(
		report.includes(
			`**SQL built from user input** · [a.ts](<${targetRoot}/a.ts>)\n\nplain sec\n\n**Fix:** parameterize it\n\n_Context: only reachable from the admin route_`,
		),
		report,
	);
	assert.doesNotMatch(
		report,
		/###|· inferred|Robustness 1|Security 1|lens rec|## Review notes/,
	);
});

test("formatSeverityReport: links show only enough path to distinguish matching filenames", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "audit-link-labels-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const paths = [
		"src/a/index.ts",
		"test/a/index.ts",
		"lib/other/index.ts",
		"lib/other/unique.ts",
		"lib/other/unique.ts",
		"docs/unique.ts",
	];
	const findings: Finding[] = paths.map((file, i) => ({
		id: `corr-${i + 1}`,
		lens: "correctness",
		kind: "issue",
		severity: "major",
		file,
		line: 42,
		plain: "Example",
		detail: "Details",
	}));
	for (const file of paths) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), "");
	}
	const report = formatSeverityReport(
		new Map([["correctness", findings]]),
		{
			entries: findings.map((finding) =>
				finding.file.startsWith("docs/")
					? { id: finding.id, verdict: "dismissed", note: "Not applicable" }
					: { id: finding.id, verdict: "accepted" },
			),
			nonObvious: [],
		},
		"",
		"Audit",
		false,
		root,
	).summary;
	assert.deepEqual(
		[...report.matchAll(/\[([^\]]+)\]\(/g)].map((match) => match[1]),
		[
			"src/a/index.ts:42",
			"test/a/index.ts:42",
			"other/index.ts:42",
			"unique.ts:42",
			"unique.ts:42",
		],
	);
	assert.ok(
		report.includes(`[other/index.ts:42](<${root}/lib/other/index.ts#L42>)`),
	);
});

test("formatSeverityReport: carried-forward findings and dismissals appear separately in history, not in the visible report", () => {
	const finding: Finding = {
		id: "comp-1",
		lens: "complexity",
		kind: "issue",
		severity: "minor",
		file: "c.ts",
		title: "Nested ternaries",
		plain: "looks complex",
		detail: "actually fine",
	};
	const synthesis: SynthesisOutput = {
		entries: [
			{
				id: "comp-1",
				verdict: "dismissed",
				note: "not actually an issue",
			},
			{
				id: "comp-2",
				verdict: "dismissed",
				note: "Held back earlier: changes visible copy",
			},
		],
		nonObvious: [],
	};
	const report = formatSeverityReport(
		new Map([
			[
				"complexity" as Lens,
				[finding, { ...finding, id: "comp-2", title: "Changes copy" }],
			],
		]),
		synthesis,
	);
	assert.doesNotMatch(
		report.summary,
		/## Optional|not actually an issue|changes visible copy/,
	);
	assert.match(
		report.summary,
		/^# Audit: no blockers\n\n_Also: 1 carried forward · 1 dismissed_/,
	);
	assert.match(
		report.history ?? "",
		/### Dismissed\n- \*\*Complexity 1 · Nested ternaries\*\* — not actually an issue/,
	);
	assert.match(
		report.history ?? "",
		/### Carried forward\n- \*\*Complexity 2 · Changes copy\*\* — changes visible copy/,
	);
	const noNote = formatSeverityReport(
		new Map([
			[
				"complexity" as Lens,
				[{ ...finding, plain: "line one\n## Fake heading" }],
			],
		]),
		{
			entries: [{ id: "comp-1", verdict: "dismissed" }],
			nonObvious: [],
		},
	);
	assert.match(
		noNote.history ?? "",
		/- \*\*Complexity 1 · Nested ternaries\*\* — line one ## Fake heading/,
	);
});

test("formatSeverityReport: a contradiction links to the code even without a resolution", (t) => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "audit-contradiction-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "e.ts"), "");
	const base = {
		kind: "issue",
		severity: "major",
		file: "e.ts",
		line: 3,
		detail: "d",
	} as const;
	const byLens = new Map<Lens, Finding[]>([
		[
			"performance",
			[{ ...base, id: "perf-1", lens: "performance", plain: "cache it" }],
		],
		[
			"robustness",
			[{ ...base, id: "rob-1", lens: "robustness", plain: "don't cache it" }],
		],
	]);
	const report = formatSeverityReport(
		byLens,
		{
			entries: [
				{
					id: "perf-1",
					verdict: "contradiction",
					contradiction: { with: "rob-1", plain: "staleness wins" } as never,
				},
				{
					id: "rob-1",
					verdict: "contradiction",
					contradiction: { with: "perf-1", plain: "staleness wins" } as never,
				},
			],
			nonObvious: [],
		},
		"",
		"Audit",
		false,
		root,
	).summary;
	assert.match(report, /^# Audit: no blockers · 1 contradiction\n/);
	assert.ok(
		report.includes(
			`### Performance 1 vs Robustness 1\n[e.ts:3](<${root}/e.ts#L3>)\n\nstaleness wins`,
		),
		report,
	);
	assert.doesNotMatch(report, /Resolution/);
	assert.equal(report.match(/ vs /g)?.length, 1);
});

test("formatRawFindingsBySeverity: checker failure keeps findings but makes no verdict", () => {
	const findings: Finding[] = [
		{
			id: "perf-1",
			lens: "performance",
			kind: "issue",
			severity: "minor",
			file: "d.ts",
			title: "Query per row",
			plain: "n+1 query",
			detail: "loop calls db",
		},
	];
	const out = formatRawFindingsBySeverity(
		new Map([["performance" as Lens, findings]]),
	).summary;
	assert.match(out, /^## Unchecked findings$/m);
	assert.match(out, /the reviewer rated this minor/);
	assert.doesNotMatch(out, /^## Optional$/m);
	assert.match(out, /\*\*Query per row\*\* · `d\.ts`\n\nn\+1 query/);
	assert.doesNotMatch(out, /Dismissed/);
	const withWarning = formatRawFindingsBySeverity(
		new Map([["performance" as Lens, findings]]),
		"_Synthesis failed._\n\n",
	).summary;
	assert.ok(
		withWarning.startsWith(
			"# Incomplete audit: checker didn’t complete its review\n\n_Synthesis failed._\n",
		),
		"headline explains the failure without a blocker verdict",
	);
	assert.doesNotMatch(withWarning, /no blockers/);
});

test("formatSeverityReport: malformed and outside paths stay unlinked, including symlinks", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-symlink-paths-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	mkdirSync(root);
	writeFileSync(join(dir, "outside.txt"), "");
	symlinkSync(join(dir, "outside.txt"), join(root, "alias.ts"));
	const finding: Finding = {
		id: "sec-1",
		lens: "security",
		kind: "issue",
		severity: "minor",
		file: "a.ts`\n## Fake heading",
		plain: "p",
		detail: "d",
	};
	const report = formatSeverityReport(
		new Map([["security" as Lens, [finding]]]),
		{
			entries: [{ id: "sec-1", verdict: "accepted" }],
			nonObvious: [],
		},
	).summary;
	assert.match(report, /`a\.ts ## Fake heading`\n/);
	assert.doesNotMatch(report, /^## Fake heading/m);

	for (const file of ["../outside.txt", "alias.ts"]) {
		const outside = formatSeverityReport(
			new Map([["security", [{ ...finding, file, line: 42 }]]]),
			{ entries: [{ id: "sec-1", verdict: "accepted" }], nonObvious: [] },
			"",
			"Audit",
			false,
			root,
		).summary;
		assert.match(outside, /^Location outside checkout$/m);
		assert.doesNotMatch(outside, /\]\(|outside\.txt|alias\.ts/);
	}

	const viaLineAndContradiction = formatSeverityReport(
		new Map([
			[
				"security" as Lens,
				[{ ...finding, file: "a.ts", line: "4\n## Fake line" as never }],
			],
		]),
		{
			entries: [
				{
					id: "sec-1",
					verdict: "contradiction",
					contradiction: { with: "ghost\n## Fake id", plain: "p" } as never,
				},
			],
			nonObvious: [],
		},
	).summary;
	assert.match(
		viaLineAndContradiction,
		/### Security 1 vs ghost ## Fake id\n`a\.ts`\n/,
	);
	assert.doesNotMatch(viaLineAndContradiction, /^## Fake/m);
});

test("formatSeverityReport: praise keeps its label and links to the source", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "audit-praise-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "f.ts"), "");
	const praise = (id: string, lens: Lens): Finding => ({
		id,
		lens,
		kind: "praise",
		file: "f.ts",
		title: "One shared formatter",
		plain: "p",
		detail: "d",
	});
	const report = formatSeverityReport(
		new Map<Lens, Finding[]>([
			["complexity", [praise("comp-1", "complexity")]],
			["consistency", [praise("cons-1", "consistency")]],
		]),
		{
			entries: [
				{ id: "comp-1", verdict: "accepted" },
				{
					id: "cons-1",
					verdict: "dismissed",
					note: "Duplicate of Complexity 1.",
				},
			],
			nonObvious: [],
		},
		"",
		"Audit",
		false,
		root,
	).summary;
	assert.ok(
		report.includes(
			`## Praise\n\n- **Complexity 1 · One shared formatter** [f.ts](<${root}/f.ts>) — p`,
		),
		report,
	);
});

test("startSessionRelay: relays a lens's own tool calls under a namespaced id, prefixes the tool name with the lens", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-relay-test-"));
	const sessionPath = join(dir, "lens.jsonl");
	try {
		const updates: Record<string, unknown>[] = [];
		const relay = startSessionRelay("robustness", sessionPath, (partial) => {
			updates.push(partial.details as Record<string, unknown>);
		});

		writeFileSync(
			sessionPath,
			[
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call_1",
								name: "read",
								arguments: { path: "a.ts" },
							},
						],
					},
				}),
				JSON.stringify({
					type: "message",
					message: { role: "toolResult", toolCallId: "call_1", content: [] },
				}),
				"",
			].join("\n"),
		);

		await relay.stop();

		const inProgress = updates.find(
			(u) =>
				(u._subagent_tool_call as Record<string, unknown> | undefined)
					?.status === "in_progress",
		)?._subagent_tool_call as Record<string, unknown>;
		const completed = updates.find(
			(u) =>
				(u._subagent_tool_call as Record<string, unknown> | undefined)
					?.status === "completed",
		)?._subagent_tool_call as Record<string, unknown>;

		assert.ok(inProgress, "expected an in_progress relay event");
		assert.equal(inProgress.id, "robustness:call_1");
		// Prefixed so pi-acp's toolVerb() falls to its snake_case -> Title Case
		// default branch and renders "Robustness Read" instead of a bare "Read".
		assert.equal(inProgress.name, "robustness_read");
		assert.ok(completed, "expected a completed relay event");
		assert.equal(completed.id, "robustness:call_1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startSessionRelay: collapses the shared boilerplate-path read to a bare lens name, leaves other calls detailed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-relay-test-"));
	const sessionPath = join(dir, "lens.jsonl");
	const diffPath = join(dir, "diff.txt");
	try {
		const updates: Record<string, unknown>[] = [];
		const relay = startSessionRelay(
			"complexity",
			sessionPath,
			(partial) => updates.push(partial.details as Record<string, unknown>),
			[diffPath],
		);

		writeFileSync(
			sessionPath,
			[
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call_1",
								name: "read",
								arguments: { path: diffPath },
							},
							{
								type: "toolCall",
								id: "call_2",
								name: "grep",
								arguments: { pattern: "foo", path: "src/a.ts" },
							},
						],
					},
				}),
				"",
			].join("\n"),
		);

		await relay.stop();

		const calls = updates
			.map((u) => u._subagent_tool_call as Record<string, unknown>)
			.filter((c) => c.status === "in_progress");
		const diffRead = calls.find((c) => c.id === "complexity:call_1");
		const grepCall = calls.find((c) => c.id === "complexity:call_2");

		// The shared diff read: bare lens name, empty args — pi-acp's toToolTitle()
		// only appends a path when args.path/args.file_path is present, so this
		// renders as just "Complexity", not "Complexity Read diff.txt".
		assert.equal(diffRead?.name, "complexity");
		assert.deepEqual(diffRead?.args, {});
		// Any other call a lens makes on its own stays fully detailed.
		assert.equal(grepCall?.name, "complexity_grep");
		assert.deepEqual(grepCall?.args, { pattern: "foo", path: "src/a.ts" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("audit tool is registered defaultActive: false — zero standing token cost until armed", () => {
	assert.equal(AUDIT_TOOL_CONFIG.name, "audit");
	assert.equal(
		AUDIT_TOOL_CONFIG.defaultActive,
		false,
		"audit must stay out of the active tool set until the /audit command arms it",
	);
});

test("presentReport: shows the report directly and tells the agent not to repeat it", () => {
	const shown: string[] = [];
	const report = { summary: "REPORT", history: "## Finding history\nHISTORY" };
	const agentText = presentReport(report, (t) => shown.push(t));
	assert.equal(shown.length, 1);
	assert.match(shown[0], /^_Generated by AI reviewers/);
	assert.ok(shown[0].endsWith("REPORT"));
	assert.match(agentText, /already been shown to the user/);
	assert.doesNotMatch(shown[0], /HISTORY/);
	assert.ok(agentText.endsWith("HISTORY"));

	const fallback = presentReport(report);
	assert.match(fallback, /Present the audit report below/);
	assert.match(fallback, /Omit Run details and Finding history/);
	assert.ok(fallback.endsWith("HISTORY"));
});

test("presentReport: a /audit --fix round acts on the report instead of asking, and the last round says to stop", () => {
	const shown: string[] = [];
	const mid = presentReport({ summary: "REPORT" }, (t) => shown.push(t), {
		round: 1,
		max: 3,
	});
	assert.equal(shown.length, 1);
	assert.match(mid, /Round 1 of 3 of \/audit --fix/);
	assert.doesNotMatch(mid, /ask which|last round/);
	assert.ok(mid.endsWith("REPORT"));

	const last = presentReport({ summary: "REPORT" }, undefined, {
		round: 3,
		max: 3,
	});
	assert.match(last, /last round.*resolve the held-back findings/);
});

test("incomplete audit reports name their coverage gap before asking for any action", () => {
	const report = formatSeverityReport(
		new Map(),
		{ entries: [], nonObvious: [] },
		"Consistency read 1 of 5 pages.",
		"Audit",
		true,
	);
	assert.match(report.summary, /^# Incomplete audit\n/);
	assert.doesNotMatch(report.summary, /no blockers/);
	const text = presentReport(report, undefined, { round: 1, max: 3 }, "stop");
	assert.match(text, /Don't fix findings from this report or call audit again/);
	assert.match(text, /Consistency read 1 of 5 pages/);
});

test("parseSynthesisOutput rejects malformed and duplicate verdicts", () => {
	assert.equal(parseSynthesisOutput({ entries: [null] }), undefined);
	assert.equal(
		parseSynthesisOutput({ entries: [{ id: "corr-1" }] }),
		undefined,
	);
	assert.equal(
		parseSynthesisOutput({
			entries: [{ id: "corr-1", verdict: "contradiction" }],
		}),
		undefined,
	);
	const entry = { id: "corr-1", verdict: "accepted" };
	assert.equal(parseSynthesisOutput({ entries: [entry, entry] }), undefined);
	assert.deepEqual(parseSynthesisOutput({ entries: [entry] }), {
		entries: [entry],
		nonObvious: [],
	});
});

test("parseSynthesisOutput requires a reason for every dismissal", () => {
	const entry = { id: "corr-1", verdict: "dismissed" };
	assert.equal(parseSynthesisOutput({ entries: [entry] }), undefined);
	assert.equal(
		parseSynthesisOutput({ entries: [{ ...entry, note: " \n " }] }),
		undefined,
	);
	assert.ok(
		parseSynthesisOutput({
			entries: [{ ...entry, note: "The caller validates it." }],
		}),
	);
});

test("parseSynthesisOutput requires contradictions between known findings from different lenses", () => {
	const entry = (id: string, withId: string) => ({
		id,
		verdict: "contradiction",
		contradiction: {
			with: withId,
			plain: "The first claim wins",
		},
	});
	const left = entry("corr-1", "rob-1");
	const right = entry("rob-1", "corr-1");
	const lenses = new Map<string, Lens>([
		["corr-1", "correctness"],
		["rob-1", "robustness"],
	]);
	const parsed = parseSynthesisOutput({ entries: [left, right] }, lenses);
	assert.deepEqual(
		parsed?.entries.map((item) => item.id),
		["corr-1", "rob-1"],
	);
	assert.equal(parsed?.entries[0]?.contradiction?.resolution, "");
	assert.equal(parseSynthesisOutput({ entries: [left] }, lenses), undefined);
	assert.equal(
		parseSynthesisOutput(
			{ entries: [left, right] },
			new Map([["corr-1", "correctness"]]),
		),
		undefined,
	);
	assert.equal(
		parseSynthesisOutput(
			{ entries: [left, right] },
			new Map([
				["corr-1", "correctness"],
				["rob-1", "correctness"],
			]),
		),
		undefined,
	);
});

test("only complete reports update the baseline, and a dropped file forces full re-review", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-checker-test-"));
	const repo = join(dir, "repo");
	const savedPath = process.env.PATH;
	let reviewed = "";
	let declined = "";
	try {
		mkdirSync(repo);
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
		const base = await resolveBase(repo);
		reviewed = await memoryPath(repo, "reviewed", base.from);
		declined = await memoryPath(repo);
		const issue = {
			id: "corr-1",
			kind: "issue",
			severity: "critical",
			file: "a.ts",
			plain: "Finding",
			detail: "Reason",
		};
		const accepted = { id: issue.id, verdict: "accepted" };
		const cases = {
			"skip-verdict": {
				findings: [issue],
				entries: [],
				expected: /## Unchecked findings/,
			},
			"skip-file": {
				findings: [issue],
				entries: [accepted],
				partialRead: true,
				expected: /fully read 0 of 1 findings files/,
			},
			"skip-checker": {
				findings: [issue],
				entries: [null],
				expected: /^# Incomplete audit: checker didn’t complete its review$/m,
			},
			"skip-malformed": {
				findings: [{ ...issue, file: 42 }],
				entries: [],
				expected: /a finding has a missing or non-text file path/,
			},
			"skip-kind": {
				findings: [{ ...issue, kind: "praise" }],
				entries: [],
				expected: /a finding has an invalid kind or severity/,
			},
			"skip-numeric-description": {
				findings: [{ ...issue, plain: 42 }],
				entries: [],
				expected: /a finding has a missing or non-text description/,
			},
			"skip-blank-description": {
				findings: [{ ...issue, plain: " \n " }],
				entries: [],
				expected: /a finding has a missing or non-text description/,
			},
			"skip-no-description": {
				findings: [{ ...issue, plain: undefined, detail: undefined }],
				entries: [],
				expected: /a finding has a missing or non-text description/,
			},
		};
		writeFileSync(
			join(dir, "cases.json"),
			JSON.stringify({
				...cases,
				"render-error": { findings: [issue], entries: [accepted] },
				"snapshot-complete": {
					findings: [{ ...issue, file: "alias.ts" }],
					entries: [accepted],
					openSource: "a.ts",
				},
			}),
		);
		const child = join(dir, "child.cjs");
		writeFileSync(
			child,
			String.raw`const fs = require("node:fs");
const session = process.argv[process.argv.indexOf("--session") + 1];
fs.mkdirSync(require("node:path").dirname(session), { recursive: true });
const prompt = process.argv.at(-1);
const cases = require("./cases.json");
const fixture = cases[Object.keys(cases).find((key) => session.includes("-test-" + key + "-"))] ?? { findings: [], entries: [] };
const paths = [...prompt.matchAll(/\x60(\/[^\x60]+(?:\.diff|findings-[^\x60]+\.json))\x60/g)].map((match) => match[1]);
require("node:assert/strict").deepEqual(JSON.parse(process.env.AUDIT_INPUT_FILES), paths);
if (session.includes("synthesis") && fixture.openSource) paths.push(fixture.openSource);
for (const [i, path] of paths.entries()) {
	const toolCallId = String(i);
	const omit = fixture.partialRead && path.endsWith(".json");
	const content = omit ? "[" : fs.readFileSync(path, "utf8");
	for (const message of [
		{ role: "assistant", content: [{ type: "toolCall", name: "audit_read", id: toolCallId, arguments: { path } }] },
		{ role: "toolResult", toolName: "audit_read", toolCallId, content: [{ type: "text", text: content }] },
	]) fs.appendFileSync(session, JSON.stringify({ message }) + "\n");
}
const output = session.includes("synthesis") ? { entries: fixture.entries, nonObvious: [] }
  : session.includes("audit-correctness") ? fixture.findings : [];
console.log("\x60\x60\x60json\n" + JSON.stringify(output) + "\n\x60\x60\x60");
`,
		);
		writeFileSync(
			join(dir, "pi"),
			`#!/bin/sh\nexec "${process.execPath}" "${child}" "$@"\n`,
			{ mode: 0o700 },
		);
		process.env.PATH = `${dir}:/usr/bin:/bin`;
		for (const [scenario, { expected }] of Object.entries(cases)) {
			const out = await runAuditTool(
				undefined as never,
				repo,
				undefined,
				`test-${scenario}-${process.pid}`,
				undefined,
				undefined,
				undefined,
				{ fixRound: { round: 1, max: 3 } },
			);
			const text = (out.content[0] as { text: string }).text;
			assert.equal(out.details?.incomplete, true, text);
			assert.match(text, /^# Incomplete audit/m);
			assert.match(text, /Review input: 1 changed file/);
			assert.doesNotMatch(text, /Reviewed all/);
			assert.match(text, /Don't fix findings from this report/);
			assert.match(text, expected);
			if (scenario !== "skip-file")
				assert.doesNotMatch(text, /^## Blocks merge$/m);
			assert.doesNotMatch(text, /no blockers/);
			assert.equal(await loadReviewed(reviewed), undefined);
		}

		await assert.rejects(
			runAuditTool(
				undefined as never,
				repo,
				undefined,
				`test-render-error-${process.pid}`,
				undefined,
				undefined,
				undefined,
				{
					show: () => {
						throw new Error("show failed");
					},
				},
			),
			/show failed/,
		);
		assert.equal(await loadReviewed(reviewed), undefined);

		const before = (await getDiff(repo, undefined, base)).digests;
		assert.ok(before);
		await saveReviewed(reviewed, new Map([...before, ["gone.ts", "old hash"]]));
		const nested = join(repo, "nested");
		mkdirSync(nested);
		execFileSync("git", ["init", "-q"], { cwd: nested });
		writeFileSync(join(nested, "inner.ts"), "export const inner = 1;\n");
		const scopes: string[] = [];
		const shown: string[] = [];
		const labels: string[] = [];
		const run = () =>
			runAuditTool(
				undefined as never,
				repo,
				undefined,
				`test-baseline-${process.pid}`,
				undefined,
				(update) => {
					if (typeof update.details?._label === "string")
						labels.push(update.details._label);
				},
				undefined,
				{
					showScope: (scope) => scopes.push(scope),
					show: (text) => shown.push(text),
				},
			);
		const full = await run();
		assert.match(
			(full.content[0] as { text: string }).text,
			/Full re-review: a previously reviewed file dropped out/,
		);
		assert.deepEqual(await loadReviewed(reviewed), Object.fromEntries(before));
		assert.equal(full.details?.incomplete, false);
		assert.match(
			(full.content[0] as { text: string }).text,
			/Not reviewed: `nested\/` is a separate Git checkout/,
		);
		assert.match(
			scopes[0],
			/^Whole checkout · 1 file · Base: empty tree \(auto\) · (local|installed) Audit$/,
		);
		const progress = labels.find((label) =>
			label.startsWith("Running 6 lenses ("),
		);
		assert.ok(progress);
		assert.doesNotMatch(progress, /Whole checkout|empty tree/);
		assert.match(
			(full.content[0] as { text: string }).text,
			/## Run details[\s\S]*Audit source: (local checkout|installed copy) \("\/[^\n]+\/audit"\)/,
		);
		assert.doesNotMatch(
			shown[0],
			/## Run details|Audit source:|Whole checkout/,
		);

		const binary = join(repo, "image.dat");
		writeFileSync(binary, Buffer.from([0, 1, 2]));
		const unchangedWithMissingPatch = await run();
		assert.equal(unchangedWithMissingPatch.details?.incomplete, true);
		assert.match(
			(unchangedWithMissingPatch.content[0] as { text: string }).text,
			/Git didn't show a readable patch for `image\.dat`/,
		);
		assert.equal(scopes.length, 1);
		const incomplete = await runAuditTool(
			undefined as never,
			repo,
			undefined,
			`test-snapshot-complete-${process.pid}`,
			undefined,
			undefined,
			undefined,
			{ fixRound: { round: 1, max: 3 } },
		);
		assert.equal(incomplete.details?.incomplete, true);
		assert.match(
			(incomplete.content[0] as { text: string }).text,
			/Don't fix findings from this report/,
		);
		assert.deepEqual(await loadReviewed(reviewed), Object.fromEntries(before));
		const onlyMissing = await runAuditTool(
			undefined as never,
			repo,
			undefined,
			`test-binary-only-${process.pid}`,
			undefined,
			undefined,
			"image.dat",
		);
		assert.equal(onlyMissing.isError, true);
		assert.equal(onlyMissing.details?.incomplete, true);
		assert.match(
			(onlyMissing.content[0] as { text: string }).text,
			/Git didn't show a readable patch for `image\.dat`. Not reviewed. No reviewers ran./,
		);
		rmSync(binary);

		const weirdFile = join(repo, "b.ts\n\n## Fake heading");
		writeFileSync(weirdFile, "export const b = 2;\n");
		const partial = await run();
		const partialText = (partial.content[0] as { text: string }).text;
		assert.match(shown[1], /^# Re-audit: no blockers/m);
		assert.match(
			shown[1],
			/Recheck: 1 of 2 files · Earlier findings still stand on 1 other file/,
		);
		assert.doesNotMatch(shown[1], /b\.ts|Run details|Whole checkout/);
		assert.ok(
			partialText.includes(
				`Files in review input (repository-relative): ${JSON.stringify(["b.ts\n\n## Fake heading"])}`,
			),
		);
		assert.doesNotMatch(partialText, /^## Fake heading/m);
		assert.match(
			scopes[1],
			/^Whole checkout · 2 files · Base: empty tree \(auto\)/,
		);
		const lockfile = join(repo, "uv.lock");
		writeFileSync(lockfile, "generated\n");
		const unchanged = await run();
		assert.match(
			(unchanged.content[0] as { text: string }).text,
			/lockfile\/generated file\(s\) were not reviewed: `uv\.lock`/,
		);
		rmSync(lockfile);
		assert.match(
			(unchanged.content[0] as { text: string }).text,
			/Nothing changed.*Not reviewed: `nested\/` is a separate Git checkout/,
		);

		rmSync(join(repo, "a.ts"));
		rmSync(weirdFile);
		const nestedOnly = await run();
		assert.equal(nestedOnly.isError, true);
		assert.match(
			(nestedOnly.content[0] as { text: string }).text,
			/No diff to review in the outer checkout\. Not reviewed: `nested\/` is a separate Git checkout\. No reviewers ran/,
		);

		writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
		symlinkSync("a.ts", join(repo, "alias.ts"));
		execFileSync("git", ["add", "a.ts", "alias.ts"], { cwd: repo });
		const snapshot = await runAuditTool(
			undefined as never,
			repo,
			undefined,
			`test-snapshot-complete-${process.pid}`,
			undefined,
			undefined,
			".",
			{ snapshot: true },
		);
		const snapshotText = (snapshot.content[0] as { text: string }).text;
		assert.equal(snapshot.details?.incomplete, false);
		assert.match(
			snapshotText,
			/Present the full read-only report.*Don't fix findings/,
		);
		assert.match(snapshotText, /Snapshot: "\." \(tracked files only\)/);
		assert.match(snapshotText, /\[alias\.ts\]\(/);
		assert.doesNotMatch(snapshotText, /The checker opened the code for 0/);
	} finally {
		process.env.PATH = savedPath;
		rmSync(dir, { recursive: true, force: true });
		rmSync(reviewed, { force: true });
		rmSync(declined, { force: true });
	}
});

test("resolveLensModel: lenses leave the session's Opus for Sonnet, keep a non-Anthropic model, and AUDIT_LENS_MODEL overrides", () => {
	assert.equal(
		resolveLensModel("anthropic/claude-opus-5-5", undefined),
		"anthropic/claude-sonnet-5-5",
	);
	assert.equal(
		resolveLensModel("cursor/grok-4.7", undefined),
		"cursor/grok-4.7",
	);
	assert.equal(
		resolveLensModel("anthropic/claude-opus-5-5", "parent"),
		"anthropic/claude-opus-5-5",
	);
	assert.equal(
		resolveLensModel("anthropic/claude-opus-5-5", "anthropic/claude-haiku-4-5"),
		"anthropic/claude-haiku-4-5",
	);
});

test("formatSeverityReport: a finding the checker skipped still shows, marked unchecked, and the checker's severity overrides the lens's", () => {
	const base = { kind: "issue", file: "f.ts", detail: "d" } as const;
	const byLens = new Map<Lens, Finding[]>([
		[
			"correctness",
			[
				{
					...base,
					id: "corr-1",
					lens: "correctness",
					severity: "minor",
					title: "Saves the wrong user",
					plain: "p1",
				},
				{
					...base,
					id: "corr-2",
					lens: "correctness",
					severity: "major",
					title: "Skipped one",
					plain: "p2",
				},
			],
		],
	]);
	const report = formatSeverityReport(byLens, {
		entries: [{ id: "corr-1", verdict: "accepted", severity: "critical" }],
		nonObvious: [],
	}).summary;
	assert.ok(report.startsWith("# Incomplete audit: 1 blocker\n"));
	assert.match(report, /## Blocks merge\n\n\*\*Saves the wrong user\*\*/);
	assert.doesNotMatch(report, /^## Should fix$/m);
	assert.match(
		report,
		/## Unchecked findings\n\n\*\*Skipped one\*\* · `f\.ts`\n\np2\n\n_Unchecked: the reviewer rated this major\._/,
	);
});

test("lensRun/synthesisRun: Opus only for correctness and synthesis, only on an Anthropic session with a subscription login", () => {
	const sub = { subscriptionOpus: true };
	assert.deepEqual(
		lensRun("correctness", "anthropic/claude-sonnet-5-5", sub, ""),
		{ model: OPUS_MODEL, thinking: "medium" },
	);
	assert.deepEqual(lensRun("security", "anthropic/claude-opus-5-5", sub, ""), {
		model: "anthropic/claude-sonnet-5-5",
		thinking: "low",
	});
	assert.equal(
		lensRun("correctness", "anthropic/claude-sonnet-5-5", {}, "").model,
		"anthropic/claude-sonnet-5-5",
	);
	assert.equal(
		lensRun("correctness", "openai-codex/gpt-6", sub, "").model,
		"openai-codex/gpt-6",
	);
	assert.equal(
		lensRun("correctness", "anthropic/claude-sonnet-5-5", sub, "parent").model,
		"anthropic/claude-sonnet-5-5",
	);
	assert.deepEqual(lensRun("performance", "cursor/x", { opus: true }, ""), {
		model: OPUS_MODEL,
		thinking: "medium",
	});
	assert.deepEqual(synthesisRun("anthropic/claude-sonnet-5-5", sub), {
		model: OPUS_MODEL,
		thinking: "medium",
	});
	assert.equal(
		synthesisRun("openai-codex/gpt-6", sub).model,
		"openai-codex/gpt-6",
	);
	assert.deepEqual(synthesisRun("cursor/x", { opus: true }), {
		model: OPUS_MODEL,
		thinking: "high",
	});
});

test("formatSeverityReport: a finding with no file gets no empty code span", () => {
	const report = formatSeverityReport(
		new Map<Lens, Finding[]>([
			[
				"correctness",
				[
					{
						id: "corr-1",
						lens: "correctness",
						kind: "praise",
						file: "",
						title: "Good call",
						plain: "p",
						detail: "d",
					},
				],
			],
		]),
		{
			entries: [{ id: "corr-1", verdict: "accepted" }],
			nonObvious: [{ file: "", plain: "n" }],
		},
	).summary;
	assert.doesNotMatch(report, /``/);
	assert.match(report, /- \*\*Correctness 1 · Good call\*\* — p/);
	assert.match(report, /## Review notes\n\n- n$/m);
});
