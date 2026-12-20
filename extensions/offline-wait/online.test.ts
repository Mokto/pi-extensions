import assert from "node:assert/strict";
import { test } from "node:test";
import { waitUntilOnline } from "./online.ts";

test("waits through failed checks until online", async () => {
	const results = [false, false, true];
	const waits: number[] = [];
	const online = await waitUntilOnline(async () => results.shift() ?? true, {
		intervalMs: 1,
		onWait: (ms) => waits.push(ms),
	});
	assert.equal(online, true);
	assert.equal(waits.length, 2);
});

test("stops waiting when the turn is cancelled", async () => {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 20);
	const online = await waitUntilOnline(async () => false, {
		signal: controller.signal,
		intervalMs: 5,
		onWait: () => {},
	});
	assert.equal(online, false);
});

test("doesn't wait when already online", async () => {
	let waits = 0;
	const online = await waitUntilOnline(async () => true, {
		intervalMs: 1,
		onWait: () => waits++,
	});
	assert.equal(online, true);
	assert.equal(waits, 0);
});
