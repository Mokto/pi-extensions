import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	LEAK_REPORT,
	LEAKED_SCROLLBACK_SAMPLE,
	PR_SCROLLBACK_SAMPLE,
} from "./fixtures/leaked-scrollback-sample.ts";
import {
	extractLatestUserIntent,
	isPollutedUserInput,
	looksLikeTuiScrollback,
	sanitizePollutedUserInput,
	shouldRecordJournalIntent,
} from "./index.ts";

const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url));

test("detects real leaked TUI scrollback sample", () => {
	assert.equal(looksLikeTuiScrollback(LEAKED_SCROLLBACK_SAMPLE), true);
	assert.equal(isPollutedUserInput(LEAKED_SCROLLBACK_SAMPLE), true);
});

test("sanitizes leaked scrollback to latest real user paragraph", () => {
	const result = sanitizePollutedUserInput(LEAKED_SCROLLBACK_SAMPLE);
	assert.equal(result.sanitized, true);
	assert.equal(result.reason, "tui-scrollback");
	assert.equal(
		result.text,
		"how could it continue on working on what my other agent was?",
	);
});

test("prefers appended leak report over earlier upload-proxy paragraphs", () => {
	const polluted = `${LEAKED_SCROLLBACK_SAMPLE}\n\n${LEAK_REPORT}`;
	const result = sanitizePollutedUserInput(polluted);
	assert.equal(result.sanitized, true);
	assert.equal(result.text, LEAK_REPORT);
});

test("sanitizes PR scrollback with embedded ghe_content", () => {
	const result = sanitizePollutedUserInput(PR_SCROLLBACK_SAMPLE);
	assert.equal(result.sanitized, true);
	assert.equal(result.text, "what is going on?");
	assert.doesNotMatch(result.text, /ghe_content/);
});

test("extractLatestUserIntent skips tool cards and shell commands", () => {
	assert.equal(
		extractLatestUserIntent(
			"Bash\n\ncd /Users/alice/Desktop/upload-proxy\n\nfix the auth retry bug",
		),
		"fix the auth retry bug",
	);
});

test("passes through normal short prompts unchanged", () => {
	const prompt = "add input-guard tests and open a PR";
	assert.equal(looksLikeTuiScrollback(prompt), false);
	assert.deepEqual(sanitizePollutedUserInput(prompt), {
		text: prompt,
		sanitized: false,
	});
});

test("passes through prompts that merely look like tool names or chat logs", () => {
	const prompts = [
		"Can you look at the auth flow?\nRead the middleware first\nGrep for session usage\nthen tell me what's wrong",
		"this transcript from our bot is weird:\nUser: hi\nAssistant: hello\n\nwhy does it repeat?",
		"Bash\nkubectl get pods -n sentry\n(no output)\n\nwhy is this empty",
	];
	for (const prompt of prompts) {
		assert.deepEqual(sanitizePollutedUserInput(prompt), {
			text: prompt,
			sanitized: false,
		});
	}
});

test("flags oversized input with a single scrollback marker", () => {
	const huge = `${"x".repeat(33_000)}\nThought for 1s`;
	assert.equal(isPollutedUserInput(huge), true);
	const result = sanitizePollutedUserInput(huge);
	assert.equal(result.sanitized, true);
	assert.equal(result.reason, "tui-scrollback");
});

test("passes through oversized input with no scrollback markers", () => {
	const huge = `${"x".repeat(33_000)}\nplease review this log dump`;
	assert.equal(isPollutedUserInput(huge), false);
	assert.deepEqual(sanitizePollutedUserInput(huge), {
		text: huge,
		sanitized: false,
	});
});

test("journal skips polluted intent but keeps normal prompts", () => {
	assert.equal(shouldRecordJournalIntent(LEAKED_SCROLLBACK_SAMPLE), false);
	assert.equal(shouldRecordJournalIntent("/journal"), false);
	assert.equal(shouldRecordJournalIntent("ship the scrollback guard PR"), true);
});

test("simulates poisoned session first user message from disk", () => {
	const sessionPath =
		"/Users/alice/.pi/agent/sessions/--Users-alice-Desktop-extensions--/2026-07-09T12-30-40-478Z_019f46db-d75e-76e0-9b0d-8191dc2297f0.jsonl";
	let raw: string;
	try {
		const firstLine = readFileSync(sessionPath, "utf8").split("\n")[3];
		const entry = JSON.parse(firstLine) as {
			message?: { role?: string; content?: Array<{ text?: string }> };
		};
		raw = entry.message?.content?.[0]?.text ?? "";
	} catch {
		return;
	}
	if (!raw) return;

	assert.ok(
		raw.length > 100_000,
		"expected the real poisoned message to be huge",
	);
	assert.equal(isPollutedUserInput(raw), true);
	const cleaned = sanitizePollutedUserInput(raw);
	assert.equal(cleaned.sanitized, true);
	assert.ok(
		cleaned.text.length < 500,
		"sanitized intent should be a short paragraph",
	);
	assert.doesNotMatch(cleaned.text, /upload-proxy/);
});

test("fixture file is present for offline simulation", () => {
	const fixturePath = join(
		FIXTURE_DIR,
		"fixtures",
		"leaked-scrollback-sample.ts",
	);
	assert.ok(
		readFileSync(fixturePath, "utf8").includes("LEAKED_SCROLLBACK_SAMPLE"),
	);
});
