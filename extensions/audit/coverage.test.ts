// node --test --experimental-strip-types coverage.test.ts
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readCoverage, splitPages } from "./coverage.ts";

test("splitPages: keeps every line, in order, with no page over the byte or line limit", () => {
	const text = Array.from(
		{ length: 50 },
		(_, i) => `line ${i} ${"x".repeat(i)}`,
	).join("\n");
	const pages = splitPages(text, 200, 7);
	assert.ok(pages.length > 1);
	assert.equal(pages.join("\n"), text);
	for (const page of pages) {
		assert.ok(
			Buffer.byteLength(page) <= 200,
			`page has ${Buffer.byteLength(page)} bytes`,
		);
		assert.ok(page.split("\n").length <= 7);
	}
	assert.deepEqual(splitPages("short"), ["short"]);
});

test("readCoverage only counts all the original lines, including across reads", () => {
	const call = (
		id: string,
		path: string,
		offset?: number | null,
		name = "audit_read",
	) =>
		JSON.stringify({
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id, name, arguments: { path, offset } }],
			},
		});
	const result = (
		toolCallId: string,
		text: string,
		isError = false,
		toolName = "audit_read",
	) =>
		JSON.stringify({
			message: {
				role: "toolResult",
				toolName,
				toolCallId,
				isError,
				content: [{ type: "text", text }],
			},
		});
	const session = [
		'{"message":{"role":"assistant","content":{"type":"toolCall"}}}',
		'{"message":{"role":"assistant","content":[null,{"type":"toolCall"}]}}',
		call("bad-result", "/runs/p4.diff"),
		'{"message":{"role":"toolResult","toolName":"audit_read","toolCallId":"bad-result","content":{"type":"text","text":"a"}}}',
		call("first", "/runs/p1.diff", null),
		result("first", "a\n\n[1 more line in file. Use offset=2 to continue.]"),
		call("continued", "/runs/p1.diff", 2),
		result("continued", "b"),
		call("partial", "/runs/p2.diff"),
		result(
			"partial",
			"a\n\n[Showing lines 1-1 of 2. Use offset=2 to continue.]",
		),
		call("oversized", "/runs/p3.diff"),
		result("oversized", "[Line 1 is 60.0KB, exceeds 50.0KB limit.]"),
		call("failure", "/runs/p4.diff"),
		result("failure", "a", true),
		call("source", "src/a.ts"),
		result("source", "source"),
		call("grep", "src/b.ts", undefined, "grep"),
		result("grep", "source", false, "grep"),
	].join("\n");
	const inputs = new Map([
		["/runs/p1.diff", "a\nb"],
		["/runs/p2.diff", "a\nb"],
		["/runs/p3.diff", "x".repeat(60_000)],
		["/runs/p4.diff", "a"],
	]);
	const coverage = readCoverage(session, "/repo", inputs);
	assert.deepEqual([...coverage.complete], ["/runs/p1.diff"]);
	assert.ok(coverage.opened.has("/repo/src/a.ts"));
	assert.ok(!coverage.opened.has("/repo/src/b.ts"));
});

test("readCoverage credits a read through a supplied file's real path", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-coverage-paths-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "run");
	mkdirSync(root);
	writeFileSync(join(root, "page.diff"), "page");
	symlinkSync(root, join(dir, "alias"));
	const input = join(dir, "alias", "page.diff");
	const session = [
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					name: "audit_read",
					id: "1",
					arguments: { path: realpathSync(input) },
				},
			],
		},
		{
			role: "toolResult",
			toolName: "audit_read",
			toolCallId: "1",
			content: [{ type: "text", text: "page" }],
		},
	]
		.map((message) => JSON.stringify({ message }))
		.join("\n");
	assert.deepEqual(
		[...readCoverage(session, dir, new Map([[input, "page"]])).complete],
		[input],
	);
});
