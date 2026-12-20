import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const shimDir = fileURLToPath(new URL("./bin", import.meta.url));

function setup() {
	const root = mkdtempSync(join(tmpdir(), "op-cache-test-"));
	const fakeDir = join(root, "fake");
	const cacheDir = join(root, "cache");
	execFileSync("mkdir", [fakeDir, cacheDir]);
	const calls = join(root, "calls");
	writeFileSync(calls, "");
	writeFileSync(
		join(fakeDir, "op"),
		`#!/bin/sh\necho "$* tty=$(tty) ppid=$PPID cwd=$PWD" >> ${calls}\n[ "$1" = stdin ] && cat\n[ "$2" = fail ] && exit 3\nprintf 'secret:%s\\n\\n' "$*"\n`,
		{ mode: 0o755 },
	);
	const env = {
		PATH: `${shimDir}:${fakeDir}:/usr/bin:/bin`,
		PI_OP_CACHE_DIR: cacheDir,
		PI_OP_CACHE_KEY: "k".repeat(64),
	};
	const op = (
		args: string[],
		extra: Record<string, string> = {},
		opts: { input?: string; cwd?: string } = {},
	) =>
		spawnSync("op", args, {
			env: { ...env, ...extra },
			encoding: "utf8",
			...opts,
		});
	const callCount = () =>
		readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
	const callLines = () =>
		readFileSync(calls, "utf8").split("\n").filter(Boolean);
	return { op, callCount, callLines, root };
}

test("caches reads byte-for-byte, honours force, clears on writes", () => {
	const { op, callCount } = setup();
	const read = ["read", "op://v/i/p"];

	assert.equal(op(read).stdout, "secret:read op://v/i/p\n\n");
	const hit = op(read);
	assert.equal(hit.stdout, "secret:read op://v/i/p\n\n");
	assert.match(hit.stderr, /served from cache/);
	assert.equal(callCount(), 1);

	op(read, { OP_CACHE_FORCE: "1" });
	assert.equal(callCount(), 2);

	op(["item", "edit", "x"]);
	op(read);
	assert.equal(callCount(), 4);
});

test("does not cache failures or out-file reads", () => {
	const { op, callCount } = setup();
	assert.equal(op(["read", "fail"]).status, 3);
	assert.equal(op(["read", "fail"]).status, 3);
	op(["read", "op://v/i/p", "--out-file", "/dev/null"]);
	op(["read", "op://v/i/p", "--out-file", "/dev/null"]);
	assert.equal(callCount(), 4);
});

test("passes through outside pi", () => {
	const { op, callCount } = setup();
	op(["read", "x"], { PI_OP_CACHE_DIR: "" });
	op(["read", "x"], { PI_OP_CACHE_DIR: "" });
	assert.equal(callCount(), 2);
});

test("misses and writes from separate calls share one broker tty; run bypasses it", {
	skip: process.platform !== "darwin",
}, () => {
	const { op, callLines, root } = setup();
	const broker = {
		PI_OP_NODE: process.execPath,
		PI_OP_BROKER_SOCK: join(root, "b", "sock"),
	};
	try {
		assert.equal(
			op(["read", "op://v/a/p"], broker).stdout,
			"secret:read op://v/a/p\n\n",
		);
		assert.equal(op(["item", "get", "b"], broker).status, 0);
		const write = op(["stdin", "x"], broker, { input: "piped\n", cwd: root });
		assert.match(write.stdout, /^piped\nsecret:stdin x/);
		assert.equal(op(["run", "--", "true"], broker).status, 0);
		const lines = callLines();
		const ttys = lines.map((l) => l.match(/tty=(\S+)/)?.[1]);
		assert.match(ttys[0], /^\/dev\/tty/);
		assert.equal(ttys[1], ttys[0]);
		assert.match(lines[2], new RegExp(`cwd=.*${root.split("/").pop()}`));
		assert.notEqual(ttys[3], ttys[0]);
	} finally {
		const ppid = callLines()[0]?.match(/ppid=(\d+)/)?.[1];
		if (ppid) process.kill(Number(ppid));
	}
});
