import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverAndWait } from "./deliver.ts";

// Mimics AgentSession: the run starts `startAfterMs` after sendUserMessage
// (null = prompt() failed, never starts) and lasts `runMs`.
function fakeSession(startAfterMs: number | null, runMs: number) {
	let running = false;
	let listener: (() => void) | undefined;
	const idleWaiters: (() => void)[] = [];
	const pi = {
		on: (_event: string, handler: () => void) => {
			listener = handler;
			return () => {
				listener = undefined;
			};
		},
		sendUserMessage: () => {
			if (startAfterMs === null) return;
			setTimeout(() => {
				running = true;
				listener?.();
				setTimeout(() => {
					running = false;
					for (const w of idleWaiters.splice(0)) w();
				}, runMs);
			}, startAfterMs);
		},
	};
	const ctx = {
		isIdle: () => !running,
		waitForIdle: () =>
			running
				? new Promise<void>((r) => idleWaiters.push(r))
				: Promise.resolve(),
	};
	return {
		pi: pi as unknown as Parameters<typeof deliverAndWait>[0],
		ctx,
		isRunning: () => running,
	};
}

test("waits for a run that starts well after the first tick to finish", async () => {
	const s = fakeSession(150, 100);
	const t0 = Date.now();
	await deliverAndWait(s.pi, s.ctx, "go");
	assert.ok(Date.now() - t0 >= 250);
	assert.equal(s.isRunning(), false);
});

test("gives up when the run never starts", async () => {
	const s = fakeSession(null, 0);
	const t0 = Date.now();
	await deliverAndWait(s.pi, s.ctx, "go", 200);
	const elapsed = Date.now() - t0;
	assert.ok(elapsed >= 200 && elapsed < 1000, `elapsed ${elapsed}ms`);
});
