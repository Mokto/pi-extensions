/**
 * Self-check for extractFencedJson's invalid-\escape repair. The trigger was a
 * real audit run: the consistency lens described a template-literal URL and
 * emitted a backslash-backtick inside a JSON string value, which is an invalid
 * JSON escape — strict JSON.parse threw and the whole lens was lost. The same
 * parser backs synthesis (pipeline.ts), so the blast radius is every stage.
 *
 * Run: node --test subprocess.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildPiArgs,
	extractFencedJson,
	runPiSubprocess,
} from "./subprocess.ts";

const BS = String.fromCharCode(92); // backslash
const BT = String.fromCharCode(96); // backtick

const fence = (body: string) => `some preamble\n\`\`\`json\n${body}\n\`\`\`\n`;

test("oversized prompt fails loudly before spawn, not silently truncated", async () => {
	// The whole point of the guard: a prompt over the input-hook ceiling must
	// come back as a clear failure, never get dispatched and mangled. 40k of
	// inlined text is exactly the pre-fix worst case (20k diff + 20k biome).
	const result = await runPiSubprocess({
		prompt: "x".repeat(40_000),
		systemPrompt: "sys",
		model: "anthropic/claude-sonnet-5-5",
		inputFiles: [],
		timeoutMs: 5_000,
		sessionPath: "/tmp/should-never-be-created.jsonl",
		cwd: "/tmp",
	});
	assert.equal(result.ok, false);
	assert.match(result.reason ?? "", /dispatch limit/);
	// Returned before spawning: no session file written.
	assert.equal(existsSync("/tmp/should-never-be-created.jsonl"), false);
});

test("repairs the real failure: a lone backslash before a backtick in a string", () => {
	const body = `[{"id":"con-1","summary":"url","detail":"uses ${BS}${BT}/api route"}]`;
	assert.throws(() => JSON.parse(body), "precondition: strict parse must fail");
	const parsed = extractFencedJson(fence(body)) as Array<{ detail: string }>;
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].detail, `uses ${BS}${BT}/api route`);
});

test("repairs a lone backslash mid-string (regex example)", () => {
	const body = `[{"id":"r-1","detail":"matches ${BS}d+ digits"}]`;
	const parsed = extractFencedJson(fence(body)) as Array<{ detail: string }>;
	assert.equal(parsed[0].detail, `matches ${BS}d+ digits`);
});

test("valid escapes are preserved, not double-escaped", () => {
	const body = String.raw`[{"id":"a","p":"C:\\temp","nl":"a\nb","u":"snow\u2603"}]`;
	const parsed = extractFencedJson(fence(body)) as Array<
		Record<string, string>
	>;
	assert.equal(parsed[0].p, `C:${BS}temp`);
	assert.equal(parsed[0].nl, "a\nb");
	assert.equal(parsed[0].u, "snow\u2603");
});

test("last json block wins (draft-then-final)", () => {
	const text = "```json\n[1]\n```\nthen\n```json\n[2,3]\n```";
	assert.deepEqual(extractFencedJson(text), [2, 3]);
});

test("structurally broken JSON still throws the original error (repair doesn't mask it)", () => {
	const body = `[{"id":"x","detail":"unterminated`; // truncated
	assert.throws(() => extractFencedJson(fence(body)));
});

test("no json fence throws", () => {
	assert.throws(() => extractFencedJson("no fenced block here"));
});

const baseArgs = {
	sessionPath: "/tmp/s.jsonl",
	model: "m",
	systemPrompt: "sys",
	prompt: "p",
};
const thinkingLevel = (args: string[]) => args[args.indexOf("--thinking") + 1];

test("does not pass --no-extensions (packages like pi-cursor-sdk must load)", () => {
	const args = buildPiArgs(baseArgs);
	assert.equal(
		args.includes("--no-extensions"),
		false,
		"--no-extensions breaks cursor models and native anthropic auth in children",
	);
});

test("thinking defaults to off in the pi args", () => {
	const args = buildPiArgs(baseArgs);
	assert.ok(args.includes("--thinking"), "expected a --thinking flag");
	assert.equal(thinkingLevel(args), "off");
});

test("synthesis's thinking level is threaded into the pi args", () => {
	assert.equal(
		thinkingLevel(buildPiArgs({ ...baseArgs, thinking: "high" })),
		"high",
	);
});

test("reviewers receive only the scoped tools, with no automatic context files, skills or MCP", () => {
	const args = buildPiArgs(baseArgs);
	assert.match(
		args[args.indexOf("--extension") + 1],
		/\/audit\/review-tools\.ts$/,
	);
	assert.equal(args[args.indexOf("--tools") + 1], "audit_read,audit_grep");
	for (const flag of [
		"--no-approve",
		"--no-context-files",
		"--no-skills",
		"--no-mcp",
	])
		assert.ok(args.includes(flag), flag);
	assert.equal(args.at(-1), baseArgs.prompt);
});

test("Pi enforces reviewer file access and stops an incomplete fix run", {
	skip: process.env.AUDIT_PI_SMOKE !== "1",
}, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-pi-smoke-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "repo");
	mkdirSync(checkout);
	mkdirSync(join(checkout, "overlay"));
	mkdirSync(join(checkout, "nested"));
	execFileSync("git", ["init", "-q"], { cwd: checkout });
	writeFileSync(join(checkout, ".gitignore"), "private.ts\n");
	writeFileSync(join(checkout, "tracked.ts"), "REVIEW_MARKER tracked\n");
	writeFileSync(join(checkout, "new.ts"), "REVIEW_MARKER new\n");
	writeFileSync(join(checkout, "private.ts"), "REVIEW_MARKER private\n");
	writeFileSync(
		join(checkout, "overlay", "tracked.ts"),
		"REVIEW_MARKER overlay\n",
	);
	execFileSync(
		"git",
		["add", "--", ".gitignore", "tracked.ts", "overlay/tracked.ts"],
		{ cwd: checkout },
	);
	execFileSync("git", ["init", "-q"], { cwd: join(checkout, "overlay") });
	execFileSync("git", ["init", "-q"], { cwd: join(checkout, "nested") });
	writeFileSync(join(checkout, "nested", "new.ts"), "REVIEW_MARKER nested\n");
	writeFileSync(
		join(dir, "pi"),
		"#!/bin/sh\nprintf '%s\\n' '```json' '[]' '```'\n",
		{ mode: 0o700 },
	);
	const page = join(dir, "page.diff");
	writeFileSync(page, "review input");
	writeFileSync(join(dir, "outside.txt"), "unrelated fixture");
	symlinkSync(join(dir, "outside.txt"), join(checkout, "outside.txt"));
	const args = buildPiArgs({
		...baseArgs,
		sessionPath: join(dir, "audit.jsonl"),
		model: "openai/gpt-5.4",
		prompt: "/verify-audit",
	});
	const extension = args.indexOf("--extension") + 1;
	const fixture = join(dir, "verify.ts");
	const passed = join(dir, "passed");
	writeFileSync(
		fixture,
		`
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import init from ${JSON.stringify(args[extension])};
import audit from ${JSON.stringify(join(import.meta.dirname, "index.ts"))};
export default async function (pi) {
	const tools = new Map();
	await init({ registerTool(tool) {
		pi.registerTool(tool);
		tools.set(tool.name, tool);
	} });
	pi.registerCommand("verify-audit", {
		description: "Verify Audit tool access without calling a model",
		async handler(_args, ctx) {
			assert.deepEqual(pi.getActiveTools().sort(), ["audit_grep", "audit_read"]);
			const call = async (name, args) => (await tools.get("audit_" + name).execute("verify", args, undefined, undefined, ctx)).content[0].text;
			assert.equal(await call("read", { path: ${JSON.stringify(page)} }), "review input");
			assert.match(await call("read", { path: "tracked.ts" }), /REVIEW_MARKER tracked/);
			await assert.rejects(call("read", { path: "outside.txt" }), /outside the checkout/);
			for (const path of ["private.ts", "nested/new.ts", "overlay/tracked.ts", ".git/config"]) {
				await assert.rejects(call("read", { path }), /files Git lists/);
			}
			const matches = await call("grep", { pattern: "REVIEW_MARKER", glob: "*.ts" });
			assert.match(matches, /tracked\\.ts:1: REVIEW_MARKER tracked/);
			assert.match(matches, /new\\.ts:1: REVIEW_MARKER new/);
			assert.doesNotMatch(matches, /private|nested|overlay/);
			assert.equal(await call("grep", { pattern: "REVIEW_MARKER", path: "new.ts" }), "new.ts:1: REVIEW_MARKER new");

			let handler, auditTool, onStart, launches = 0;
			audit({
				registerCommand(_name, command) { handler = command.handler; },
				registerTool(tool) { auditTool = tool; },
				getActiveTools() { return []; },
				setActiveTools() {},
				on(_event, listener) { onStart = listener; return () => {}; },
				sendUserMessage() { onStart(); },
				appendEntry() { launches++; },
			});
			const execute = () => auditTool.execute("verify", {}, undefined, undefined, ctx);
			process.env.PATH = ${JSON.stringify(dir)} + ":" + process.env.PATH;
			await handler("--fix new.ts", {
				...ctx,
				async waitForIdle() {
					const first = await execute();
					assert.equal(first.isError, undefined);
					assert.equal(first.details.incomplete, true);
					assert.equal(launches, 6);
					const second = await execute();
					assert.equal(second.isError, true);
					assert.match(second.content[0].text, /No audit ran/);
					assert.equal(launches, 6);
				},
			});
			writeFileSync(${JSON.stringify(passed)}, "ok");
		},
	});
}
`,
	);
	args[extension] = fixture;
	execFileSync(
		"pi",
		[
			"--offline",
			"--agent-dir",
			join(dir, "agent"),
			"--no-extensions",
			...args,
		],
		{
			cwd: checkout,
			env: {
				...process.env,
				HOME: dir,
				AUDIT_INPUT_FILES: JSON.stringify([page]),
			},
			encoding: "utf8",
			timeout: 15_000,
		},
	);
	assert.ok(existsSync(passed), "Pi did not complete the reviewer tool check");
});
