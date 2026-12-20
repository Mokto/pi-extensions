import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitGrepMatches, reviewPaths } from "./review-paths.ts";

test("review search parses the installed Git's null-delimited matches and context", async (t) => {
	const repo = await mkdtemp(join(tmpdir(), "audit-git-grep-"));
	t.after(() => rm(repo, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	await writeFile(join(repo, ".gitignore"), "private.ts\n");
	await writeFile(join(repo, "private.ts"), "REVIEW_MARKER ignored\n");
	await writeFile(
		join(repo, "src:sample.ts"),
		"before\nREVIEW_MARKER: visible\nafter\n",
	);
	const matches = await gitGrepMatches(repo, [
		"-F",
		"-C",
		"1",
		"-e",
		"REVIEW_MARKER",
		"--",
		".",
	]);
	assert.deepEqual(
		Array.from(matches, (row) => row.slice(1)),
		[
			["src:sample.ts", "1", "before"],
			["src:sample.ts", "2", "REVIEW_MARKER: visible"],
			["src:sample.ts", "3", "after"],
		],
	);
});

test("review tools restrict resolved paths to the checkout and exact read inputs", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "audit-review-paths-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const repo = join(dir, "repo");
	const sibling = join(dir, "repo-other");
	await mkdir(repo);
	await mkdir(sibling);
	await mkdir(join(repo, "nested"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	execFileSync("git", ["init", "-q"], { cwd: join(repo, "nested") });
	const source = join(repo, "source.ts");
	const input = join(sibling, "run.diff");
	const unrelated = join(sibling, "other.diff");
	await Promise.all([
		writeFile(source, "source"),
		writeFile(join(repo, ".gitignore"), "private*\nignored-dir/\n"),
		writeFile(join(repo, "private.txt"), "not reviewable"),
		writeFile(join(repo, "nested", "source.ts"), "inner source"),
		symlink("source.ts", join(repo, "private-alias.ts")),
		symlink("private.txt", join(repo, "secret-link.ts")),
		writeFile(input, "input"),
		writeFile(unrelated, "unrelated"),
		symlink(sibling, join(repo, "other")),
		symlink(unrelated, join(repo, "outside.ts")),
		symlink(source, join(repo, "inside.ts")),
	]);
	const { check } = await reviewPaths(repo, [input]);
	assert.equal(await check("inside.ts", "read"), await realpath(source));
	assert.equal(await check(input, "read"), await realpath(input));
	assert.equal(await check(".", "grep"), await realpath(repo));
	await assert.rejects(check(".", "read"), /ordinary files/);
	for (const tool of ["read", "grep"] as const) {
		for (const path of [
			sibling,
			"outside.ts",
			"other/other.diff",
			"../repo-other/other.diff",
		]) {
			await assert.rejects(check(path, tool), /outside the checkout/);
		}
	}
	await assert.rejects(check(input, "grep"), /outside the checkout/);
	for (const path of [
		".git/config",
		"private.txt",
		"private-alias.ts",
		"secret-link.ts",
		"nested/source.ts",
	]) {
		await assert.rejects(check(path, "read"), /files Git lists/);
	}
	await assert.rejects(check("nested", "grep"), /files Git lists/);
	await rm(input);
	await symlink(unrelated, input);
	await assert.rejects(check(input, "read"), /outside the checkout/);
});
