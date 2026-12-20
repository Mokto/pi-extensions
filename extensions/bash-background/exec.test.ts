// Run: node --test --experimental-strip-types exec.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { type ExecDeps, execWithHandoff } from "./exec.ts";

const shell = { shell: "/bin/bash", args: ["-c"] };
const alive = (pid: number) => {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(
	command: string,
	over: Partial<ExecDeps> = {},
	timeout?: number,
	signal?: AbortSignal,
) {
	let out = "";
	const adopted: { stdout: string; pid?: number }[] = [];
	const deps: ExecDeps = {
		shell,
		thresholdMs: 300,
		adopt: async (a) => {
			adopted.push({ stdout: a.stdout.toString(), pid: a.child.pid });
			return "p1";
		},
		...over,
	};
	const p = execWithHandoff(deps, command, process.cwd(), {
		onData: (d) => {
			out += d;
		},
		timeout,
		signal,
		env: process.env,
	});
	return { p, out: () => out, adopted };
}

test("a fast command returns its exit code and output", async () => {
	const r = run("echo hi; exit 3");
	assert.deepEqual(await r.p, { exitCode: 3 });
	assert.equal(r.out(), "hi\n");
});

test("a slow command is handed off with the output so far", async () => {
	const r = run("echo early; sleep 30");
	const res = await r.p;
	assert.equal(res.handoffId, "p1");
	assert.equal(r.adopted[0].stdout, "early\n");
	process.kill(-(r.adopted[0].pid as number), "SIGKILL");
});

test("when the manager can't take the child the command stays in the foreground", async () => {
	const r = run("sleep 0.6; echo done", { adopt: async () => null });
	assert.deepEqual(await r.p, { exitCode: 0 });
	assert.equal(r.out(), "done\n");
});

test("no handoff with an infinite threshold", async () => {
	const r = run("sleep 0.5; echo ok", {
		thresholdMs: Number.POSITIVE_INFINITY,
	});
	assert.deepEqual(await r.p, { exitCode: 0 });
	assert.equal(r.adopted.length, 0);
});

test("a timeout shorter than the threshold kills the command", async () => {
	await assert.rejects(run("sleep 30", {}, 0.1).p, /timeout:0\.1/);
});

test("a timeout longer than the threshold is still enforced after the handoff, and reported", async () => {
	const timedOut: string[] = [];
	const r = run(
		"sleep 30",
		{ onBackgroundTimeout: (id, s) => timedOut.push(`${id}:${s}`) },
		1,
	);
	const { handoffId } = await r.p;
	assert.equal(handoffId, "p1");
	const pid = r.adopted[0].pid as number;
	assert.equal(alive(pid), true);
	await sleep(1000);
	assert.equal(alive(pid), false);
	assert.deepEqual(timedOut, ["p1:1"]);
});

test("abort kills a foreground command but not a handed-off one", async () => {
	const fg = new AbortController();
	const a = run("sleep 30", { thresholdMs: 5000 }, undefined, fg.signal);
	setTimeout(() => fg.abort(), 50);
	await assert.rejects(a.p, /aborted/);

	const bg = new AbortController();
	const b = run("sleep 30", {}, undefined, bg.signal);
	await b.p;
	bg.abort();
	await sleep(100);
	const pid = b.adopted[0].pid as number;
	assert.equal(alive(pid), true);
	process.kill(-pid, "SIGKILL");
});

test("a backgrounded grandchild holding the pipes still hands off", async () => {
	const r = run("(sleep 30 &) ; echo started");
	assert.equal((await r.p).handoffId, "p1");
	process.kill(-(r.adopted[0].pid as number), "SIGKILL");
});

test("children not yet handed off die with pi", async () => {
	const script = `
		import { execWithHandoff } from "${import.meta.dirname}/exec.ts";
		execWithHandoff({ shell: { shell: "/bin/bash", args: ["-c"] }, thresholdMs: 60000, adopt: async () => null },
			"sleep 1234.5", process.cwd(), { onData() {}, env: process.env }).catch(() => {});
		setTimeout(() => process.exit(0), 300);`;
	spawnSync("node", ["--input-type=module", "-e", script]);
	await sleep(200);
	assert.equal(
		spawnSync("pgrep", ["-f", "sleep 1234.5"]).stdout.toString().trim(),
		"",
	);
});
