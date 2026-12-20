/**
 * Regression test for squash-merged branch diff bug.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	chunkPath,
	getBaseRef,
	getDiff,
	getIntent,
	getRuleFiles,
	getSnapshotDiff,
	hasUnmergedCommits,
	packDiff,
	resolveBase,
	splitChunks,
	unquoteGitPath,
} from "./git-diff.ts";

function sh(cmd: string, cwd: string): void {
	execFileSync("bash", ["-c", cmd], { cwd, stdio: "pipe" });
}

function makeSquashMergedFixture(): string {
	const dir = mkdtempSync(join(tmpdir(), "audit-git-diff-test-"));
	const originDir = join(dir, "origin.git");
	const repoDir = join(dir, "repo");
	sh(`git init --bare -q "${originDir}"`, dir);
	sh(`git clone -q "${originDir}" "${repoDir}"`, dir);
	sh(
		"git config user.email a@b.c && git config user.name test && git config commit.gpgsign false",
		repoDir,
	);
	writeFileSync(join(repoDir, "file.txt"), "one\n");
	sh(
		"git add . && git commit -qm init && git branch -M main && git push -q origin main",
		repoDir,
	);
	sh("git checkout -qb feature", repoDir);
	writeFileSync(join(repoDir, "file.txt"), "one\ntwo\n");
	sh('git commit -qam "feature commit"', repoDir);
	sh("git checkout -q main", repoDir);
	sh(
		'git merge -q --squash feature && git commit -qm "squash merged feature (#1)" && git push -q origin main',
		repoDir,
	);
	sh("git checkout -q feature && git fetch -q origin", repoDir);
	return repoDir;
}

test("an unborn branch rejects a named base instead of reviewing against an empty tree", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "audit-unborn-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	sh(
		"git init -qb main && git -c user.email=a@b.c -c user.name=test -c commit.gpgsign=false commit --allow-empty -qm initial && git symbolic-ref HEAD refs/heads/orphan",
		repo,
	);
	await assert.rejects(
		resolveBase(repo, "main"),
		/there is no common ancestor/,
	);
	assert.equal((await resolveBase(repo)).head, "");
});

test("hasUnmergedCommits: false once the branch's only commit is already upstream via squash merge", async () => {
	const repoDir = makeSquashMergedFixture();
	try {
		assert.equal(await hasUnmergedCommits(repoDir, "origin/main"), false);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("getDiff: omits the branch-diff leg entirely once it's fully squash-merged upstream", async () => {
	const repoDir = makeSquashMergedFixture();
	try {
		const { diff } = await getDiff(repoDir);
		assert.equal(diff.trim(), "", `expected no diff, got:\n${diff}`);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

/**
 * A fork checkout: origin is the fork, upstream the repo it came from, and
 * `aheadRemote`'s main has one commit the other lacks. The feature branch
 * starts from that main and adds feature.txt.
 */
function makeForkFixture(aheadRemote: "origin" | "upstream"): string {
	const dir = mkdtempSync(join(tmpdir(), "audit-fork-test-"));
	const repoDir = join(dir, "repo");
	sh("git init --bare -q origin.git && git init --bare -q upstream.git", dir);
	sh(`git init -q "${repoDir}"`, dir);
	sh(
		"git config user.email a@b.c && git config user.name test && git config commit.gpgsign false",
		repoDir,
	);
	sh(
		`git remote add origin "${join(dir, "origin.git")}" && git remote add upstream "${join(dir, "upstream.git")}"`,
		repoDir,
	);
	writeFileSync(join(repoDir, "file.txt"), "one\n");
	sh(
		"git add . && git commit -qm init && git branch -M main && git push -q origin main && git push -q upstream main",
		repoDir,
	);
	writeFileSync(join(repoDir, "other.txt"), "theirs\n");
	sh(
		`git add . && git commit -qm "${aheadRemote} only" && git push -q ${aheadRemote} main`,
		repoDir,
	);
	sh(
		`git fetch -q origin && git fetch -q upstream && git checkout -qb feature ${aheadRemote}/main`,
		repoDir,
	);
	writeFileSync(join(repoDir, "feature.txt"), "mine\n");
	sh('git add . && git commit -qm "feature work"', repoDir);
	return dir;
}

for (const aheadRemote of ["upstream", "origin"] as const) {
	test(`getDiff/getIntent on a fork whose ${aheadRemote} main is ahead: only the branch's own files and commits, not ${aheadRemote}'s newer commit`, async () => {
		const dir = makeForkFixture(aheadRemote);
		try {
			const repoDir = join(dir, "repo");
			const { files } = await getDiff(repoDir);
			assert.deepEqual(files, ["feature.txt"]);
			const intent = await getIntent(repoDir);
			assert.match(intent, /feature work/);
			assert.doesNotMatch(intent, / only/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("getBaseRef: a stacked branch diffs against its pull request's base branch, not main", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-stack-test-"));
	try {
		const repoDir = join(dir, "repo");
		sh("git init --bare -q origin.git", dir);
		sh(`git clone -q "${join(dir, "origin.git")}" "${repoDir}"`, dir);
		sh(
			"git config user.email a@b.c && git config user.name test && git config commit.gpgsign false",
			repoDir,
		);
		writeFileSync(join(repoDir, "file.txt"), "one\n");
		sh(
			"git add . && git commit -qm init && git branch -M main && git push -q origin main",
			repoDir,
		);
		writeFileSync(join(repoDir, "parent.txt"), "parent\n");
		sh(
			"git checkout -qb parent && git add . && git commit -qm parent && git push -q origin parent",
			repoDir,
		);
		writeFileSync(join(repoDir, "child.txt"), "child\n");
		sh(
			"git checkout -qb child && git add . && git commit -qm child && git remote set-head origin main",
			repoDir,
		);
		const { head } = await resolveBase(repoDir, "HEAD");
		assert.equal(
			(await getBaseRef(repoDir, head, "parent")).ref,
			"origin/parent",
		);
		assert.equal((await getBaseRef(repoDir, head, "")).ref, "origin/main");
		assert.equal(
			(await getBaseRef(repoDir, head, "deleted-branch")).ref,
			"origin/main",
		);

		const explicit = await resolveBase(repoDir, "origin/parent");
		assert.deepEqual((await getDiff(repoDir, undefined, explicit)).files, [
			"child.txt",
		]);
		assert.match(await getIntent(repoDir, explicit), /## Commits\n\nchild/);
		await assert.rejects(
			resolveBase(repoDir, "wrong-ref"),
			/Couldn't resolve "wrong-ref"/,
		);

		const root = await resolveBase(repoDir, "origin/main");
		assert.deepEqual((await getDiff(repoDir, undefined, root)).files, [
			"child.txt",
			"parent.txt",
		]);
		sh("git rm -q -f child.txt", repoDir);
		assert.deepEqual((await getDiff(repoDir, undefined, explicit)).files, []);
		assert.deepEqual((await getSnapshotDiff(repoDir, "file.txt")).files, [
			"file.txt",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff: reports omissions for a tracked diff over Node's default buffer and fails loudly at its own limit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-large-diff-"));
	try {
		sh(
			"git init -q && git config user.email a@b.c && git config user.name test && git config commit.gpgsign false",
			dir,
		);
		writeFileSync(join(dir, "big.txt"), "old\n");
		writeFileSync(join(dir, "small.txt"), "old\n");
		sh("git add . && git commit -qm init", dir);
		writeFileSync(join(dir, "big.txt"), "x".repeat(1_100_000));
		writeFileSync(join(dir, "small.txt"), "new\n");
		const diff = await getDiff(dir);
		assert.equal(diff.totalCount, 2);
		assert.deepEqual(diff.omitted, ["big.txt"]);
		assert.match(diff.diff, /\+new/);
		writeFileSync(join(dir, "big.txt"), "x".repeat(17 * 1024 * 1024));
		await assert.rejects(getDiff(dir), /Output exceeded 16 MiB/);
		assert.match((await getDiff(dir, "small.txt")).diff, /\+new/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getSnapshotDiff continues past deleted and oversized files but rejects symlink parents", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-snapshot-"));
	try {
		const repo = join(dir, "repo");
		mkdirSync(repo);
		mkdirSync(join(repo, "folder"));
		sh("git init -q", repo);
		writeFileSync(join(repo, "folder", "removed.txt"), "removed");
		writeFileSync(join(repo, "kept.txt"), "keep me\n");
		writeFileSync(join(repo, "large.txt"), "x".repeat(300_000));
		sh("git add .", repo);
		rmSync(join(repo, "folder"), { recursive: true });
		const diff = await getSnapshotDiff(repo, ".");
		assert.deepEqual(diff.files, ["kept.txt", "large.txt"]);
		assert.deepEqual(diff.omitted, ["large.txt"]);
		assert.match(diff.diff, /keep me/);
		mkdirSync(join(dir, "fixture"));
		writeFileSync(join(dir, "fixture", "removed.txt"), "unrelated");
		symlinkSync(join(dir, "fixture"), join(repo, "folder"));
		await assert.rejects(
			getSnapshotDiff(repo, "."),
			/symbolic link in its parent/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("scoped diffs and snapshots interpret brackets literally and exclude untracked generated files before opening them", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-literal-scope-"));
	try {
		sh("git init -q", dir);
		for (const name of ["[id]", "i"]) {
			mkdirSync(join(dir, name));
			writeFileSync(join(dir, name, "page.ts"), "page\n");
		}
		sh("git add .", dir);
		assert.deepEqual((await getDiff(dir, "[id]/page.ts")).files, [
			"[id]/page.ts",
		]);
		assert.deepEqual((await getSnapshotDiff(dir, "[id]")).files, [
			"[id]/page.ts",
		]);
		writeFileSync(join(dir, "big.js.map"), "x".repeat(17 * 1024 * 1024));
		const diff = await getDiff(dir);
		assert.deepEqual(diff.skipped, ["big.js.map"]);
		assert.match(diff.diff, /\+page/);
		sh("git add big.js.map", dir);
		const tracked = await getDiff(dir);
		assert.deepEqual(tracked.skipped, ["big.js.map"]);
		assert.match(tracked.diff, /\+page/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff reviews minified JavaScript and a file named '-' instead of skipping them", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "audit-executable-patch-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	sh("git init -q", repo);
	writeFileSync(join(repo, "-"), "literal filename\n");
	writeFileSync(join(repo, "app.min.js"), "run();\n");
	for (const tracked of [false, true]) {
		if (tracked) sh("git add -- - app.min.js", repo);
		const diff = await getDiff(repo);
		assert.deepEqual(diff.skipped, []);
		assert.deepEqual(diff.files.sort(), ["-", "app.min.js"]);
		assert.match(diff.diff, /\+run\(\);/);
		assert.match(diff.diff, /\+literal filename/);
	}
	const snapshot = await getSnapshotDiff(repo, "-");
	assert.deepEqual(snapshot.files, ["-"]);
	writeFileSync(join(repo, "app.min.js"), "x".repeat(220_000));
	const oversized = await getDiff(repo);
	assert.deepEqual(oversized.skipped, []);
	assert.deepEqual(oversized.omitted, ["app.min.js"]);
});

function wrapGit(t: TestContext, dir: string, script: string) {
	const savedPath = process.env.PATH;
	const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	writeFileSync(
		join(dir, "git"),
		`#!/bin/sh\n${script}\nexec "${git}" "$@"\n`,
		{ mode: 0o700 },
	);
	process.env.PATH = `${dir}:${savedPath}`;
	t.after(() => {
		process.env.PATH = savedPath;
	});
}

test("getDiff stops if a file moves from untracked to staged during collection", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-staging-during-diff-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	sh("git init -q", repo);
	writeFileSync(join(repo, "new.ts"), "new content\n");
	wrapGit(t, dir, 'case "$1" in ls-files) git add -- new.ts || exit ;; esac');
	await assert.rejects(getDiff(repo), /tracked changes shifted/);
});

test("getDiff stops if an existing patch changes without a path change during collection", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-edit-during-diff-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repo = join(dir, "repo");
	mkdirSync(repo);
	sh("git init -q", repo);
	writeFileSync(join(repo, "tracked.ts"), "base\n");
	sh(
		"git add tracked.ts && git -c user.email=a@b.c -c user.name=test -c commit.gpgsign=false commit -qm base",
		repo,
	);
	writeFileSync(join(repo, "tracked.ts"), "first edit\n");
	wrapGit(
		t,
		dir,
		'case "$1" in ls-files) printf "second edit\\n" > tracked.ts ;; esac',
	);
	await assert.rejects(
		getDiff(repo, undefined, await resolveBase(repo, "HEAD")),
		/tracked changes shifted/,
	);
});

test("getDiff reviews changed submodule pointers but not dirty submodule source", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "audit-submodule-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	sh(
		"git init -qb main && git config user.name test && git config user.email a@b.c && git config commit.gpgsign false",
		repo,
	);
	const nested = join(repo, "component");
	mkdirSync(nested);
	sh(
		"git init -q && git config user.name test && git config user.email a@b.c && git config commit.gpgsign false",
		nested,
	);
	const source = join(nested, "source.ts");
	writeFileSync(source, "export const source = 1;\n");
	sh("git add . && git commit -qm initial", nested);
	sh(
		'git update-index --add --cacheinfo "160000,$(git -C component rev-parse HEAD),component" && git commit -qm pointer && git config diff.ignoreSubmodules all && git config diff.submodule log',
		repo,
	);
	sh("git commit --allow-empty -qm second", nested);
	const base = await resolveBase(repo, "HEAD");
	const diff = await getDiff(repo, undefined, base);
	assert.deepEqual(diff.unavailable, []);
	assert.deepEqual(diff.files, ["component"]);
	assert.match(diff.diff, /^\+Subproject commit [a-f0-9]+$/m);
	sh("git -C component checkout -q HEAD^", repo);
	writeFileSync(source, "export const source = 2;\n");
	const dirty = await getDiff(repo, undefined, base);
	assert.deepEqual(dirty.unavailable, ["component"]);
	assert.equal(dirty.shownCount, 0);
	const snapshot = await getSnapshotDiff(repo, ".");
	assert.deepEqual(snapshot.nestedCheckouts, ["component"]);
	assert.equal(snapshot.shownCount, 0);
});

test("getDiff keeps tracked and new text reviewable with no-prefix Git configuration", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "audit-prefixes-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	sh("git init -q && git config diff.noprefix true", repo);
	writeFileSync(join(repo, "tracked.ts"), "old\n");
	sh(
		"git add tracked.ts && git -c user.email=a@b.c -c user.name=test -c commit.gpgsign=false commit -qm base",
		repo,
	);
	writeFileSync(join(repo, "tracked.ts"), "changed\n");
	writeFileSync(join(repo, "new.ts"), "new\n");
	const diff = await getDiff(repo, undefined, await resolveBase(repo, "HEAD"));
	assert.deepEqual(diff.unavailable, []);
	assert.match(diff.diff, /^diff --git a\/tracked\.ts b\/tracked\.ts$/m);
	assert.match(diff.diff, /^diff --git a\/new\.ts b\/new\.ts$/m);
});

test("getDiff keeps Git arguments bounded when many generated paths change", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-many-generated-"));
	const repo = join(dir, "repo");
	try {
		mkdirSync(repo);
		sh("git init -q", repo);
		mkdirSync(join(repo, "nested.map"));
		const generated = Array.from(
			{ length: 330 },
			(_, i) => `nested.map/${i}-${"x".repeat(195)}.map`,
		);
		generated.push("package-lock.json", "nested.map/app.min.css");
		for (const path of generated)
			writeFileSync(join(repo, path), "generated\n");
		writeFileSync(join(repo, "nested.map", "source.ts"), "source\n");
		sh("git add .", repo);
		wrapGit(t, dir, 'if [ "$1" = diff ] && [ "$#" -gt 48 ]; then exit 90; fi');
		const diff = await getDiff(repo);
		assert.deepEqual([...diff.skipped].sort(), generated.sort());
		assert.deepEqual(diff.omitted, []);
		assert.equal(diff.shownCount, 1);
		assert.match(diff.diff, /\+source/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff separates unreadable files from reviewed text and metadata changes", async (t) => {
	const repo = mkdtempSync(join(tmpdir(), "audit-no-readable-patch-"));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	sh("git init -qb main", repo);
	writeFileSync(join(repo, ".gitattributes"), "hidden.ts -diff\n");
	writeFileSync(join(repo, "hidden.ts"), "export const hidden = 1;\n");
	writeFileSync(join(repo, "rename.ts"), "export const same = 1;\n");
	sh(
		"git add . && git -c user.email=a@b.c -c user.name=test -c commit.gpgsign=false commit -qm initial",
		repo,
	);
	writeFileSync(join(repo, "hidden.ts"), "export const hidden = 2;\n");
	writeFileSync(join(repo, "image.dat"), Buffer.from([0, 1, 2]));
	writeFileSync(join(repo, "visible.ts"), "export const visible = 2;\n");
	sh("git mv rename.ts renamed.ts", repo);
	const packed = await getDiff(
		repo,
		undefined,
		await resolveBase(repo, "HEAD"),
	);
	assert.deepEqual([...packed.unavailable].sort(), ["hidden.ts", "image.dat"]);
	assert.deepEqual([...(packed.digests?.keys() ?? [])].sort(), [
		"renamed.ts",
		"visible.ts",
	]);
	assert.equal(packed.shownCount, 2);
	assert.match(
		packed.diff,
		/hidden\.ts \(not fully in this diff: no readable Git patch\)/,
	);
	assert.doesNotMatch(packed.diff, /^(Binary files|GIT binary patch)/m);

	sh("git add image.dat", repo);
	const snapshot = await getSnapshotDiff(repo, "image.dat");
	assert.deepEqual(snapshot.unavailable, ["image.dat"]);
	assert.equal(snapshot.diff, "");
});

test("getDiff lists a nested Git checkout separately and reviews the outer files", async () => {
	const repo = mkdtempSync(join(tmpdir(), "audit-nested-checkout-"));
	try {
		const nested = join(repo, "nested");
		mkdirSync(nested);
		sh("git init -q", repo);
		sh("git init -q", nested);
		writeFileSync(join(nested, "nested.ts"), "inner only\n");
		writeFileSync(join(repo, "outer.ts"), "review me\n");
		const diff = await getDiff(repo);
		assert.deepEqual(diff.nestedCheckouts, ["nested/"]);
		assert.deepEqual(diff.files, ["outer.ts"]);
		assert.deepEqual(diff.omitted, []);
		assert.match(diff.diff, /\+review me/);
		assert.doesNotMatch(diff.diff, /nested\/|inner only/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("getDiff skips an untracked file removed after listing but reports other Git failures", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "audit-disappearing-file-"));
	const repo = join(dir, "repo");
	try {
		mkdirSync(repo);
		sh("git init -q", repo);
		writeFileSync(join(repo, "gone.ts"), "gone\n");
		writeFileSync(join(repo, "kept.ts"), "keep me\n");
		wrapGit(
			t,
			dir,
			`for arg in "$@"; do
	case "$arg" in
		gone.ts) rm gone.ts ;;
		error.ts) echo "unrelated Git failure" >&2; exit 99 ;;
	esac
done`,
		);
		const diff = await getDiff(repo);
		assert.deepEqual(diff.files, ["kept.ts"]);
		assert.match(diff.diff, /\+keep me/);
		writeFileSync(join(repo, "error.ts"), "error\n");
		await assert.rejects(getDiff(repo), /unrelated Git failure/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff shortens tracked context instead of omitting a new file that fits", async () => {
	const repo = mkdtempSync(join(tmpdir(), "audit-context-budget-"));
	try {
		sh("git init -q", repo);
		const tracked = join(repo, "tracked.js");
		const original = `function large() {\n  // wide context marker\n${`  // ${"x".repeat(55)}\n`.repeat(1550)}  return 1;\n}\n`;
		writeFileSync(tracked, original);
		sh(
			"git add tracked.js && git -c user.name=test -c user.email=a@b.c -c commit.gpgsign=false commit -qm base",
			repo,
		);
		writeFileSync(tracked, original.replace("return 1", "return 2"));
		writeFileSync(join(repo, "new.js"), `// ${"x".repeat(110)}\n`.repeat(985));
		const diff = await getDiff(
			repo,
			undefined,
			await resolveBase(repo, "HEAD"),
		);
		assert.deepEqual(diff.omitted, []);
		assert.equal(diff.shownCount, 2);
		assert.match(diff.diff, /\+ {2}return 2/);
		assert.doesNotMatch(diff.diff, /wide context marker/);

		writeFileSync(join(repo, "new.js"), `// ${"x".repeat(110)}\n`.repeat(2000));
		const incomplete = await getDiff(
			repo,
			undefined,
			await resolveBase(repo, "HEAD"),
		);
		assert.deepEqual(incomplete.omitted, ["new.js"]);
		assert.match(incomplete.diff, /wide context marker/);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

const fileDiff = (path: string, body: string) =>
	`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}\n`;

test("packDiff: over the limit, skips whole files but still names every one, instead of cutting mid-file", () => {
	const raw = [
		fileDiff("small.ts", "+a"),
		fileDiff("huge.ts", `+${"x".repeat(500)}`),
		fileDiff("pnpm-lock.yaml", "+lock"),
		fileDiff("late.ts", "+b"),
	].join("");
	const { diff, omitted, skipped, shownCount, totalCount } = packDiff(raw, 300);
	assert.deepEqual(omitted, ["huge.ts"]);
	assert.deepEqual([shownCount, totalCount], [2, 4]);
	assert.deepEqual(skipped, ["pnpm-lock.yaml"]);
	assert.match(diff, /^# Changed files \(4\)/);
	assert.match(diff, /- huge\.ts \(not in this diff: over the size limit\)/);
	assert.match(
		diff,
		/- pnpm-lock\.yaml \(not in this diff: lockfile or generated\)/,
	);
	assert.match(diff, /\+a/);
	assert.match(diff, /\+b/, "a file after the oversized one must still fit");
	assert.doesNotMatch(diff, /xxx|\+lock/);
	assert.deepEqual(packDiff(""), {
		diff: "",
		files: [],
		omitted: [],
		unavailable: [],
		skipped: [],
		nestedCheckouts: [],
		shownCount: 0,
		totalCount: 0,
		digests: new Map(),
	});
});

test("packDiff: a lockfile-only change yields no diff, so lenses aren't launched on a bare file list", () => {
	const { diff, skipped } = packDiff(fileDiff("pnpm-lock.yaml", "+lock"));
	assert.equal(diff, "");
	assert.deepEqual(skipped, ["pnpm-lock.yaml"]);
});

test("packDiff: a file split across committed and uncommitted diffs is 'partly' shown, not 'not in this diff'", () => {
	const raw =
		fileDiff("a.ts", "+one") + fileDiff("a.ts", `+${"x".repeat(500)}`);
	const { diff, omitted } = packDiff(raw, 300);
	assert.match(diff, /- a\.ts \(only partly in this diff/);
	assert.doesNotMatch(diff, /- a\.ts \(not in this diff/);
	assert.match(diff, /^# Changed files \(1\)/);
	assert.deepEqual(omitted, ["a.ts"]);
});

test("hasUnmergedCommits: true for a genuinely unmerged commit (no regression on the normal case)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-git-diff-test-"));
	try {
		const originDir = join(dir, "origin.git");
		const repoDir = join(dir, "repo");
		sh(`git init --bare -q "${originDir}"`, dir);
		sh(`git clone -q "${originDir}" "${repoDir}"`, dir);
		sh(
			"git config user.email a@b.c && git config user.name test && git config commit.gpgsign false",
			repoDir,
		);
		writeFileSync(join(repoDir, "file.txt"), "one\n");
		sh(
			"git add . && git commit -qm init && git branch -M main && git push -q origin main",
			repoDir,
		);
		sh("git checkout -qb feature", repoDir);
		writeFileSync(join(repoDir, "file.txt"), "one\ntwo\n");
		sh('git commit -qam "feature commit, never merged"', repoDir);
		assert.equal(await hasUnmergedCommits(repoDir, "origin/main"), true);
		const { diff } = await getDiff(repoDir);
		assert.match(diff, /\+two/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getIntent: carries an unmerged commit's message, so lenses can check the code against it", async () => {
	const repoDir = makeSquashMergedFixture();
	try {
		writeFileSync(join(repoDir, "file.txt"), "one\ntwo\nthree\n");
		sh('git commit -qam "cache the price list" -m "for one hour"', repoDir);
		const intent = await getIntent(repoDir);
		assert.match(intent, /## Commits\n\ncache the price list\n\nfor one hour/);
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("getIntent only includes open PR text for the selected base", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-pr-intent-"));
	const repo = join(dir, "repo");
	const savedPath = process.env.PATH;
	try {
		mkdirSync(repo);
		sh(
			"git init -q -b main && git config user.email a@b.c && git config user.name test && git config commit.gpgsign false && git commit -qm base --allow-empty && git branch parent && git checkout -qb feature",
			repo,
		);
		writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
		sh("git add . && git commit -qm feature", repo);
		sh("git update-ref refs/remotes/origin/main main", repo);
		const mock = (state: string, body: string | null = "PR body") =>
			writeFileSync(
				join(dir, "gh"),
				`#!/bin/sh\nprintf '%s' '${JSON.stringify({ state, baseRefName: "main", title: "PR title", body })}'\n`,
				{ mode: 0o700 },
			);
		process.env.PATH = `${dir}:${savedPath}`;
		mock("OPEN");
		assert.match(
			await getIntent(repo, await resolveBase(repo, "main")),
			/PR title\n\nPR body/,
		);
		assert.doesNotMatch(
			await getIntent(repo, await resolveBase(repo, "parent")),
			/PR title/,
		);
		const fullRef = await resolveBase(repo, "refs/remotes/origin/main");
		assert.match(await getIntent(repo, fullRef), /PR title\n\nPR body/);
		mock("OPEN", null);
		const noBody = await getIntent(repo, await resolveBase(repo, "main"));
		assert.match(noBody, /PR title/);
		assert.doesNotMatch(noBody, /null|undefined/);
		mock("CLOSED");
		assert.doesNotMatch(
			await getIntent(repo, await resolveBase(repo, "main")),
			/PR title/,
		);
	} finally {
		process.env.PATH = savedPath;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getIntent: empty once the branch is squash-merged, instead of replaying stale commit messages", async () => {
	const repoDir = makeSquashMergedFixture();
	try {
		assert.equal(await getIntent(repoDir), "");
	} finally {
		rmSync(repoDir, { recursive: true, force: true });
	}
});

test("getRuleFiles: finds rules in a changed file's own and parent folders, not in sibling folders", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-rules-test-"));
	try {
		for (const p of [
			"AGENTS.md",
			"frontend/AGENTS.md",
			"frontend/apps/web/CLAUDE.md",
			"frontend/apps/marketing/AGENTS.md",
		]) {
			mkdirSync(join(dir, p, ".."), { recursive: true });
			writeFileSync(join(dir, p), "rules\n");
		}
		assert.deepEqual(
			await getRuleFiles(dir, [
				"frontend/apps/web/src/page.ts",
				"backend/app.py",
			]),
			["AGENTS.md", "frontend/AGENTS.md", "frontend/apps/web/CLAUDE.md"],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** The staged diff git itself prints for new files with these names (it quotes some of them). */
function gitDiffOf(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "audit-paths-test-"));
	try {
		sh(
			"git init -q && git config user.email a@b.c && git config user.name t && echo a > base.txt && git add . && git commit -qm base",
			dir,
		);
		for (const [name, body] of Object.entries(files)) {
			mkdirSync(join(dir, name, ".."), { recursive: true });
			writeFileSync(join(dir, name), body);
		}
		sh("git add -A", dir);
		return execFileSync("git", ["diff", "--cached"], {
			cwd: dir,
			encoding: "utf8",
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The staged diff git prints when `from` is renamed to `to`. */
function renameDiffOf(from: string, to: string): string {
	const dir = mkdtempSync(join(tmpdir(), "audit-rename-test-"));
	try {
		sh(
			"git init -q && git config user.email a@b.c && git config user.name t",
			dir,
		);
		mkdirSync(join(dir, from, ".."), { recursive: true });
		writeFileSync(
			join(dir, from),
			"export const a = 1;\nexport const b = 2;\n",
		);
		sh("git add -A && git commit -qm base", dir);
		mkdirSync(join(dir, to, ".."), { recursive: true });
		sh(`git mv ${JSON.stringify(from)} ${JSON.stringify(to)}`, dir);
		return execFileSync("git", ["diff", "--cached"], {
			cwd: dir,
			encoding: "utf8",
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("chunkPath: a renamed file whose paths both contain ' b/' (or only the new one does) is named by the new path, not cut at the last ' b/'", () => {
	for (const [from, to] of [
		["sp ace b/old.ts", "sp ace b/new.ts"],
		["old.ts", "sp ace b/c.ts"],
		["café.ts", "日本 b/x.ts"],
	]) {
		const diff = renameDiffOf(from, to);
		assert.match(diff, /rename to /, "git printed a rename header");
		assert.equal(chunkPath(diff), to, `${from} -> ${to}`);
	}
});

test("chunkPath: reads the path from real git output for non-ASCII names, quotes, and a folder named like ' b/'", () => {
	const names = [
		"café.ts",
		'a "q" b.ts',
		"sp ace b/c.ts",
		"日本.ts",
		"plain.ts",
	];
	const diff = gitDiffOf(Object.fromEntries(names.map((n) => [n, "x\n"])));
	const paths = splitChunks(diff).filter(Boolean).map(chunkPath);
	assert.deepEqual([...paths].sort(), [...names].sort());
});

test("packDiff: a non-ASCII file is named in the changed-file list, not '(unknown)'", () => {
	const diff = gitDiffOf({ "café.ts": "x\n" });
	const packed = packDiff(diff);
	assert.deepEqual(packed.files, ["café.ts"]);
	assert.doesNotMatch(packed.diff, /\(unknown\)/);
});

test("unquoteGitPath: octal bytes decode as UTF-8, and C escapes and quotes come back as the characters they stand for", () => {
	assert.equal(unquoteGitPath("caf\\303\\251.ts"), "café.ts");
	assert.equal(unquoteGitPath('a \\"q\\" b\\t.ts'), 'a "q" b\t.ts');
	assert.equal(unquoteGitPath("back\\\\slash"), "back\\slash");
	assert.equal(
		unquoteGitPath("ends\\"),
		"ends\\",
		"a lone trailing backslash stays a backslash, not a NUL",
	);
});

test("getDiff: an untracked file with a non-ASCII name is reviewed, not silently skipped", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-untracked-test-"));
	try {
		sh(
			"git init -q && git config user.email a@b.c && git config user.name t && echo a > base.txt && git add . && git commit -qm base",
			dir,
		);
		writeFileSync(join(dir, "café.ts"), "export const x = 1;\n");
		writeFileSync(join(dir, "plain.ts"), "export const y = 2;\n");
		const { files, diff } = await getDiff(dir);
		assert.deepEqual([...files].sort(), ["café.ts", "plain.ts"]);
		assert.match(diff, /\+export const x = 1;/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff: an untracked file whose name starts with a space is reviewed, not renamed by trimming", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-untracked-test-"));
	try {
		sh(
			"git init -q && git config user.email a@b.c && git config user.name t && echo a > base.txt && git add . && git commit -qm base",
			dir,
		);
		writeFileSync(join(dir, " lead.ts"), "export const x = 1;\n");
		const { files } = await getDiff(dir);
		assert.deepEqual([...files], [" lead.ts"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("getDiff: shows whole functions when the diff stays small, and falls back to fewer context lines when it wouldn't", async () => {
	const dir = mkdtempSync(join(tmpdir(), "audit-context-test-"));
	try {
		const fn = (name: string, lines: number) =>
			[
				`function ${name}() {`,
				...Array.from({ length: lines }, (_, i) => `\tconst v${i} = ${i};`),
				"}",
			].join("\n");
		sh(
			"git init -q && git config user.email a@b.c && git config user.name t && git config commit.gpgsign false",
			dir,
		);
		writeFileSync(join(dir, "small.ts"), `${fn("small", 30)}\n`);
		sh("git add . && git commit -qm init", dir);
		writeFileSync(
			join(dir, "small.ts"),
			`${fn("small", 30).replace("v20 = 20", "v20 = 99")}\n`,
		);
		assert.match((await getDiff(dir)).diff, /^ function small\(\)/m);

		writeFileSync(join(dir, "big.ts"), `${fn("big", 6000)}\n`);
		sh("git add big.ts && git commit -qm big", dir);
		writeFileSync(
			join(dir, "big.ts"),
			`${fn("big", 6000).replace("v3000 = 3000", "v3000 = 1")}\n`,
		);
		const { diff } = await getDiff(dir);
		assert.ok(diff.length < 100_000, `diff is ${diff.length} chars`);
		assert.doesNotMatch(diff, /^ function small\(\)/m);
		assert.match(diff, /v20 = 99/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
