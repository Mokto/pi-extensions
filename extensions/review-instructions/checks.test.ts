import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewRoot, runChecks } from "./checks.ts";

async function folder(t: { after(fn: () => Promise<void>): void }) {
	const path = await mkdtemp(join(tmpdir(), "instruction-check-test-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	return realpath(path);
}

async function put(root: string, path: string, text: string) {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), text);
}

function git(root: string, ...args: string[]) {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

async function scan(
	t: { after(fn: () => Promise<void>): void },
	root: string,
	agentDir?: string,
) {
	const report = await runChecks(root, agentDir);
	t.after(() => rm(report.workspace, { recursive: true, force: true }));
	return report;
}

test("defaults to the repository root, but explicit directories keep their scope", async (t) => {
	const root = await folder(t);
	git(root, "init", "-q");
	await mkdir(join(root, "folder with spaces"));
	assert.equal(await reviewRoot(join(root, "folder with spaces")), root);
	assert.equal(
		await reviewRoot(root, '"folder with spaces"'),
		join(root, "folder with spaces"),
	);
	assert.equal(
		await reviewRoot(root, "'folder with spaces'"),
		join(root, "folder with spaces"),
	);
	const plain = await folder(t);
	assert.equal(await reviewRoot(plain), plain);
	await put(plain, "file.md", "text");
	await assert.rejects(reviewRoot(plain, "file.md"), /directory/);
	await assert.rejects(reviewRoot(plain, "missing"), /ENOENT/);
});

test("reads dirty and new files, respects Git ignores, and does not change the checkout", async (t) => {
	const root = await folder(t);
	git(root, "init", "-q");
	await put(root, "AGENTS.md", "# Original\n");
	await put(root, "deleted/AGENTS.md", "# Deleted\n");
	await put(root, ".gitignore", "ignored/\n");
	git(root, "add", ".");
	await put(root, "AGENTS.md", "# Changed\nRead [missing](missing.md).\n");
	await rm(join(root, "deleted/AGENTS.md"));
	await put(
		root,
		".agents/skills/example/SKILL.md",
		"---\nname: example\ndescription: Explain a workflow. Use when reviewing examples.\n---\n# Example\n",
	);
	await put(root, "ignored/AGENTS.md", "PRIVATE IGNORED CONTENT\n");
	const before = git(root, "status", "--porcelain=v1", "--untracked-files=all");
	const report = await scan(t, root);
	assert.equal(report.documents.length, 2);
	assert.ok(
		report.candidates.some(
			(hit) => hit.check === "reference" && hit.line === 2,
		),
	);
	const doc = report.documents.find((doc) => doc.file === "AGENTS.md");
	assert.ok(doc);
	assert.match(await readFile(doc.snapshot, "utf8"), /# Changed/);
	assert.equal(
		git(root, "status", "--porcelain=v1", "--untracked-files=all"),
		before,
	);
	assert.ok(report.skipped.some((item) => item.file === "deleted/AGENTS.md"));
	assert.ok(report.discovery.includes("untracked"));
});

test("ordinary folders follow in-scope Markdown references but not escapes or symlinks", async (t) => {
	const root = await folder(t);
	const outside = await folder(t);
	await put(outside, "secret.md", "DO NOT EXPOSE THIS CONTENT\n");
	await put(
		root,
		"AGENTS.md",
		`# Rules\nRead [guide](docs/guide.md).\nRead [outside](../${outside.split("/").pop()}/secret.md).\nRead [link](linked.md).\nRead [nested](linked-folder/secret.md).\nRead [dangling](dangling.md).\nRead [missing](missing.md).\n`,
	);
	await put(root, "docs/guide.md", "# Guide\nRead [second](second.md).\n");
	await put(root, "docs/second.md", "# Second\nRead [guide](guide.md).\n");
	await put(root, "node_modules/AGENTS.md", "DEPENDENCY CONTENT\n");
	await put(root, "some-unlinked-guidance.md", "# Guidance\n");
	await symlink(join(outside, "secret.md"), join(root, "linked.md"));
	await symlink(outside, join(root, "linked-folder"));
	await symlink(join(outside, "absent.md"), join(root, "dangling.md"));
	const report = await scan(t, root);
	assert.equal(report.documents.length, 3);
	assert.ok(report.otherMarkdown.includes("some-unlinked-guidance.md"));
	assert.ok(report.skipped.some((item) => item.reason.includes("leaves")));
	assert.ok(report.skipped.some((item) => item.file === "linked.md"));
	assert.deepEqual(
		report.candidates
			.filter((hit) => hit.check === "reference")
			.map((hit) => hit.line),
		[7],
	);
	for (const doc of report.documents)
		assert.doesNotMatch(
			await readFile(doc.snapshot, "utf8"),
			/DO NOT EXPOSE|DEPENDENCY CONTENT/,
		);
});

test("checks headings and paths containing parentheses or spaces, without reading external URLs", async (t) => {
	const root = await folder(t);
	await put(
		root,
		"AGENTS.md",
		[
			"# Rules",
			"[Route](docs/(app)/guide.md#repeat-1)",
			"[Spaces](<docs/a guide.md#café>)",
			"[Missing](docs/(app)/guide.md#absent)",
			"[External](https://example.invalid/no.md)",
			"[Definition][guide]",
			"[guide]: docs/(app)/guide.md#repeat",
			"~~~md",
			"MUST read [example](does-not-exist.md).",
			"~~~",
			"`AGENTS.md` and `docs/(app)/guide.md` are examples.",
			"",
		].join("\n"),
	);
	await put(root, "docs/(app)/guide.md", "# Repeat\n# Repeat\n");
	await put(root, "docs/a guide.md", "# Café\n");
	const report = await scan(t, root);
	assert.deepEqual(
		report.candidates
			.filter((hit) => ["reference", "heading", "emphasis"].includes(hit.check))
			.map((hit) => [hit.line, hit.check]),
		[[4, "heading"]],
	);
});

test("skill recommendations are candidates; multiline metadata and code fences are handled", async (t) => {
	const root = await folder(t);
	await put(
		root,
		".pi/skills/good/SKILL.md",
		"---\nname: good\ndescription: >-\n  Review workflows.\n  Use when investigating instructions.\n---\n# Good\n",
	);
	await put(
		root,
		".claude/skills/bad/SKILL.md",
		"---\nname: wrong\ndescription:\nlicense: MIT\n---\n# Bad\n",
	);
	await put(
		root,
		"CLAUDE.md",
		"# Rules\nIMPORTANT: this should currently repeat a meaningful rule for reviewing.\nIMPORTANT: this should currently repeat a meaningful rule for reviewing.\n````md\n```\nMUST NOT flag nested fences.\n````\n",
	);
	const report = await scan(t, root);
	assert.ok(
		report.documents.some((doc) => doc.file === ".pi/skills/good/SKILL.md"),
	);
	assert.equal(
		report.candidates.filter((hit) => hit.file.includes("/good/")).length,
		0,
	);
	assert.equal(
		report.candidates.filter(
			(hit) => hit.file.includes("/bad/") && hit.check === "skill-metadata",
		).length,
		2,
	);
	assert.ok(
		report.candidates.some(
			(hit) => hit.check === "duplicate" && hit.line === 3,
		),
	);
	assert.equal(
		report.candidates.filter((hit) => hit.check === "emphasis").length,
		2,
	);
});

test("snapshots only the managed team block, never personal instructions or session history", async (t) => {
	const root = await folder(t);
	const agentDir = await folder(t);
	await put(root, "AGENTS.md", "# Project\n");
	await put(
		agentDir,
		"AGENTS.md",
		"PRIVATE PREAMBLE\n<!-- BEGIN SHARED AGENTS — managed -->\n# Team\nTeam rule.\n<!-- END SHARED AGENTS -->\nPERSONAL SECRET\n",
	);
	await put(agentDir, "sessions/AGENTS.md", "PRIVATE SESSION\n");
	const report = await scan(t, root, agentDir);
	const baseline = report.documents.find(
		(doc) => doc.kind === "shared-baseline",
	);
	assert.ok(baseline);
	assert.equal(
		await readFile(baseline.snapshot, "utf8"),
		"# Team\nTeam rule.\n",
	);
	assert.equal(baseline.source, join(agentDir, "AGENTS.md"));
	assert.equal(baseline.lineOffset, 2);
	await put(agentDir, "AGENTS.md", "PERSONAL SECRET\n");
	const withoutManaged = await scan(t, root, agentDir);
	assert.ok(
		withoutManaged.skipped.some((item) =>
			item.reason.includes("personal instructions excluded"),
		),
	);
	const explicit = await scan(t, agentDir, agentDir);
	assert.ok(!explicit.documents.some((doc) => doc.file.includes("sessions")));
});

test("installed instructions stay private in direct and parent reviews, including linked references", async (t) => {
	for (const useGit of [false, true]) {
		const root = await folder(t);
		const agentDir = join(root, "agent");
		if (useGit) git(root, "init", "-q");
		await put(
			root,
			"AGENTS.md",
			"# Project\nRead [installed](agent/AGENTS.md).\n",
		);
		await put(agentDir, "guide.md", "Read [installed](AGENTS.md).\n");
		for (const managed of [true, false]) {
			await put(
				agentDir,
				"AGENTS.md",
				managed
					? "PRIVATE PREAMBLE\n<!-- BEGIN SHARED AGENTS — managed -->\n# Team\n<!-- END SHARED AGENTS -->\nPERSONAL SECRET\n"
					: "PERSONAL SECRET\n",
			);
			for (const scope of [root, agentDir]) {
				const report = await scan(t, scope, agentDir);
				assert.equal(
					report.documents.filter((doc) => doc.kind === "shared-baseline")
						.length,
					Number(managed),
				);
				assert.ok(
					!report.otherMarkdown.some(
						(file) => join(scope, file) === join(agentDir, "AGENTS.md"),
					),
				);
				for (const doc of report.documents)
					assert.doesNotMatch(
						await readFile(doc.snapshot, "utf8"),
						/PRIVATE PREAMBLE|PERSONAL SECRET/,
					);
			}
		}
	}
});

test("simultaneous runs have independent, durable evidence snapshots", async (t) => {
	const root = await folder(t);
	await put(root, "AGENTS.md", "# Rules\n");
	const [a, b] = await Promise.all([scan(t, root), scan(t, root)]);
	assert.notEqual(a.workspace, b.workspace);
	await put(root, "AGENTS.md", "# Changed after scan\n");
	assert.equal(await readFile(a.documents[0].snapshot, "utf8"), "# Rules\n");
	assert.deepEqual(
		JSON.parse(await readFile(join(a.workspace, "inventory.json"), "utf8")),
		a,
	);
	assert.deepEqual(await readdir(root), ["AGENTS.md"]);
});

test("short mentions resolve by suffix without treating ambiguous names as broken", async (t) => {
	const root = await folder(t);
	await put(
		root,
		"AGENTS.md",
		"# Rules\nRead `guide.md#details`.\nInspect `index.ts`.\nRead [missing](deleted.ts).\n",
	);
	await put(root, "docs/guide.md", "# Details\n");
	await put(root, "one/index.ts", "export const one = 1;\n");
	await put(root, "two/index.ts", "export const two = 2;\n");
	git(root, "init", "-q");
	await put(root, "deleted.ts", "export const removed = true;\n");
	git(root, "add", ".");
	await rm(join(root, "deleted.ts"));
	const report = await scan(t, root);
	assert.ok(report.documents.some((doc) => doc.file === "docs/guide.md"));
	assert.deepEqual(
		report.candidates
			.filter((hit) => hit.check === "reference")
			.map((hit) => hit.line),
		[4],
	);
	assert.ok(
		report.skipped.some((item) => item.reason.includes("multiple files")),
	);
});

test("inventories hook settings and scoped extension source without executing either", async (t) => {
	const root = await folder(t);
	git(root, "init", "-q");
	await put(
		root,
		".claude/settings.json",
		JSON.stringify({ hooks: { Stop: [{ command: "touch DO_NOT_CREATE" }] } }),
	);
	await put(
		root,
		".pi/extensions/example/index.ts",
		'throw new Error("DO NOT EXECUTE REVIEWED SOURCE");\n',
	);
	await put(root, ".pi/extensions/example/index.test.ts", "test source\n");
	const outside = await folder(t);
	await put(outside, "AGENTS.md", "Private linked instructions.\n");
	await symlink(outside, join(root, ".pi/extensions/linked"));
	const report = await scan(t, root);
	assert.ok(
		report.skipped.some((item) => item.file === ".pi/extensions/linked"),
	);
	assert.ok(report.documents.some((doc) => doc.kind === "hook-configuration"));
	assert.ok(report.documents.some((doc) => doc.kind === "extension-source"));
	assert.ok(!report.documents.some((doc) => doc.file.endsWith(".test.ts")));
	assert.deepEqual((await readdir(root)).sort(), [".claude", ".git", ".pi"]);
	const scoped = await scan(t, join(root, ".pi/extensions/example"));
	assert.ok(
		scoped.documents.some(
			(doc) => doc.file === "index.ts" && doc.kind === "extension-source",
		),
	);
});

test("line recommendations handle files without a final newline and recognize contents headings", async (t) => {
	const root = await folder(t);
	await put(
		root,
		"AGENTS.md",
		Array.from({ length: 201 }, () => "A line.").join("\n"),
	);
	await put(
		root,
		".agents/skills/example/SKILL.md",
		"---\nname: example\ndescription: Use when reviewing examples.\n---\n# Example\n",
	);
	await put(
		root,
		".agents/skills/example/reference.md",
		`# Reference\n\n## Contents\n${"A line.\n".repeat(101)}`,
	);
	const report = await scan(t, root);
	assert.ok(
		report.candidates.some(
			(hit) => hit.file === "AGENTS.md" && hit.check === "size",
		),
	);
	assert.ok(!report.candidates.some((hit) => hit.check === "contents"));
});

test("tracked directory links are skipped without reading or reporting their targets as missing", async (t) => {
	const root = await folder(t);
	const outside = await folder(t);
	git(root, "init", "-q");
	await put(
		root,
		"AGENTS.md",
		"# Rules\nRead [nested](linked-folder/secret.md).\n",
	);
	await put(outside, "secret.md", "PRIVATE LINK TARGET\n");
	await symlink(outside, join(root, "linked-folder"));
	git(root, "add", ".");
	const report = await scan(t, root);
	assert.ok(
		report.skipped.some((item) => item.file === "linked-folder/secret.md"),
	);
	assert.equal(
		report.candidates.filter((hit) => hit.check === "reference").length,
		0,
	);
	for (const doc of report.documents)
		assert.doesNotMatch(
			await readFile(doc.snapshot, "utf8"),
			/PRIVATE LINK TARGET/,
		);
});

test("standalone CLI runs through installed directory and file links", async (t) => {
	const root = await folder(t);
	await put(root, "AGENTS.md", "# Rules\n");
	const source = fileURLToPath(new URL("./checks.ts", import.meta.url));
	await symlink(dirname(source), join(root, "installed"));
	await symlink(source, join(root, "checker.ts"));
	for (const [entry, flags] of [
		[source, []],
		[join(root, "installed/checks.ts"), []],
		[join(root, "checker.ts"), []],
		[join(root, "installed/checks.ts"), ["--preserve-symlinks-main"]],
	] as const) {
		const output = execFileSync(
			process.execPath,
			["--experimental-strip-types", ...flags, entry, root],
			{ encoding: "utf8" },
		);
		assert.ok(output.trim(), `No CLI output from ${entry}`);
		const summary = JSON.parse(output);
		t.after(() =>
			rm(dirname(summary.inventory), { recursive: true, force: true }),
		);
		assert.equal(summary.root, root);
		assert.equal(summary.documents, 1);
		const inventory = JSON.parse(await readFile(summary.inventory, "utf8"));
		assert.equal(inventory.documents[0].file, "AGENTS.md");
	}
});

test("empty scopes are reported without manufacturing findings", async (t) => {
	const root = await folder(t);
	const report = await scan(t, root);
	assert.equal(report.documents.length, 0);
	assert.equal(report.candidates.length, 0);
	assert.ok(report.notChecked.length > 0);
});
