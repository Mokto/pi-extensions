// Run: node --test --experimental-strip-types jobs-status.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitedJobs, listText, statusText, trackJobs } from "./jobs-status.ts";

const job = (over: Record<string, unknown> = {}) => ({
	status: "running",
	wake: {
		exitAttention: { success: "turn", failure: "turn" },
		watches: [],
	},
	...over,
});

test("awaitedJobs counts live jobs that wake on exit until a watch fires", () => {
	const errorWatch = job({
		wake: {
			exitAttention: { success: "turn", failure: "turn" },
			watches: [{ fired: false }],
		},
	});
	const readyServer = job({
		wake: {
			exitAttention: { success: "turn", failure: "turn" },
			watches: [{ fired: false }, { fired: true }],
		},
	});
	const quiet = job({
		wake: {
			exitAttention: { success: "context", failure: "context" },
			watches: [],
		},
	});
	assert.equal(
		awaitedJobs([
			job(),
			job({ status: "exited" }),
			errorWatch,
			readyServer,
			quiet,
		]).length,
		2,
	);
	assert.equal(
		awaitedJobs([{ status: "running" }, { status: "killed" }]).length,
		0,
	);
});

test("statusText", () => {
	assert.equal(statusText(0), undefined);
	assert.equal(statusText(1), "1 background job running");
	assert.equal(statusText(2), "2 background jobs running");
});

const bus = (getJobs: () => unknown[]) => {
	const handlers: (() => void)[] = [];
	return {
		handlers,
		emit: (_c: string, p: unknown) =>
			(p as { reply: (l: unknown[]) => void }).reply(getJobs()),
		on: (_c: string, h: () => void) => {
			handlers.push(h);
			return () => {};
		},
	};
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("status clears only after the grace period", async () => {
	let jobs = [job()];
	const b = bus(() => jobs);
	const seen: (string | undefined)[] = [];
	const stop = trackJobs(b, (t) => seen.push(t), {
		graceMs: 50,
		pollMs: 10_000,
	});
	b.handlers[0]();
	await sleep(10);
	jobs = [job({ status: "exited" })];
	b.handlers[0]();
	await sleep(10);
	assert.deepEqual(seen, ["1 background job running"]);
	await sleep(100);
	assert.deepEqual(seen, ["1 background job running", undefined]);
	stop();
});

test("a job whose watch fires is dropped by the poll", async () => {
	const watched = {
		status: "running",
		wake: {
			exitAttention: { success: "turn", failure: "turn" },
			watches: [{ fired: true }],
		},
	};
	let jobs: unknown[] = [job()];
	const b = bus(() => jobs);
	const seen: (string | undefined)[] = [];
	const stop = trackJobs(b, (t) => seen.push(t), { graceMs: 20, pollMs: 15 });
	await sleep(30);
	jobs = [watched];
	await sleep(120);
	assert.deepEqual(seen, ["1 background job running", undefined]);
	stop();
});

test("a job announced before its notify options are registered counts once they are", async () => {
	let jobs: unknown[] = [{ status: "running" }];
	const b = bus(() => jobs);
	const seen: (string | undefined)[] = [];
	const stop = trackJobs(b, (t) => seen.push(t), { pollMs: 10_000 });
	b.handlers[0]();
	jobs = [job()];
	await sleep(20);
	assert.deepEqual(seen, ["1 background job running"]);
	stop();
});

test("listText names every live job, servers included", () => {
	const server = job({
		name: "npm run dev",
		wake: {
			exitAttention: { success: "turn", failure: "turn" },
			watches: [{}],
		},
	});
	assert.equal(
		listText([
			job({ name: "sleep 45" }),
			server,
			job({ name: "old", status: "exited" }),
		]),
		"• sleep 45\n• npm run dev",
	);
	assert.equal(listText([job({ status: "killed" })]), undefined);
});

test("the job list updates at once and clears when tracking stops", async () => {
	let jobs: unknown[] = [job({ name: "a" }), job({ name: "b" })];
	const b = bus(() => jobs);
	const lists: (string | undefined)[] = [];
	const stop = trackJobs(b, () => {}, {
		pollMs: 10_000,
		setList: (t) => lists.push(t),
	});
	b.handlers[0]();
	await sleep(10);
	jobs = [job({ name: "b" })];
	b.handlers[0]();
	await sleep(10);
	stop();
	assert.deepEqual(lists, ["• a\n• b", "• b", undefined]);
});
