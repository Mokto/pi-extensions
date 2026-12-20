import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packDiff } from "./git-diff.ts";
import {
	changedPaths,
	loadReviewed,
	onlyChanged,
	saveReviewed,
} from "./incremental.ts";

const raw = (p: string, body: string) =>
	`diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n${body}\n`;
const quoted = (q: string, body: string) =>
	`diff --git "a/${q}" "b/${q}"\n--- "a/${q}"\n+++ "b/${q}"\n@@ -1 +1 @@\n${body}\n`;

const digestsOf = (...chunks: string[]) => packDiff(chunks.join("\n")).digests;

test("digests: a file's hash changes when its own diff changes, not when another file's does or which file follows it", () => {
	const before = digestsOf(raw("a.ts", "+x"), raw("b.ts", "+y"));
	const other = digestsOf(raw("a.ts", "+x"), raw("b.ts", "+CHANGED"));
	const alone = digestsOf(raw("a.ts", "+x"));
	const edited = digestsOf(raw("a.ts", "+x2"), raw("b.ts", "+y"));
	assert.equal(before?.get("a.ts"), other?.get("a.ts"));
	assert.equal(before?.get("a.ts"), alone?.get("a.ts"));
	assert.notEqual(before?.get("a.ts"), edited?.get("a.ts"));
	assert.notEqual(before?.get("b.ts"), other?.get("b.ts"));
});

test("digests: a file that fully didn't fit, and a lockfile, have none; a partly shown file is hashed by its shown hunks, so an edit no lens can see doesn't change it", () => {
	const big = (body: string) => raw("big.ts", `+${body.repeat(600)}`);
	const lock = raw("pnpm-lock.yaml", "+x");
	const limit = 500;
	const one = packDiff([raw("a.ts", "+a"), big("x"), lock].join("\n"), limit);
	assert.deepEqual(one.omitted, ["big.ts"]);
	assert.deepEqual([...(one.digests?.keys() ?? [])], ["a.ts"]);
	const partly = (tail: string) =>
		packDiff(
			[raw("p.ts", "+shown"), raw("p.ts", `+${tail.repeat(600)}`)].join("\n"),
			limit,
		);
	const p1 = partly("x");
	const p2 = partly("y");
	assert.deepEqual(p1.omitted, ["p.ts"]);
	assert.equal(p1.digests?.get("p.ts"), p2.digests?.get("p.ts"));
	const edited = packDiff(
		[raw("p.ts", "+shown2"), raw("p.ts", `+${"x".repeat(600)}`)].join("\n"),
		limit,
	);
	assert.notEqual(p1.digests?.get("p.ts"), edited.digests?.get("p.ts"));
});

test("full and incremental review inputs preserve trailing spaces in changed lines", () => {
	const { diff, digests } = packDiff(
		raw("a.ts", "+foo   ") + raw("b.ts", "+other"),
	);
	assert.ok(digests);
	assert.match(diff, /^\+foo {3}$/m);
	const recheck = onlyChanged(diff, digests, new Set(["a.ts"]));
	assert.match(recheck, /^\+foo {3}$/m);
});

test("digests: trailing spaces on a file's last line change its hash; the newlines between files don't", () => {
	const hash = (body: string, next: string) =>
		packDiff([raw("a.ts", body), next].join("\n")).digests?.get("a.ts");
	assert.notEqual(hash("+foo", ""), hash("+foo   ", ""));
	assert.equal(hash("+foo", raw("b.ts", "+x")), hash("+foo", ""));
});

test("digests: a file whose path git quotes gets a hash, and a chunk whose path can't be read means no digests at all (a full run), not a silently skipped file", () => {
	const hashed = digestsOf(quoted("caf\\303\\251.ts", "+one"));
	assert.deepEqual([...(hashed?.keys() ?? [])], ["café.ts"]);
	const broken = "diff --git garbage\n@@ -1 +1 @@\n+stray\n";
	assert.equal(digestsOf(raw("a.ts", "+a"), broken), undefined);
});

test("changedPaths distinguishes added and edited files from paths that dropped out", () => {
	const digests = new Map([
		["same.ts", "h1"],
		["edited.ts", "h2-new"],
		["added.ts", "h3"],
	]);
	const reviewed = { "same.ts": "h1", "edited.ts": "h2" };
	assert.deepEqual([...(changedPaths(digests, reviewed) ?? [])].sort(), [
		"added.ts",
		"edited.ts",
	]);
	assert.equal(
		changedPaths(digests, { ...reviewed, "gone.ts": "h9" }),
		undefined,
	);
	assert.equal(changedPaths(new Map([["same.ts", "h1"]]), reviewed), undefined);
});

test("onlyChanged: drops the diff of unchanged files but keeps them in the changed-file list, marked, for the lenses to read; a quoted path is matched", () => {
	const p = packDiff(
		[
			raw("a.ts", "+aaa"),
			raw("b.ts", "+bbb"),
			quoted("caf\\303\\251.ts", "+ccc"),
		].join("\n"),
	);
	const packed = p.diff;
	const out = onlyChanged(
		packed,
		p.digests as Map<string, string>,
		new Set(["b.ts", "café.ts"]),
	) as string;
	assert.match(
		out,
		/^- a\.ts \(not in this diff: unchanged since the last audit\)$/m,
	);
	assert.match(out, /^- b\.ts$/m);
	assert.match(out, /\+bbb/);
	assert.match(out, /\+ccc/);
	assert.doesNotMatch(out, /\+aaa/);
	const partlyShown = onlyChanged(
		packed.replace(
			"- a.ts",
			"- a.ts (only partly in this diff: over the size limit)",
		),
		p.digests as Map<string, string>,
		new Set(["b.ts"]),
	) as string;
	assert.match(
		partlyShown,
		/^- a\.ts \(not in this diff: unchanged since the last audit\)$/m,
		"an unchanged file whose hunk was dropped isn't still labelled 'partly in this diff'",
	);
	const unknown = onlyChanged(
		packed.replace("- a.ts", "- a.ts (left out for some other reason)"),
		new Map([["b.ts", "h"]]),
		new Set(["b.ts"]),
	) as string;
	assert.match(unknown, /left out for some other reason\)$/m);
	assert.doesNotMatch(unknown, /unchanged since the last audit/);
});

test("loadReviewed and saveReviewed: a baseline round-trips; a missing, corrupt or wrong-shaped one is no baseline", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-reviewed-test-"));
	try {
		const path = join(dir, "r.json");
		assert.equal(await loadReviewed(path), undefined);
		await saveReviewed(path, new Map([["a.ts", "h"]]));
		assert.deepEqual(await loadReviewed(path), { "a.ts": "h" });
		for (const bad of ["{nope", "[]", "null", '{"a.ts":1}']) {
			writeFileSync(path, bad);
			assert.equal(await loadReviewed(path), undefined, bad);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
