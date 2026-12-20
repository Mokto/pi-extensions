/**
 * Run: node --test --experimental-strip-types child.test.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runChild } from "./child.ts";

const fakePi = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.FAKE_MODE;
const session = process.env.FAKE_SESSION;
fs.writeFileSync(process.env.FAKE_PID, String(process.pid));
const say = (text) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
if (mode === "ok") console.log("answer: 42");
else if (mode === "empty") {}
else if (mode === "crash") {
  fs.writeFileSync(session, say("found the pod") + "\n" + say("half a line").slice(0, 30));
  process.exit(3);
} else if (mode === "oom") process.kill(process.pid, "SIGKILL");
else setInterval(() => {}, 1000);
`;

async function scene(
	mode: string,
	opts: {
		timeoutMs?: number;
		signal?: AbortSignal;
		onStarted?: () => void;
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "scout-child-"));
	await writeFile(join(dir, "pi"), fakePi, { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	try {
		const pidFile = join(dir, "pid");
		const result = await runChild({
			args: ["--print", "task"],
			env: {
				...process.env,
				FAKE_MODE: mode,
				FAKE_SESSION: join(dir, "session.jsonl"),
				FAKE_PID: pidFile,
			},
			timeoutMs: opts.timeoutMs ?? 5000,
			signal: opts.signal,
			sessionPath: join(dir, "session.jsonl"),
			role: { name: "scout", label: "Scout" },
			poll: async () => {},
			pollMs: 50,
		});
		const pid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
		return { result, pid };
	} finally {
		process.env.PATH = path;
		await rm(dir, { recursive: true, force: true });
	}
}

const text = (r: { content: { text: string }[] }) => r.content[0].text;
const alive = (pid: number) => {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("a finished child is a normal result", async () => {
	const { result } = await scene("ok");
	assert.equal(result.isError, undefined);
	assert.equal(text(result), "answer: 42");
});

test("a child that exits 0 with no output is an error", async () => {
	const { result } = await scene("empty");
	assert.equal(result.isError, true);
	assert.equal(text(result), "Scout returned no output.");
});

test("a crashed child is an error that keeps partial findings, even with a cut-off last line", async () => {
	const { result } = await scene("crash");
	assert.equal(result.isError, true);
	assert.match(text(result), /^Scout exited 3\.\n\nfound the pod/);
});

test("a child killed by the OS is an error that says so", async () => {
	const { result } = await scene("oom");
	assert.equal(result.isError, true);
	assert.match(text(result), /Scout failed: killed \(SIGKILL\) by the OS/);
});

test("the wall-clock timeout kills the child and reports an error", async () => {
	const { result, pid } = await scene("hang", { timeoutMs: 300 });
	assert.equal(result.isError, true);
	assert.match(text(result), /Scout failed: wall-clock timeout \(0s\)/);
	assert.equal(alive(pid), false);
});

test("aborting kills the child and reports an error, not a finding", async () => {
	const abort = new AbortController();
	setTimeout(() => abort.abort(), 400);
	const { result, pid } = await scene("hang", { signal: abort.signal });
	assert.equal(result.isError, true);
	assert.equal(text(result), "Scout failed: aborted by caller.");
	assert.equal(alive(pid), false);
});

test("a signal that was already aborted still stops the child", async () => {
	const { result, pid } = await scene("hang", { signal: AbortSignal.abort() });
	assert.equal(result.isError, true);
	assert.equal(text(result), "Scout failed: aborted by caller.");
	assert.equal(alive(pid), false);
});

test("a missing pi binary is an error", async () => {
	const path = process.env.PATH;
	process.env.PATH = "/nonexistent";
	try {
		const result = await runChild({
			args: [],
			env: { PATH: "/nonexistent" },
			timeoutMs: 1000,
			sessionPath: "/nonexistent/session.jsonl",
			role: { name: "worker", label: "Worker" },
			poll: async () => {},
			pollMs: 50,
		});
		assert.equal(result.isError, true);
		assert.match(text(result), /^Failed to spawn worker: .*Is 'pi' on PATH\?/);
	} finally {
		process.env.PATH = path;
	}
});
